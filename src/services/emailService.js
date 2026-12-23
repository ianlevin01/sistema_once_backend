import nodemailer from 'nodemailer';

function getTransporter() {
  return nodemailer.createTransport({
    host:   process.env.SMTP_HOST,
    port:   parseInt(process.env.SMTP_PORT || '587'),
    secure: process.env.SMTP_SECURE === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
}

// Los mails de pedidos llevan los datos del negocio al que se le hizo el pedido (tabla `negocios`: ver negocioInfo.js).
// Sin esos datos (o para Oncepuntos, que no tiene más que el nombre) quedan como siempre.
const NOMBRE_POR_DEFECTO = 'Oncepuntos';
const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const nombreNegocio = (negocio) => String(negocio?.name || '').trim() || NOMBRE_POR_DEFECTO;

function getFrom(negocio) {
  // El nombre del remitente no puede romper el encabezado del mail
  const nombre = nombreNegocio(negocio).replace(/["<>\r\n]/g, '').trim() || NOMBRE_POR_DEFECTO;
  return `"${nombre}" <${process.env.SMTP_FROM || process.env.SMTP_USER || 'noreply@oncepuntos.com'}>`;
}

function itemsTable(items) {
  if (!items?.length) return '';
  const rows = items.map(i => `
    <tr>
      <td style="padding:9px 14px;border-bottom:1px solid #e5e7eb;font-size:14px;color:#374151;">${i.name}</td>
      <td style="padding:9px 14px;border-bottom:1px solid #e5e7eb;font-size:14px;color:#374151;text-align:center;">${i.quantity}</td>
      <td style="padding:9px 14px;border-bottom:1px solid #e5e7eb;font-size:14px;color:#374151;text-align:right;">$${Number(i.unit_price ?? 0).toLocaleString('es-AR')}</td>
    </tr>`).join('');
  return `
    <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin:20px 0;">
      <tr style="background:#f9fafb;">
        <th style="padding:10px 14px;text-align:left;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#6b7280;">Producto</th>
        <th style="padding:10px 14px;text-align:center;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#6b7280;">Cant.</th>
        <th style="padding:10px 14px;text-align:right;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#6b7280;">Precio</th>
      </tr>
      ${rows}
    </table>`;
}

function shell(bodyHtml, negocio) {
  const nombre = esc(nombreNegocio(negocio));
  const logo = negocio?.logo_key && process.env.CLOUDFRONT_DOMAIN
    ? `<img src="https://${process.env.CLOUDFRONT_DOMAIN}/${encodeURI(negocio.logo_key)}" alt="" height="44" style="display:block;margin:0 auto 10px;max-height:44px;">`
    : '';
  // Razón social (si es distinta del nombre), CUIT y domicilio del negocio, los que tenga cargados
  const razon = negocio?.razon_social && String(negocio.razon_social).trim().toLowerCase() !== nombreNegocio(negocio).toLowerCase() ? negocio.razon_social : null;
  const datos = [razon, negocio?.cuit ? `CUIT ${negocio.cuit}` : null, negocio?.domicilio].filter(Boolean).map(esc).join(' · ');
  return `<!DOCTYPE html><html lang="es"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1.0">
<title>${nombre}</title></head>
<body style="margin:0;padding:0;background:#f0f4fa;font-family:'Helvetica Neue',Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="padding:40px 20px;">
  <tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fff;border-radius:18px;overflow:hidden;box-shadow:0 4px 24px rgba(13,27,46,.10);">
      <tr><td style="background:linear-gradient(135deg,#1d4ed8 0%,#0ea5e9 100%);padding:30px 40px;text-align:center;">
        ${logo}<h1 style="margin:0;color:#fff;font-size:22px;font-weight:800;letter-spacing:-.5px;">${nombre}</h1>
      </td></tr>
      <tr><td style="padding:36px 40px;">${bodyHtml}</td></tr>
      <tr><td style="background:#f8fafc;border-top:1px solid #e5e7eb;padding:18px 40px;text-align:center;">
        <p style="margin:0;font-size:12px;color:#9ca3af;">Este correo fue enviado automáticamente — por favor no respondas.</p>${datos ? `
        <p style="margin:6px 0 0;font-size:12px;color:#9ca3af;">${datos}</p>` : ''}
      </td></tr>
    </table>
  </td></tr>
</table>
</body></html>`;
}

export async function sendOrderReceivedEmail({ to, customerName, orderId, orderNumber, items, total, observaciones, negocio }) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return;
  if (!to) return;
  const nombre = esc(nombreNegocio(negocio));
  // Número que se ve en el sistema (sección Pedidos Web). Si no hay (negocios sin
  // numeración secuencial), se cae al código corto de siempre para no romper nada.
  const shortId = orderNumber != null ? orderNumber : String(orderId).slice(-6).toUpperCase();
  const html = shell(`
    <div style="background:linear-gradient(135deg,#f0fdf4 0%,#dcfce7 100%);border:1.5px solid #4ade80;border-radius:12px;padding:22px 24px;margin-bottom:28px;text-align:center;">
      <div style="font-size:40px;margin-bottom:8px;">🎉</div>
      <p style="margin:0;font-size:20px;font-weight:800;color:#15803d;letter-spacing:-.3px;">¡Pedido recibido!</p>
      <p style="margin:8px 0 0;font-size:13px;color:#6b7280;letter-spacing:.04em;">Número de pedido <strong style="color:#374151;">#${shortId}</strong></p>
    </div>

    <p style="font-size:15px;color:#374151;margin:0 0 6px;">Hola <strong>${customerName || 'cliente'}</strong>,</p>
    <p style="font-size:15px;color:#374151;margin:0 0 20px;">Tu pedido fue registrado correctamente. Nuestro equipo lo revisará y te contactará para coordinar la entrega.</p>

    <p style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.08em;color:#9ca3af;margin:0 0 4px;">Resumen del pedido</p>
    ${itemsTable(items)}

    ${total ? `
    <div style="display:flex;justify-content:flex-end;margin:4px 0 24px;">
      <div style="background:#f8fafc;border:1px solid #e5e7eb;border-radius:8px;padding:12px 20px;text-align:right;">
        <span style="font-size:13px;color:#6b7280;margin-right:16px;">Total del pedido</span>
        <span style="font-size:18px;font-weight:800;color:#1d4ed8;">$${Number(total).toLocaleString('es-AR')}</span>
      </div>
    </div>` : ''}

    ${observaciones ? `
    <div style="background:#fffbeb;border:1px solid #fde68a;border-radius:8px;padding:12px 16px;margin-bottom:24px;">
      <p style="margin:0;font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.06em;color:#92400e;">Observaciones</p>
      <p style="margin:4px 0 0;font-size:14px;color:#374151;">${observaciones}</p>
    </div>` : ''}

    <div style="background:#eff6ff;border-radius:10px;padding:16px 20px;margin-bottom:8px;">
      <p style="margin:0;font-size:14px;color:#1d4ed8;font-weight:600;">¿Qué sigue?</p>
      <p style="margin:6px 0 0;font-size:13px;color:#374151;">Revisaremos tu pedido y te enviaremos otro correo cuando esté listo o tengamos novedades.</p>
    </div>

    <p style="font-size:13px;color:#9ca3af;margin:20px 0 0;text-align:center;">¡Gracias por confiar en <strong style="color:#1d4ed8;">${nombre}</strong>! 🛍️</p>
  `, negocio);
  try {
    await getTransporter().sendMail({
      from: getFrom(negocio),
      to,
      subject: `✅ Tu pedido #${shortId} fue recibido — ${nombreNegocio(negocio)}`,
      html,
    });
  } catch (err) {
    console.error('emailService received:', err.message);
  }
}

export async function sendOrderPreparationEmail({ to, customerName, orderId, orderNumber, items, total, negocio }) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return;
  const nombre = esc(nombreNegocio(negocio));
  const shortId = orderNumber != null ? orderNumber : String(orderId).slice(-6).toUpperCase();
  const html = shell(`
    <div style="background:#f0fdf4;border:1.5px solid #86efac;border-radius:10px;padding:18px 20px;margin-bottom:24px;">
      <p style="margin:0;font-size:17px;font-weight:700;color:#15803d;">🔧 Tu pedido está en preparación</p>
      <p style="margin:4px 0 0;font-size:13px;color:#6b7280;">Pedido #${shortId}</p>
    </div>
    <p style="font-size:15px;color:#374151;margin:0 0 6px;">Hola <strong>${customerName || 'cliente'}</strong>,</p>
    <p style="font-size:15px;color:#374151;margin:0 0 20px;">Tu pedido fue recibido y ya está siendo preparado. Pronto te contactaremos para coordinar la entrega.</p>
    ${itemsTable(items)}
    ${total ? `<p style="text-align:right;font-size:16px;font-weight:700;color:#1d4ed8;margin:0 0 24px;">Total: $${Number(total).toLocaleString('es-AR')}</p>` : ''}
    <p style="font-size:14px;color:#6b7280;margin:0;">¡Gracias por tu compra en ${nombre}!</p>
  `, negocio);
  try {
    await getTransporter().sendMail({
      from: getFrom(negocio),
      to,
      subject: `🔧 Tu pedido #${shortId} está en preparación — ${nombreNegocio(negocio)}`,
      html,
    });
  } catch (err) {
    console.error('emailService preparation:', err.message);
  }
}

export async function sendOrderCompletedEmail({ to, customerName, orderId, orderNumber, items, total, negocio }) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return;
  const nombre = esc(nombreNegocio(negocio));
  const shortId = orderNumber != null ? orderNumber : String(orderId).slice(-6).toUpperCase();
  const html = shell(`
    <div style="background:#eff6ff;border:1.5px solid #93c5fd;border-radius:10px;padding:18px 20px;margin-bottom:24px;">
      <p style="margin:0;font-size:17px;font-weight:700;color:#1d4ed8;">✅ ¡Tu pedido fue completado!</p>
      <p style="margin:4px 0 0;font-size:13px;color:#6b7280;">Pedido #${shortId}</p>
    </div>
    <p style="font-size:15px;color:#374151;margin:0 0 6px;">Hola <strong>${customerName || 'cliente'}</strong>,</p>
    <p style="font-size:15px;color:#374151;margin:0 0 20px;">Tu pedido fue procesado y completado exitosamente. ¡Muchas gracias por elegir ${nombre}!</p>
    ${itemsTable(items)}
    ${total ? `<p style="text-align:right;font-size:16px;font-weight:700;color:#1d4ed8;margin:0 0 24px;">Total: $${Number(total).toLocaleString('es-AR')}</p>` : ''}
    <p style="font-size:14px;color:#6b7280;margin:0;">Esperamos verte de nuevo pronto.</p>
  `, negocio);
  try {
    await getTransporter().sendMail({
      from: getFrom(negocio),
      to,
      subject: `✅ Tu pedido #${shortId} fue completado — ${nombreNegocio(negocio)}`,
      html,
    });
  } catch (err) {
    console.error('emailService completed:', err.message);
  }
}

export async function sendCampaignEmail({ to, subject, html }) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return;
  if (!to?.trim() || !html) return;
  try {
    await getTransporter().sendMail({ from: getFrom(), to, subject, html });
  } catch (err) {
    console.error('emailService campaign:', err.message);
    throw err;
  }
}

