console.log("🔥 AUTH.ROUTES.JS REAL CARGADO");
const express = require("express");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const db = require("../db");
const auth = require("../middlewares/auth");

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) { console.error("❌ JWT_SECRET no definido"); process.exit(1); }

const router = express.Router();

function isValidEmail(e) { return typeof e === "string" && e.includes("@") && e.length <= 200; }
function signToken(user) {
  const payload = { id: user.id, email: user.email, role: user.role };
  if (user.parent_user_id) payload.parent_user_id = user.parent_user_id;
  if (user.parent_role)    payload.parent_role    = user.parent_role;
  return jwt.sign(payload, JWT_SECRET, { expiresIn: "7d" });
}

router.post("/create-admin", async (req, res) => {
  try {
    const { email, password } = req.body || {};
    if (!isValidEmail(email)) return res.status(400).json({ error: "Email inválido" });
    if (typeof password !== "string" || password.length < 6) return res.status(400).json({ error: "Contraseña mínima 6 caracteres" });

    const existing = await db.get("SELECT id FROM users WHERE role = 'admin'");
    if (existing) return res.status(403).json({ error: "Admin ya existe" });

    const password_hash = await bcrypt.hash(password, 12);
    const created_at = new Date().toISOString();
    const result = await db.run(
      "INSERT INTO users (email, password_hash, role, created_at) VALUES (?, ?, 'admin', ?) RETURNING id",
      [email.toLowerCase(), password_hash, created_at]
    );
    const user = { id: result.lastID, email: email.toLowerCase(), role: "admin" };
    return res.json({ token: signToken(user), user });
  } catch (e) {
    return res.status(500).json({ error: "Error servidor" });
  }
});

router.post("/login", async (req, res) => {
  const rawEmail = req.body?.email;
  const rawPassword = req.body?.password;
  const email = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
  const password = typeof rawPassword === "string" ? rawPassword.trim() : "";

  if (!isValidEmail(email)) return res.status(400).json({ error: "Email inválido" });
  if (typeof password !== "string") return res.status(400).json({ error: "Contraseña inválida" });

  try {
    const row = await db.get(
      "SELECT id, email, password_hash, role, active, parent_user_id, permissions, failed_login_attempts, locked_until FROM users WHERE email = ?",
      [email]
    );
    if (!row) return res.status(401).json({ error: "Credenciales inválidas" });

    // Bloqueo por intentos fallidos: 3 intentos -> 24h sin poder volver a
    // intentar (no exige cambiar la contraseña, solo espera a que expire).
    const MAX_INTENTOS = 3;
    const BLOQUEO_MS = 24 * 60 * 60 * 1000;
    if (row.locked_until && new Date(row.locked_until) > new Date()) {
      const horasRestantes = Math.ceil((new Date(row.locked_until) - new Date()) / (60 * 60 * 1000));
      return res.status(403).json({
        error: `Cuenta bloqueada por demasiados intentos fallidos. Vuelve a intentar en ${horasRestantes} hora${horasRestantes === 1 ? "" : "s"}.`,
        locked: true,
        locked_until: row.locked_until,
      });
    }

    const ok = await bcrypt.compare(password, row.password_hash);
    if (!ok) {
      const intentos = (row.failed_login_attempts || 0) + 1;
      if (intentos >= MAX_INTENTOS) {
        const lockedUntil = new Date(Date.now() + BLOQUEO_MS);
        await db.run("UPDATE users SET failed_login_attempts = 0, locked_until = ? WHERE id = ?", [lockedUntil.toISOString(), row.id]);
        return res.status(403).json({
          error: "Cuenta bloqueada 24 horas por demasiados intentos fallidos.",
          locked: true,
          locked_until: lockedUntil.toISOString(),
        });
      }
      await db.run("UPDATE users SET failed_login_attempts = ? WHERE id = ?", [intentos, row.id]);
      const restantes = MAX_INTENTOS - intentos;
      return res.status(401).json({
        error: `Credenciales inválidas. Te queda${restantes === 1 ? "" : "n"} ${restantes} intento${restantes === 1 ? "" : "s"} antes de un bloqueo de 24 horas.`,
      });
    }

    // Login correcto: si venía con intentos fallidos previos (sin llegar a
    // bloquear) o con un bloqueo ya expirado, se limpia todo.
    if (row.failed_login_attempts || row.locked_until) {
      await db.run("UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = ?", [row.id]);
    }

    if (row.active === 0) return res.status(403).json({ error: "Cuenta desactivada. Contacta al administrador." });

    let permissions = null;
    let parent_role = null;
    if (row.role === "apoyo") {
      try { permissions = row.permissions ? JSON.parse(row.permissions) : null; } catch { permissions = null; }
      if (row.parent_user_id) {
        const parent = await db.get("SELECT role FROM users WHERE id = ?", [row.parent_user_id]);
        parent_role = parent?.role || null;
      }
    }
    const user = { id: row.id, email: row.email, role: row.role, parent_user_id: row.parent_user_id || null, parent_role, permissions };
    return res.json({ token: signToken(user), user });
  } catch (e) {
    return res.status(500).json({ error: "Error DB" });
  }
});

