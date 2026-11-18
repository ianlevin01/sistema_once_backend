import pool from "../database/db.js";
import { registrarMovimiento } from "./cajaMovimientoRepository.js";

// ─────────────────────────────────────────────────────────────
// Helper: obtiene cotización del dólar desde price_config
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

export default class ProveedorRepository {
  async search(query, negocioId) {
    const res = await pool.query(
      `SELECT id, name, document, phone, email, domicilio, localidad,
              condicion_iva, codigo, contacto, divisa
       FROM proveedores
       WHERE (name ILIKE $1 OR document ILIKE $1 OR codigo ILIKE $1)
         AND negocio_id = $2
       ORDER BY name
       LIMIT 20`,
      [`%${query}%`, negocioId]
    );
    return res.rows;
  }

  async getAll(negocioId) {
    const res = await pool.query(
      `SELECT * FROM proveedores WHERE negocio_id = $1 ORDER BY name`,
      [negocioId]
    );
    return res.rows;
  }

  async getCCSummary(negocioId) {
    const res = await pool.query(`
      SELECT
        p.id,
        p.name,
        p.document,
        p.divisa,
        COALESCE(cc.saldo, 0)                AS saldo,
        COALESCE(cc.divisa, p.divisa, 'ARS') AS cc_divisa
      FROM proveedores p
      LEFT JOIN cuentas_corrientes_prov cc ON cc.proveedor_id = p.id
      WHERE p.negocio_id = $1
        AND COALESCE(cc.saldo, 0) <> 0
      ORDER BY p.name ASC
    `, [negocioId]);
    return res.rows;
  }

  async getById(id) {
    const res = await pool.query(`SELECT * FROM proveedores WHERE id = $1`, [id]);
    return res.rows[0] || null;
  }

  async create(data) {
    const res = await pool.query(
      `INSERT INTO proveedores
        (name, type, document, phone, email, domicilio, localidad,
         provincia, codigo_postal, contacto, descuento, dias_plazo,
         transporte, condicion_iva, vendedor, cuenta_pesos, cuenta_dolares,
         codigo, divisa, negocio_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       RETURNING *`,
      [
        data.name,            data.type          || null,
        data.document         || null,            data.phone         || null,
        data.email            || null,            data.domicilio     || null,
        data.localidad        || null,            data.provincia     || null,
        data.codigo_postal    || null,            data.contacto      || null,
        data.descuento        || null,            data.dias_plazo    || null,
        data.transporte       || null,            data.condicion_iva || null,
        data.vendedor         || null,            data.cuenta_pesos  || null,
        data.cuenta_dolares   || null,            data.codigo        || null,
        data.divisa           || "ARS",           data.negocio_id,
      ]
    );
    return res.rows[0];
  }

  async update(id, data) {
    const fields = [];
    const values = [];
    let i = 1;
    const allowed = [
      "name", "type", "document", "phone", "email", "domicilio", "localidad",
      "provincia", "codigo_postal", "contacto", "descuento", "dias_plazo",
      "transporte", "condicion_iva", "vendedor", "cuenta_pesos", "cuenta_dolares",
      "codigo", "divisa",
    ];
    for (const key of allowed) {
      if (data[key] !== undefined) {
        fields.push(`${key} = $${i++}`);
        values.push(data[key]);
      }
    }
    if (!fields.length) return this.getById(id);
    values.push(id);
    const res = await pool.query(
      `UPDATE proveedores SET ${fields.join(", ")} WHERE id = $${i} RETURNING *`,
      values
    );
    return res.rows[0];
  }

  async delete(id) {
    await pool.query(`DELETE FROM proveedores WHERE id = $1`, [id]);
  }

  // ── Cuenta corriente ─────────────────────────────────────────
  async getCuentaCorriente(proveedorId) {
    const res = await pool.query(
      `SELECT * FROM cuentas_corrientes_prov WHERE proveedor_id = $1`,
      [proveedorId]
    );
    return res.rows[0] || null;
  }

