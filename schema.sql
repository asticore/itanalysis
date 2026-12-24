CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ean TEXT,
  mpn TEXT,
  sku TEXT,
  name TEXT,
  brand TEXT,
  lifecycle TEXT,
  extras TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_products_ean ON products(ean);
CREATE INDEX IF NOT EXISTS idx_products_mpn ON products(mpn);
CREATE INDEX IF NOT EXISTS idx_products_sku ON products(sku);

-- kind: wholesale (competitor feed) | web (competitor website, checked by button)
CREATE TABLE IF NOT EXISTS competitors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('wholesale','web')),
  domain TEXT,
  -- learned extraction recipe for web checks (JSON), reused on future checks
  recipe TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (name, kind)
);

-- our own daily feed
CREATE TABLE IF NOT EXISTS own_prices (
  product_id INTEGER NOT NULL REFERENCES products(id),
  day TEXT NOT NULL,
  price REAL NOT NULL,
  PRIMARY KEY (product_id, day)
);

-- wholesale competitor daily feeds (separate from web)
CREATE TABLE IF NOT EXISTS wholesale_prices (
  product_id INTEGER NOT NULL REFERENCES products(id),
  competitor_id INTEGER NOT NULL REFERENCES competitors(id),
  day TEXT NOT NULL,
  price REAL NOT NULL,
  PRIMARY KEY (product_id, competitor_id, day)
);

-- website prices from the "check" button
CREATE TABLE IF NOT EXISTS web_prices (
  product_id INTEGER NOT NULL REFERENCES products(id),
  competitor_id INTEGER NOT NULL REFERENCES competitors(id),
  day TEXT NOT NULL,
  price REAL NOT NULL,
  url TEXT,
  checked_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (product_id, competitor_id, day)
);

-- product pages discovered from a competitor website's sitemap
CREATE TABLE IF NOT EXISTS site_pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  competitor_id INTEGER NOT NULL REFERENCES competitors(id),
  url TEXT NOT NULL,
  gtin TEXT,
  mpn TEXT,
  sku TEXT,
  name TEXT,
  last_price REAL,
  fetched_at TEXT,
  UNIQUE (competitor_id, url)
);
CREATE INDEX IF NOT EXISTS idx_site_pages_gtin ON site_pages(competitor_id, gtin);
CREATE INDEX IF NOT EXISTS idx_site_pages_mpn ON site_pages(competitor_id, mpn);
CREATE INDEX IF NOT EXISTS idx_site_pages_sku ON site_pages(competitor_id, sku);

-- manual product add + enrichment (applied via ALTER on the live DB)
-- ALTER TABLE products ADD COLUMN description TEXT;
-- ALTER TABLE products ADD COLUMN image TEXT;
-- ALTER TABLE products ADD COLUMN specs TEXT;        -- JSON object
-- ALTER TABLE products ADD COLUMN source_url TEXT;
-- ALTER TABLE products ADD COLUMN enriched_at TEXT;

-- login throttling
CREATE TABLE IF NOT EXISTS login_fails (
  ip TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  locked_until TEXT
);

-- saved feed URLs, pulled only when the user presses Pull now / Pull all now (url contains an access token: never commit real values)
-- enabled = included in Pull all now
CREATE TABLE IF NOT EXISTS feed_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('own','wholesale')),
  competitor_id INTEGER REFERENCES competitors(id),
  url TEXT NOT NULL,
  format TEXT,            -- csv | xml | json (auto-detected if null)
  mapping TEXT,           -- JSON: our field -> feed column/tag
  enabled INTEGER NOT NULL DEFAULT 1,
  last_pulled_at TEXT,
  last_status TEXT,
  last_count INTEGER,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- one indexed page per (product, competitor); a page belongs to one product only.
-- Created automatically on first API call; listed here for reference.
CREATE TABLE IF NOT EXISTS product_pages (
  product_id INTEGER NOT NULL REFERENCES products(id),
  competitor_id INTEGER NOT NULL REFERENCES competitors(id),
  url TEXT NOT NULL,
  found_via TEXT,          -- sitemap | search | indexed | manual
  found_at TEXT DEFAULT CURRENT_TIMESTAMP,
  last_ok_at TEXT,
  manual INTEGER NOT NULL DEFAULT 0, -- 1 = set by the user; never replaced or forgotten automatically
  PRIMARY KEY (product_id, competitor_id),
  UNIQUE (competitor_id, url)
);