// Recuperación de la cuenta admin sin depender de otro admin: con la clave
// secreta ADMIN_RECOVERY_KEY (variable de entorno de Render, mín. 20
// caracteres) se pone una contraseña nueva, se quita el bloqueo por intentos
// y se reactiva la cuenta. Solo vale para cuentas admin. Sin la variable
// configurada no hace nada. Máx. 5 claves erróneas por hora (global).
const recuperarFallos = [];
router.post("/recuperar-admin", async (req, res) => {
  const clave = String(process.env.ADMIN_RECOVERY_KEY || "");
  if (clave.length < 20) return res.status(503).json({ error: "Recuperación no configurada (falta ADMIN_RECOVERY_KEY en el servidor)." });
  const haceUnaHora = Date.now() - 60 * 60 * 1000;
  while (recuperarFallos.length && recuperarFallos[0] < haceUnaHora) recuperarFallos.shift();
  if (recuperarFallos.length >= 5) return res.status(429).json({ error: "Demasiados intentos. Prueba dentro de una hora." });

  const { email, recovery_key, new_password } = req.body || {};
  const e = typeof email === "string" ? email.trim().toLowerCase() : "";
  const k = typeof recovery_key === "string" ? recovery_key.trim() : "";
  const crypto = require("crypto");
  const hA = crypto.createHash("sha256").update(k).digest();
  const hB = crypto.createHash("sha256").update(clave).digest();
  if (!crypto.timingSafeEqual(hA, hB)) {
    recuperarFallos.push(Date.now());
    return res.status(401).json({ error: "Clave de recuperación incorrecta." });
  }
  if (typeof new_password !== "string" || new_password.trim().length < 8)
    return res.status(400).json({ error: "La nueva contraseña debe tener mínimo 8 caracteres." });
  try {
    const row = await db.get("SELECT id FROM users WHERE email = ? AND role = 'admin'", [e]);
    if (!row) return res.status(404).json({ error: "No hay ninguna cuenta admin con ese email." });
    const hash = await bcrypt.hash(new_password.trim(), 12);
    await db.run("UPDATE users SET password_hash = ?, failed_login_attempts = 0, locked_until = NULL, active = 1 WHERE id = ?", [hash, row.id]);
    console.log(`[AUTH] Cuenta admin ${row.id} recuperada con la clave de recuperación`);
    return res.json({ ok: true });
  } catch (err) {
    return res.status(500).json({ error: "Error servidor" });
  }
});

router.get("/me", auth, async (req, res) => {
  try {
    // Para cuentas apoyo: own_id es su propio ID, id ya apunta al padre
    const profileId = req.user.own_id || req.user.id;
    const row = await db.get(
      "SELECT id, email, role, display_name, avatar_url, billing_name, billing_nif, billing_address, billing_city, billing_zip, billing_country, permissions FROM users WHERE id = ?",
      [profileId]
    );
    if (!row) return res.status(404).json({ error: "Usuario no encontrado" });
    // Preservar role y permissions del token (middleware ya los resolvió correctamente)
    return res.json({ user: {
      ...req.user,
      ...row,
      role:        req.user.role,
      permissions: req.user.permissions ?? null,
    }});
  } catch(e) { return res.status(500).json({ error: "Error servidor" }); }
});

router.put("/display-name", auth, async (req, res) => {
  const { display_name } = req.body || {};
  if (typeof display_name !== "string") return res.status(400).json({ error: "Datos inválidos" });
  try {
    await db.run("UPDATE users SET display_name = ? WHERE id = ?", [display_name.trim() || null, req.user.id]);
    return res.json({ ok: true });
  } catch(e) { return res.status(500).json({ error: "Error servidor" }); }
});

router.put("/avatar", auth, async (req, res) => {
  const { avatar_url } = req.body || {};
  if (typeof avatar_url !== "string") return res.status(400).json({ error: "Datos inválidos" });
  if (avatar_url.length > 600000) return res.status(400).json({ error: "Imagen demasiado grande (máx 450KB)" });
  try {
    await db.run("UPDATE users SET avatar_url = ? WHERE id = ?", [avatar_url, req.user.id]);
    return res.json({ ok: true });
  } catch(e) { return res.status(500).json({ error: "Error servidor" }); }
});

