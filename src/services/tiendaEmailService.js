import nodemailer from "nodemailer";

// Mails de los pedidos de las tiendas de la plataforma. Salen recién cuando el vendedor acepta el pedido, y son tres:
//   · a Oncepuntos (aviso interno: llegó un pedido nuevo de una tienda)
//   · al cliente que hizo el pedido (con el nombre y el color de la tienda donde compró)
//   · al vendedor (dueño de la tienda)
// Usa el mismo SMTP que emailService.js (SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM).
// La casilla de Oncepuntos es PLATAFORMA_PEDIDOS_EMAIL; si no está definida se usa SMTP_FROM y, en su defecto, SMTP_USER.

const smtpListo = () => !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);

function getTransporter() {
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: parseInt(process.env.SMTP_PORT || "587"),
    secure: process.env.SMTP_SECURE === "true",
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
}

const direccionRemitente = () => process.env.SMTP_FROM || process.env.SMTP_USER || "noreply@oncepuntos.com";
export const emailDeOncepuntos = () => (process.env.PLATAFORMA_PEDIDOS_EMAIL || "").trim() || direccionRemitente();

// Todo lo que viene de personas (nombre del cliente, observaciones, nombre de la tienda, productos) se escapa antes de entrar al HTML
const esc = (v) => String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const money = (n) => `$${Number(n || 0).toLocaleString("es-AR")}`;
// El nombre que se ve como remitente no puede romper el encabezado del mail
const nombreRemitente = (s) => String(s || "").replace(/["<>\r\n]/g, "").trim().slice(0, 60) || "Oncepuntos";
const colorSeguro = (c) => (/^#[0-9a-f]{6}$/i.test(String(c || "")) ? c : "#1d4ed8");

function itemsTable(items, color) {
  if (!items?.length) return "";
  const td = "padding:9px 14px;border-bottom:1px solid #e5e7eb;font-size:14px;color:#374151;";
  const rows = items.map((i) => `
    <tr>
      <td style="${td}">${esc(i.name)}</td>
      <td style="${td}text-align:center;">${esc(i.qty)}</td>
      <td style="${td}text-align:right;">${money(i.price)}</td>
      <td style="${td}text-align:right;">${money(Number(i.qty) * Number(i.price))}</td>
    </tr>`).join("");
  const th = "padding:10px 14px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#6b7280;";
  return `
    <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin:16px 0;">
      <tr style="background:#f9fafb;">
        <th style="${th}text-align:left;">Producto</th>
        <th style="${th}text-align:center;">Cant.</th>
        <th style="${th}text-align:right;">Precio</th>
        <th style="${th}text-align:right;">Subtotal</th>
      </tr>
      ${rows}
    </table>`;
}

const totalBox = (total, color) => `
  <div style="text-align:right;margin:4px 0 22px;">
    <span style="font-size:13px;color:#6b7280;margin-right:14px;">Total del pedido</span>
    <span style="font-size:20px;font-weight:800;color:${color};">${money(total)}</span>
  </div>`;

const observacionesBox = (txt) => (txt ? `
  <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:12px 16px;margin-bottom:22px;">
    <p style="margin:0;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#92400e;">Observaciones</p>
    <p style="margin:4px 0 0;font-size:14px;color:#374151;">${esc(txt)}</p>
  </div>` : "");

function clienteBox(p) {
  const filas = [
    ["Cliente", p.customerName], ["Teléfono / WhatsApp", p.customerPhone], ["Email", p.customerEmail], ["Localidad", p.city],
  ].filter(([, v]) => v);
  if (!filas.length) return "";
  return `
    <div style="background:#f8fafc;border:1px solid #e5e7eb;border-radius:10px;padding:14px 18px;margin:0 0 6px;">
      ${filas.map(([k, v]) => `<p style="margin:3px 0;font-size:14px;color:#374151;"><span style="color:#6b7280;">${k}:</span> <strong>${esc(v)}</strong></p>`).join("")}
    </div>`;
}

function shell({ marca, color, body, pie }) {
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${esc(marca)}</title></head>
<body style="margin:0;padding:0;background:#f0f4fa;font-family:'Helvetica Neue',Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="padding:40px 20px;">
  <tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fff;border-radius:18px;overflow:hidden;box-shadow:0 4px 24px rgba(13,27,46,.10);">
      <tr><td style="background:${color};padding:28px 40px;text-align:center;">
        <h1 style="margin:0;color:#fff;font-size:22px;font-weight:800;letter-spacing:-.5px;">${esc(marca)}</h1>
      </td></tr>
      <tr><td style="padding:34px 40px;">${body}</td></tr>
      <tr><td style="background:#f8fafc;border-top:1px solid #e5e7eb;padding:16px 40px;text-align:center;">
        <p style="margin:0;font-size:12px;color:#9ca3af;">${esc(pie)}</p>
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
}

// Arma los tres mails (sin enviarlos). Un destinatario sin dirección se omite.
//   tienda: { name, slug, url, accent }   owner: { name, email }
//   pedido: { numero, customerName, customerPhone, customerEmail, city, observaciones, items: [{ name, qty, price }], total }
export function mailsDePedidoAceptado({ tienda, owner, pedido }) {
  const color = colorSeguro(tienda.accent);
  const num = pedido.numero != null ? `#${pedido.numero}` : "";
  const numTxt = num ? ` ${num}` : "";
  const resumen = `${itemsTable(pedido.items, color)}${totalBox(pedido.total, color)}${observacionesBox(pedido.observaciones)}`;
  const avisoTienda = esc(`${tienda.name}${tienda.url ? ` (${tienda.url.replace(/^https?:\/\//, "")})` : ""}`);
  const de = { name: nombreRemitente("Oncepuntos"), address: direccionRemitente() };
  const mails = [];

  // Oncepuntos
  const aOncepuntos = emailDeOncepuntos();
  if (aOncepuntos) {
    mails.push({
      kind: "oncepuntos",
      from: de,
      to: aOncepuntos,
      subject: `🛒 Nuevo pedido${numTxt} de la tienda ${nombreRemitente(tienda.name)}`,
      html: shell({
        marca: "Oncepuntos",
        color: "#1d4ed8",
        pie: "Aviso automático de la plataforma de tiendas.",
        body: `
          <p style="margin:0 0 6px;font-size:18px;font-weight:800;color:#1d4ed8;">Nuevo pedido${esc(numTxt)} de una tienda</p>
          <p style="margin:0 0 20px;font-size:14px;color:#374151;">El vendedor <strong>${esc(owner.name)}</strong> (${esc(owner.email)}) aceptó un pedido de <strong>${avisoTienda}</strong>. Ya está en Pedidos Web, identificado con la tienda.</p>
          ${clienteBox(pedido)}
          ${resumen}`,
      }),
    });
  }

  // Cliente
  if (pedido.customerEmail) {
    mails.push({
      kind: "cliente",
      from: { name: nombreRemitente(tienda.name), address: direccionRemitente() },
      to: pedido.customerEmail,
      subject: `✅ ${nombreRemitente(tienda.name)} confirmó tu pedido${numTxt}`,
      html: shell({
        marca: tienda.name,
        color,
        pie: "Este correo fue enviado automáticamente — por favor no respondas.",
        body: `
          <div style="border:1.5px solid ${color};border-radius:12px;padding:20px 24px;margin-bottom:26px;text-align:center;">
            <p style="margin:0;font-size:20px;font-weight:800;color:${color};">¡Pedido confirmado!</p>
            ${num ? `<p style="margin:8px 0 0;font-size:13px;color:#6b7280;">Número de pedido <strong style="color:#374151;">${esc(num)}</strong></p>` : ""}
          </div>
          <p style="font-size:15px;color:#374151;margin:0 0 6px;">Hola <strong>${esc(pedido.customerName || "cliente")}</strong>,</p>
          <p style="font-size:15px;color:#374151;margin:0 0 6px;"><strong>${esc(tienda.name)}</strong> confirmó tu pedido y ya lo está preparando. Te vamos a contactar para coordinar la entrega.</p>
          ${resumen}
          <p style="font-size:13px;color:#9ca3af;margin:8px 0 0;text-align:center;">¡Gracias por tu compra en ${esc(tienda.name)}!</p>`,
      }),
    });
  }

  // Vendedor
  if (owner.email) {
    mails.push({
      kind: "vendedor",
      from: de,
      to: owner.email,
      subject: `✅ Aceptaste el pedido${numTxt} de ${nombreRemitente(pedido.customerName || "tu tienda")}`,
      html: shell({
        marca: tienda.name,
        color,
        pie: "Aviso automático de la plataforma de tiendas — por favor no respondas.",
        body: `
          <p style="margin:0 0 6px;font-size:18px;font-weight:800;color:${color};">Aceptaste el pedido${esc(numTxt)}</p>
          <p style="margin:0 0 20px;font-size:14px;color:#374151;">Hola <strong>${esc(owner.name)}</strong>, el pedido ya llegó a Oncepuntos y se está preparando. Estos son los datos de tu cliente para que puedas seguirlo:</p>
          ${clienteBox(pedido)}
          ${resumen}`,
      }),
    });
  }
  return mails;
}

// Envía los tres mails. Nunca lanza: un mail que no sale no puede deshacer un pedido ya aceptado. Devuelve cuáles salieron.
export async function notificarPedidoAceptado(datos) {
  if (!smtpListo()) return [];
  const enviados = [];
  let transporter;
  try { transporter = getTransporter(); } catch (err) { console.error("tiendaEmailService:", err.message); return enviados; }
  for (const { kind, ...mail } of mailsDePedidoAceptado(datos)) {
    try {
      await transporter.sendMail(mail);
      enviados.push(kind);
    } catch (err) {
      console.error(`tiendaEmailService ${kind}:`, err.message);
    }
  }
  return enviados;
}
