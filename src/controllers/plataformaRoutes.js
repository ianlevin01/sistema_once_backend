import { Router } from "express";
import TiendaService, { ApiError } from "../services/tiendaService.js";

// API de la plataforma de tiendas: lo que usa el panel donde cada dueño arma y mira su tienda.
// Tiene su propia sesión (JWT firmado con otro secreto): no es la del personal ni la de los clientes de la web.
const router = Router();
const svc = new TiendaService();

function fail(res, err) {
  if (err instanceof ApiError) return res.status(err.status).json({ message: err.message, code: err.code });
  console.error("[plataforma]", err);
  return res.status(500).json({ message: "Error interno", code: "server_error" });
}

// Envuelve un handler para devolver siempre JSON con el formato { message, code } cuando algo falla
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) { fail(res, err); }
};

const bearer = (req) => {
  const h = req.headers.authorization ?? "";
  return h.startsWith("Bearer ") ? h.slice(7) : null;
};

async function requireOwner(req, res, next) {
  try {
    const token = bearer(req);
    if (!token) throw new ApiError(401, "Tu sesión venció. Ingresá de nuevo.", "unauthorized");
    req.owner = await svc.ownerFromToken(token);
    next();
  } catch (err) { fail(res, err); }
}

// ── Públicas ───────────────────────────────────────────────────────────────────
// Porcentajes de los 5 niveles de la lista de precios (price_config)
router.get("/precios", handle(async (_req, res) => {
  res.set("Cache-Control", "public, max-age=60");
  res.json(await svc.precios());
}));

// ¿Está libre este subdominio? Si viene la sesión, la tienda propia no cuenta como ocupada
router.get("/slug/:slug", handle(async (req, res) => {
  let exceptId = null;
  const token = bearer(req);
  if (token) {
    try {
      const owner = await svc.ownerFromToken(token);
      exceptId = (await svc.repo.findByOwner(owner.id))?.id ?? null;
    } catch { /* sin sesión válida: se responde como visitante */ }
  }
  res.json(await svc.slugAvailability(req.params.slug, exceptId));
}));

router.post("/auth/register", handle(async (req, res) => res.status(201).json(await svc.register(req.body || {}))));
router.post("/auth/login", handle(async (req, res) => res.json(await svc.login(req.body || {}))));

// ── Cuenta ─────────────────────────────────────────────────────────────────────
router.get("/me", requireOwner, handle(async (req, res) => res.json(svc.presentOwner(req.owner))));
router.patch("/me", requireOwner, handle(async (req, res) => res.json(await svc.updateOwner(req.owner.id, req.body || {}))));
router.post("/me/password", requireOwner, handle(async (req, res) => {
  await svc.changePassword(req.owner.id, req.body || {});
  res.json({ ok: true });
}));

// ── Tienda ─────────────────────────────────────────────────────────────────────
// Devuelve null si todavía no creó la tienda (el panel la lleva al alta)
router.get("/tienda", requireOwner, handle(async (req, res) => res.json(await svc.getTienda(req.owner.id))));
router.post("/tienda", requireOwner, handle(async (req, res) => res.status(201).json(await svc.createTienda(req.owner.id, req.body || {}))));
router.patch("/tienda", requireOwner, handle(async (req, res) => res.json(await svc.updateTienda(req.owner.id, req.body || {}))));

// ── Pedidos y métricas ─────────────────────────────────────────────────────────
router.get("/pedidos", requireOwner, handle(async (req, res) => res.json(await svc.orders(req.owner.id, { limit: req.query.limit }))));
router.get("/estadisticas", requireOwner, handle(async (req, res) => res.json(await svc.stats(req.owner.id, req.query.days))));

// Un pedido nuevo de la tienda queda "pendiente" y NO llega al sistema interno hasta que el dueño lo acepta.
// Modificar (cantidades / quitar productos, con { items: [{ productId, quantity }] }) lo deja pendiente; aceptar lo envía al sistema y manda los mails.
router.patch("/pedidos/:id", requireOwner, handle(async (req, res) => res.json(await svc.editOrder(req.owner.id, req.params.id, req.body || {}))));
router.post("/pedidos/:id/aceptar", requireOwner, handle(async (req, res) => res.json(await svc.acceptOrder(req.owner.id, req.params.id, req.body || {}))));

export default router;
