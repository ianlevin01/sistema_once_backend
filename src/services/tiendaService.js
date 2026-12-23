import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import sharp from "sharp";
import pool from "../database/db.js";
import S3Service from "./S3Service.js";
import TiendaRepository from "../repositories/tiendaRepository.js";
import TiendaPedidoRepository from "../repositories/tiendaPedidoRepository.js";
import WebOrderService from "./webOrderService.js";
import { notificarPedidoAceptado } from "./tiendaEmailService.js";
import { getPriceConfig } from "./productService.js";
import { SITIOS_ESTATICOS } from "./sitios.js";
import { PRICE_TYPE_TIENDA } from "./tiendaPricing.js";

// Negocio dueño del catálogo y de la lista de precios de las tiendas (Oncepuntos)
export const NEGOCIO_ID = process.env.PLATAFORMA_NEGOCIO_ID || "00000000-0000-0000-0000-000000000001";
const DOMINIO = process.env.PLATAFORMA_DOMINIO || "oncepuntosmayorista.com";

// La sesión de los dueños de tienda se firma con OTRO secreto: el personal y los clientes de la web usan JWT_SECRET,
// y varias rutas aceptan cualquier token firmado con ese. Con un secreto distinto, un token de dueño nunca pasa por personal.
const OWNER_SECRET = process.env.PLATAFORMA_JWT_SECRET
  || crypto.createHash("sha256").update(`plataforma-owner:${process.env.JWT_SECRET ?? "oncepuntos_secret_dev"}`).digest("hex");
const OWNER_TOKEN_TTL = "30d";
const SALT_ROUNDS = 10;
// Hash válido contra el que se compara cuando el email no existe, para que ingresar con un email inexistente tarde lo mismo
const DUMMY_HASH = bcrypt.hashSync("contraseña-de-relleno", SALT_ROUNDS);

