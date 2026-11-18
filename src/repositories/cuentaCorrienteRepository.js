import pool from "../database/db.js";
import { registrarMovimiento } from "./cajaMovimientoRepository.js";

// ─────────────────────────────────────────────────────────────
// Helpers de conversión
// ─────────────────────────────────────────────────────────────

async function getCotizacion(client, negocioId) {
  const db = client || pool;
  const res = await db.query(
    `SELECT cotizacion_dolar FROM price_config WHERE negocio_id = $1 LIMIT 1`,
    [negocioId]
  );
  return Number(res.rows[0]?.cotizacion_dolar ?? 1000);
}

function convertir(monto, divisaOrigen, divisaDestino, cotizacion) {
  if (divisaOrigen === divisaDestino) return monto;
  if (divisaOrigen === "ARS" && divisaDestino === "USD") return monto / cotizacion;
  if (divisaOrigen === "USD" && divisaDestino === "ARS") return monto * cotizacion;
  return monto;
}

// ─────────────────────────────────────────────────────────────

export default class CuentaCorrienteRepository {

  // ── Obtener cuenta corriente (sin auto-crear) ─────────────
  async getOrCreate(customerId, client) {
    const db = client || pool;
    const existing = await db.query(
      `SELECT cc.*, c.divisa AS customer_divisa
       FROM cuentas_corrientes cc
       JOIN customers c ON c.id = cc.customer_id
       WHERE cc.customer_id = $1`,
      [customerId]
    );
    return existing.rows[0] || null;
  }

  // ── Abrir cuenta corriente explícitamente ─────────────────
  async createCC(customerId, client) {
    const db = client || pool;
    const existing = await db.query(
      `SELECT * FROM cuentas_corrientes WHERE customer_id = $1`, [customerId]
    );
    if (existing.rows[0]) return existing.rows[0];

    const custRes = await db.query(
      `SELECT divisa FROM customers WHERE id = $1`, [customerId]
    );
    if (!custRes.rows[0]) throw new Error("Cliente no encontrado");
    const divisa = custRes.rows[0]?.divisa ?? "ARS";

    const res = await db.query(
      `INSERT INTO cuentas_corrientes (customer_id, saldo, divisa)
       VALUES ($1, 0, $2) RETURNING *`,
      [customerId, divisa]
    );
    return res.rows[0];
  }

  // ── Obtener cuenta con movimientos de un cliente ───────────
  async getByCustomer(customerId) {
    const cuenta = await pool.query(
      `SELECT cc.*, c.name AS customer_name, c.document, c.email, c.phone, c.divisa AS customer_divisa
       FROM cuentas_corrientes cc
       JOIN customers c ON c.id = cc.customer_id
       WHERE cc.customer_id = $1`,
      [customerId]
    );
    if (!cuenta.rows[0]) return null;

    const movimientos = await pool.query(
      `SELECT m.*, o.tipo AS order_tipo, o.created_at AS order_fecha
       FROM cc_movimientos m
       LEFT JOIN orders o ON o.id = m.order_id
       WHERE m.cuenta_corriente_id = $1
       ORDER BY m.created_at DESC`,
      [cuenta.rows[0].id]
    );

    return {
      ...cuenta.rows[0],
      movimientos: movimientos.rows,
    };
  }

  // ── Listar todas las cuentas con saldos y fechas ──────────
  async getAll(negocioId) {
    const res = await pool.query(`
      SELECT
        cc.id,
        cc.customer_id,
        cc.saldo,
        cc.divisa,
        cc.created_at,
        cc.updated_at,
        c.name     AS customer_name,
        c.document AS customer_document,
        c.email    AS customer_email,
        c.phone    AS customer_phone,
        c.vendedor AS customer_vendedor,
        agg.ultimo_debito,
        agg.ultimo_pago
      FROM cuentas_corrientes cc
      JOIN customers c ON c.id = cc.customer_id
      LEFT JOIN LATERAL (
        SELECT
          MAX(m.created_at) FILTER (WHERE m.tipo = 'debito') AS ultimo_debito,
          MAX(m.created_at) FILTER (WHERE m.tipo = 'pago')   AS ultimo_pago
        FROM cc_movimientos m
        WHERE m.cuenta_corriente_id = cc.id
      ) agg ON true
      WHERE c.negocio_id = $1
        AND cc.saldo <> 0
      ORDER BY c.name ASC
    `, [negocioId]);
    return res.rows;
  }

