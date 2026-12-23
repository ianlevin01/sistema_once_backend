import pool from "../database/db.js";
import WebOrderRepository from "../repositories/webOrderRepository.js";
import ComprobanteService from "./comprobanteService.js";
import { sendOrderPreparationEmail, sendOrderReceivedEmail } from "./emailService.js";
import { importShipping } from "./correoArgentinoService.js";
import { getNegocioMail } from "./negocioInfo.js";
import TiendaRepository from "../repositories/tiendaRepository.js";
import TiendaPedidoRepository from "../repositories/tiendaPedidoRepository.js";
import { preciosDeItems } from "./tiendaPricing.js";
import { SITIOS_ESTATICOS } from "./sitios.js";


export default class WebOrderService {
  repo        = new WebOrderRepository();
  comproSvc   = new ComprobanteService();
  tiendas     = new TiendaRepository();
  pendientes  = new TiendaPedidoRepository();

  // Webs desde las que pueden llegar pedidos además de la tienda principal (que queda en NULL).
  // Este endpoint es público: solo se guardan sitios conocidos (los de sitios.js y las tiendas de la plataforma); cualquier otro valor se ignora.
  // Una tienda que existe pero no está publicada (o está suspendida) no recibe pedidos.
  async resolverSitio(valor) {
    const s = String(valor || "").trim().toLowerCase();
    if (!s) return { sitio: null, tienda: null };
    if (SITIOS_ESTATICOS.includes(s)) return { sitio: s, tienda: null };
    // 42P01 = la tabla `tiendas` todavía no existe (backend desplegado antes de correr la migración): se trata como sitio desconocido
    const tienda = await this.tiendas.findBySlug(s).catch((e) => { if (e.code === "42P01") return null; throw e; });
    if (!tienda) return { sitio: null, tienda: null };
    if (!tienda.published || tienda.suspended) throw new Error("Esta tienda no está disponible por el momento");
    return { sitio: s, tienda };
  }

  getAll(filters)     { return this.repo.getAll(filters); }
  getById(id)         { return this.repo.getById(id); }
  setColor(id, color) { return this.repo.setColor(id, color); }
  delete(id)          { return this.repo.delete(id); }