export class ApiError extends Error {
  constructor(status, message, code = "error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ── Subdominio ─────────────────────────────────────────────────────────────────
export const SLUG_MIN = 3;
export const SLUG_MAX = 30;

// Nombres que no se pueden usar porque son del sistema o generan confusión (misma lista que la plataforma)
const RESERVED = new Set([
  "www", "app", "api", "admin", "panel", "mail", "correo", "smtp", "ftp", "blog", "ayuda", "soporte",
  "tienda", "tiendas", "shop", "store", "login", "registro", "ingresar", "cuenta", "dashboard", "static", "assets",
  "oncepuntos", "oncepuntosmayorista", "once", "mayorista", "mayoristaonline", "gestionmayorista", "sistema", "test", "demo", "plataforma",
]);

export function slugify(text) {
  return String(text || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/&/g, " y ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/-{2,}/g, "-")
    .slice(0, SLUG_MAX)
    .replace(/-+$/g, "");
}

export function validateSlug(slug) {
  const s = String(slug || "");
  if (!s) return { ok: false, reason: "Escribí el nombre de tu marca." };
  if (s.length < SLUG_MIN) return { ok: false, reason: `Mínimo ${SLUG_MIN} caracteres.` };
  if (s.length > SLUG_MAX) return { ok: false, reason: `Máximo ${SLUG_MAX} caracteres.` };
  if (!/^[a-z0-9-]+$/.test(s)) return { ok: false, reason: "Solo letras sin tilde, números y guiones." };
  if (s.startsWith("-") || s.endsWith("-")) return { ok: false, reason: "No puede empezar ni terminar con guion." };
  if (RESERVED.has(s) || SITIOS_ESTATICOS.includes(s)) return { ok: false, reason: "Ese nombre está reservado por el sistema." };
  return { ok: true, reason: "" };
}

// ── Validaciones de entrada ────────────────────────────────────────────────────
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;

function normalizeHex(v, campo) {
  const s = String(v || "").trim();
  if (!HEX_RE.test(s)) throw new ApiError(400, `El color ${campo} no es válido.`, "bad_color");
  return s.length === 4 ? `#${s.slice(1).split("").map((c) => c + c).join("")}`.toLowerCase() : s.toLowerCase();
}

// { mode: "tier", tier: 1..5 } | { mode: "custom", pct: 1..500 }  →  columnas de la tabla
function parsePricing(p) {
  if (!p || typeof p !== "object") throw new ApiError(400, "Elegí cuánto querés ganar sobre el costo.", "bad_pricing");
  if (p.mode === "custom") {
    const pct = Number(String(p.pct).replace(",", "."));
    if (!Number.isFinite(pct) || pct < 1 || pct > 500) throw new ApiError(400, "El porcentaje personalizado tiene que estar entre 1 y 500.", "bad_pricing");
    return { pricing_mode: "custom", custom_pct: Math.round(pct * 100) / 100 };
  }
  const tier = Number(p.tier);
  if (!Number.isInteger(tier) || tier < 1 || tier > 5) throw new ApiError(400, "Elegí un nivel de precio válido.", "bad_pricing");
  return { pricing_mode: "tier", price_tier: tier, custom_pct: null };
}

const pricingOf = (t) => (t.pricing_mode === "custom" ? { mode: "custom", pct: Number(t.custom_pct) } : { mode: "tier", tier: Number(t.price_tier) });

// ── Imágenes (logo y banner) ───────────────────────────────────────────────────
const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=\s]+)$/;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const IMAGE_LIMITS = { logo: { width: 800, height: 800 }, banner: { width: 2048, height: 1024 } };
const isDataUrl = (v) => typeof v === "string" && v.startsWith("data:");

// ── Pedidos pendientes: modificar y aceptar ────────────────────────────────────
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_QTY = 9999;

// Aplica lo que pidió el vendedor a las líneas del pedido: [{ productId, quantity }]. Lo que no se nombra queda igual;
// cantidad 0 quita la línea. Los precios no se tocan: son los que fijó el servidor con el porcentaje de la tienda.
function aplicarCambios(lineas, cambios) {
  if (!Array.isArray(cambios) || !cambios.length) throw new ApiError(400, "No hay cambios para guardar.", "bad_items");
  const porProducto = new Map(lineas.map((l) => [l.product_id, { ...l }]));
  for (const c of cambios) {
    const linea = porProducto.get(c?.productId);
    if (!linea) throw new ApiError(400, "Ese producto no forma parte del pedido.", "bad_items");
    const q = Number(c.quantity);
    if (!Number.isInteger(q) || q < 0 || q > MAX_QTY) throw new ApiError(400, `Las cantidades tienen que ser números enteros entre 0 y ${MAX_QTY}.`, "bad_qty");
    if (q === 0) porProducto.delete(linea.product_id);
    else linea.quantity = q;
  }
  const nuevas = [...porProducto.values()];
  if (!nuevas.length) throw new ApiError(400, "El pedido tiene que quedar con al menos un producto.", "empty_order");
  return nuevas;
}
const totalDe = (lineas) => Math.round(lineas.reduce((acc, l) => acc + Number(l.unit_price) * Number(l.quantity), 0) * 100) / 100;

export default class TiendaService {
  repo = new TiendaRepository();
  pedidos = new TiendaPedidoRepository();
  webOrders = new WebOrderService();
  s3 = new S3Service();

  // ── Presentación ─────────────────────────────────────────────────────────────
  url(key) { return key ? this.s3.getPublicUrl(key) : null; }

  presentOwner(o) { return { id: o.id, name: o.name, email: o.email, createdAt: o.created_at }; }

  presentTienda(t) {
    return {
      id: t.id,
      name: t.name,
      slug: t.slug,
      url: `https://${t.slug}.${DOMINIO}`,
      logo: this.url(t.logo_key),
      banner: this.url(t.banner_key),
      accent: t.accent,
      accent2: t.accent2,
      pricing: pricingOf(t),
      published: !!t.published,
      suspended: !!t.suspended,
      createdAt: t.created_at,
    };
  }

  // Lo que necesita la web pública de la tienda para vestirse (sin datos del dueño)
  presentPublic(t) {
    return {
      slug: t.slug,
      name: t.name,
      logo_url: this.url(t.logo_key),
      banner_url: this.url(t.banner_key),
      accent: t.accent,
      accent2: t.accent2,
      pricing: pricingOf(t),
      // Con ?tienda=<slug> los listados de productos traen este precio, ya con el porcentaje de la tienda
      price_type: PRICE_TYPE_TIENDA,
      negocio_id: t.negocio_id,
    };
  }

