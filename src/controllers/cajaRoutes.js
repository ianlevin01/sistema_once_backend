import { Router } from "express";
import crypto from "crypto";
import pool from "../database/db.js";
import { requireAuth } from "./authRoutes.js";

const router = Router();

const MEDIOS   = ["Efectivo", "Cta Cte", "Tarjeta", "Por Banco", "Mercado Pago", "Cheques"];
const DIVISAS  = ["ARS", "USD"];
const TZ       = "America/Argentina/Buenos_Aires";
const esSuperadmin = (req) => req.user.role === "superadmin";

const hoyBA = () =>
  new Date().toLocaleDateString("sv", { timeZone: TZ });

// Devuelve la caja si el usuario puede verla/operarla: el superadmin cualquiera del
// negocio, el resto solamente la que tiene asignada.
async function cajaAccesible(req, cajaId, db = pool) {
  const { rows } = await db.query(
    `SELECT * FROM cajas WHERE id = $1 AND negocio_id = $2`,
    [cajaId, req.user.negocio_id]
  );
  const caja = rows[0];
  if (!caja) return null;
  if (esSuperadmin(req)) return caja;
  const u = await db.query(`SELECT caja_id FROM users WHERE id = $1`, [req.user.id]);
  return u.rows[0]?.caja_id === cajaId ? caja : null;
}

// ── Cajas visibles para el usuario ──────────────────────────────
router.get("/", requireAuth, async (req, res) => {
  try {
    const u = await pool.query(`SELECT caja_id FROM users WHERE id = $1`, [req.user.id]);
    const miCajaId = u.rows[0]?.caja_id ?? null;
    const { rows } = esSuperadmin(req)
      ? await pool.query(`SELECT * FROM cajas WHERE negocio_id = $1 ORDER BY nombre`, [req.user.negocio_id])
      : await pool.query(`SELECT * FROM cajas WHERE negocio_id = $1 AND id = $2`, [req.user.negocio_id, miCajaId]);
    return res.json({ cajas: rows, mi_caja_id: miCajaId });
  } catch (err) {
    console.error("GET /cajas:", err);
    return res.status(500).json({ message: "Error interno" });
  }
});

// Cajas activas del negocio a las que se puede transferir (las ve cualquier usuario).
router.get("/destinos", requireAuth, async (req, res) => {
  try {
    const { rows } = await pool.query(
      `SELECT id, nombre FROM cajas WHERE negocio_id = $1 AND active = true ORDER BY nombre`,
      [req.user.negocio_id]
    );
    return res.json(rows);
  } catch (err) {
    console.error("GET /cajas/destinos:", err);
    return res.status(500).json({ message: "Error interno" });
  }
});

// ── Administración (solo superadmin) ────────────────────────────
router.post("/", requireAuth, async (req, res) => {
  if (!esSuperadmin(req)) return res.status(403).json({ message: "Solo un superadministrador puede crear cajas" });
  const nombre = (req.body.nombre || "").trim();
  if (!nombre) return res.status(400).json({ message: "Nombre requerido" });
  try {
    const { rows } = await pool.query(
      `INSERT INTO cajas (negocio_id, nombre) VALUES ($1, $2) RETURNING *`,
      [req.user.negocio_id, nombre]
    );
    return res.status(201).json(rows[0]);
  } catch (err) {
    console.error("POST /cajas:", err);
    return res.status(500).json({ message: "Error interno" });
  }
});

router.get("/usuarios", requireAuth, async (req, res) => {
  if (!esSuperadmin(req)) return res.status(403).json({ message: "Solo un superadministrador" });
  try {
    const { rows } = await pool.query(
      `SELECT u.id, u.name, u.email, u.role, u.active, u.caja_id, c.nombre AS caja_nombre
       FROM users u LEFT JOIN cajas c ON c.id = u.caja_id
       WHERE u.negocio_id = $1 ORDER BY u.name`,
      [req.user.negocio_id]
    );
    return res.json(rows);
  } catch (err) {
    console.error("GET /cajas/usuarios:", err);
    return res.status(500).json({ message: "Error interno" });
  }
});

// Asigna (o quita con null) la caja de un usuario. Cada usuario tiene una sola caja.
router.put("/usuarios/:userId", requireAuth, async (req, res) => {
  if (!esSuperadmin(req)) return res.status(403).json({ message: "Solo un superadministrador" });
  const cajaId = req.body.caja_id || null;
  try {
    if (cajaId) {
      const c = await pool.query(`SELECT 1 FROM cajas WHERE id = $1 AND negocio_id = $2`, [cajaId, req.user.negocio_id]);
      if (!c.rows.length) return res.status(404).json({ message: "Caja no encontrada" });
    }
    const { rowCount } = await pool.query(
      `UPDATE users SET caja_id = $1 WHERE id = $2 AND negocio_id = $3`,
      [cajaId, req.params.userId, req.user.negocio_id]
    );
    if (!rowCount) return res.status(404).json({ message: "Usuario no encontrado" });
    return res.json({ ok: true });
  } catch (err) {
    console.error("PUT /cajas/usuarios/:id:", err);
    return res.status(500).json({ message: "Error interno" });
  }
});

