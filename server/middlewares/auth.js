const jwt = require("jsonwebtoken");
const db = require("../db");

module.exports = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ error: "NO_AUTH_HEADER" });

  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: "TOKEN_VACIO" });

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    // Cargar siempre el estado real desde BD (también para tokens de impersonación:
    // si no, el admin impersonando ve la cuenta como si no tuviera plan y todo se bloquea en silencio)
    {
      const row = await db.get(
        "SELECT active, role, plan, plan_status, plan_expires_at, billing_cycle_start, trial_started_at, plan_overage_locked, plan_overage_grace_until, parent_user_id, permissions, allowed_shops FROM users WHERE id = ?",
        [decoded.id]
      );
      if (!row || row.active === 0) {
        return res.status(403).json({ error: "CUENTA_DESACTIVADA" });
      }
      decoded.role               = row.role;
      decoded.plan               = row.plan || "free";
      decoded.plan_status        = row.plan_status || "inactive";
      decoded.plan_expires_at    = row.plan_expires_at || null;
      decoded.billing_cycle_start = row.billing_cycle_start || null;
      decoded.trial_started_at   = row.trial_started_at || null;
      decoded.plan_overage_locked = !!row.plan_overage_locked;
      decoded.plan_overage_grace_until = row.plan_overage_grace_until || null;

      // Cuentas de apoyo: redirigir al usuario padre para todas las consultas
      if (row.role === "apoyo" && row.parent_user_id) {
        const parent = await db.get(
          "SELECT active, role, plan, plan_status, plan_expires_at, billing_cycle_start, trial_started_at, plan_overage_locked, plan_overage_grace_until FROM users WHERE id = ?",
          [row.parent_user_id]
        );
        if (!parent || parent.active === 0) {
          return res.status(403).json({ error: "CUENTA_PADRE_DESACTIVADA" });
        }
        decoded.own_id          = decoded.id;
        decoded.id              = row.parent_user_id;
        decoded.parent_role     = parent.role;
        // Si el padre es admin, el apoyo hereda acceso sin restricción de plan
        if (parent.role === "admin") {
          decoded.plan            = "business";
          decoded.plan_status     = "active";
          decoded.plan_expires_at = "2099-12-31T23:59:59.000Z";
          decoded.billing_cycle_start = null;
          decoded.trial_started_at = null;
          decoded.plan_overage_locked = false;
          decoded.plan_overage_grace_until = null;
        } else {
          decoded.plan            = parent.plan || "free";
          decoded.plan_status     = parent.plan_status || "inactive";
          decoded.plan_expires_at = parent.plan_expires_at || null;
          decoded.billing_cycle_start = parent.billing_cycle_start || null;
          decoded.trial_started_at = parent.trial_started_at || null;
          decoded.plan_overage_locked = !!parent.plan_overage_locked;
          decoded.plan_overage_grace_until = parent.plan_overage_grace_until || null;
        }
        try {
          const permsRaw = row.permissions;
          decoded.permissions = permsRaw ? JSON.parse(permsRaw) : null;
        } catch { decoded.permissions = null; }
        // Tiendas permitidas (NULL o vacío = todas las de la cuenta)
        try {
          const t = row.allowed_shops ? JSON.parse(row.allowed_shops) : null;
          if (Array.isArray(t) && t.length) decoded.tiendas = t.map(d => String(d).toLowerCase());
        } catch {}
      }
    }

    req.user = decoded;
    // Cuenta de apoyo limitada: el resto de la petición solo ve sus tiendas
    if (decoded.tiendas) return db.tiendasStore.run({ dominios: decoded.tiendas }, next);
    next();
  } catch (err) {
    return res.status(401).json({ error: "JWT_INVALIDO" });
  }
};