  // ── Cuenta del dueño ─────────────────────────────────────────────────────────
  signOwner(owner) { return jwt.sign({ owner_id: owner.id, typ: "tienda_owner" }, OWNER_SECRET, { expiresIn: OWNER_TOKEN_TTL }); }

  async ownerFromToken(token) {
    let payload;
    try { payload = jwt.verify(token, OWNER_SECRET); } catch { throw new ApiError(401, "Tu sesión venció. Ingresá de nuevo.", "unauthorized"); }
    if (payload.typ !== "tienda_owner") throw new ApiError(401, "Tu sesión venció. Ingresá de nuevo.", "unauthorized");
    const owner = await this.repo.findOwnerById(payload.owner_id);
    if (!owner) throw new ApiError(401, "Tu sesión venció. Ingresá de nuevo.", "unauthorized");
    return owner;
  }

  async register({ name, email, password }) {
    const n = String(name || "").trim();
    const mail = String(email || "").trim().toLowerCase();
    if (n.length < 2) throw new ApiError(400, "Escribí tu nombre.", "bad_name");
    if (!EMAIL_RE.test(mail)) throw new ApiError(400, "Ingresá un email válido.", "bad_email");
    if (typeof password !== "string" || password.length < 8) throw new ApiError(400, "La contraseña debe tener al menos 8 caracteres.", "bad_password");
    if (password.length > 200) throw new ApiError(400, "La contraseña es demasiado larga.", "bad_password");
    if (await this.repo.findOwnerByEmail(mail)) throw new ApiError(409, "Ya existe una cuenta con ese email.", "email_taken");

    let owner;
    try {
      owner = await this.repo.insertOwner({ name: n, email: mail, passwordHash: await bcrypt.hash(password, SALT_ROUNDS) });
    } catch (e) {
      if (e.code === "23505") throw new ApiError(409, "Ya existe una cuenta con ese email.", "email_taken");
      throw e;
    }
    return { token: this.signOwner(owner), owner: this.presentOwner(owner) };
  }

  async login({ email, password }) {
    const owner = await this.repo.findOwnerByEmail(String(email || "").trim());
    // Mismo mensaje y mismo trabajo si el email no existe: no se revela qué cuentas hay
    const hash = owner?.password_hash || DUMMY_HASH;
    const ok = await bcrypt.compare(String(password || ""), hash);
    if (!owner || !ok) throw new ApiError(401, "El email o la contraseña no son correctos.", "bad_credentials");
    return { token: this.signOwner(owner), owner: this.presentOwner(owner) };
  }

  async updateOwner(ownerId, { name }) {
    const n = String(name || "").trim();
    if (n.length < 2) throw new ApiError(400, "Escribí tu nombre.", "bad_name");
    return this.presentOwner(await this.repo.updateOwnerName(ownerId, n));
  }

  async changePassword(ownerId, { current, next }) {
    const owner = await this.repo.findOwnerById(ownerId);
    if (!owner || !(await bcrypt.compare(String(current || ""), owner.password_hash))) throw new ApiError(400, "La contraseña actual no es correcta.", "bad_credentials");
    if (typeof next !== "string" || next.length < 8 || next.length > 200) throw new ApiError(400, "La contraseña nueva debe tener al menos 8 caracteres.", "bad_password");
    await this.repo.setOwnerPassword(ownerId, await bcrypt.hash(next, SALT_ROUNDS));
  }

  // ── Subdominios ──────────────────────────────────────────────────────────────
  async slugAvailability(raw, exceptTiendaId = null) {
    const slug = slugify(raw);
    const valid = validateSlug(slug);
    if (!valid.ok) return { slug, available: false, reason: valid.reason, suggestions: [] };
    if (await this.repo.slugTaken(slug, exceptTiendaId)) {
      return { slug, available: false, reason: "Ese subdominio ya está en uso.", suggestions: await this.suggest(slug) };
    }
    return { slug, available: true, reason: "", suggestions: [] };
  }

  async suggest(slug) {
    const base = slugify(slug).slice(0, SLUG_MAX - 7).replace(/-+$/g, "") || "mitienda";
    const out = [];
    for (const c of [`${base}-online`, `tienda-${base}`, `${base}-shop`, `${base}1`, `${base}-ok`, `${base}-ar`]) {
      if (out.length >= 3) break;
      if (validateSlug(c).ok && !(await this.repo.slugTaken(c))) out.push(c);
    }
    return out;
  }