-- The tables below are also created automatically on first API call; listed here for reference.

-- equivalent products: rows with the same group_id are interchangeable
CREATE TABLE IF NOT EXISTS product_equivalents (
  product_id INTEGER PRIMARY KEY REFERENCES products(id),
  group_id INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_product_equivalents_group ON product_equivalents(group_id);

-- manufacturer website per brand (recipe holds searchUrl, robots cache and back-off like competitors.recipe)
CREATE TABLE IF NOT EXISTS manufacturers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  brand TEXT NOT NULL UNIQUE COLLATE NOCASE,
  domain TEXT,
  recipe TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- the product's page on its manufacturer's site, reused on later lookups
CREATE TABLE IF NOT EXISTS manufacturer_pages (
  product_id INTEGER PRIMARY KEY REFERENCES products(id),
  manufacturer_id INTEGER NOT NULL REFERENCES manufacturers(id),
  url TEXT NOT NULL,
  checked_at TEXT,
  manual INTEGER NOT NULL DEFAULT 0 -- 1 = set by the user; a suggested page never replaces it
);

-- every page url in a manufacturer's sitemap
CREATE TABLE IF NOT EXISTS manufacturer_site_pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  manufacturer_id INTEGER NOT NULL REFERENCES manufacturers(id),
  url TEXT NOT NULL,
  gtin TEXT, mpn TEXT, sku TEXT, name TEXT,
  UNIQUE (manufacturer_id, url)
);

-- user-defined dashboard columns and their values
CREATE TABLE IF NOT EXISTS custom_columns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  label TEXT NOT NULL UNIQUE COLLATE NOCASE,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS product_custom_values (
  product_id INTEGER NOT NULL REFERENCES products(id),
  column_id INTEGER NOT NULL REFERENCES custom_columns(id),
  value TEXT NOT NULL,
  PRIMARY KEY (product_id, column_id)
);

-- small app settings, e.g. dash_columns: JSON list of visible dashboard column keys
CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT);

-- products a manufacturer lookup did not find; the bulk manufacturer index skips them for 7 days
CREATE TABLE IF NOT EXISTS manufacturer_misses (
  product_id INTEGER PRIMARY KEY REFERENCES products(id),
  manufacturer_id INTEGER NOT NULL,
  tried_at TEXT NOT NULL
);

-- when a brand's website was last looked for automatically (References > Find brand websites); found = host or NULL
CREATE TABLE IF NOT EXISTS manufacturer_discovery (
  brand TEXT PRIMARY KEY COLLATE NOCASE,
  tried_at TEXT NOT NULL,
  found TEXT
);

-- one row per website (www. dropped): next free request slot, robots Crawl-delay, consecutive 5xx count,
-- extra gap after a block (slow, ms) and blocks since it last behaved well (strikes)
CREATE TABLE IF NOT EXISTS site_throttle (host TEXT PRIMARY KEY, next_at INTEGER NOT NULL DEFAULT 0, gap_ms INTEGER NOT NULL DEFAULT 0, errs INTEGER NOT NULL DEFAULT 0, slow INTEGER NOT NULL DEFAULT 0, strikes INTEGER NOT NULL DEFAULT 0, paused_until INTEGER NOT NULL DEFAULT 0, on_day TEXT, used INTEGER NOT NULL DEFAULT 0);

-- pages the user said are not this product: never linked to it again
CREATE TABLE IF NOT EXISTS page_rejects (product_id INTEGER NOT NULL, competitor_id INTEGER NOT NULL, url TEXT NOT NULL, PRIMARY KEY (product_id, competitor_id, url));

-- products searched for on a website without luck; bulk pulls skip them for 3 days
CREATE TABLE IF NOT EXISTS web_misses (product_id INTEGER NOT NULL, competitor_id INTEGER NOT NULL, tried_at TEXT NOT NULL, PRIMARY KEY (product_id, competitor_id));

CREATE INDEX IF NOT EXISTS idx_own_prices_day ON own_prices(day);
CREATE INDEX IF NOT EXISTS idx_web_prices_day ON web_prices(day);
CREATE INDEX IF NOT EXISTS idx_wholesale_prices_day ON wholesale_prices(day);
CREATE INDEX IF NOT EXISTS idx_site_pages_competitor ON site_pages(competitor_id);
CREATE INDEX IF NOT EXISTS idx_web_misses_competitor ON web_misses(competitor_id, tried_at);