export async function sendProductRecommendationEmail({ to, customerName, subject, intro, closing, products }) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return;
  if (!to) return;

  const cloudfrontDomain = process.env.CLOUDFRONT_DOMAIN;

  const productCards = products.map((p) => {
    const imageKey = p.images?.[0]?.key;
    const imageUrl = imageKey && cloudfrontDomain ? `https://${cloudfrontDomain}/${imageKey}` : null;
    const desc = p.description ? p.description.slice(0, 100) + (p.description.length > 100 ? "…" : "") : null;
    return `
      <table width="100%" cellpadding="0" cellspacing="0" style="border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;margin-bottom:12px;background:#fafafa;">
        <tr>
          ${imageUrl ? `<td width="88" style="padding:0;vertical-align:top;"><img src="${imageUrl}" alt="${p.name}" width="88" height="88" style="display:block;object-fit:cover;width:88px;height:88px;" /></td>` : ""}
          <td style="padding:14px 16px;vertical-align:middle;">
            <p style="margin:0;font-size:15px;font-weight:700;color:#111827;">${p.name}</p>
            ${desc ? `<p style="margin:5px 0 0;font-size:13px;color:#6b7280;line-height:1.4;">${desc}</p>` : ""}
          </td>
        </tr>
      </table>`;
  }).join("");

  const html = shell(`
    <p style="font-size:15px;color:#374151;margin:0 0 6px;">Hola <strong>${customerName || "cliente"}</strong>,</p>
    <p style="font-size:15px;color:#374151;margin:0 0 24px;line-height:1.6;">${intro}</p>

    <p style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.08em;color:#9ca3af;margin:0 0 10px;">Novedades para vos</p>
    ${productCards}

    <div style="background:#eff6ff;border-radius:10px;padding:16px 20px;margin:24px 0 20px;">
      <p style="margin:0;font-size:14px;color:#1d4ed8;line-height:1.5;">${closing}</p>
    </div>

    <div style="text-align:center;margin:0 0 24px;">
      <a href="https://oncepuntos.com.ar" style="display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:13px 30px;border-radius:8px;font-weight:700;font-size:14px;letter-spacing:.02em;">Ir a la tienda →</a>
    </div>

    <p style="font-size:11px;color:#d1d5db;margin:0;text-align:center;">
      Recibís este correo porque realizaste un pedido en Oncepuntos.
    </p>
  `);

  try {
    await getTransporter().sendMail({ from: getFrom(), to, subject, html });
  } catch (err) {
    console.error("emailService recommendation:", err.message);
    throw err;
  }
}