  // ── Imágenes ─────────────────────────────────────────────────────────────────
  // Valida que sea una imagen de verdad (sharp la decodifica), la achica, la pasa a WebP (conserva transparencia),
  // y la guarda en S3 con una clave que incluye el hash del contenido: cambia al cambiar la imagen, así el cache puede ser eterno.
  async saveImage(slug, kind, dataUrl) {
    const m = DATA_URL_RE.exec(String(dataUrl));
    if (!m) throw new ApiError(400, "Usá una imagen PNG, JPG o WebP.", "bad_image");
    const raw = Buffer.from(m[2].replace(/\s/g, ""), "base64");
    if (!raw.length || raw.length > MAX_IMAGE_BYTES) throw new ApiError(400, "La imagen pesa más de 4 MB.", "bad_image");

    let body;
    try {
      const lim = IMAGE_LIMITS[kind];
      body = await sharp(raw, { failOn: "error" }).rotate().resize({ width: lim.width, height: lim.height, fit: "inside", withoutEnlargement: true }).webp({ quality: 86 }).toBuffer();
    } catch {
      throw new ApiError(400, "No pudimos leer esa imagen.", "bad_image");
    }
    const hash = crypto.createHash("sha256").update(body).digest("hex").slice(0, 10);
    const key = `sites/${slug}/${kind}-${hash}.webp`;
    await this.s3.putObject({ key, body, contentType: "image/webp", cacheControl: "public, max-age=31536000, immutable" });
    return key;
  }

  // ── Tienda del dueño ─────────────────────────────────────────────────────────
  async getTienda(ownerId) {
    const t = await this.repo.findByOwner(ownerId);
    return t ? this.presentTienda(t) : null;
  }

  async createTienda(ownerId, input = {}) {
    if (await this.repo.findByOwner(ownerId)) throw new ApiError(409, "Ya tenés una tienda creada.", "store_exists");

    const name = String(input.name || "").trim();
    if (name.length < 2 || name.length > 40) throw new ApiError(400, "El nombre de la marca tiene que tener entre 2 y 40 caracteres.", "bad_name");
    const slug = String(input.slug || "").trim().toLowerCase();
    const valid = validateSlug(slug);
    if (!valid.ok) throw new ApiError(400, valid.reason, "bad_slug");
    if (await this.repo.slugTaken(slug)) throw new ApiError(409, "Ese subdominio ya está en uso.", "slug_taken");

    const base = {
      ownerId, negocioId: NEGOCIO_ID, slug, name,
      accent: normalizeHex(input.accent ?? "#1f6f5c", "principal"),
      accent2: normalizeHex(input.accent2 ?? input.accent ?? "#7bc8a4", "secundario"),
      ...parsePricing(input.pricing),
      published: !!input.published,
    };

    const client = await pool.connect();
    const subidas = [];
    try {
      await client.query("BEGIN");
      let tienda = await this.repo.insert(base, client);
      const imagenes = {};
      for (const [campo, kind] of [["logo", "logo"], ["banner", "banner"]]) {
        if (isDataUrl(input[campo])) {
          const key = await this.saveImage(slug, kind, input[campo]);
          subidas.push(key);
          imagenes[`${kind}_key`] = key;
        }
      }
      if (Object.keys(imagenes).length) tienda = await this.repo.update(tienda.id, imagenes, client);
      await client.query("COMMIT");
      return this.presentTienda(tienda);
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      await Promise.all(subidas.map((k) => this.s3.delete(k).catch(() => {})));
      if (e.code === "23505") {
        if (String(e.constraint || e.message).includes("owner")) throw new ApiError(409, "Ya tenés una tienda creada.", "store_exists");
        throw new ApiError(409, "Ese subdominio ya está en uso.", "slug_taken");
      }
      throw e;
    } finally {
      client.release();
    }
  }

  // Solo se cambia lo que viene en el pedido. Imágenes: data URL = reemplazar, null = quitar, ausente (o una URL) = dejar como está.
  async updateTienda(ownerId, input = {}) {
    const actual = await this.repo.findByOwner(ownerId);
    if (!actual) throw new ApiError(404, "Todavía no creaste tu tienda.", "no_store");
    return this.presentTienda(await this.applyUpdate(actual, input, { owner: true }));
  }

