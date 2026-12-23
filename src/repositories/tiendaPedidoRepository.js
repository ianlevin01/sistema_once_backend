import pool from "../database/db.js";

// Las columnas "timestamp sin zona" guardan hora Argentina; se devuelven como texto ISO sin zona para que el servidor (UTC) no las corra 3 h.
const ISO = `'YYYY-MM-DD"T"HH24:MI:SS'`;
const COLS = `id, tienda_id, estado, customer_id, customer_name, customer_email, customer_phone, customer_locality, observaciones,
  items, shipping, total::float8 AS total, web_order_id, to_char(created_at, ${ISO}) AS created_at, to_char(accepted_at, ${ISO}) AS accepted_at`;

// Pedidos de las tiendas que esperan al vendedor (tabla tienda_pedidos, ver migration_tienda_pedidos.sql)
export default class TiendaPedidoRepository {
  async insert(d, db = pool) {
    const { rows } = await db.query(
      `INSERT INTO tienda_pedidos (tienda_id, customer_id, customer_name, customer_email, customer_phone, customer_locality, observaciones, items, shipping, total)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10)
       RETURNING ${COLS}`,
      [
        d.tiendaId, d.customerId || null, d.customerName || null, d.customerEmail || null, d.customerPhone || null, d.customerLocality || null,
        d.observaciones || null, JSON.stringify(d.items), d.shipping ? JSON.stringify(d.shipping) : null, d.total,
      ]
    );
    return rows[0];
  }

  // Un pedido de ESA tienda (si el id es de otra tienda, no existe para quien pregunta)
  async findForTienda(id, tiendaId, db = pool) {
    const { rows } = await db.query(`SELECT ${COLS} FROM tienda_pedidos WHERE id = $1 AND tienda_id = $2`, [id, tiendaId]);
    return rows[0] || null;
  }

  // Cambia los productos de un pedido que sigue pendiente. null si ya no lo está (otro lo aceptó mientras tanto).
  async setItems(id, tiendaId, items, total) {
    const { rows } = await pool.query(
      `UPDATE tienda_pedidos SET items = $3::jsonb, total = $4, updated_at = now()
       WHERE id = $1 AND tienda_id = $2 AND estado = 'pendiente'
       RETURNING ${COLS}`,
      [id, tiendaId, JSON.stringify(items), total]
    );
    return rows[0] || null;
  }

  // Marca el pedido como aceptado (con los productos definitivos) solo si seguía pendiente. De dos pedidos simultáneos gana uno solo:
  // el otro recibe null y no crea un segundo pedido web.
  async claim(id, tiendaId, items, total) {
    const { rows } = await pool.query(
      `UPDATE tienda_pedidos SET estado = 'aceptado', accepted_at = now(), updated_at = now(), items = $3::jsonb, total = $4
       WHERE id = $1 AND tienda_id = $2 AND estado = 'pendiente'
       RETURNING ${COLS}`,
      [id, tiendaId, JSON.stringify(items), total]
    );
    return rows[0] || null;
  }

  // Deshace claim() si después no se pudo crear el pedido web: el vendedor puede volver a intentarlo
  async release(id) {
    await pool.query(`UPDATE tienda_pedidos SET estado = 'pendiente', accepted_at = NULL, updated_at = now() WHERE id = $1 AND web_order_id IS NULL`, [id]);
  }

  async linkWebOrder(id, webOrderId) {
    await pool.query(`UPDATE tienda_pedidos SET web_order_id = $2, updated_at = now() WHERE id = $1`, [id, webOrderId]);
  }

  async countPendientes(tiendaId) {
    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM tienda_pedidos WHERE tienda_id = $1 AND estado = 'pendiente'`, [tiendaId]);
    return rows[0].n;
  }

  async hasAny(tiendaId) {
    const { rows } = await pool.query(`SELECT EXISTS (SELECT 1 FROM tienda_pedidos WHERE tienda_id = $1) AS has`, [tiendaId]);
    return rows[0].has;
  }

  // Todo lo que ve el dueño en su panel, del más reciente al más antiguo:
  //  · los pedidos que pasaron por tienda_pedidos (pendientes y aceptados), con el número y el estado del pedido web una vez aceptados
  //  · los pedidos web de la tienda que nunca pasaron por acá (los que llegaron antes de existir la aceptación): ya están en el sistema
  // Con `id` trae solo ese pedido.
  async listForPanel(tienda, { limit = 500, id = null } = {}) {
    const { rows } = await pool.query(
      `SELECT p.id, p.numero, p.estado, p.reservado, p.total, to_char(p.created_ts, ${ISO}) AS created_at,
              p.customer_name, p.customer_phone, p.customer_email, p.city, p.observaciones, p.items
       FROM (
         SELECT tp.id, w.numero, tp.estado, COALESCE(w.reservado, false) AS reservado, tp.total::float8 AS total, tp.created_at AS created_ts,
                COALESCE(c.name, tp.customer_name, '') AS customer_name, COALESCE(c.phone, tp.customer_phone, '') AS customer_phone,
                COALESCE(c.email, tp.customer_email, '') AS customer_email, COALESCE(c.localidad, tp.customer_locality, '') AS city,
                COALESCE(tp.observaciones, '') AS observaciones, tp.items
         FROM tienda_pedidos tp
         LEFT JOIN web_orders w ON w.id = tp.web_order_id
         LEFT JOIN customers c ON c.id = COALESCE(w.customer_id, tp.customer_id)
         WHERE tp.tienda_id = $1 AND ($4::uuid IS NULL OR tp.id = $4::uuid)
         UNION ALL
         SELECT w.id, w.numero, 'aceptado', COALESCE(w.reservado, false), w.total::float8, w.created_at,
                COALESCE(c.name, w.customer_name, ''), COALESCE(c.phone, w.customer_phone, ''), COALESCE(c.email, w.customer_email, ''),
                COALESCE(c.localidad, ''), COALESCE(w.observaciones, ''),
                COALESCE((
                  SELECT jsonb_agg(jsonb_build_object('product_id', wi.product_id, 'code', wi.code, 'name', wi.name, 'quantity', wi.quantity, 'unit_price', wi.unit_price::float8) ORDER BY wi.name)
                  FROM web_order_items wi WHERE wi.web_order_id = w.id
                ), '[]'::jsonb)
         FROM web_orders w
         LEFT JOIN customers c ON c.id = w.customer_id
         WHERE $4::uuid IS NULL AND w.sitio_origen = $2 AND w.negocio_id = $3
           AND NOT EXISTS (SELECT 1 FROM tienda_pedidos x WHERE x.web_order_id = w.id)
       ) p
       ORDER BY p.created_ts DESC
       LIMIT $5`,
      [tienda.id, tienda.slug, tienda.negocio_id, id, Math.min(Number(limit) || 500, 1000)]
    );
    return rows;
  }
}
