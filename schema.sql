CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ean TEXT,
  mpn TEXT,
  sku TEXT,
  name TEXT,
  brand TEXT,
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