  async applyUpdate(actual, input, { owner }) {
    const patch = {};
    if (input.name !== undefined) {
      const name = String(input.name).trim();
      if (name.length < 2 || name.length > 40) throw new ApiError(400, "El nombre de la marca tiene que tener entre 2 y 40 caracteres.", "bad_name");
      patch.name = name;
    }
    if (input.accent !== undefined) patch.accent = normalizeHex(input.accent, "principal");
    if (input.accent2 !== undefined) patch.accent2 = normalizeHex(input.accent2, "secundario");
    if (input.pricing !== undefined) Object.assign(patch, parsePricing(input.pricing));
    if (input.published !== undefined) patch.published = !!input.published;
    if (!owner && input.suspended !== undefined) patch.suspended = !!input.suspended;

    let nuevoSlug = null;
    if (owner && input.slug !== undefined) {
      const slug = String(input.slug).trim().toLowerCase();
      if (slug !== actual.slug) {
        const valid = validateSlug(slug);
        if (!valid.ok) throw new ApiError(400, valid.reason, "bad_slug");
        if (await this.repo.slugTaken(slug, actual.id)) throw new ApiError(409, "Ese subdominio ya está en uso.", "slug_taken");
        patch.slug = nuevoSlug = slug;
      }
    }

    const slugFinal = nuevoSlug || actual.slug;
    const subidas = [];
    const aBorrar = [];
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      if (owner) {
        for (const kind of ["logo", "banner"]) {
          const v = input[kind];
          if (v === null && actual[`${kind}_key`]) { patch[`${kind}_key`] = null; aBorrar.push(actual[`${kind}_key`]); }
          else if (isDataUrl(v)) {
            const key = await this.saveImage(slugFinal, kind, v);
            subidas.push(key);
            patch[`${kind}_key`] = key;
            if (actual[`${kind}_key`]) aBorrar.push(actual[`${kind}_key`]);
          }
        }
      }
      const actualizada = await this.repo.update(actual.id, patch, client);
      // Si cambió el subdominio, los pedidos ya recibidos pasan al nombre nuevo (si no, la tienda perdería su historial)
      if (nuevoSlug) await this.repo.renameSitioOrigen(actual.slug, nuevoSlug, client);
      await client.query("COMMIT");
      await Promise.all(aBorrar.map((k) => this.s3.delete(k).catch(() => {})));
      return actualizada;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      await Promise.all(subidas.map((k) => this.s3.delete(k).catch(() => {})));
      if (e.code === "23505") throw new ApiError(409, "Ese subdominio ya está en uso.", "slug_taken");
      throw e;
    } finally {
      client.release();
    }
  }

  // ── Web pública de la tienda ─────────────────────────────────────────────────
  async publicConfig(slug) {
    const t = await this.repo.findPublicBySlug(String(slug || "").trim().toLowerCase());
    if (!t) throw new ApiError(404, "Esta tienda no existe o no está disponible.", "not_found");
    return this.presentPublic(t);
  }

  // Porcentajes de la lista de precios (price_config.pct_1…pct_5): lo que ven los dueños al elegir su ganancia
  async precios() {
    const config = await getPriceConfig(NEGOCIO_ID);
    return { pcts: [1, 2, 3, 4, 5].map((n) => Number(config[`pct_${n}`] || 0)) };
  }

  // ── Pedidos y métricas del dueño ─────────────────────────────────────────────
  presentOrder(o) {
    return {
      id: o.id,
      numero: o.numero,
      createdAt: o.created_at,
      customerName: o.customer_name,
      customerPhone: o.customer_phone,
      city: o.city,
      items: (o.items || []).map((i) => ({ name: i.name, qty: Number(i.qty), price: Number(i.price) })),
      total: Number(o.total),
      status: o.reservado ? "reservado" : "nuevo",
    };
  }

