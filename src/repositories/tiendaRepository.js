import pool from "../database/db.js";

// Las columnas "timestamp sin zona" guardan hora Argentina; se devuelven como texto ISO sin zona para que el servidor (UTC) no las corra 3 h.
const ISO = `'YYYY-MM-DD"T"HH24:MI:SS'`;
const TIENDA_COLS = `
  t.id, t.owner_id, t.negocio_id, t.slug, t.name, t.logo_key, t.banner_key, t.accent, t.accent2,
  t.pricing_mode, t.price_tier, t.custom_pct::float8 AS custom_pct, t.published, t.suspended,
  to_char(t.created_at, ${ISO}) AS created_at, to_char(t.updated_at, ${ISO}) AS updated_at`;
const OWNER_COLS = `o.id, o.name, o.email, o.password_hash, to_char(o.created_at, ${ISO}) AS created_at`;

// Columnas de `tiendas` que se pueden actualizar (clave del patch → columna)
const UPDATABLE = {
  slug: "slug", name: "name", logo_key: "logo_key", banner_key: "banner_key", accent: "accent", accent2: "accent2",
  pricing_mode: "pricing_mode", price_tier: "price_tier", custom_pct: "custom_pct", published: "published", suspended: "suspended",
};

export default class TiendaRepository {
  // ── Cuentas de dueños ──────────────────────────────────────────────────────
  async findOwnerByEmail(email) {
    const { rows } = await pool.query(`SELECT ${OWNER_COLS} FROM tienda_owners o WHERE lower(o.email) = lower($1) LIMIT 1`, [email]);
    return rows[0] || null;
  }

  async findOwnerById(id) {
    const { rows } = await pool.query(`SELECT ${OWNER_COLS} FROM tienda_owners o WHERE o.id = $1`, [id]);
    return rows[0] || null;
  }

  async insertOwner({ name, email, passwordHash }) {
    const { rows } = await pool.query(
      `INSERT INTO tienda_owners (name, email, password_hash) VALUES ($1, $2, $3)
       RETURNING id, name, email, password_hash, to_char(created_at, ${ISO}) AS created_at`,
      [name, email, passwordHash]
    );
    return rows[0];
  }

  async updateOwnerName(id, name) {
    await pool.query(`UPDATE tienda_owners SET name = $1, updated_at = now() WHERE id = $2`, [name, id]);
    return this.findOwnerById(id);
  }

  async setOwnerPassword(id, passwordHash) {
    await pool.query(`UPDATE tienda_owners SET password_hash = $1, updated_at = now() WHERE id = $2`, [passwordHash, id]);
  }

  // ── Tiendas ────────────────────────────────────────────────────────────────
  async findBySlug(slug, db = pool) {
    const { rows } = await db.query(`SELECT ${TIENDA_COLS} FROM tiendas t WHERE t.slug = $1`, [slug]);
    return rows[0] || null;
  }

  // Solo tiendas visibles: publicadas por su dueño y no suspendidas por el personal
  async findPublicBySlug(slug) {
    const { rows } = await pool.query(
      `SELECT ${TIENDA_COLS} FROM tiendas t WHERE t.slug = $1 AND t.published = true AND t.suspended = false`,
      [slug]
    );
    return rows[0] || null;
  }

  async findByOwner(ownerId, db = pool) {
    const { rows } = await db.query(`SELECT ${TIENDA_COLS} FROM tiendas t WHERE t.owner_id = $1`, [ownerId]);
    return rows[0] || null;
  }

  async findById(id) {
    const { rows } = await pool.query(
      `SELECT ${TIENDA_COLS}, o.name AS owner_name, o.email AS owner_email
       FROM tiendas t JOIN tienda_owners o ON o.id = t.owner_id WHERE t.id = $1`,
      [id]
    );
    return rows[0] || null;
  }

  async slugTaken(slug, exceptId = null, db = pool) {
    const { rows } = await db.query(`SELECT 1 FROM tiendas WHERE slug = $1 AND ($2::uuid IS NULL OR id <> $2::uuid) LIMIT 1`, [slug, exceptId]);
    return rows.length > 0;
  }