  // ─────────────────────────────────────────────────────────────────────────
  // SET RESERVADO
  // Cuando reservado pasa a TRUE → crea una Nota de Pedido automáticamente
  // ─────────────────────────────────────────────────────────────────────────
  async setReservado(id, reservado, warehouseId = null, negocioId = null) {
    const result = await this.repo.setReservado(id, reservado);

    if (reservado) {
      // Cargar el pedido completo para tener items y cliente
      const webOrder = await this.repo.getById(id);

      if (webOrder && webOrder.items && webOrder.items.length > 0) {
        // Determinar customer_id: si el pedido web tiene uno, usarlo
        const customerId = webOrder.customer_id || null;

        // Mapear items del pedido web al formato de comprobante
        const items = webOrder.items.map((i) => ({
          product_id: i.product_id || null,
          quantity:   i.quantity,
          unit_price: Number(i.unit_price || 0),
        }));

        try {
          const esGuest = !customerId;
          await this.comproSvc.create({
            customer_id:             esGuest ? null : customerId,
            es_consumidor_final:     esGuest,
            consumidor_final_nombre: esGuest ? (webOrder.customer_name || null) : null,
            user_id:                 null,
            warehouse_id:            warehouseId,
            payment_method:          "Contado",
            tipo:                    "Nota de Pedido Web",
            vendedor:                null,
            price_type:              "precio_1",
            texto_libre:             webOrder.observaciones || null,
            escenario:               null,
            web_order_id:            id,
            negocio_id:              negocioId,
            items,
          });
          // Enviar email "en preparación"
          const emailTo   = webOrder.customer_email;
          const emailName = webOrder.customer_name;
          if (emailTo) {
            // El mail lleva los datos del negocio del pedido (no siempre es Oncepuntos)
            getNegocioMail(webOrder.negocio_id).then((negocio) => sendOrderPreparationEmail({
              to:           emailTo,
              customerName: emailName,
              orderId:      id,
              orderNumber:  webOrder.numero,
              items:        webOrder.items,
              total:        webOrder.total,
              negocio,
            })).catch(() => {});
          }

          // Importar envío a Correo Argentino si hay datos de shipping
          const shippingRow = await pool.query(
            "SELECT * FROM order_shipping WHERE web_order_id = $1 LIMIT 1", [id]
          );
          if (shippingRow.rows.length > 0) {
            const s = shippingRow.rows[0];
            if (s.shipping_type !== "local") {
              importShipping({
                orderId:      id,
                orderNumber:  id,
                recipient: {
                  name:      webOrder.customer_name  || "",
                  phone:     webOrder.customer_phone || "",
                  cellPhone: webOrder.customer_phone || "",
                  email:     webOrder.customer_email || "",
                },
                shipping: {
                  deliveryType: s.shipping_type === "home" ? "D" : "S",
                  productType:  s.service_code  || "CP",
                  agency:       s.branch_id     || null,
                  streetName:   s.street        || "",
                  streetNumber: s.street_number || "",
                  floor:        "",
                  apartment:    s.floor_apt     || "",
                  city:         s.city          || "",
                  provinceCode: s.province      || "",
                  postalCode:   s.postal_code   || "",
                },
                declaredValue: webOrder.total || 0,
              })
                .then(async (data) => {
                  const trackingCode = data.trackingNumber || data.codigo || data.id || null;
                  if (trackingCode) {
                    await pool.query(
                      "UPDATE order_shipping SET tracking_code = $1 WHERE web_order_id = $2",
                      [trackingCode, id]
                    );
                  }
                })
                .catch((err) => {
                  console.error("Error importando envío a Correo Argentino:", err.message);
                });
            }
          }
        } catch (err) {
          console.error("Error creando Nota de Pedido desde pedido web:", err);
        }
      }
    }

    return result;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // CREATE
  // ─────────────────────────────────────────────────────────────────────────
  // opts.tienda: el vendedor ya aceptó este pedido de su tienda; se registra tal cual (los precios ya están fijados) y los mails
  // los manda quien lo aceptó. Sin opts, un pedido de una tienda NO entra al sistema: queda pendiente hasta que el vendedor lo acepte.
  async create(data, opts = {}) {
    // Si el pedido viene de una tienda de la plataforma, el precio de cada producto lo calcula el servidor con el porcentaje
    // de esa tienda y se ignora el que manda el navegador: así lo que queda en el sistema es el precio al que realmente se vendió.
    const { sitio, tienda } = opts.tienda ? { sitio: opts.tienda.slug, tienda: opts.tienda } : await this.resolverSitio(data.sitio_origen);
    const items = data.items || [];
    if (tienda && !opts.tienda) return this.crearPendienteDeTienda(data, await preciosDeItems(items, tienda), tienda);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      let customerId = data.customer_id || null;

      if (!customerId && !data.customer_name) {
        throw new Error("Se requiere nombre del cliente");
      }

      // Para pedidos de invitados, crear (o encontrar) el cliente en la BD
      if (!customerId && data.customer_name) {
        const customer = await this.repo.findOrCreateCustomer({
          name:      data.customer_name,
          email:     data.customer_email     || null,
          phone:     data.customer_phone     || null,
          localidad: data.customer_locality  || null,
        }, client);
        customerId = customer.id;
      }

      const total = items.reduce(
        (acc, i) => acc + (i.unit_price || 0) * i.quantity, 0
      );

      const order = await this.repo.create({
        customer_id:    customerId,
        customer_name:  null,
        customer_email: null,
        customer_phone: null,
        observaciones:  data.observaciones,
        total,
        color:          data.color,
        negocio_id:     tienda ? tienda.negocio_id : (data.negocio_id || null),
        sitio_origen:   sitio,
      }, client);

      await this.repo.replaceItems(order.id, items, client);

      // Guardar datos de envío si corresponde
      if (data.shipping && data.shipping.type !== "local") {
        const s = data.shipping;
        await client.query(
          `INSERT INTO order_shipping
            (web_order_id, shipping_type, postal_code, province, street, street_number,
             floor_apt, city, branch_id, branch_name, service_code, service_name, shipping_amount)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [
            order.id,
            s.type,
            s.postal_code   ?? null,
            s.province      ?? null,
            s.street        ?? null,
            s.street_number ?? null,
            s.floor_apt     ?? null,
            s.city          ?? null,
            s.branch_id     ?? null,
            s.branch_name   ?? null,
            s.service_code  ?? null,
            s.service_name  ?? null,
            s.shipping_amount ?? null,
          ]
        );
      }

      await client.query("COMMIT");

      const full = await this.repo.getById(order.id);

      const email = full.customer_email;
      // Los pedidos de una tienda avisan (a Oncepuntos, al cliente y al vendedor) cuando el vendedor los acepta, no antes
      if (email && !tienda) {
        getNegocioMail(full.negocio_id).then((negocio) => sendOrderReceivedEmail({
          to:           email,
          customerName: full.customer_name,
          orderId:      full.id,
          orderNumber:  full.numero,
          items:        full.items || [],
          total:        full.total,
          observaciones: full.observaciones,
          negocio,
        })).catch(() => {});
      }

      return full;

    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PEDIDO DE UNA TIENDA DE LA PLATAFORMA
  // Queda pendiente (tabla tienda_pedidos) con los precios que fijó el servidor. No se crea ningún pedido web, ni el cliente, ni
  // se manda ningún mail: todo eso ocurre cuando el vendedor lo acepta (TiendaService.acceptOrder → create con opts.tienda).
  // ─────────────────────────────────────────────────────────────────────────
  async crearPendienteDeTienda(data, items, tienda) {
    if (!data.customer_id && !data.customer_name) throw new Error("Se requiere nombre del cliente");

    // Un mismo producto repetido se junta en una sola línea (así cada línea se identifica por su producto)
    const lineas = new Map();
    for (const i of items) {
      const prev = lineas.get(i.product_id);
      if (prev) prev.quantity += Number(i.quantity);
      else lineas.set(i.product_id, { product_id: i.product_id, code: i.code || null, name: i.name, quantity: Number(i.quantity), unit_price: Number(i.unit_price) });
    }
    const lista = [...lineas.values()];
    if (lista.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1)) throw new Error("Las cantidades del pedido no son válidas");
    const total = Math.round(lista.reduce((acc, l) => acc + l.unit_price * l.quantity, 0) * 100) / 100;

    const s = data.shipping;
    const row = await this.pendientes.insert({
      tiendaId:         tienda.id,
      customerId:       data.customer_id || null,
      customerName:     data.customer_name || null,
      customerEmail:    data.customer_email || null,
      customerPhone:    data.customer_phone || null,
      customerLocality: data.customer_locality || null,
      observaciones:    data.observaciones,
      items:            lista,
      shipping:         s && s.type !== "local" ? s : null,
      total,
    });
    return {
      id: row.id, numero: null, estado: row.estado, sitio_origen: tienda.slug, negocio_id: tienda.negocio_id,
      total: row.total, customer_id: row.customer_id, customer_name: row.customer_name, items: row.items,
      created_at: row.created_at,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // UPDATE
  // ─────────────────────────────────────────────────────────────────────────
  async update(id, data) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const total = data.items
        ? data.items.reduce((acc, i) => acc + (i.unit_price || 0) * i.quantity, 0)
        : undefined;

      await this.repo.update(id, { ...data, total }, client);

      if (data.items) {
        await this.repo.replaceItems(id, data.items, client);
      }

      await client.query("COMMIT");
      return this.repo.getById(id);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }
}