  // Lo que ve el dueño en su panel. status: "pendiente" (espera que lo acepte; todavía no está en el sistema),
  // "nuevo" (aceptado, ya está en el sistema) o "reservado" (el equipo lo confirmó y lo prepara).
  presentPanelOrder(o) {
    return {
      id: o.id,
      numero: o.numero ?? null,
      createdAt: o.created_at,
      customerName: o.customer_name,
      customerPhone: o.customer_phone,
      city: o.city,
      observaciones: o.observaciones || "",
      items: (o.items || [])
        .map((i) => ({ productId: i.product_id, name: i.name, qty: Number(i.quantity), price: Number(i.unit_price) }))
        .sort((a, b) => String(a.name).localeCompare(String(b.name))),
      total: Number(o.total),
      status: o.estado === "pendiente" ? "pendiente" : o.reservado ? "reservado" : "nuevo",
    };
  }

  async orders(ownerId, { limit } = {}) {
    const t = await this.requireTienda(ownerId);
    return (await this.pedidos.listForPanel(t, { limit })).map((o) => this.presentPanelOrder(o));
  }

  // Un pedido de la tienda que todavía espera al vendedor (404 si no existe o es de otra tienda; 409 si ya fue aceptado)
  async pendienteDe(tienda, id) {
    const row = UUID_RE.test(String(id)) ? await this.pedidos.findForTienda(id, tienda.id) : null;
    if (!row) throw new ApiError(404, "No encontramos ese pedido.", "not_found");
    if (row.estado !== "pendiente") throw new ApiError(409, "Este pedido ya fue aceptado y ya no se puede modificar.", "already_accepted");
    return row;
  }

  // El vendedor cambia cantidades o quita productos de un pedido que todavía no aceptó. Sigue pendiente.
  async editOrder(ownerId, id, input = {}) {
    const t = await this.requireTienda(ownerId);
    const row = await this.pendienteDe(t, id);
    const items = aplicarCambios(row.items, input.items);
    if (!(await this.pedidos.setItems(row.id, t.id, items, totalDe(items)))) throw new ApiError(409, "Este pedido ya fue aceptado y ya no se puede modificar.", "already_accepted");
    return this.presentPanelOrder((await this.pedidos.listForPanel(t, { id: row.id }))[0]);
  }

  // El vendedor acepta el pedido (opcionalmente con los últimos cambios en input.items): recién ahora llega al sistema interno
  // como pedido web de la tienda, y salen los mails a Oncepuntos, al cliente y al vendedor.
  async acceptOrder(ownerId, id, input = {}) {
    const t = await this.requireTienda(ownerId);
    const row = await this.pendienteDe(t, id);
    const items = input.items !== undefined ? aplicarCambios(row.items, input.items) : row.items;

    // Se marca como aceptado ANTES de crear el pedido web: si dos pedidos de aceptación llegan juntos, solo uno sigue
    const aceptado = await this.pedidos.claim(row.id, t.id, items, totalDe(items));
    if (!aceptado) throw new ApiError(409, "Este pedido ya fue aceptado.", "already_accepted");

    let web;
    try {
      web = await this.webOrders.create({
        customer_id: aceptado.customer_id,
        customer_name: aceptado.customer_name,
        customer_email: aceptado.customer_email,
        customer_phone: aceptado.customer_phone,
        customer_locality: aceptado.customer_locality,
        observaciones: aceptado.observaciones,
        shipping: aceptado.shipping,
        negocio_id: t.negocio_id,
        items: aceptado.items,
      }, { tienda: t });
    } catch (err) {
      // No llegó al sistema: vuelve a pendiente para que el vendedor pueda intentarlo de nuevo
      await this.pedidos.release(row.id).catch(() => {});
      console.error("[plataforma] no se pudo crear el pedido web al aceptar", err);
      throw new ApiError(500, "No pudimos aceptar el pedido. Probá de nuevo en un momento.", "accept_failed");
    }
    await this.pedidos.linkWebOrder(row.id, web.id);

    const panel = (await this.pedidos.listForPanel(t, { id: row.id }))[0];
    const owner = await this.repo.findOwnerById(ownerId);
    const pedido = this.presentPanelOrder(panel);
    // Sin esperar: un mail que tarda o falla no puede demorar ni deshacer el pedido ya aceptado
    notificarPedidoAceptado({
      tienda: { name: t.name, slug: t.slug, url: `https://${t.slug}.${DOMINIO}`, accent: t.accent },
      owner: { name: owner.name, email: owner.email },
      pedido: { ...pedido, customerEmail: panel.customer_email },
    }).catch((err) => console.error("[plataforma] mails del pedido aceptado:", err.message));
    return pedido;
  }

