-- Plataforma de tiendas con marca propia (subdominios <slug>.oncepuntosmayorista.com)
-- Es idempotente: se puede correr más de una vez. No modifica ninguna tabla existente salvo el índice de web_orders (solo agrega).
--
-- tienda_owners : cuentas de quienes arman su tienda (sistema de sesión propio, distinto del personal y de los clientes de la web)
-- tiendas       : una tienda por cuenta. Los pedidos de la tienda se identifican con web_orders.sitio_origen = tiendas.slug

CREATE TABLE IF NOT EXISTS tienda_owners (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name          text NOT NULL,
  email         text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamp without time zone NOT NULL DEFAULT now(),
  updated_at    timestamp without time zone NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS tienda_owners_email_uq ON tienda_owners (lower(email));

CREATE TABLE IF NOT EXISTS tiendas (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id     uuid NOT NULL UNIQUE REFERENCES tienda_owners(id) ON DELETE CASCADE,
  -- Negocio dueño del catálogo y de la lista de precios (Oncepuntos: 00000000-0000-0000-0000-000000000001)
  negocio_id   uuid NOT NULL REFERENCES negocios(id),
  slug         text NOT NULL,
  name         text NOT NULL,
  -- Claves en S3 (carpeta sites/<slug>/), se sirven por CloudFront
  logo_key     text,
  banner_key   text,
  accent       text NOT NULL DEFAULT '#1f6f5c',
  accent2      text NOT NULL DEFAULT '#7bc8a4',
  -- Precio de la tienda = costo + porcentaje. 'tier' usa el porcentaje del nivel 1–5 de price_config; 'custom' uno propio
  pricing_mode text NOT NULL DEFAULT 'tier',
  price_tier   smallint DEFAULT 2,
  custom_pct   numeric(7,2),
  -- published: lo decide el dueño. suspended: lo decide el personal y tiene prioridad (la tienda deja de verse y de recibir pedidos)
  published    boolean NOT NULL DEFAULT false,
  suspended    boolean NOT NULL DEFAULT false,
  created_at   timestamp without time zone NOT NULL DEFAULT now(),
  updated_at   timestamp without time zone NOT NULL DEFAULT now(),
  CONSTRAINT tiendas_slug_format  CHECK (slug ~ '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$' AND char_length(slug) BETWEEN 3 AND 30),
  CONSTRAINT tiendas_pricing_mode CHECK (pricing_mode IN ('tier', 'custom')),
  CONSTRAINT tiendas_price_tier   CHECK (price_tier IS NULL OR price_tier BETWEEN 1 AND 5),
  CONSTRAINT tiendas_custom_pct   CHECK (custom_pct IS NULL OR (custom_pct >= 1 AND custom_pct <= 500)),
  CONSTRAINT tiendas_pricing_data CHECK (
    (pricing_mode = 'tier'   AND price_tier IS NOT NULL) OR
    (pricing_mode = 'custom' AND custom_pct IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS tiendas_slug_uq ON tiendas (slug);

-- Para las métricas de cada tienda (filtran web_orders por sitio_origen)
CREATE INDEX IF NOT EXISTS web_orders_sitio_origen_idx ON web_orders (sitio_origen, created_at) WHERE sitio_origen IS NOT NULL;