export async function sendPasswordResetEmail({ to, customerName, resetLink }) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) return;
  if (!to) return;
  const html = shell(`
    <div style="background:linear-gradient(135deg,#fef3c7 0%,#fef08a 100%);border:1.5px solid #fbbf24;border-radius:12px;padding:22px 24px;margin-bottom:28px;text-align:center;">
      <div style="font-size:40px;margin-bottom:8px;">🔐</div>
      <p style="margin:0;font-size:20px;font-weight:800;color:#d97706;letter-spacing:-.3px;">Restablecer contraseña</p>
      <p style="margin:8px 0 0;font-size:13px;color:#6b7280;">Recibimos una solicitud para restablecer tu contraseña</p>
    </div>

    <p style="font-size:15px;color:#374151;margin:0 0 6px;">Hola <strong>${customerName || 'cliente'}</strong>,</p>
    <p style="font-size:15px;color:#374151;margin:0 0 20px;">Haz clic en el botón de abajo para restablecer tu contraseña. Este enlace expira en 15 minutos por razones de seguridad.</p>

    <div style="text-align:center;margin:28px 0;">
      <a href="${resetLink}" style="display:inline-block;background:#1d4ed8;color:#fff;text-decoration:none;padding:14px 32px;border-radius:8px;font-weight:700;font-size:15px;letter-spacing:.02em;">Restablecer contraseña</a>
    </div>

    <div style="background:#f3f4f6;border-radius:10px;padding:16px 20px;margin-bottom:8px;">
      <p style="margin:0;font-size:12px;color:#6b7280;"><strong style="color:#374151;">¿No solicitaste este cambio?</strong></p>
      <p style="margin:4px 0 0;font-size:12px;color:#6b7280;">Ignora este correo si no eres quién solicitó el restablecimiento de contraseña. Tu cuenta estará segura.</p>
    </div>

    <p style="font-size:12px;color:#9ca3af;margin:20px 0 0;text-align:center;font-style:italic;">Por tu seguridad, nunca compartimos contraseñas por correo.</p>
  `);
  try {
    await getTransporter().sendMail({
      from: getFrom(),
      to,
      subject: '🔐 Restablecer tu contraseña — Oncepuntos',
      html,
    });
  } catch (err) {
    console.error('emailService reset:', err.message);
  }
}