  async ordersOfTienda(id, { limit } = {}) {
    const t = await this.repo.findByIdRaw(id);
    if (!t) throw new ApiError(404, "Tienda no encontrada.", "not_found");
    return (await this.repo.listOrders(t.slug, t.negocio_id, { limit })).map((o) => this.presentOrder(o));
  }

  async requireTienda(ownerId) {
    const t = await this.repo.findByOwner(ownerId);
    if (!t) throw new ApiError(404, "Todavía no creaste tu tienda.", "no_store");
    return t;
  }

  async stats(ownerId, daysRaw) {
    const t = await this.requireTienda(ownerId);
    const days = Math.max(1, Math.min(365, Math.round(Number(daysRaw) || 30)));

    // Los días se calculan como fechas (YYYY-MM-DD, hora Argentina): sin Date locales, que en el servidor (UTC) correrían el día
    const today = await this.repo.today();
    const addDays = (ymd, n) => { const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
    const from = addDays(today, -(days - 1));
    const prevTo = addDays(from, -1);
    const prevFrom = addDays(from, -days);

    // Ventas y pedidos del período cuentan los que ya llegaron al sistema (aceptados); los pendientes se muestran aparte
    const [cur, prev, serie, top, hasOrdersWeb, hasPendientes, pendientes, recent] = await Promise.all([
      this.repo.kpis(t.slug, t.negocio_id, from, today),
      this.repo.kpis(t.slug, t.negocio_id, prevFrom, prevTo),
      this.repo.dailySeries(t.slug, t.negocio_id, from, today),
      this.repo.topProducts(t.slug, t.negocio_id, from, today),
      this.repo.hasOrders(t.slug, t.negocio_id),
      this.pedidos.hasAny(t.id),
      this.pedidos.countPendientes(t.id),
      this.pedidos.listForPanel(t, { limit: 6 }),
    ]);
    const hasOrders = hasOrdersWeb || hasPendientes;
    const resumen = (k) => ({ orders: k.orders, sales: k.sales, avgTicket: k.orders ? k.sales / k.orders : 0, pending: k.nuevo });

    return {
      days,
      kpis: resumen(cur),
      previous: resumen(prev),
      // Mediodía sin zona: se interpreta como ese mismo día en cualquier huso horario
      series: serie.map((s) => ({ date: `${s.day}T12:00:00`, orders: s.orders, sales: s.sales })),
      topProducts: top.map((p) => ({ name: p.name, qty: p.qty, sales: p.sales })),
      // pendiente = esperan que el vendedor los acepte (sin importar el período: son los que hay que atender ya)
      status: { pendiente: pendientes, nuevo: cur.nuevo, reservado: cur.reservado },
      recent: recent.map((o) => this.presentPanelOrder(o)),
      hasOrders,
    };
  }

  // ── Gestión desde el sistema interno (personal) ──────────────────────────────
  presentForStaff(t) {
    return {
      ...this.presentTienda(t),
      owner: { name: t.owner_name, email: t.owner_email },
      ordersCount: t.orders_count ?? undefined,
      salesTotal: t.sales_total ?? undefined,
      lastOrderAt: t.last_order_at ?? undefined,
    };
  }

  async listForStaff(filters) {
    return (await this.repo.listAll(filters)).map((t) => this.presentForStaff(t));
  }

  async getForStaff(id) {
    const t = await this.repo.findById(id);
    if (!t) throw new ApiError(404, "Tienda no encontrada.", "not_found");
    return this.presentForStaff(t);
  }

  // El personal puede suspender o reactivar una tienda, publicarla/despublicarla y cambiar su porcentaje o su nombre
  async updateForStaff(id, input = {}) {
    const actual = await this.repo.findByIdRaw(id);
    if (!actual) throw new ApiError(404, "Tienda no encontrada.", "not_found");
    const permitido = {};
    for (const k of ["suspended", "published", "pricing", "name"]) if (input[k] !== undefined) permitido[k] = input[k];
    await this.applyUpdate(actual, permitido, { owner: false });
    return this.getForStaff(id);
  }
}
