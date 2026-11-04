import pool from "../database/db.js"
import { registrarMovimiento, cajaDelUsuario } from "./cajaMovimientoRepository.js"

export default class CashRepository {
  async create(mov) {
    // Una imputación es un movimiento de la caja del usuario: sin caja asignada no se registra.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await cajaDelUsuario(client, mov.user_id);
      const res = await client.query(
        `INSERT INTO cash_movements (type, source, amount, divisa, warehouse_id, negocio_id, description, user_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
        [mov.type, mov.source, mov.amount, mov.divisa || "ARS", mov.warehouse_id || null, mov.negocio_id, mov.description || null, mov.user_id || null]
      );
      const row = res.rows[0];
      await registrarMovimiento(client, {
        userId: mov.user_id, negocioId: mov.negocio_id,
        tipo: mov.type === "ingreso" ? "ingreso" : "egreso",
        categoria: mov.type === "ingreso" ? "entrada_manual" : "salida_manual",
        metodo: mov.source, divisa: mov.divisa, monto: mov.amount, fecha: row.created_at,
        origenTipo: "imputacion", origenId: row.id, descripcion: mov.description,
      });
      await client.query("COMMIT");
      return row;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async getAll({ from, to, warehouseId, negocioId, userId } = {}) {
    let query = "SELECT * FROM cash_movements WHERE 1=1";
    const params = [];
    if (negocioId)   { params.push(negocioId);             query += ` AND negocio_id = $${params.length}`; }
    if (from)        { params.push(`${from} 00:00:00`);    query += ` AND created_at >= $${params.length}`; }
    if (to)          { params.push(`${to} 23:59:59`);      query += ` AND created_at <= $${params.length}`; }
    if (userId)      { params.push(userId);                 query += ` AND user_id = $${params.length}`; }
    else if (warehouseId) { params.push(warehouseId);      query += ` AND warehouse_id = $${params.length}`; }
    query += " ORDER BY created_at DESC";
    const res = await pool.query(query, params);
    return res.rows;
  }

  async getById(id) {
    const res = await pool.query(
      "SELECT * FROM cash_movements WHERE id=$1",
      [id]
    );
    return res.rows[0];
  }
}