  // ── Agregar movimiento y actualizar saldo ──────────────────
  async addMovimiento({
    cuentaId,
    tipo,
    concepto,
    monto,
    orderId,
    metodo_pago,
    divisa_cuenta,
    divisa_cobro,
    monto_original,
    cotizacion_usada,
    afecta_saldo = true,
  }, client) {
    const db = client || pool;

    await db.query(
      `INSERT INTO cc_movimientos
         (cuenta_corriente_id, tipo, concepto, monto, order_id, metodo_pago,
          divisa_cuenta, divisa_cobro, monto_original, cotizacion_usada, afecta_saldo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        cuentaId,
        tipo,
        concepto,
        monto,
        orderId   || null,
        metodo_pago || null,
        divisa_cuenta  || "ARS",
        divisa_cobro   || divisa_cuenta || "ARS",
        monto_original ?? monto,
        cotizacion_usada ?? null,
        afecta_saldo,
      ]
    );

    if (afecta_saldo) {
      const delta = tipo === "debito" ? monto : -monto;
      const res = await db.query(
        `UPDATE cuentas_corrientes
         SET saldo = saldo + $1, updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [delta, cuentaId]
      );
      return res.rows[0];
    }
    const res = await db.query(`SELECT * FROM cuentas_corrientes WHERE id = $1`, [cuentaId]);
    return res.rows[0];
  }

  // ── Insertar comprobante no-CC solo para visualización ─────
  async insertSoloVisualizacion({ cuentaId, tipo, concepto, monto, orderId, metodo_pago, divisa_cuenta, divisa_cobro, monto_original, cotizacion_usada }, client) {
    const db = client || pool;
    await db.query(
      `INSERT INTO cc_movimientos
         (cuenta_corriente_id, tipo, concepto, monto, order_id, metodo_pago,
          divisa_cuenta, divisa_cobro, monto_original, cotizacion_usada, afecta_saldo)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10, FALSE)`,
      [
        cuentaId,
        tipo,
        concepto,
        monto,
        orderId        || null,
        metodo_pago    || null,
        divisa_cuenta  || "ARS",
        divisa_cobro   || divisa_cuenta || "ARS",
        monto_original ?? monto,
        cotizacion_usada ?? null,
      ]
    );
  }

  // ── Débito por comprobante (desde ComprobanteService) ──────
  async debitarPorComprobante(customerId, { total, orderId, concepto }, client, negocioId) {
    const db = client || pool;

    const cotizacion = await getCotizacion(db, negocioId);
    const cuenta     = await this.getOrCreate(customerId, db);
    if (!cuenta) return null; // cliente web: sin CC
    const divisa     = cuenta.divisa ?? "ARS";

    const montoEnCuenta = convertir(total, "ARS", divisa, cotizacion);

    return this.addMovimiento({
      cuentaId:        cuenta.id,
      tipo:            "debito",
      concepto:        concepto || `Comprobante — ${orderId?.slice(0, 8)}`,
      monto:           montoEnCuenta,
      orderId,
      metodo_pago:     "Cuenta Corriente",
      divisa_cuenta:   divisa,
      divisa_cobro:    "ARS",
      monto_original:  total,
      cotizacion_usada: divisa === "USD" ? cotizacion : null,
    }, db);
  }

  // ── Registrar pago manual (legacy) ─────────────────────────
  async registrarPago(customerId, { monto, concepto }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const cuenta = await this.getOrCreate(customerId, client);
      if (!cuenta) throw new Error("Este cliente no tiene cuenta corriente");
      const updated = await this.addMovimiento({
        cuentaId:      cuenta.id,
        tipo:          "pago",
        concepto:      concepto || "Pago",
        monto,
        divisa_cuenta: cuenta.divisa ?? "ARS",
        divisa_cobro:  cuenta.divisa ?? "ARS",
        monto_original: monto,
      }, client);
      await client.query("COMMIT");
      return updated;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  // ── Agregar saldo a favor (crédito manual, legacy) ─────────
  async agregarSaldo(customerId, { monto, concepto }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const cuenta = await this.getOrCreate(customerId, client);
      const updated = await this.addMovimiento({
        cuentaId:      cuenta.id,
        tipo:          "pago",
        concepto:      concepto || "Saldo a favor",
        monto,
        divisa_cuenta: cuenta.divisa ?? "ARS",
        divisa_cobro:  cuenta.divisa ?? "ARS",
        monto_original: monto,
      }, client);
      await client.query("COMMIT");
      return updated;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  // ── Registrar cobranza (CC + cash_movements) ───────────────
  // tipo_mov: "haber" (default) = cliente paga → saldo baja
  //           "debe"            = cargo manual  → saldo sube, sin cash
  async registrarCobranza(customerId, { monto, concepto, metodo_pago, divisa_cobro, cotizacion_manual, negocio_id, warehouse_id, user_id, fecha, tipo_mov = "haber" }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const cotizacion = cotizacion_manual != null ? cotizacion_manual : await getCotizacion(client, negocio_id);

      const custRes = await client.query(
        `SELECT name, negocio_id FROM customers WHERE id = $1`, [customerId]
      );
      const customerName = custRes.rows[0]?.name || "";
      const negocio_id_resolved = negocio_id ?? custRes.rows[0]?.negocio_id;

      const cuenta  = await this.getOrCreate(customerId, client);
      if (!cuenta) throw new Error("Este cliente no tiene cuenta corriente");
      const divisa  = cuenta.divisa ?? "ARS";
      const divisaCobro = divisa_cobro ?? divisa;

      if (divisaCobro !== divisa && cotizacion_manual == null) {
        throw new Error(`Conversión ${divisaCobro}→${divisa} requiere cotizacion_manual explícita`);
      }

      const montoEnCuenta = convertir(monto, divisaCobro, divisa, cotizacion);

      // Debe = cargo al cliente (debe más) → saldo sube
      // Haber = cobro al cliente (se le resta) → saldo baja
      const esDebe = tipo_mov !== "haber";
      const tipoCC = esDebe ? "debito" : "pago";
      const saldoDelta = esDebe ? montoEnCuenta : -montoEnCuenta;

      const movRes = await client.query(
        `INSERT INTO cc_movimientos
           (cuenta_corriente_id, tipo, concepto, monto, metodo_pago,
            divisa_cuenta, divisa_cobro, monto_original, cotizacion_usada, warehouse_id, user_id, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,
           CASE WHEN $12::date IS NULL OR $12::date = (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date
                THEN NOW() ELSE ($12::date)::timestamp + interval '3 hours' END)
         RETURNING id, (created_at AT TIME ZONE 'America/Argentina/Buenos_Aires') AS created_at`,
        [
          cuenta.id,
          tipoCC,
          concepto || (esDebe ? "Cobranza" : "Cargo manual"),
          montoEnCuenta,
          metodo_pago || null,
          divisa,
          divisaCobro,
          monto,
          divisaCobro !== divisa ? cotizacion : null,
          warehouse_id || null,
          user_id || null,
          fecha || null,
        ]
      );
      const movId = movRes.rows[0].id;
      const movFecha = movRes.rows[0].created_at;

      await client.query(
        `UPDATE cuentas_corrientes
         SET saldo = saldo + $1, updated_at = NOW()
         WHERE id = $2`,
        [saldoDelta, cuenta.id]
      );

      if (!esDebe) {
        const montoARS = convertir(monto, divisaCobro, "ARS", cotizacion);
        await client.query(
          `INSERT INTO cash_movements (type, source, amount, reference_id, negocio_id, warehouse_id, user_id)
           VALUES ('ingreso', $1, $2, $3, $4, $5, $6)`,
          [metodo_pago, montoARS, cuenta.id, negocio_id_resolved, warehouse_id || null, user_id || null]
        );

        // Caja del usuario: entra la plata cobrada, en la divisa en la que se cobró.
        await registrarMovimiento(client, {
          userId: user_id, negocioId: negocio_id_resolved, tipo: "ingreso", categoria: "cobranza",
          metodo: metodo_pago, divisa: divisaCobro, monto, fecha: movFecha,
          origenTipo: "cc_movimiento", origenId: movId,
        });
      } else if (metodo_pago) {
        // "Debe" con medio de pago = le pagamos nosotros al cliente: sale de la caja.
        await registrarMovimiento(client, {
          userId: user_id, negocioId: negocio_id_resolved, tipo: "egreso", categoria: "pago_cliente",
          metodo: metodo_pago, divisa: divisaCobro, monto, fecha: movFecha,
          origenTipo: "cc_movimiento", origenId: movId,
        });
      }

      await client.query("COMMIT");

      const updated = await pool.query(
        `SELECT * FROM cuentas_corrientes WHERE id = $1`, [cuenta.id]
      );
      return updated.rows[0];
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  // ── Obtener cobranzas por rango de fecha ───────────────────
  async getCobranzas(from, to, negocioId, warehouseId, userId) {
    const params = [];
    let where = `WHERE m.tipo = 'pago' AND m.metodo_pago IS NOT NULL AND (o.tipo IS NULL OR o.tipo != 'Devolucion')`;

    if (negocioId) {
      params.push(negocioId);
      where += ` AND c.negocio_id = $${params.length}`;
    }
    if (userId) {
      params.push(userId);
      where += ` AND m.user_id = $${params.length}`;
    } else if (warehouseId) {
      params.push(warehouseId);
      where += ` AND m.warehouse_id = $${params.length}`;
    }
    if (from) {
      params.push(from);
      where += ` AND m.created_at::date >= $${params.length}`;
    }
    if (to) {
      params.push(to);
      where += ` AND m.created_at::date <= $${params.length}`;
    }

    const res = await pool.query(`
      SELECT
        m.id,
        m.created_at,
        m.monto,
        m.concepto,
        m.metodo_pago,
        m.order_id,
        m.divisa_cuenta,
        m.divisa_cobro,
        m.monto_original,
        m.cotizacion_usada,
        c.name  AS customer_name,
        c.id    AS customer_id,
        o.tipo  AS order_tipo
      FROM cc_movimientos m
      JOIN cuentas_corrientes cc ON cc.id = m.cuenta_corriente_id
      JOIN customers c ON c.id = cc.customer_id
      LEFT JOIN orders o ON o.id = m.order_id
      ${where}
      ORDER BY m.created_at DESC
    `, params);

    return res.rows;
  }
}