router.put("/password", auth, async (req, res) => {
  const { current_password, new_password } = req.body || {};
  if (typeof current_password !== "string" || typeof new_password !== "string")
    return res.status(400).json({ error: "Datos inválidos" });
  if (new_password.length < 6)
    return res.status(400).json({ error: "La nueva contraseña debe tener mínimo 6 caracteres" });
  try {
    const row = await db.get("SELECT password_hash FROM users WHERE id = ?", [req.user.id]);
    if (!row) return res.status(404).json({ error: "Usuario no encontrado" });
    const ok = await bcrypt.compare(current_password, row.password_hash);
    if (!ok) return res.status(401).json({ error: "Contraseña actual incorrecta" });
    const hash = await bcrypt.hash(new_password, 12);
    await db.run("UPDATE users SET password_hash = ? WHERE id = ?", [hash, req.user.id]);
    return res.json({ ok: true });
  } catch(e) { return res.status(500).json({ error: "Error servidor" }); }
});

router.put("/billing", auth, async (req, res) => {
  const { billing_name, billing_nif, billing_address, billing_city, billing_zip, billing_country } = req.body || {};
  try {
    await db.run(
      "UPDATE users SET billing_name = ?, billing_nif = ?, billing_address = ?, billing_city = ?, billing_zip = ?, billing_country = ? WHERE id = ?",
      [billing_name||null, billing_nif||null, billing_address||null, billing_city||null, billing_zip||null, billing_country||null, req.user.id]
    );
    return res.json({ ok: true });
  } catch(e) { return res.status(500).json({ error: "Error servidor" }); }
});

router.delete("/account", auth, async (req, res) => {
  const { password } = req.body || {};
  if (typeof password !== "string") return res.status(400).json({ error: "Debes confirmar con tu contraseña" });
  try {
    const row = await db.get("SELECT password_hash FROM users WHERE id = ?", [req.user.id]);
    if (!row) return res.status(404).json({ error: "Usuario no encontrado" });
    const ok = await bcrypt.compare(password, row.password_hash);
    if (!ok) return res.status(401).json({ error: "Contraseña incorrecta" });
    await db.run("DELETE FROM users WHERE id = ?", [req.user.id]);
    return res.json({ ok: true });
  } catch(e) { return res.status(500).json({ error: "Error servidor" }); }
});

router.post("/create-user", auth, async (req, res) => {
  const isAdmin  = req.user.role === "admin";
  const isClient = req.user.role === "cliente";
  if (!isAdmin && !isClient) return res.sendStatus(403);

  const { email, password, role, parent_user_id } = req.body || {};
  if (!isValidEmail(email)) return res.status(400).json({ error: "Email inválido" });
  if (typeof password !== "string" || password.length < 6) return res.status(400).json({ error: "Contraseña mínima 6 caracteres" });

  // Clientes solo pueden crear cuentas de apoyo
  if (isClient && role !== "apoyo")
    return res.status(403).json({ error: "Solo puedes crear cuentas de apoyo" });

  const ROLES_PERMITIDOS = isAdmin ? ["cliente", "apoyo", "admin"] : ["apoyo"];
  const assignedRole = ROLES_PERMITIDOS.includes(role) ? role : (isClient ? "apoyo" : "cliente");

  // Resolver padre: clientes se vinculan a sí mismos, admin elige
  let resolvedParent = null;
  if (assignedRole === "apoyo") {
    if (isClient) {
      resolvedParent = req.user.id;
    } else {
      if (!parent_user_id)
        return res.status(400).json({ error: "Selecciona el cliente al que pertenece esta cuenta de apoyo" });
      const parent = await db.get("SELECT id FROM users WHERE id = ?", [parent_user_id]);
      if (!parent) return res.status(400).json({ error: "Cliente padre no encontrado" });
      resolvedParent = parent.id;
    }
  }

  try {
    const password_hash = await bcrypt.hash(password, 12);
    const created_at = new Date().toISOString();
    const result = await db.run(
      "INSERT INTO users (email, password_hash, role, created_at, parent_user_id) VALUES (?, ?, ?, ?, ?) RETURNING id",
      [email.toLowerCase(), password_hash, assignedRole, created_at, resolvedParent]
    );
    return res.json({ id: result.lastID, email: email.toLowerCase(), role: assignedRole, parent_user_id: resolvedParent });
  } catch (e) {
    if (String(e.message).includes("unique") || String(e.message).includes("UNIQUE"))
      return res.status(409).json({ error: "Email ya registrado" });
    return res.status(500).json({ error: "Error DB" });
  }
});

module.exports = router;
