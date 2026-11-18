
// Todo movimiento de caja se deriva de otra operación (comprobante, cobranza,
// pago a proveedor, imputación). Acá vive la lógica común: elegir la caja del
// usuario, traducir el medio de pago y crear / sincronizar / borrar el movimiento
// según cambie la operación de origen.

export class SinCajaError extends Error {
  constructor() {
    super("No podés registrar esta operación porque no tenés una caja asignada. Pedile a un superadministrador que te asigne una.");
    this.status = 403;
    this.code = "SIN_CAJA";
  }
}

// Mismos nombres de columna que la grilla del listado de caja.
export function medioDe(metodo) {
  const m = (metodo || "").toLowerCase();
  if (m.includes("banco") || m.includes("deposito") || m.includes("depósito")) return "Por Banco";
  if (m.includes("tarjeta"))                                                    return "Tarjeta";
  if (m.includes("cta") || m.includes("corriente"))                             return "Cta Cte";
  if (m.includes("mercado") || m.includes("mercpago"))                          return "Mercado Pago";
  if (m.includes("cheque"))                                                     return "Cheques";
  return "Efectivo";
}

const TIPO_COMPROBANTE = {
  "Presupuesto":       { categoria: "venta",           tipo: "ingreso" },
  "Presupuesto Web":   { categoria: "venta",           tipo: "ingreso" },
  "Devolucion":        { categoria: "devolucion",      tipo: "egreso"  },
  "Reposicion":        { categoria: "reposicion",      tipo: "egreso"  },
  "Devol a proveedor": { categoria: "devol_proveedor", tipo: "ingreso" },
};

export const generaMovimientoDeCaja = (tipoComprobante) => !!TIPO_COMPROBANTE[tipoComprobante];

// Caja asignada al usuario; si no tiene, la operación no se puede registrar.
export async function cajaDelUsuario(db, userId) {
  if (!userId) throw new SinCajaError();
  const { rows } = await db.query(
    `SELECT u.caja_id FROM users u JOIN cajas c ON c.id = u.caja_id WHERE u.id = $1 AND c.active = true`,
    [userId]
  );
  if (!rows[0]?.caja_id) throw new SinCajaError();
  return rows[0].caja_id;
}

export async function registrarMovimiento(db, { userId, cajaId, negocioId, tipo, categoria, metodo, divisa, monto, fecha, origenTipo, origenId, descripcion }) {
  const caja = cajaId || await cajaDelUsuario(db, userId);
  await db.query(
    `INSERT INTO caja_movimientos
       (negocio_id, caja_id, tipo, categoria, medio, divisa, monto, fecha, origen_tipo, origen_id, user_id, descripcion)
     VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8::timestamptz, now()),$9,$10,$11,$12)`,
    [negocioId, caja, tipo, categoria, medioDe(metodo), divisa === "USD" ? "USD" : "ARS",
     Number(monto), fecha || null, origenTipo, origenId, userId || null, descripcion || null]
  );
}

export async function borrarPorOrigen(db, origenTipo, origenId) {
  await db.query(`DELETE FROM caja_movimientos WHERE origen_tipo = $1 AND origen_id = $2`, [origenTipo, origenId]);
}

// Sincroniza el movimiento de un comprobante con su estado actual en la base
// (total, divisa, medio de pago, eliminado). Con crear=true lo crea si no existe;
// si no, solo corrige el que ya exista (los comprobantes anteriores a la caja no tienen).
export async function sincronizarComprobante(db, orderId, { userId = null, crear = false } = {}) {
  const { rows } = await db.query(
    `SELECT o.id, o.tipo, o.total, o.divisa, o.negocio_id, o.deleted_at,
            (o.created_at AT TIME ZONE 'America/Argentina/Buenos_Aires') AS creado,
            (SELECT method FROM payments WHERE order_id = o.id LIMIT 1) AS metodo
     FROM orders o WHERE o.id = $1`,
    [orderId]
  );
  const o = rows[0];
  if (!o) return;
  const def = TIPO_COMPROBANTE[o.tipo];
  const monto = Number(o.total);
  const existentes = await db.query(
    `SELECT id FROM caja_movimientos WHERE origen_tipo = 'comprobante' AND origen_id = $1`, [orderId]
  );

  if (!def || o.deleted_at || !(monto > 0)) {
    if (existentes.rows.length) await borrarPorOrigen(db, "comprobante", orderId);
    return;
  }

  if (existentes.rows.length) {
    await db.query(
      `UPDATE caja_movimientos
       SET monto = $2, medio = $3, divisa = $4, tipo = $5, categoria = $6, updated_at = now()
       WHERE origen_tipo = 'comprobante' AND origen_id = $1`,
      [orderId, monto, medioDe(o.metodo), o.divisa === "USD" ? "USD" : "ARS", def.tipo, def.categoria]
    );
  } else if (crear) {
    await registrarMovimiento(db, {
      userId, negocioId: o.negocio_id, tipo: def.tipo, categoria: def.categoria,
      metodo: o.metodo, divisa: o.divisa, monto, fecha: o.creado,
      origenTipo: "comprobante", origenId: orderId,
    });
  }
}

// Una cobranza / pago editado: reescala el monto en la misma proporción que el
// movimiento de cuenta corriente (el monto de caja está en la divisa del cobro).
export async function sincronizarPagoCC(db, origenTipo, movId, { ratio, metodo, fecha } = {}) {
  const sets = []; const params = [origenTipo, movId];
  if (ratio && ratio !== 1) { params.push(ratio); sets.push(`monto = round(monto * $${params.length}, 2)`); }
  if (metodo !== undefined) { params.push(medioDe(metodo)); sets.push(`medio = $${params.length}`); }
  if (fecha) { params.push(fecha); sets.push(`fecha = $${params.length}::timestamptz`); }
  if (!sets.length) return;
  await db.query(
    `UPDATE caja_movimientos SET ${sets.join(", ")}, updated_at = now() WHERE origen_tipo = $1 AND origen_id = $2`,
    params
  );
}

