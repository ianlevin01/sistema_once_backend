-- Pedidos de las tiendas de la plataforma que esperan la aceptación del vendedor.
-- Es idempotente: se puede correr más de una vez. Requiere migration_tiendas.sql (usa la tabla `tiendas`).
-- No modifica ninguna tabla existente.
--
-- Un pedido que llega desde una tienda NO entra a web_orders (o sea, no se ve en el sistema interno) hasta que el vendedor lo acepta
-- desde su panel. Mientras tanto vive acá, con los productos y los precios ya calculados por el servidor. Al aceptarlo se crea el pedido
-- web de siempre (web_orders con sitio_origen = slug) y se guarda su id en web_order_id.
--
-- Sin claves foráneas a customers ni a web_orders a propósito: si el sistema interno borra un cliente o un pedido web, esta tabla no lo traba.

CREATE TABLE IF NOT EXISTS tienda_pedidos (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tienda_id         uuid NOT NULL REFERENCES tiendas(id) ON DELETE CASCADE,
  -- pendiente: esperando que el vendedor lo acepte · aceptado: ya está en el sistema (ver web_order_id)
  estado            text NOT NULL DEFAULT 'pendiente',
  -- Cliente con sesión (customers.id), o los datos del invitado: el cliente se crea recién al aceptar, igual que antes se creaba al pedir
  customer_id       uuid,
  customer_name     text,
  customer_email    text,
  customer_phone    text,
  customer_locality text,
  observaciones     text,
  -- [{ product_id, code, name, quantity, unit_price }]: el precio es el de la tienda al momento de pedir
  items             jsonb NOT NULL,
  -- Datos de envío del pedido (mismo formato que recibe POST /api/web-orders), o NULL si retira en el local
  shipping          jsonb,
  total             numeric(12,2) NOT NULL DEFAULT 0,
  web_order_id      uuid,
  created_at        timestamp without time zone NOT NULL DEFAULT now(),
  updated_at        timestamp without time zone NOT NULL DEFAULT now(),
  accepted_at       timestamp without time zone,
  CONSTRAINT tienda_pedidos_estado CHECK (estado IN ('pendiente', 'aceptado')),
  CONSTRAINT tienda_pedidos_items_array CHECK (jsonb_typeof(items) = 'array')
);

-- Listado del panel de cada tienda (más recientes primero)
CREATE INDEX IF NOT EXISTS tienda_pedidos_tienda_idx ON tienda_pedidos (tienda_id, created_at DESC);
-- Para saber qué pedidos web ya pasaron por esta tabla
CREATE INDEX IF NOT EXISTS tienda_pedidos_web_order_idx ON tienda_pedidos (web_order_id) WHERE web_order_id IS NOT NULL;