  async getOrCreateCC(proveedorId, client) {
    const db = client || pool;
    const existing = await db.query(
      `SELECT * FROM cuentas_corrientes_prov WHERE proveedor_id = $1`,
      [proveedorId]
    );
    if (existing.rows[0]) return existing.rows[0];

    const provRes = await db.query(
      `SELECT divisa FROM proveedores WHERE id = $1`, [proveedorId]
    );
    const divisa = provRes.rows[0]?.divisa ?? "ARS";

    const created = await db.query(
      `INSERT INTO cuentas_corrientes_prov (proveedor_id, divisa)
       VALUES ($1, $2) RETURNING *`,
      [proveedorId, divisa]
    );
    return created.rows[0];
  }

  async getMovimientos(proveedorId) {
    const cc = await this.getCuentaCorriente(proveedorId);
    if (!cc) return [];
    const res = await pool.query(
      `SELECT m.*, o.tipo AS order_tipo
       FROM cc_movimientos_prov m
       LEFT JOIN orders o ON o.id = m.order_id
       WHERE m.cuenta_corriente_id = $1
       ORDER BY m.created_at DESC`,
      [cc.id]
    );
    return res.rows;
  }

  // ── Acreditar saldo al proveedor por reposición ───────────────
  async acreditarReposicion(proveedorId, { monto, orderId, negocio_id }, client) {
    const db = client || pool;

    const cotizacion = await getCotizacion(db, negocio_id);
    const cc         = await this.getOrCreateCC(proveedorId, db);
    const divisa     = cc.divisa ?? "ARS";

    const montoEnCuenta = convertir(monto, "ARS", divisa, cotizacion);

    await db.query(
      `UPDATE cuentas_corrientes_prov
       SET saldo = saldo + $1, updated_at = now()
       WHERE id = $2`,
      [montoEnCuenta, cc.id]
    );

    await db.query(
      `INSERT INTO cc_movimientos_prov
         (cuenta_corriente_id, tipo, concepto, monto, order_id, metodo_pago,
          divisa_cuenta, divisa_cobro, monto_original, cotizacion_usada)
       VALUES ($1, 'pago', $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        cc.id,
        `Reposición — ${orderId.slice(0, 8)}`,
        montoEnCuenta,
        orderId,
        "Cta Cte",
        divisa,
        "ARS",
        monto,
        divisa === "USD" ? cotizacion : null,
      ]
    );

    return cc;
  }

  // ── Registrar pago al proveedor (le pagamos lo que le debemos) ─
  async registrarPago(proveedorId, { monto, concepto, metodo_pago, divisa_cobro, cotizacion_manual, negocio_id, warehouse_id, user_id }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const cotizacion  = cotizacion_manual != null ? cotizacion_manual : await getCotizacion(client, negocio_id);
      const cc          = await this.getOrCreateCC(proveedorId, client);
      const divisa      = cc.divisa ?? "ARS";
      const divisaCobro = divisa_cobro ?? divisa;

      if (divisaCobro !== divisa && cotizacion_manual == null) {
        throw new Error(`Conversión ${divisaCobro}→${divisa} requiere cotizacion_manual explícita`);
      }

      const montoEnCuenta = convertir(monto, divisaCobro, divisa, cotizacion);

      if (cc.saldo < montoEnCuenta) {
        throw new Error("El monto supera el saldo a favor del proveedor");
      }

      await client.query(
        `UPDATE cuentas_corrientes_prov
         SET saldo = saldo - $1, updated_at = now()
         WHERE id = $2`,
        [montoEnCuenta, cc.id]
      );

      const movRes = await client.query(
        `INSERT INTO cc_movimientos_prov
           (cuenta_corriente_id, tipo, concepto, monto, metodo_pago,
            divisa_cuenta, divisa_cobro, monto_original, cotizacion_usada)
         VALUES ($1,'debito',$2,$3,$4,$5,$6,$7,$8)
         RETURNING id, (created_at AT TIME ZONE 'America/Argentina/Buenos_Aires') AS created_at`,
        [
          cc.id,
          concepto || "Pago a proveedor",
          montoEnCuenta,
          metodo_pago || null,
          divisa,
          divisaCobro,
          monto,
          divisaCobro !== divisa ? cotizacion : null,
        ]
      );

      // Registrar en cash_movements (siempre en ARS)
      const montoARS = convertir(monto, divisaCobro, "ARS", cotizacion);
      await client.query(
        `INSERT INTO cash_movements (type, source, amount, reference_id, negocio_id, warehouse_id)
         VALUES ('egreso', $1, $2, $3, $4, $5)`,
        [metodo_pago || "Efectivo", montoARS, cc.id, negocio_id, warehouse_id || null]
      );

      // Caja del usuario: sale la plata pagada, en la divisa en la que se pagó.
      await registrarMovimiento(client, {
        userId: user_id, negocioId: negocio_id, tipo: "egreso", categoria: "pago_proveedor",
        metodo: metodo_pago, divisa: divisaCobro, monto, fecha: movRes.rows[0].created_at,
        origenTipo: "cc_movimiento_prov", origenId: movRes.rows[0].id,
      });

      await client.query("COMMIT");
      return { ok: true };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  // ── Registrar movimiento manual proveedor ─────────────────────
  // tipo_mov: "debe" (default) = reduce deuda del negocio → saldo baja
  //           "haber"          = aumenta deuda del negocio → saldo sube
  async registrarCobranza(proveedorId, { monto, concepto, metodo_pago, divisa_cobro, cotizacion_manual, negocio_id, fecha, tipo_mov = "debe", user_id }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const cotizacion  = cotizacion_manual != null ? cotizacion_manual : await getCotizacion(client, negocio_id);
      const cc          = await this.getOrCreateCC(proveedorId, client);
      const divisa      = cc.divisa ?? "ARS";
      const divisaCobro = divisa_cobro ?? divisa;

      if (divisaCobro !== divisa && cotizacion_manual == null) {
        throw new Error(`Conversión ${divisaCobro}→${divisa} requiere cotizacion_manual explícita`);
      }

      const montoEnCuenta = convertir(monto, divisaCobro, divisa, cotizacion);
      const esDebe = tipo_mov !== "haber";
      const saldoDelta = esDebe ? -montoEnCuenta : montoEnCuenta;

      await client.query(
        `UPDATE cuentas_corrientes_prov
         SET saldo = saldo + $1, updated_at = now()
         WHERE id = $2`,
        [saldoDelta, cc.id]
      );

      const movRes = await client.query(
        `INSERT INTO cc_movimientos_prov
           (cuenta_corriente_id, tipo, concepto, monto, metodo_pago,
            divisa_cuenta, divisa_cobro, monto_original, cotizacion_usada, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,
           CASE WHEN $10::date IS NULL OR $10::date = (NOW() AT TIME ZONE 'America/Argentina/Buenos_Aires')::date
                THEN NOW() ELSE ($10::date)::timestamp + interval '3 hours' END)
         RETURNING id, (created_at AT TIME ZONE 'America/Argentina/Buenos_Aires') AS created_at`,
        [
          cc.id,
          esDebe ? "debito" : "pago",
          concepto || (esDebe ? "Pago / crédito proveedor" : "Cargo / deuda adicional"),
          montoEnCuenta,
          metodo_pago || null,
          divisa,
          divisaCobro,
          monto,
          divisaCobro !== divisa ? cotizacion : null,
          fecha || null,
        ]
      );

      // Un "debe" es un pago al proveedor: sale de la caja del usuario.
      // Un "haber" con medio de pago es plata que nos devuelve/paga el proveedor: entra a la caja.
      if (esDebe || metodo_pago) {
        await registrarMovimiento(client, {
          userId: user_id, negocioId: negocio_id,
          tipo: esDebe ? "egreso" : "ingreso", categoria: esDebe ? "pago_proveedor" : "cobro_proveedor",
          metodo: metodo_pago, divisa: divisaCobro, monto, fecha: movRes.rows[0].created_at,
          origenTipo: "cc_movimiento_prov", origenId: movRes.rows[0].id,
        });
      }

      await client.query("COMMIT");
      return { ok: true };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  // ── Insertar movimiento solo visualización (no afecta saldo) ───
  // Para reposiciones que no son Cta Cte (como en clientes)
  async insertSoloVisualizacion({ cuentaId, tipo, concepto, monto, orderId, metodo_pago, divisa_cuenta, divisa_cobro, monto_original, cotizacion_usada }, client) {
    const db = client || pool;
    await db.query(
      `INSERT INTO cc_movimientos_prov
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
}
