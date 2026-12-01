import { Router } from "express";
import { requireAuth } from "./authRoutes.js";
import TiendaService, { ApiError } from "../services/tiendaService.js";

// Tiendas de la plataforma, vistas desde el sistema interno (personal) y desde la web pública de cada tienda.
const router = Router();
const svc = new TiendaService();

function fail(res, err) {
  if (err instanceof ApiError) return res.status(err.status).json({ message: err.message, code: err.code });
  console.error("[tiendas]", err);
  return res.status(500).json({ message: "Error interno", code: "server_error" });
}
const handle = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) { fail(res, err); }
};

// ── Pública: cómo se ve una tienda ─────────────────────────────────────────────
// La usa la web de la tienda (<slug>.oncepuntosmayorista.com) para ponerse el nombre, el logo, el banner y los colores
router.get("/publico/:slug", handle(async (req, res) => {
  res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=300");
  res.json(await svc.publicConfig(req.params.slug));
}));

// Un :id que no es un UUID no puede existir: se responde 404 en vez de dejar que la base de datos falle
router.param("id", (req, res, next, id) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return res.status(404).json({ message: "Tienda no encontrada.", code: "not_found" });
  next();
});

// ── Personal (admin y superadmin) ──────────────────────────────────────────────
const soloAdmin = (req, res, next) => {
  if (req.user?.role !== "admin" && req.user?.role !== "superadmin") {
    return res.status(403).json({ message: "No tenés permiso para administrar las tiendas." });
  }
  next();
};

router.get("/", requireAuth, soloAdmin, handle(async (req, res) => {
  const { q, estado, limit, offset } = req.query;
  res.json(await svc.listForStaff({ q, estado, limit, offset }));
}));

router.get("/:id", requireAuth, soloAdmin, handle(async (req, res) => res.json(await svc.getForStaff(req.params.id))));
router.get("/:id/pedidos", requireAuth, soloAdmin, handle(async (req, res) => res.json(await svc.ordersOfTienda(req.params.id, { limit: req.query.limit }))));

// Suspender / reactivar, publicar / despublicar, cambiar el porcentaje o el nombre
router.patch("/:id", requireAuth, soloAdmin, handle(async (req, res) => res.json(await svc.updateForStaff(req.params.id, req.body || {}))));

export default router;