// ── Movimientos: edición / borrado ──────────────────────────────
// En la caja no existen movimientos manuales: todo se deriva de comprobantes,
// cobranzas, pagos a proveedor e imputaciones, y se corrige desde ellos. Lo único
// que se opera directamente acá son las transferencias entre cajas.
router.put("/movimientos/:movId", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT * FROM caja_movimientos WHERE id = $1 FOR UPDATE`, [req.params.movId]);
    const mov = rows[0];
    if (!mov || !(await cajaAccesible(req, mov.caja_id, client))) {
      await client.query("ROLLBACK");
      return res.status(404).json({ message: "Movimiento no encontrado" });
    }
    if (mov.origen_tipo !== "transferencia") {
      await client.query("ROLLBACK");
      return res.status(409).json({ message: "Este movimiento se genera automáticamente: modificalo desde la operación que lo originó (comprobante, cobranza, pago o imputación)" });
    }

    const { monto, medio, divisa, descripcion, fecha } = req.body;
    const sets = []; const params = [];
    const add = (col, val) => { params.push(val); sets.push(`${col} = $${params.length}`); };
    if (monto !== undefined) {
      if (!(Number(monto) > 0)) { await client.query("ROLLBACK"); return res.status(400).json({ message: "Monto inválido" }); }
      add("monto", Number(monto));
    }
    if (medio !== undefined) {
      if (!MEDIOS.includes(medio)) { await client.query("ROLLBACK"); return res.status(400).json({ message: "Medio inválido" }); }
      add("medio", medio);
    }
    if (divisa !== undefined) {
      if (!DIVISAS.includes(divisa)) { await client.query("ROLLBACK"); return res.status(400).json({ message: "Divisa inválida" }); }
      add("divisa", divisa);
    }
    if (descripcion !== undefined) add("descripcion", descripcion || null);
    if (fecha !== undefined && fecha) add("fecha", `${fecha} 12:00:00-03`);
    if (!sets.length) { await client.query("ROLLBACK"); return res.status(400).json({ message: "Nada para modificar" }); }

    sets.push("updated_at = now()");
    // Una transferencia son dos movimientos enlazados: se modifican juntos.
    const where = mov.transfer_id
      ? (params.push(mov.transfer_id), `transfer_id = $${params.length}`)
      : (params.push(mov.id), `id = $${params.length}`);
    await client.query(`UPDATE caja_movimientos SET ${sets.join(", ")} WHERE ${where}`, params);
    await client.query("COMMIT");
    return res.json({ ok: true });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("PUT /cajas/movimientos/:id:", err);
    return res.status(500).json({ message: "Error interno" });
  } finally {
    client.release();
  }
});

router.delete("/movimientos/:movId", requireAuth, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(`SELECT * FROM caja_movimientos WHERE id = $1 FOR UPDATE`, [req.params.movId]);
    const mov = rows[0];
    if (!mov || !(await cajaAccesible(req, mov.caja_id, client))) {
      await client.query("ROLLBACK");
      return res.status(404).json({ message: "Movimiento no encontrado" });
    }
    if (mov.origen_tipo !== "transferencia") {
      await client.query("ROLLBACK");
      return res.status(409).json({ message: "Este movimiento se genera automáticamente: eliminalo desde la operación que lo originó (comprobante, cobranza, pago o imputación)" });
    }
    if (mov.transfer_id) await client.query(`DELETE FROM caja_movimientos WHERE transfer_id = $1`, [mov.transfer_id]);
    else await client.query(`DELETE FROM caja_movimientos WHERE id = $1`, [mov.id]);
    await client.query("COMMIT");
    return res.json({ ok: true });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("DELETE /cajas/movimientos/:id:", err);
    return res.status(500).json({ message: "Error interno" });
  } finally {
    client.release();
  }
});

// ── Transferencia entre cajas (siempre en la misma divisa) ──────
router.post("/transferencias", requireAuth, async (req, res) => {
  const { caja_origen_id, caja_destino_id, medio, divisa, monto, descripcion, fecha } = req.body;
  if (!MEDIOS.includes(medio))   return res.status(400).json({ message: "Medio inválido" });
  if (!DIVISAS.includes(divisa)) return res.status(400).json({ message: "Divisa inválida" });
  if (!(Number(monto) > 0))      return res.status(400).json({ message: "Monto inválido" });
  if (!caja_origen_id || !caja_destino_id || caja_origen_id === caja_destino_id)
    return res.status(400).json({ message: "Elegí dos cajas distintas" });

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const origen = await cajaAccesible(req, caja_origen_id, client);
    if (!origen) { await client.query("ROLLBACK"); return res.status(403).json({ message: "No podés operar la caja de origen" }); }
    const destino = await client.query(
      `SELECT id FROM cajas WHERE id = $1 AND negocio_id = $2 AND active = true`,
      [caja_destino_id, req.user.negocio_id]
    );
    if (!destino.rows.length) { await client.query("ROLLBACK"); return res.status(404).json({ message: "Caja de destino no encontrada" }); }

    const transferId = crypto.randomUUID();
    const ts = fecha ? `${fecha} 12:00:00-03` : new Date().toISOString();
    for (const [cajaId, tipo] of [[caja_origen_id, "egreso"], [caja_destino_id, "ingreso"]]) {
      await client.query(
        `INSERT INTO caja_movimientos
           (negocio_id, caja_id, tipo, categoria, medio, divisa, monto, fecha, origen_tipo, transfer_id, user_id, descripcion)
         VALUES ($1,$2,$3,'transferencia',$4,$5,$6,$7,'transferencia',$8,$9,$10)`,
        [req.user.negocio_id, cajaId, tipo, medio, divisa, Number(monto), ts, transferId, req.user.id, descripcion || null]
      );
    }
    await client.query("COMMIT");
    return res.status(201).json({ ok: true, transfer_id: transferId });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("POST /cajas/transferencias:", err);
    return res.status(500).json({ message: "Error interno" });
  } finally {
    client.release();
  }
});

// ── Resumen (grilla categoría × medio × divisa) ─────────────────
router.get("/:id/resumen", requireAuth, async (req, res) => {
  try {
    const caja = await cajaAccesible(req, req.params.id);
    if (!caja) return res.status(403).json({ message: "No tenés acceso a esta caja" });
    const from = req.query.from || hoyBA();
    const to   = req.query.to   || from;
    const { rows } = await pool.query(
      `SELECT categoria, tipo, medio, divisa, SUM(monto)::float8 AS total, COUNT(*)::int AS cantidad
       FROM caja_movimientos
       WHERE caja_id = $1
         AND (fecha AT TIME ZONE '${TZ}')::date BETWEEN $2::date AND $3::date
       GROUP BY categoria, tipo, medio, divisa`,
      [caja.id, from, to]
    );
    return res.json({ caja, from, to, celdas: rows });
  } catch (err) {
    console.error("GET /cajas/:id/resumen:", err);
    return res.status(500).json({ message: "Error interno" });
  }
});

// ── Detalle de movimientos (para el desglose de cada celda) ─────
router.get("/:id/movimientos", requireAuth, async (req, res) => {
  try {
    const caja = await cajaAccesible(req, req.params.id);
    if (!caja) return res.status(403).json({ message: "No tenés acceso a esta caja" });
    const from = req.query.from || hoyBA();
    const to   = req.query.to   || from;
    const params = [caja.id, from, to];
    let where = `m.caja_id = $1 AND (m.fecha AT TIME ZONE '${TZ}')::date BETWEEN $2::date AND $3::date`;
    for (const col of ["categoria", "tipo", "medio", "divisa"]) {
      if (req.query[col]) { params.push(req.query[col]); where += ` AND m.${col} = $${params.length}`; }
    }
    const { rows } = await pool.query(
      `SELECT m.*, u.name AS user_name,
              COALESCE(cu.name, pr.name) AS contraparte
       FROM caja_movimientos m
       LEFT JOIN users u ON u.id = m.user_id
       LEFT JOIN cc_movimientos ccm ON m.origen_tipo = 'cc_movimiento' AND ccm.id = m.origen_id
       LEFT JOIN cuentas_corrientes cc ON cc.id = ccm.cuenta_corriente_id
       LEFT JOIN customers cu ON cu.id = cc.customer_id
       LEFT JOIN cc_movimientos_prov cpm ON m.origen_tipo = 'cc_movimiento_prov' AND cpm.id = m.origen_id
       LEFT JOIN cuentas_corrientes_prov ccp ON ccp.id = cpm.cuenta_corriente_id
       LEFT JOIN proveedores pr ON pr.id = ccp.proveedor_id
       WHERE ${where}
       ORDER BY m.fecha DESC, m.created_at DESC
       LIMIT 2000`,
      params
    );
    return res.json(rows);
  } catch (err) {
    console.error("GET /cajas/:id/movimientos:", err);
    return res.status(500).json({ message: "Error interno" });
  }
});

// Renombrar / activar-desactivar caja (superadmin). Va al final: /:id sin subruta.
router.put("/:id", requireAuth, async (req, res) => {
  if (!esSuperadmin(req)) return res.status(403).json({ message: "Solo un superadministrador" });
  const { nombre, active } = req.body;
  try {
    const sets = []; const params = [];
    if (nombre !== undefined) { if (!nombre.trim()) return res.status(400).json({ message: "Nombre requerido" }); params.push(nombre.trim()); sets.push(`nombre = $${params.length}`); }
    if (active !== undefined) { params.push(!!active); sets.push(`active = $${params.length}`); }
    if (!sets.length) return res.status(400).json({ message: "Nada para modificar" });
    params.push(req.params.id, req.user.negocio_id);
    const { rows } = await pool.query(
      `UPDATE cajas SET ${sets.join(", ")} WHERE id = $${params.length - 1} AND negocio_id = $${params.length} RETURNING *`,
      params
    );
    if (!rows.length) return res.status(404).json({ message: "Caja no encontrada" });
    return res.json(rows[0]);
  } catch (err) {
    console.error("PUT /cajas/:id:", err);
    return res.status(500).json({ message: "Error interno" });
  }
});

export default router;
