import { Router } from "express";
import CashService from "../services/cashService.js";
import { requireAuth } from "./authRoutes.js";

const router = Router();
const svc = new CashService();

// Crear movimiento
router.post("/", requireAuth, async (req, res) => {
  const { type, amount } = req.body;

  if (!type || !amount) {
    return res.status(400).json({ message: "Datos incompletos" });
  }

  try {
    const result = await svc.create(req.body, req.user.warehouse_id, req.user.negocio_id, req.user.id);
    return res.status(201).json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ message: err.message });
    console.error("Error POST /cash:", err);
    return res.status(500).json({ message: "Error interno" });
  }
});

// Listar
router.get("/", requireAuth, async (req, res) => {
  const { from, to, personal, todo } = req.query;
  const esTodo = todo === "true" && req.user.role === "superadmin";
  const userId      = esTodo ? null : (personal === "true" ? req.user.id : null);
  const warehouseId = esTodo ? null : (userId ? null : (req.user.warehouse_id || null));
  const result = await svc.getAll({ from, to, warehouseId, negocioId: req.user.negocio_id, userId });
  return res.status(200).json(result);
});

// Obtener uno
router.get("/:id", requireAuth, async (req, res) => {
  const result = await svc.getById(req.params.id);
  if (!result) return res.status(404).json({ message: "No encontrado" });

  return res.status(200).json(result);
});

export default router;
