import pool from "../database/db.js";
import TiendaRepository from "../repositories/tiendaRepository.js";
import { buildComputedPrices, extractOverrides, getPriceConfig } from "./productService.js";

// Precio de venta de una tienda = costo + un porcentaje (igual que el motor de precios del sistema: costo × cotización × (1 + pct / 100)).
// Es la ÚNICA fuente de ese precio: lo usan el listado de productos (para que la web lo muestre) y la creación del pedido
// (para registrar el precio real y no confiar en el que manda el navegador).

export const PRICE_TYPE_TIENDA = "precio_tienda";

// Los niveles 1–5 se redondean según price_config.round_precio_N. Un porcentaje personalizado se redondea siempre hacia arriba a esta unidad.
export const CUSTOM_ROUND_UNIT = 10;

const cents = (n) => Math.round(n * 100) / 100;

// Precio de UN producto para una tienda: { price_type, price, price_usd, pct, currency } o null si el producto no tiene costo.
// `product` necesita costo_usd y (si tiene) ovr_pct_1…ovr_pct_5, igual que los resultados de productService.
export function precioParaTienda(product, config, tienda) {
  const costoUsd = product?.costo_usd != null ? Number(product.costo_usd) : null;
  if (!costoUsd) return null;

  if (tienda.pricing_mode === "tier") {
    const nivel = buildComputedPrices(costoUsd, config, extractOverrides(product))[Number(tienda.price_tier) - 1];
    return nivel ? { price_type: PRICE_TYPE_TIENDA, price: nivel.price, price_usd: nivel.price_usd, pct: nivel.pct, currency: "ARS" } : null;
  }

  const pct = Number(tienda.custom_pct);
  const factor = 1 + pct / 100;
  const bruto = cents(costoUsd * Number(config.cotizacion_dolar || 0) * factor); // a centavos antes de redondear, para evitar 10200.000000000002 → 10210
  return {
    price_type: PRICE_TYPE_TIENDA,
    price: Math.ceil(bruto / CUSTOM_ROUND_UNIT) * CUSTOM_ROUND_UNIT,
    price_usd: costoUsd * factor,
    pct,
    currency: "ARS",
  };
}

function conPrecio(product, config, tienda) {
  const precio = precioParaTienda(product, config, tienda);
  if (!precio) return product;
  const agregar = (lista) => (Array.isArray(lista) ? [...lista, precio] : lista);
  return { ...product, prices: agregar(product.prices), ...(product.product_prices ? { product_prices: agregar(product.product_prices) } : {}) };
}

// Agrega `precio_tienda` a la lista de precios de uno o varios productos ya procesados por productService
export async function conPrecioDeTienda(resultado, tienda) {
  if (!tienda || resultado == null) return resultado;
  const config = await getPriceConfig(tienda.negocio_id);
  return Array.isArray(resultado) ? resultado.map((p) => conPrecio(p, config, tienda)) : conPrecio(resultado, config, tienda);
}

// ?tienda=<slug> en la URL: devuelve la tienda si está visible (publicada y no suspendida), si no null
export async function tiendaDeRequest(req) {
  const slug = String(req.query?.tienda || "").trim().toLowerCase();
  if (!slug) return null;
  // 42P01 = la tabla `tiendas` todavía no existe: sin tienda, los listados salen como siempre
  return new TiendaRepository().findPublicBySlug(slug).catch((e) => { if (e.code === "42P01") return null; throw e; });
}

// Reemplaza el unit_price de cada ítem del pedido por el precio real de la tienda.
// Si un producto no existe en el catálogo del negocio o no tiene costo, el pedido se rechaza: no hay forma de saber a qué precio se vendió.
export async function preciosDeItems(items, tienda, db = pool) {
  const ids = [...new Set(items.map((i) => i.product_id).filter(Boolean))];
  if (items.some((i) => !i.product_id)) throw new Error("Hay productos del pedido sin identificar");

  const { rows } = await db.query(
    `SELECT p.id, p.name, p.costo_usd,
            ppo.pct_1 AS ovr_pct_1, ppo.pct_2 AS ovr_pct_2, ppo.pct_3 AS ovr_pct_3, ppo.pct_4 AS ovr_pct_4, ppo.pct_5 AS ovr_pct_5
     FROM products p
     LEFT JOIN product_price_overrides ppo ON ppo.product_id = p.id
     WHERE p.id = ANY($1::uuid[]) AND p.negocio_id = $2`,
    [ids, tienda.negocio_id]
  );
  const porId = new Map(rows.map((r) => [r.id, r]));
  const config = await getPriceConfig(tienda.negocio_id);

  return items.map((item) => {
    const producto = porId.get(item.product_id);
    if (!producto) throw new Error(`El producto "${item.name || item.product_id}" ya no está disponible`);
    const precio = precioParaTienda(producto, config, tienda);
    if (!precio) throw new Error(`El producto "${producto.name}" no tiene precio`);
    return { ...item, unit_price: cents(precio.price) };
  });
}
