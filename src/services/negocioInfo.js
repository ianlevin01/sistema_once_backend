import pool from "../database/db.js";

// Datos del negocio que llevan los mails de pedidos (nombre, razón social, CUIT, domicilio y logo; tabla `negocios`).
// Nunca lanza: se usa justo después de guardar un pedido y un mail sin estos datos (sale como el de siempre, de Oncepuntos)
// es preferible a que falle el pedido.
export async function getNegocioMail(negocioId) {
  if (!negocioId) return null;
  try {
    const { rows } = await pool.query(
      `SELECT name, razon_social, cuit, domicilio, logo_key FROM negocios WHERE id = $1`,
      [negocioId]
    );
    return rows[0] || null;
  } catch (err) {
    console.error("negocioInfo:", err.message);
    return null;
  }
}