  async insert(d, db = pool) {
    const { rows } = await db.query(
      `INSERT INTO tiendas (owner_id, negocio_id, slug, name, accent, accent2, pricing_mode, price_tier, custom_pct, published)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [d.ownerId, d.negocioId, d.slug, d.name, d.accent, d.accent2, d.pricing_mode, d.price_tier ?? null, d.custom_pct ?? null, !!d.published]
    );
    return this.findByIdRaw(rows[0].id, db);
  }

  async findByIdRaw(id, db = pool) {
    const { rows } = await db.query(`SELECT ${TIENDA_COLS} FROM tiendas t WHERE t.id = $1`, [id]);
    return rows[0] || null;
  }

  async update(id, patch, db = pool) {
    const sets = [];
    const params = [];
    for (const [key, col] of Object.entries(UPDATABLE)) {
      if (patch[key] === undefined) continue;
      params.push(patch[key]);
      sets.push(`${col} = $${params.length}`);
    }
    if (sets.length) {
      params.push(id);
      await db.query(`UPDATE tiendas SET ${sets.join(", ")}, updated_at = now() WHERE id = $${params.length}`, params);
    }
    return this.findByIdRaw(id, db);
  }

  // Si el dueño cambia de subdominio, sus pedidos siguen siendo suyos
  async renameSitioOrigen(oldSlug, newSlug, db = pool) {
    await db.query(`UPDATE web_orders SET sitio_origen = $2 WHERE sitio_origen = $1`, [oldSlug, newSlug]);
  }

  // Listado para el personal: una fila por tienda con su dueño y su actividad
  async listAll({ q, estado, limit = 100, offset = 0 } = {}) {
    const params = [];
    let where = "WHERE 1=1";
    if (q) {
      params.push(`%${q}%`);
      where += ` AND (t.slug ILIKE $${params.length} OR t.name ILIKE $${params.length} OR o.email ILIKE $${params.length} OR o.name ILIKE $${params.length})`;
    }
    if (estado === "suspendida") where += ` AND t.suspended = true`;
    else if (estado === "publicada") where += ` AND t.published = true AND t.suspended = false`;
    else if (estado === "borrador") where += ` AND t.published = false AND t.suspended = false`;
    params.push(Number(limit) || 100, Number(offset) || 0);
    const { rows } = await pool.query(
      `SELECT ${TIENDA_COLS}, o.name AS owner_name, o.email AS owner_email,
              COALESCE(s.orders, 0)::int AS orders_count, COALESCE(s.sales, 0)::float8 AS sales_total,
              to_char(s.last_order_at, ${ISO}) AS last_order_at
       FROM tiendas t
       JOIN tienda_owners o ON o.id = t.owner_id
       LEFT JOIN (
         SELECT sitio_origen, count(*) AS orders, sum(total) AS sales, max(created_at) AS last_order_at
         FROM web_orders WHERE sitio_origen IS NOT NULL GROUP BY sitio_origen
       ) s ON s.sitio_origen = t.slug
       ${where}
       ORDER BY t.created_at DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return rows;
  }

  // ── Pedidos y métricas de una tienda (web_orders.sitio_origen = slug) ───────
  async today() {
    const { rows } = await pool.query(`SELECT to_char(CURRENT_DATE, 'YYYY-MM-DD') AS today`);
    return rows[0].today;
  }

  async listOrders(slug, negocioId, { limit = 500 } = {}) {
    const { rows } = await pool.query(
      `SELECT w.id, w.numero, w.reservado, w.total::float8 AS total,
              to_char(w.created_at, ${ISO}) AS created_at,
              COALESCE(c.name, w.customer_name, '') AS customer_name,
              COALESCE(c.phone, w.customer_phone, '') AS customer_phone,
              COALESCE(c.localidad, '') AS city,
              COALESCE((
                SELECT json_agg(json_build_object('name', wi.name, 'qty', wi.quantity, 'price', wi.unit_price::float8) ORDER BY wi.name)
                FROM web_order_items wi WHERE wi.web_order_id = w.id
              ), '[]'::json) AS items
       FROM web_orders w
       LEFT JOIN customers c ON c.id = w.customer_id
       WHERE w.sitio_origen = $1 AND w.negocio_id = $2
       ORDER BY w.created_at DESC
       LIMIT $3`,
      [slug, negocioId, Math.min(Number(limit) || 500, 1000)]
    );
    return rows;
  }

  async kpis(slug, negocioId, from, to) {
    const { rows } = await pool.query(
      `SELECT count(*)::int AS orders,
              COALESCE(sum(total), 0)::float8 AS sales,
              count(*) FILTER (WHERE NOT COALESCE(reservado, false))::int AS nuevo,
              count(*) FILTER (WHERE COALESCE(reservado, false))::int AS reservado
       FROM web_orders
       WHERE sitio_origen = $1 AND negocio_id = $2
         AND created_at >= $3::date AND created_at < ($4::date + 1)`,
      [slug, negocioId, from, to]
    );
    return rows[0];
  }

  async dailySeries(slug, negocioId, from, to) {
    const { rows } = await pool.query(
      `SELECT to_char(d, 'YYYY-MM-DD') AS day, count(w.id)::int AS orders, COALESCE(sum(w.total), 0)::float8 AS sales
       FROM generate_series($3::date, $4::date, interval '1 day') AS d
       LEFT JOIN web_orders w ON w.created_at::date = d::date AND w.sitio_origen = $1 AND w.negocio_id = $2
       GROUP BY d ORDER BY d`,
      [slug, negocioId, from, to]
    );
    return rows;
  }

  async topProducts(slug, negocioId, from, to, limit = 5) {
    const { rows } = await pool.query(
      `SELECT wi.name, sum(wi.quantity)::int AS qty, sum(wi.quantity * wi.unit_price)::float8 AS sales
       FROM web_order_items wi JOIN web_orders w ON w.id = wi.web_order_id
       WHERE w.sitio_origen = $1 AND w.negocio_id = $2
         AND w.created_at >= $3::date AND w.created_at < ($4::date + 1)
       GROUP BY wi.name ORDER BY sales DESC, qty DESC LIMIT $5`,
      [slug, negocioId, from, to, limit]
    );
    return rows;
  }

  async hasOrders(slug, negocioId) {
    const { rows } = await pool.query(`SELECT EXISTS (SELECT 1 FROM web_orders WHERE sitio_origen = $1 AND negocio_id = $2) AS has`, [slug, negocioId]);
    return rows[0].has;
  }
}
