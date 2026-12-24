import { analyse } from './clean.js';
import {
  alnum, tokensOf, hasDigit, normGtin, PRODUCT_TYPES, stem, productType, slugTokens, brandSlug, buildMatcher,
  namedIn, notNew, wordsAgree, siblingIn, codePatterns, hasOurBrand, isOurCode, matchDoubt,
} from './match.js';

const today = () => new Date().toISOString().slice(0, 10);
// the business day that price rows are stamped with (site timezone, not UTC)
const feedDay = (env) => new Date().toLocaleDateString('en-CA', { timeZone: env.TZ || 'Australia/Sydney' });
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

const median = (arr) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// lowest + median of the rest (everything except the lowest)
const stats = (prices) => {
  if (!prices.length) return { low: null, median: null, medianRest: null, count: 0 };
  const s = [...prices].sort((a, b) => a - b);
  // median of all prices; only meaningful with two or more, so a single price has none
  return { low: s[0], median: s.length > 1 ? median(s) : null, medianRest: median(s.slice(1)), count: s.length };
};

// text searches use instr(lower(column), text): D1 refuses LIKE patterns over 50 bytes, which a pasted product name reaches.
// SQLite's lower() only changes A-Z, so this does too
const lowerAscii = (v) => String(v).replace(/[A-Z]/g, (c) => c.toLowerCase());
const has = (cols, param) => `(${cols.map((c) => `instr(lower(${c}), ${param}) > 0`).join(' OR ')})`;

const clean = (v) => (v == null ? null : String(v).trim() || null);
const num = (v) => {
  const n = parseFloat(String(v ?? '').replace(/[^0-9.,-]/g, '').replace(/,(\d{2})$/, '.$1').replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
};

// finds the product a feed row is about. Codes are compared without case, and barcodes without leading zeros.
// Our own feed goes by our SKU first: two of our products can share a barcode (a bundle and its unit). A supplier's own
// SKU says little, so supplier rows go by barcode and part number first, and their part number may be what we call SKU.
function productIndex(products, own) {
  const idx = new Map();
  const keys = (r) => {
    const g = normGtin(r.ean), m = clean(r.mpn)?.toLowerCase(), s = clean(r.sku)?.toLowerCase();
    return { e: g && g.length >= 7 && `e:${g}`, m: m && `m:${m}`, s: s && `s:${s}`, x: m && `s:${m}` };
  };
  const find = (r) => {
    const k = keys(r);
    for (const key of own ? [k.s, k.m, k.e] : [k.e, k.m, k.x, k.s]) {
      const ref = key && idx.get(key);
      // our feed lists this product under another SKU of ours: it is a different product that shares a code
      if (ref && !(own && ref.ours && k.s && ref.s && ref.s !== k.s)) return ref;
    }
    return null;
  };
  const register = (ref, r) => { const k = keys(r); if (!ref.s) ref.s = k.s; for (const key of [k.e, k.m, k.s]) if (key && !idx.has(key)) idx.set(key, ref); };
  for (const p of products) register({ id: p.id, ours: !p.added_via }, p);
  return { find, register };
}

// an uploaded chunk: product ids are preloaded once, blank product fields are filled, writes go out in batches
async function upload(env, body) {
  const { kind, competitor_id, rows } = body;
  const day = body.day || feedDay(env);
  if (!['own', 'wholesale'].includes(kind)) return json({ error: 'kind must be own|wholesale' }, 400);
  if (kind === 'wholesale' && !competitor_id) return json({ error: 'competitor_id required' }, 400);
  let ok = 0, skipped = 0, unmatched = 0;
  // find() gives a product ref { id }; id stays null until a new product is inserted
  const { find, register } = productIndex((await env.DB.prepare('SELECT id, ean, mpn, sku, added_via FROM products ORDER BY id').all()).results, kind === 'own');
  const fills = [], created = [], priced = [];
  for (const raw of rows || []) {
    const r = {
      ean: clean(raw.ean), mpn: clean(raw.mpn), sku: clean(raw.sku),
      name: clean(raw.name), brand: clean(raw.brand),
    };
    const price = num(raw.price);
    if (price == null || !(r.ean || r.mpn || r.sku)) { skipped++; continue; }
    let ref = find(r);
    // own feed creates products; competitor feeds only attach to known ones
    if (!ref && kind !== 'own') { unmatched++; continue; }
    if (!ref) { ref = { id: null, ours: true, ins: r }; created.push(ref); }
    else if (ref.id != null) {
      // fill in blanks only
      fills.push(env.DB
        .prepare(
          `UPDATE products SET ean = COALESCE(ean, ?), mpn = COALESCE(mpn, ?), sku = COALESCE(sku, ?),
           name = COALESCE(name, ?), brand = COALESCE(brand, ?) WHERE id = ?`
        )
        .bind(r.ean, r.mpn, r.sku, r.name, r.brand, ref.id));
    }
    register(ref, r);
    priced.push({ ref, price });
    ok++;
  }
  for (let i = 0; i < created.length; i += 100) {
    const part = created.slice(i, i + 100);
    const res = await env.DB.batch(part.map(({ ins }) =>
      env.DB.prepare('INSERT INTO products (ean, mpn, sku, name, brand) VALUES (?,?,?,?,?)').bind(ins.ean, ins.mpn, ins.sku, ins.name, ins.brand)));
    part.forEach((ref, j) => { ref.id = res[j].meta.last_row_id; });
  }
  const stmts = [...fills, ...priced.map(({ ref, price }) =>
    kind === 'own'
      ? env.DB.prepare('INSERT OR REPLACE INTO own_prices (product_id, day, price) VALUES (?,?,?)').bind(ref.id, day, price)
      : env.DB
          .prepare('INSERT OR REPLACE INTO wholesale_prices (product_id, competitor_id, day, price) VALUES (?,?,?,?)')
          .bind(ref.id, competitor_id, day, price))];
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return json({ ok, skipped, unmatched, day });
}

// the dashboard loads every matching product up to this many (feeds can hold thousands)
const DASH_MAX = 20000;

async function dashboard(env, url) {
  await ensureLifecycle(env);
  const day = url.searchParams.get('day') || feedDay(env);
  const q = clean(url.searchParams.get('q'));
  const text = q && lowerAscii(q);
  // all=1 also lists manual products that have no own price for this day (own = null)
  const all = url.searchParams.get('all') === '1';
  // brand: exact (case-insensitive) brand name; NO_BRAND lists products without one
  const brand = clean(url.searchParams.get('brand'));
  // added=1: only products a feed or retail site added to the list (shown even without our price)
  const added = url.searchParams.get('added') === '1';
  const prodsQ = env.DB
    .prepare(
      `SELECT p.id, p.ean, p.mpn, p.sku, p.name, p.brand, p.image, p.description, p.specs, p.added_via, p.lifecycle, o.price AS own, o.day AS ownDay
       FROM products p ${all || added ? 'LEFT' : ''} JOIN (
         SELECT product_id, price, MAX(day) AS day FROM own_prices WHERE day <= ?1 AND day >= date(?1, '-${OWN_DAYS} days') GROUP BY product_id
       ) o ON o.product_id = p.id
       WHERE (?2 IS NULL OR ${has(['p.name', 'p.ean', 'p.mpn', 'p.sku', 'p.brand', 'p.description'], '?2')})
         AND (?3 IS NULL OR (?3 = ?4 AND (p.brand IS NULL OR TRIM(p.brand) = '')) OR TRIM(p.brand) = ?3 COLLATE NOCASE)
         AND (?5 = 0 OR p.added_via IS NOT NULL)
       ORDER BY COALESCE(p.name, p.description) LIMIT ${DASH_MAX}`
    )
    .bind(day, text, brand, NO_BRAND, added ? 1 : 0);
  const group = (rows) => {
    const m = new Map();
    for (const r of rows) (m.get(r.product_id) || m.set(r.product_id, []).get(r.product_id)).push(r.price);
    return m;
  };
  // read together: the database is far from the Worker, so every extra round trip is felt
  const [prods, web, whole, eqRows, ownDay, columns, custom, pageRows, mfrPages, mfrBrands, webCount, cleanRows, sitesRes, ppUrls] = await Promise.all([
    prodsQ.all(),
    webLatest(env, day),
    env.DB.prepare(`SELECT product_id, competitor_id, price, MAX(day) AS day FROM wholesale_prices WHERE day <= ?1 AND day >= date(?1, '-${OWN_DAYS} days') GROUP BY product_id, competitor_id`).bind(day).all(),
    // equivalents: prices of the other products in each product's group, same day
    env.DB.prepare('SELECT product_id, group_id FROM product_equivalents').all(),
    ownLatest(env, day),
    listColumns(env),
    customValues(env),
    // indexed product pages per product, on websites that still have a domain
    env.DB
      .prepare(
        `SELECT pp.product_id, COUNT(*) AS n FROM product_pages pp JOIN competitors c ON c.id = pp.competitor_id
         WHERE c.kind = 'web' AND c.domain IS NOT NULL AND TRIM(c.domain) != '' GROUP BY pp.product_id`
      )
      .all(),
    env.DB.prepare('SELECT product_id, url FROM manufacturer_pages').all(),
    env.DB.prepare("SELECT LOWER(TRIM(brand)) AS b FROM manufacturers WHERE domain IS NOT NULL AND TRIM(domain) != ''").all(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM competitors WHERE ${WEB_WITH_DOMAIN}`).first(),
    env.DB.prepare('SELECT product_id, key, text, num, unit, raw FROM product_spec_clean').all(),
    env.DB.prepare(`SELECT id, name, domain FROM competitors WHERE ${WEB_WITH_DOMAIN} ORDER BY name`).all(),
    env.DB.prepare('SELECT product_id, competitor_id, url FROM product_pages').all(),
  ]);
  // prices from pages that may not be our product are counted, but kept out of lowest, median and undercut
  const ownNow = new Map(ownDay.results.map((r) => [r.product_id, r.price]));
  const prodBy = new Map(prods.results.map((p) => [p.id, p]));
  const doubts = new Map(), webDay = new Map();
  const sound = web.results.filter((r) => {
    if (doubtOf(prodBy.get(r.product_id), r, ownNow.get(r.product_id))) { doubts.set(r.product_id, (doubts.get(r.product_id) || 0) + 1); return false; }
    if (!(webDay.get(r.product_id) > r.day)) webDay.set(r.product_id, r.day);
    return true;
  });
  const w = group(sound), h = group(whole.results);
  const ppBy = new Map();
  for (const r of ppUrls.results) (ppBy.get(r.product_id) || ppBy.set(r.product_id, {}).get(r.product_id))[r.competitor_id] = r.url;
  const mfrUrlBy = new Map(mfrPages.results.map((r) => [r.product_id, r.url]));
  const cleanBy = new Map();
  for (const r of cleanRows.results) (cleanBy.get(r.product_id) || cleanBy.set(r.product_id, []).get(r.product_id)).push(r);
  const pagesBy = new Map(pageRows.results.map((r) => [r.product_id, r.n]));
  const mfrPageSet = new Set(mfrPages.results.map((r) => r.product_id));
  const mfrBrandSet = new Set(mfrBrands.results.map((r) => r.b));
  const groupBy = new Map(eqRows.results.map((r) => [r.product_id, r.group_id]));
  const members = new Map();
  for (const r of eqRows.results) (members.get(r.group_id) || members.set(r.group_id, []).get(r.group_id)).push(r.product_id);
  const ownBy = ownNow;
  const equivOf = (id) => {
    const g = groupBy.get(id);
    if (g == null) return null;
    const others = members.get(g).filter((x) => x !== id);
    return {
      count: others.length,
      ownLow: lowest(others.map((x) => ownBy.get(x))),
      webLow: lowest(others.flatMap((x) => w.get(x) || [])),
      wholesaleLow: lowest(others.flatMap((x) => h.get(x) || [])),
    };
  };
  const out = prods.results.map(({ description, specs, ...p }) => {
    const ws = stats(w.get(p.id) || []), hs = stats(h.get(p.id) || []);
    const sp = parseSpecs(specs) || {};
    // cleaned values count only while the original value is unchanged
    const clean = {};
    for (const r of cleanBy.get(p.id) || []) {
      if (sp[r.key] !== undefined && String(sp[r.key]) === r.raw) clean[r.key] = { t: r.text, n: r.num, u: r.unit };
    }
    return {
      ...p,
      // most products have only a description from the feed; enough of it to recognise the product
      description: p.name ? null : (description || '').slice(0, 160) || null,
      clean,
      type: productType(description || p.name),
      specs: sp,
      pages: pagesBy.get(p.id) || 0,
      mfrPage: mfrPageSet.has(p.id),
      mfrUrl: mfrUrlBy.get(p.id) || null,
      sitePages: ppBy.get(p.id) || {},
      mfrSite: !!p.brand && mfrBrandSet.has(p.brand.trim().toLowerCase()),
      web: ws, wholesale: hs,
      webDay: webDay.get(p.id) || null,
      doubts: doubts.get(p.id) || 0,
      equiv: equivOf(p.id),
      custom: custom.get(p.id) || {},
      // web: the lowest website price is below the median of all website prices (needs 2+ prices)
      webUndercut: ws.median != null && ws.low < ws.median,
      // wholesale: someone is cheaper than us
      wholesaleUndercut: p.own != null && hs.low != null && hs.low < p.own,
    };
  });
  // the newest day we have prices of our own for, so the page can say when it is not showing today's
  const priceDay = ownDay.results.reduce((d, r) => (r.day > d ? r.day : d), '') || null;
  return json({ day, priceDay, products: out, truncated: out.length >= DASH_MAX, columns, webSites: webCount?.n || 0, sites: sitesRes.results });
}


// How often each website retailer is below the market (median of all website prices for that product that day)
// and how often it is the lowest. Only product-days with 2+ website prices count.
async function retailerOdds(env, url) {
  const days = Math.max(0, parseInt(url.searchParams.get('days') || '0', 10) || 0);
  const since = days ? new Date(Date.now() - days * 86400000).toISOString().slice(0, 10) : '';
  const [all, products, own, comps] = await Promise.all([
    env.DB.prepare(
      `SELECT w.product_id, w.competitor_id, w.day, w.price, w.url, COALESCE(pp.manual, 0) AS manual FROM web_prices w
       LEFT JOIN product_pages pp ON pp.product_id = w.product_id AND pp.competitor_id = w.competitor_id WHERE w.day >= ?`
    ).bind(since).all(),
    productsForMatching(env), ownLatest(env, feedDay(env)),
    env.DB.prepare("SELECT id, name, domain FROM competitors WHERE kind = 'web' ORDER BY name").all(),
  ]);
  // a wrong page would make its shop look like the cheapest, or everyone else look cheap
  const prodBy = new Map(products.map((p) => [p.id, p])), ownBy = new Map(own.results.map((r) => [r.product_id, r.price]));
  const rows = { results: all.results.filter((r) => !doubtOf(prodBy.get(r.product_id), r, ownBy.get(r.product_id))) };
  const groups = new Map();
  for (const r of rows.results) {
    const k = r.product_id + '|' + r.day;
    (groups.get(k) || groups.set(k, []).get(k)).push(r);
  }
  const t = new Map(comps.results.map((c) => [c.id, { id: c.id, name: c.name, domain: c.domain, priced: 0, compared: 0, below: 0, lowest: 0 }]));
  let marketPoints = 0;
  for (const g of groups.values()) {
    for (const r of g) { const x = t.get(r.competitor_id); if (x) x.priced++; }
    if (g.length < 2) continue;
    marketPoints++;
    const prices = g.map((r) => r.price);
    const med = median(prices), low = Math.min(...prices);
    for (const r of g) {
      const x = t.get(r.competitor_id);
      if (!x) continue;
      x.compared++;
      if (r.price < med) x.below++;
      if (r.price === low && low < med) x.lowest++;
    }
  }
  const out = [...t.values()].map((x) => ({
    ...x,
    belowPct: x.compared ? x.below / x.compared : null,
    lowestPct: x.compared ? x.lowest / x.compared : null,
  }));
  return json({ days, marketPoints, retailers: out });
}

const NO_BRAND = '(none)';
// web competitors that have a usable domain (a cleared domain is null or blank)
const WEB_WITH_DOMAIN = "kind = 'web' AND domain IS NOT NULL AND TRIM(domain) != ''";

// every brand with its product count, for the dashboard brand filter
async function brands(env) {
  const rows = (
    await env.DB
      .prepare(
        `SELECT TRIM(brand) AS brand, COUNT(*) AS n FROM products WHERE brand IS NOT NULL AND TRIM(brand) != ''
         GROUP BY TRIM(brand) COLLATE NOCASE ORDER BY TRIM(brand) COLLATE NOCASE`
      )
      .all()
  ).results;
  const none = await env.DB
    .prepare("SELECT COUNT(*) AS n FROM products WHERE brand IS NULL OR TRIM(brand) = ''")
    .first();
  return json({ brands: rows, noBrand: none.n, noBrandValue: NO_BRAND });
}

// specs are stored as JSON text; hand them out as an object
const parseSpecs = (s) => {
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};
const productRow = (p) => ({ ...p, specs: parseSpecs(p.specs), extras: parseSpecs(p.extras) });

async function productDetail(env, id, url) {
  await ensureLifecycle(env);
  const day = url.searchParams.get('day') || feedDay(env);
  const p = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
  if (!p) return json({ error: 'not found' }, 404);
  const [own, web, whole, comps, pages, equivalents, columns, custom, mfr, mfrPage, cats] = await Promise.all([
    env.DB.prepare('SELECT day, price FROM own_prices WHERE product_id = ? ORDER BY day DESC LIMIT 60').bind(id).all(),
    env.DB
      .prepare(
        `SELECT w.day, w.price, w.url, w.checked_at, c.id AS competitor_id, c.name, c.domain
         FROM web_prices w JOIN competitors c ON c.id = w.competitor_id
         WHERE w.product_id = ? ORDER BY w.day DESC, w.price LIMIT 400`
      )
      .bind(id).all(),
    env.DB
      .prepare(
        `SELECT w.day, w.price, c.id AS competitor_id, c.name
         FROM wholesale_prices w JOIN competitors c ON c.id = w.competitor_id
         WHERE w.product_id = ? ORDER BY w.day DESC, w.price LIMIT 400`
      )
      .bind(id).all(),
    env.DB.prepare('SELECT id, name, kind, domain FROM competitors ORDER BY name').all(),
    env.DB
      .prepare('SELECT competitor_id, url, found_via, found_at, last_ok_at, manual FROM product_pages WHERE product_id = ?')
      .bind(id).all(),
    equivalentsOf(env, id, day),
    listColumns(env),
    customValues(env, id),
    manufacturerFor(env, clean(p.brand)),
    env.DB.prepare('SELECT url, checked_at FROM manufacturer_pages WHERE product_id = ?').bind(id).first(),
    loadCategories(env),
  ]);
  const byHand = new Map(pages.results.map((r) => [r.competitor_id, r.manual]));
  const ownNow = own.results.find((r) => r.day <= day)?.price;
  const webRows = web.results.map((r) => ({ ...r, doubt: doubtOf(p, { ...r, manual: byHand.get(r.competitor_id) }, ownNow) }));
  return json({
    day, product: productRow(p), own: own.results, web: webRows, wholesale: whole.results,
    competitors: comps.results, pages: pages.results,
    equivalents, columns, custom: custom.get(id) || {},
    manufacturer: mfr ? mfrOut(mfr) : null, manufacturerPage: mfrPage || null,
    category: cats.find((c) => c.id === p.category_id) || null, categories: cats.map((c) => ({ id: c.id, name: c.name })),
  });
}

// ---------- web price checker ----------
// A recipe is learned per domain and saved on competitors.recipe:
// { searchUrl: "https://x.com/search?q={q}", linkPattern: "/product", priceSelector?: "regex", method: "jsonld|meta|regex" }
// It also carries robots: {fetchedAt, disallow, crawlDelay} and blockedUntil (ISO) after a back-off.
// priceSpot: where the price sits on this site's pages (see readSpot); urlStyle: {brands, categories} learned on Index.

const SEARCH_GUESSES = ['/search?q={q}', '/search?query={q}', '/?s={q}&post_type=product', '/catalogsearch/result/?q={q}', '/search?type=product&q={q}'];
const BLOCK_STATUS = [429, 403, 503];
const DEFAULT_BLOCK_MS = 6 * 3600 * 1000;
const ROBOTS_TTL_MS = 24 * 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// honest identification: who we are and how to reach the operator
const uaHeaders = (env) => ({
  'user-agent': `ITAnalysisPriceBot/1.0 (price comparison; contact: ${env.CONTACT || 'set CONTACT var'})`,
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'en-AU,en;q=0.9',
});

// thrown when a site signals it does not want us right now
class Blocked extends Error {
  constructor(status, ms, why) {
    super(`blocked: ${why || `HTTP ${status}`}`);
    this.blocked = true;
    this.ms = ms;
  }
}

// the slot for this site is too far away (another tab or button is using it): nothing was requested, try again later
class Busy extends Error {
  constructor(host) {
    super(`${host} is still being read by another check. Nothing was sent; try again in a minute.`);
    this.busy = true;
    this.userError = true;
  }
}

// this site has had its requests for today: nothing was requested
class DayLimit extends Busy {
  constructor(env, host) {
    super(host);
    this.message = `Today's request limit for ${host} is used up, so it does not block us. Nothing was sent; carry on tomorrow.`;
    this.limit = true;
    const [h, m] = new Date().toLocaleTimeString('en-GB', { timeZone: env.TZ || 'Australia/Sydney' }).split(':').map(Number);
    this.until = new Date(Date.now() + (24 * 60 - h * 60 - m) * 60000).toISOString();
  }
}

const MIN_BLOCK_MS = 60 * 1000;
const MAX_BLOCK_MS = 7 * 24 * 3600 * 1000;
const MAX_REPEAT_BLOCK_MS = 72 * 3600 * 1000;
// how long to stay away: what the site asked for, else 6h, doubled each time it blocks us again soon after (max 72h)
const retryMs = (ra, strikes = 1) => {
  const ms = ra == null ? NaN : /^\s*\d+\s*$/.test(ra) ? +ra * 1000 : Date.parse(ra) - Date.now();
  if (Number.isFinite(ms) && ms > 0) return Math.min(MAX_BLOCK_MS, Math.max(MIN_BLOCK_MS, ms));
  return Math.min(MAX_REPEAT_BLOCK_MS, DEFAULT_BLOCK_MS * 2 ** Math.max(0, strikes - 1));
};

// ---------- shared per-site pacing ----------
// One row per site in D1 (www or not is the same site). Every page fetch reserves the next free slot there, so two tabs,
// a double click or Check-all during a bulk pull still reach a site one request at a time, spaced by at least its Crawl-delay.
//   errs    consecutive 5xx answers; three in a row pause the site for an hour
//   slow    extra ms between requests after a block; shrinks with every good answer
//   strikes blocks since the site last behaved well; each one doubles the pause
//   paused_until  nothing is sent before this time (ms). Kept per site, so a shop listed twice, or as shop and brand, is paused once for all
//   on_day, used  requests sent today; a site gets at most DAY_LIMIT a day, fewer while it has recently blocked us
const DAY_LIMIT = 600, DAY_LIMIT_CAREFUL = 150;
const MAX_SLOT_WAIT_MS = 65000; // above the largest gap (60s), so a slot is never used early
// every request waits: 1-4s before the first one to a site that was left alone, then 5-10s (random) between requests to it
const GAP_MIN_MS = 5000, GAP_SPREAD_MS = 5000, LEAD_MIN_MS = 1000, LEAD_SPREAD_MS = 3000;
const SERVER_ERR_PAUSE_MS = 3600 * 1000;
const SLOW_FIRST_MS = 3000, SLOW_MAX_MS = 15000, SLOW_DECAY_MS = 150;
const FETCH_TIMEOUT_MS = 20000;
// two first requests after a deploy can both find a column missing; the second one to add it has nothing left to do
const alterTable = (env, sql) => env.DB.prepare(sql).run().catch((e) => { if (!/duplicate column/i.test(e.message)) throw e; });
let throttleReady = false;
async function ensureThrottle(env) {
  if (throttleReady) return;
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS site_throttle (host TEXT PRIMARY KEY, next_at INTEGER NOT NULL DEFAULT 0, gap_ms INTEGER NOT NULL DEFAULT 0, errs INTEGER NOT NULL DEFAULT 0)').run();
  const cols = (await env.DB.prepare('PRAGMA table_info(site_throttle)').all()).results.map((c) => c.name);
  for (const k of ['slow', 'strikes', 'paused_until', 'used']) {
    if (!cols.includes(k)) await alterTable(env, `ALTER TABLE site_throttle ADD COLUMN ${k} INTEGER NOT NULL DEFAULT 0`);
  }
  if (!cols.includes('on_day')) await alterTable(env, 'ALTER TABLE site_throttle ADD COLUMN on_day TEXT');
  throttleReady = true;
}
const throttleHost = (url) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; } };

// remember a site's robots.txt Crawl-delay so every later request waits that long (written only when it changed)
const savedGaps = new Map();
async function setSiteGap(env, host, crawlDelaySec) {
  const ms = Math.min(60000, Math.round((crawlDelaySec || 0) * 1000));
  if (!host || savedGaps.get(host) === ms) return;
  await ensureThrottle(env);
  await env.DB.prepare('INSERT INTO site_throttle (host, gap_ms) VALUES (?1, ?2) ON CONFLICT(host) DO UPDATE SET gap_ms = ?2').bind(host, ms).run();
  savedGaps.set(host, ms);
}

// wait for this site's next free slot (the random gap above + any slow-down, or its Crawl-delay if longer)
async function paceHost(env, url) {
  const host = throttleHost(url);
  if (!host) return;
  await ensureThrottle(env);
  const now = Date.now();
  const base = Math.round(GAP_MIN_MS + Math.random() * GAP_SPREAD_MS);
  const lead = now + Math.round(LEAD_MIN_MS + Math.random() * LEAD_SPREAD_MS);
  const row = await env.DB.prepare(
    `INSERT INTO site_throttle (host, next_at, on_day, used) VALUES (?1, ?8 + ?3, ?5, 1)
     ON CONFLICT(host) DO UPDATE SET next_at = MAX(next_at, ?8) + MAX(gap_ms, ?3 + slow),
       used = CASE WHEN on_day = ?5 THEN used + 1 ELSE 1 END, on_day = ?5
     WHERE next_at <= ?2 + ?4 AND paused_until <= ?2
       AND (on_day IS NOT ?5 OR used < CASE WHEN strikes > 0 THEN ?6 ELSE ?7 END)
     RETURNING next_at, gap_ms, slow`
  ).bind(host, now, base, MAX_SLOT_WAIT_MS, feedDay(env), DAY_LIMIT_CAREFUL, DAY_LIMIT, lead).first();
  if (!row) {
    const why = await env.DB.prepare('SELECT paused_until, next_at FROM site_throttle WHERE host = ?').bind(host).first();
    if (why?.paused_until > now) throw new Blocked(0, why.paused_until - now, 'the site asked us to back off');
    throw why && why.next_at <= now + MAX_SLOT_WAIT_MS ? new DayLimit(env, host) : new Busy(host);
  }
  const wait = row.next_at - Math.max(row.gap_ms || 0, base + (row.slow || 0)) - now;
  if (wait > 0) await sleep(wait);
}

// after an answer: a run of server errors slows the site, then pauses it; a good answer resets the count.
// The next request also waits a moment after the answer arrived, so a slow site is not asked again straight away.
async function noteResponse(env, url, status) {
  const host = throttleHost(url);
  if (!host) return;
  if (status >= 500) {
    const row = await env.DB.prepare('UPDATE site_throttle SET errs = errs + 1, next_at = MAX(next_at, ?2) + 30000 WHERE host = ?1 RETURNING errs').bind(host, Date.now()).first();
    if (row && row.errs >= 3) {
      await env.DB.prepare('UPDATE site_throttle SET errs = 0, paused_until = ? WHERE host = ?').bind(Date.now() + SERVER_ERR_PAUSE_MS, host).run();
      throw new Blocked(status, SERVER_ERR_PAUSE_MS, status === 504 ? 'no answer three times in a row' : `HTTP ${status} three times in a row`);
    }
  } else if (status < 400) {
    await env.DB.prepare(
      `UPDATE site_throttle SET errs = 0, strikes = CASE WHEN slow <= ?3 THEN 0 ELSE strikes END,
         slow = MAX(0, slow - ?3), next_at = MAX(next_at, ?2) WHERE host = ?1`
    ).bind(host, Date.now() + 1000, SLOW_DECAY_MS).run();
  }
}

// the site pushed back: slow it down for later, and work out how long to stay away
async function blockedBy(env, url, status, retryAfter, why) {
  const row = await env.DB
    .prepare('UPDATE site_throttle SET strikes = strikes + 1, slow = MIN(?2, MAX(?3, slow * 2)) WHERE host = ?1 RETURNING strikes')
    .bind(throttleHost(url), SLOW_MAX_MS, SLOW_FIRST_MS).first();
  const ms = retryMs(retryAfter, row?.strikes || 1);
  await env.DB.prepare('UPDATE site_throttle SET paused_until = MAX(paused_until, ?) WHERE host = ?').bind(Date.now() + ms, throttleHost(url)).run();
  return new Blocked(status, ms, why);
}

// a "200 OK" that is really a bot wall (Cloudflare, Incapsula, PerimeterX, DataDome, captcha pages)
const CHALLENGE_TITLE = /<title[^>]*>\s*(just a moment|attention required|access denied|pardon our interruption|are you a (human|robot)|security check|verify you are (a )?human|request blocked|you have been blocked|checking your browser|robot check|human verification)/i;
// not listed: "challenge-platform" and "cf-turnstile", which Cloudflare also puts in ordinary pages (contact forms, bot scoring)
const CHALLENGE_MARK = /cf-browser-verification|_Incapsula_Resource|px-captcha|captcha-delivery\.com|id="challenge-form"/i;
function looksChallenged(html) {
  if (CHALLENGE_TITLE.test(html.slice(0, 6000))) return true;
  return html.length < 40000 && CHALLENGE_MARK.test(html) && !/ld\+json|itemprop=["']price/i.test(html);
}

// the one way a retail or manufacturer site is asked for anything: paced, honest user agent, time limit, back-off honoured
async function siteFetch(env, url, timeoutMs = FETCH_TIMEOUT_MS) {
  await paceHost(env, url);
  let r;
  try {
    r = await fetch(url, { headers: uaHeaders(env), redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), cf: { cacheTtl: 0 } });
  } catch (e) {
    if (e.name !== 'TimeoutError') throw e;
    await noteResponse(env, url, 504); // some sites block by never answering: three in a row pause the site
    throw new Error(`no answer within ${timeoutMs / 1000}s ${url}`);
  }
  if (BLOCK_STATUS.includes(r.status) || r.headers.has('retry-after')) {
    throw await blockedBy(env, url, r.status, r.headers.get('retry-after'));
  }
  return r;
}

async function get(env, url) {
  const r = await siteFetch(env, url);
  if (!r.ok) {
    await noteResponse(env, url, r.status);
    const e = new Error(`${r.status} ${url}`);
    e.status = r.status;
    throw e;
  }
  const html = await r.text();
  if (looksChallenged(html)) throw await blockedBy(env, url, 200, null, 'bot check page instead of the product page');
  await noteResponse(env, url, r.status);
  return { html, url: r.url };
}

// the active back-off until (ISO) for a competitor, or null
const activeBlock = (c) => {
  const until = c.recipe ? JSON.parse(c.recipe).blockedUntil : null;
  return until && Date.parse(until) > Date.now() ? until : null;
};

// table: 'competitors' (default) or 'manufacturers'; both keep robots + back-off in recipe
const SITE_TABLES = new Set(['competitors', 'manufacturers']);
const siteTable = (t) => (SITE_TABLES.has(t) ? t : 'competitors');

async function saveBlock(env, competitorId, e, table) {
  const t = siteTable(table);
  const until = new Date(Date.now() + e.ms).toISOString();
  await env.DB.prepare(`UPDATE ${t} SET recipe = json_set(COALESCE(recipe, '{}'), '$.blockedUntil', ?) WHERE id = ?`).bind(until, competitorId).run();
  return until;
}

// wraps a one-shot fetch step so a block is saved and reported instead of thrown
async function guard(env, competitorId, fn, table) {
  try {
    return await fn();
  } catch (e) {
    if (!e.blocked) throw e;
    return { blocked: true, until: await saveBlock(env, competitorId, e, table) };
  }
}

const baseOf = (c) => {
  const d = c.domain.trim().replace(/\/+$/, '');
  return d.startsWith('http') ? d : `https://${d}`;
};

// robots.txt: the group naming our bot if there is one, else the * group; plus the sitemap addresses it lists
const BOT_NAME = 'itanalysispricebot';
function parseRobots(txt) {
  const groups = []; // { agents, disallow, allow, crawlDelay }
  const sitemaps = [];
  let g = null, lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    const val = line.slice(i + 1).trim();
    if (key === 'sitemap') { if (val) sitemaps.push(val); continue; }
    if (key === 'user-agent') {
      if (!lastWasAgent) groups.push(g = { agents: [], disallow: [], allow: [], crawlDelay: 0 });
      g.agents.push(val.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!g) continue;
    if (key === 'disallow' && val) g.disallow.push(val);
    if (key === 'allow' && val) g.allow.push(val);
    if (key === 'crawl-delay') g.crawlDelay = Math.max(g.crawlDelay, parseFloat(val) || 0);
  }
  const mine = groups.filter((x) => x.agents.includes(BOT_NAME));
  const use = mine.length ? mine : groups.filter((x) => x.agents.includes('*'));
  return {
    disallow: use.flatMap((x) => x.disallow),
    allow: use.flatMap((x) => x.allow),
    crawlDelay: Math.max(0, ...use.map((x) => x.crawlDelay)),
    sitemaps: sitemaps.slice(0, 50),
  };
}

// one paced request for robots.txt. No robots.txt (4xx) allows everything; one that cannot be read (server error,
// no answer) allows nothing until it is tried again an hour later.
async function fetchRobots(env, base, timeoutMs) {
  const url = `${base}/robots.txt`;
  let rules = { disallow: ['/'], allow: [], crawlDelay: 0, sitemaps: [], failed: true };
  let found = false;
  try {
    const r = await siteFetch(env, url, timeoutMs);
    const text = r.ok ? await r.text() : '';
    await noteResponse(env, url, r.status);
    found = r.ok;
    if (r.ok) rules = parseRobots(text);
    else if (r.status >= 400 && r.status < 500) rules = { disallow: [], allow: [], crawlDelay: 0, sitemaps: [] };
  } catch (e) {
    if (e.blocked || e.busy) throw e;
  }
  const robots = { fetchedAt: new Date().toISOString(), ...rules, found };
  await setSiteGap(env, throttleHost(base), robots.crawlDelay);
  return robots;
}

const ROBOTS_FAIL_TTL_MS = 3600 * 1000;
// the saved copy is used for 24h. needSitemaps: a copy saved before sitemap addresses were kept is read again
async function loadRobots(env, comp, base, { needSitemaps = false, fresh = false } = {}) {
  const recipe = comp.recipe ? JSON.parse(comp.recipe) : {};
  const old = recipe.robots;
  if (old && !fresh && !(needSitemaps && !old.sitemaps) && Date.now() - Date.parse(old.fetchedAt) < (old.failed ? ROBOTS_FAIL_TTL_MS : ROBOTS_TTL_MS)) {
    await setSiteGap(env, throttleHost(base), old.crawlDelay);
    return old;
  }
  const robots = await fetchRobots(env, base);
  recipe.robots = robots;
  comp.recipe = JSON.stringify(recipe); // keep the in-memory row in step with the saved one
  await env.DB.prepare(`UPDATE ${siteTable(comp._table)} SET recipe = json_set(COALESCE(recipe, '{}'), '$.robots', json(?)) WHERE id = ?`)
    .bind(JSON.stringify(robots), comp.id).run();
  return robots;
}

// robots.txt sitemap lines as full addresses
const robotsSitemaps = (robots, base) =>
  (robots.sitemaps || []).map((x) => { try { return new URL(x, base).href; } catch { return null; } }).filter(Boolean);

// Google-style rule: prefix match, '*' wildcard, trailing '$' anchors the end
const ruleToRe = (rule) => {
  const end = rule.endsWith('$');
  const body = end ? rule.slice(0, -1) : rule;
  const src = body.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp('^' + src + (end ? '$' : ''));
};

// the longest matching rule decides; Allow wins a tie
function allowed(robots, url) {
  if (!robots) return true;
  const u = new URL(url);
  const path = u.pathname + u.search;
  const longest = (rules) => (rules || []).reduce((n, rule) => (rule.length > n && ruleToRe(rule).test(path) ? rule.length : n), 0);
  const no = longest(robots.disallow);
  return !no || longest(robots.allow) >= no;
}

const markFetched = (env, id) =>
  env.DB.prepare('UPDATE site_pages SET fetched_at = ? WHERE id = ?').bind(new Date().toISOString(), id).run();

const saveWebPrice = (env, productId, competitorId, price, url) =>
  env.DB
    .prepare('INSERT OR REPLACE INTO web_prices (product_id, competitor_id, day, price, url) VALUES (?,?,?,?,?)')
    .bind(productId, competitorId, feedDay(env), price, url)
    .run();

// ---------- price extraction ----------
// Each hit says where on the page the price was found ("spot"); the spot that works for a site is saved
// on its recipe (recipe.priceSpot) and tried first on later pulls.
//   { type: 'jsonld' }                               JSON-LD Product offers.price
//   { type: 'meta', name: 'product:price:amount' }   <meta property=... content=...>
//   { type: 'itemprop' }                             microdata itemprop="price"
//   { type: 'attr', attr: 'data-price-amount' }      a data-* attribute holding the number
//   { type: 'css', tag: 'span', cls: 'price' }       first <tag class="... cls ..."> whose text is a price
const PRICE_META = ['product:price:amount', 'og:price:amount'];
const PRICE_ATTRS = ['data-price-amount', 'data-product-price', 'data-price'];
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stripTags = (s) => s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/gi, ' ');
// a price as shown on a page: "$1,234.50", "1234.50", "AU$ 99"
// crossed-out prices, percentages, "save $20" and "was $99" are not the price; an amount with a $ beats a bare number
const AMOUNT = '(\\d{1,3}(?:,\\d{3})+(?:\\.\\d{1,2})?|\\d+(?:\\.\\d{1,2})?)(?![\\d.,]*\\s*%)(?!\\d)';
const textPrice = (s) => {
  const t = stripTags(s.replace(/<(del|s|strike)\b[^>]*>[\s\S]*?<\/\1>/gi, ' '))
    .replace(/\b(was|rrp|save|saving|you save|off|list price|normally)\b[:\s]*(?:AUD|AU)?\s*\$?\s*[\d,.]+/gi, ' ');
  const m = t.match(new RegExp(`(?:\\$|AUD)\\s*${AMOUNT}`, 'i')) || t.match(new RegExp(AMOUNT));
  return m ? num(m[1].replace(/,/g, '')) : null;
};

// Product objects of a page's structured data, each with where it sits: 'top' (the page's own product), 'variant'
// (a size or colour of it), 'other' (related, similar, accessories) or 'list' (inside a product list)
function ldProducts(html) {
  const out = [];
  let group = false;
  const walk = (o, ctx) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) return o.forEach((x) => walk(x, ctx));
    const t = [].concat(o['@type'] || []).map(String);
    if (t.some((x) => /^(Product|IndividualProduct|ProductModel|ProductGroup)$/i.test(x))) out.push({ node: o, ctx });
    if (t.some((x) => /^ProductGroup$/i.test(x))) group = true;
    const list = t.some((x) => /^(ItemList|OfferCatalog|SearchResultsPage|CollectionPage)$/i.test(x));
    for (const [k, v] of Object.entries(o)) {
      if (k === 'offers' && ctx !== 'list') { [].concat(v || []).forEach((x) => x?.itemOffered && walk(x.itemOffered, 'variant')); continue; }
      walk(v, list && ctx === 'top' ? 'list'
        : /^(hasVariant|model|isVariantOf)$/.test(k) && ctx === 'top' ? 'variant'
        : /^(isRelatedTo|isSimilarTo|isAccessoryOrSparePartFor|isConsumableFor)$/.test(k) ? 'other' : ctx);
    }
  };
  jsonLdBlocks(html).forEach((b) => walk(b, 'top'));
  return Object.assign(out, { group });
}
// the price in an Offer / AggregateOffer (or a list of them); amounts in another currency are not used
function offerPrice(o) {
  if (!o || typeof o !== 'object') return null;
  if (Array.isArray(o)) { for (const x of o) { const n = offerPrice(x); if (n) return n; } return null; }
  if (o.priceCurrency && !/^(AUD|A\$|AU\$|\$)$/i.test(String(o.priceCurrency).trim())) return null;
  const direct = num(o.price ?? o.lowPrice);
  if (direct) return direct;
  const specs = [].concat(o.priceSpecification || []).filter((x) => x && !/list|strike|srp|msrp/i.test(String(x.priceType || '')));
  return offerPrice(specs) || offerPrice(o.offers);
}
const ldIds = (o) => ['gtin', 'gtin14', 'gtin13', 'gtin12', 'gtin8', 'ean', 'mpn', 'sku', 'productID'].map((k) => o[k]).filter((v) => v != null && typeof v !== 'object').map(String);
// p: the product we want the price of, when the caller knows it. Its own variant wins; a related product's price is never used.
function jsonLdPrice(html, p) {
  const all = ldProducts(html);
  if (!all.length) {
    // no Product on the page: any price in the structured data, but not one from a list
    let hit = null;
    const walk = (o) => {
      if (hit || !o || typeof o !== 'object') return;
      if (Array.isArray(o)) return o.forEach(walk);
      if (/ItemList|OfferCatalog/i.test([].concat(o['@type'] || []).join(' '))) return;
      if (o.price != null || o.lowPrice != null) hit = offerPrice(o);
      Object.values(o).forEach(walk);
    };
    jsonLdBlocks(html).forEach(walk);
    return hit;
  }
  const own = all.filter((x) => x.ctx === 'top' || x.ctx === 'variant').map((x) => ({ ...x, price: offerPrice(x.node.offers) || offerPrice({ ...x.node, offers: null }) }));
  if (p) {
    // one Product whose offers are its sizes or colours (listed directly, or inside an AggregateOffer)
    for (const x of own) for (const o of [].concat(x.node.offers || []).flatMap((q) => [q, ...[].concat(q?.offers || [])])) if (o && ldIds(o).concat(o.itemOffered ? ldIds(o.itemOffered) : []).some((v) => isOurCode(p, v))) { const n = offerPrice(o); if (n) return n; }
    const mine = own.find((x) => x.price && ldIds(x.node).some((v) => isOurCode(p, v)));
    if (mine) return mine.price;
  }
  const top = own.find((x) => x.ctx === 'top' && x.price);
  if (top) return top.price;
  const variants = [...new Set(own.filter((x) => x.price).map((x) => x.price))];
  return variants.length === 1 || !p ? variants[0] ?? null : null; // several prices and none is ours: not a guess we make
}

function readSpot(html, spot, p) {
  switch (spot?.type) {
    case 'jsonld':
      return jsonLdPrice(html, p);
    case 'meta': {
      const n = reEsc(spot.name);
      const m = html.match(new RegExp(`${n}["'][^>]*content=["']([^"']+)`, 'i')) ||
        html.match(new RegExp(`content=["']([^"']+)["'][^>]*${n}`, 'i'));
      return m ? num(m[1]) : null;
    }
    case 'itemprop': {
      const m = html.match(/itemprop=["']price["'][^>]*content=["']([^"']+)/i) ||
        html.match(/content=["']([^"']+)["'][^>]*itemprop=["']price["']/i) ||
        html.match(/itemprop=["']price["'][^>]*>([^<]+)</i);
      return m ? textPrice(m[1]) : null;
    }
    case 'attr': {
      const m = html.match(new RegExp(`${reEsc(spot.attr)}=["']([\\d.,]+)["']`, 'i'));
      return m ? num(m[1].replace(/,/g, '')) : null;
    }
    case 'css': {
      // tag '*' (typed by hand as ".price") matches any element; the closing tag must be the same one
      const any = spot.tag === '*';
      const tag = any ? '([a-z][a-z0-9]*)' : reEsc(spot.tag);
      const re = new RegExp(
        `<${tag}\\b[^>]*class=["'][^"']*\\b${reEsc(spot.cls)}\\b[^"']*["'][^>]*>([\\s\\S]{0,300}?)</${any ? '\\1' : tag}>`, 'i');
      const m = html.match(re);
      return m ? textPrice(any ? m[2] : m[1]) : null;
    }
    case 'regex': {
      try {
        const m = html.match(new RegExp(spot.regex));
        return m ? num(m[1] ?? m[0]) : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

// last resort: the first element whose class names a price ("price", "product-price", "Price-amount")
function guessCssSpot(html) {
  const re = /<(span|div|p|strong|b|ins|bdi|h[1-6])\b[^>]*class=["']([^"']*price[^"']*)["'][^>]*>([\s\S]{0,300}?)<\/\1>/gi;
  for (const m of html.matchAll(re)) {
    if (/\b(was|old|regular|rrp|strike|save|saving|compare)\b/i.test(m[2])) continue;
    const cls = m[2].split(/\s+/).find((k) => /price/i.test(k));
    if (!cls) continue;
    const price = textPrice(m[3]);
    if (price) return { price, spot: { type: 'css', tag: m[1].toLowerCase(), cls } };
  }
  return null;
}

const spotLabel = (s) =>
  !s ? null
    : s.type === 'jsonld' ? 'JSON-LD offers.price'
    : s.type === 'meta' ? `<meta ${s.name}>`
    : s.type === 'itemprop' ? 'itemprop="price"'
    : s.type === 'attr' ? `[${s.attr}]`
    : s.type === 'css' ? `${s.tag}.${s.cls}`
    : s.type === 'regex' ? 'custom regex'
    : s.type;

// price from a page: the site's saved spot first, then the usual places in order of reliability.
// guess allows class-name (css) spots; it is off for pages that may list several products (search results).
// p: the product the price is for (picks the right variant)
function priceFromHtml(html, recipe, guess = false, p = null) {
  const tries = [];
  if (recipe?.priceSpot?.type && (guess || recipe.priceSpot.type !== 'css')) tries.push(recipe.priceSpot);
  if (recipe?.method === 'regex' && recipe.priceRegex) tries.push({ type: 'regex', regex: recipe.priceRegex });
  tries.push({ type: 'jsonld' }, ...PRICE_META.map((name) => ({ type: 'meta', name })), { type: 'itemprop' },
    ...PRICE_ATTRS.map((attr) => ({ type: 'attr', attr })));
  for (const spot of tries) {
    const price = readSpot(html, spot, p);
    if (price) return { price, method: spot.type, spot };
  }
  const g = guess ? guessCssSpot(html) : null;
  return g ? { price: g.price, method: 'css', spot: g.spot } : null;
}

const sameSpot = (a, b) => !!a && !!b && ['type', 'name', 'attr', 'tag', 'cls', 'regex'].every((k) => (a[k] ?? null) === (b[k] ?? null));

// save where this site's price lives so the next pull reads it first; no write when it is already saved
// known: the spot the caller's copy of the recipe holds, so an unchanged one costs no query
async function rememberPriceSpot(env, competitorId, spot, known) {
  if (!spot || spot.type === 'regex' || sameSpot(known, spot)) return;
  const row = await env.DB.prepare('SELECT recipe FROM competitors WHERE id = ?').bind(competitorId).first();
  if (!row) return;
  const recipe = row.recipe ? JSON.parse(row.recipe) : {};
  if (sameSpot(recipe.priceSpot, spot) || (recipe.manual || []).some((k) => k === 'priceSpot' || k === 'priceRegex')) return;
  recipe.priceSpot = { ...spot, label: spotLabel(spot), learnedAt: new Date().toISOString() };
  if (recipe.method !== 'regex') recipe.method = spot.type;
  await env.DB.prepare('UPDATE competitors SET recipe = ? WHERE id = ?').bind(JSON.stringify(recipe), competitorId).run();
}

function productLinks(html, base, pattern, max = 5) {
  const links = new Set();
  for (const m of html.matchAll(/href=["']([^"'#]+)["']/gi)) {
    try {
      const u = new URL(m[1], base);
      if (u.host !== new URL(base).host) continue;
      if (pattern ? u.pathname.includes(pattern) : /product|\/p\/|\.html$|\/item/i.test(u.pathname)) links.add(u.href);
    } catch {}
  }
  return [...links].slice(0, max);
}

// ---------- product page check: search results, categories, "featured" and other listing pages are never a SKU's page ----------
// path segments that mark a listing anywhere in the path
const LISTING_SEGMENT = /\/(search|searchresults?|catalogsearch|results?|product-tags?|product-keywords?|product-categor(y|ies)|product-brands?|categor(y|ies)|tags?|brands?|compare|wishlist|cart|checkout|account)(\/|$|\.|-results?)/i;
// marketing / grouped listings: a path segment that starts with one of these words
const LISTING_WORD = /\/(featured|specials?|deals?|on-?sale|sale|clearance|new-?arrivals?|new-?products|best-?sellers?|top-?sellers?|popular|trending|promotions?|promos?|offers?|hot-?deals?|bargains?|outlet|recommended)([-_/.]|$)/i;
// a last segment that is a whole-shop listing
const LISTING_LAST = /\/(shop|store|products?|collections?|all|index|list|listing|items?|range)\/?$/i;
const LISTING_PARAMS = new Set(['q', 's', 'query', 'search', 'search_query', 'searchterm', 'searchtext', 'keyword', 'keywords', 'term', 'text', 'filter', 'filters', 'sort', 'sortby', 'orderby', 'order', 'dir', 'page', 'pagenumber', 'limit', 'cat', 'category', 'categoryid', 'manufacturer', 'brand', 'post_type', 'type']);

// true when a url is a search / category / listing page, not a single product's page
function isListingUrl(u) {
  let x;
  try { x = new URL(u); } catch { return true; }
  const path = x.pathname.toLowerCase();
  if (path === '/' || path === '') return true;
  // shopify-style collection urls are product pages when they end in /products/<handle>
  const productHandle = /\/products?\/[^/]+\/?$/i.test(path) && !LISTING_LAST.test(path);
  if (/\/collections?\//i.test(path) && !productHandle) return true;
  if (LISTING_SEGMENT.test(path) || LISTING_WORD.test(path) || LISTING_LAST.test(path)) return true;
  for (const [k, v] of x.searchParams) {
    const key = k.toLowerCase();
    if (LISTING_PARAMS.has(key)) return true;
    // opencart / php routes: index.php?route=product/search, product/category
    if (key === 'route' && /search|category|manufacturer|special/i.test(v)) return true;
  }
  return false;
}

// json-ld blocks of a page, parsed (unparseable blocks are skipped)
function jsonLdBlocks(html) {
  const out = [];
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { out.push(JSON.parse(m[1])); } catch {}
  }
  return out;
}

// what a page's structured data says it is. Products nested as variants of one product group count as one product.
function pageShape(html) {
  const shape = { products: 0, listed: 0, group: false, list: false, ids: [] };
  const keys = new Set();
  const typesOf = (o) => [].concat(o['@type'] || []).map(String);
  // ctx: 'top' | 'variant' (variants, related / similar products) | 'list' (inside an ItemList)
  const walk = (o, ctx) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) return o.forEach((x) => walk(x, ctx));
    const t = typesOf(o);
    const isList = t.some((x) => /^(ItemList|OfferCatalog|SearchResultsPage|CollectionPage)$/i.test(x));
    if (isList && ctx === 'top') shape.list = true;
    if (t.some((x) => /^ProductGroup$/i.test(x)) && ctx === 'top') shape.group = true;
    if (t.some((x) => /^(Product|IndividualProduct|ProductModel)$/i.test(x))) {
      if (ctx === 'list') shape.listed++;
      else if (ctx === 'top') {
        const own = [];
        for (const k of ['gtin', 'gtin14', 'gtin13', 'gtin12', 'gtin8', 'ean', 'mpn', 'sku', 'productID']) {
          if (o[k] != null && typeof o[k] !== 'object') own.push({ k, v: String(o[k]) });
        }
        shape.ids.push(...own);
        // the same product described twice (theme + plugin) counts once
        keys.add(own.map((x) => alnum(x.v)).find(Boolean) || alnum(o.name) || `#${keys.size}`);
        shape.products = keys.size;
      }
    }
    for (const [k, v] of Object.entries(o)) {
      let next = ctx;
      if (isList && ctx === 'top') next = 'list';
      if (/^(hasVariant|isVariantOf|isRelatedTo|isSimilarTo|isAccessoryOrSparePartFor|isConsumableFor|model)$/.test(k)) next = 'variant';
      walk(v, next);
    }
  };
  for (const b of jsonLdBlocks(html)) walk(b, 'top');
  return shape;
}

const countMatches = (s, re) => (s.match(re) || []).length;

// is this fetched page the single product page for p? -> { ok, reason }
// A listing is never a product page. Then the evidence is read from strong to weak: the page's own structured codes, its
// heading and address, and last its text, where a code only counts next to a label or when the heading agrees. A page that
// merely mentions our code (related products, "compatible with", "replaces") is not our product's page.
// maker: the manufacturer's own site, where a mention anywhere is enough
function productPageVerdict(html, url, p, { maker = false } = {}) {
  const no = (reason) => ({ ok: false, reason });
  if (isListingUrl(url)) return no('search, category or listing url');
  const shape = pageShape(html);
  // a list of products with no single main product (a related-products list beside one product is fine)
  if (shape.list && !shape.group && !shape.products) return no('page is a product list');
  if (shape.products > 1 && !shape.group) return no(`page lists ${shape.products} products`);
  const microProducts = countMatches(html, /itemtype=["']https?:\/\/schema\.org\/Product["']/gi);
  if (!shape.products && microProducts > 2) return no(`page lists ${microProducts} products`);

  const words = (x) => tokensOf(decodeEntities(stripTags(x || '')));
  const slug = slugTokens(url);
  const h1 = words(html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1]);
  const main = ldProducts(html).filter((x) => x.ctx === 'top').map((x) => x.node);
  const names = [h1, words(typeof main[0]?.name === 'string' ? main[0].name : ''), words(metaContent(html, 'og:title')), words(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]), slug].filter((t) => t.length);
  const named = names.map((t) => namedIn(p, t)).find(Boolean) || null;
  const used = [names[0], slug].map((t) => t && notNew(p, t)).find(Boolean);
  if (used) return no(`page ${used.reason}`);

  // structured codes: the page's own product, or one of its variants
  const ean = normGtin(p.ean), codes = [p.mpn, p.sku].map(alnum).filter(Boolean);
  const offers = main.flatMap((x) => [].concat(x.offers || [])).filter((x) => x && typeof x === 'object').flatMap(ldIds);
  const variants = shape.group || main.length ? ldProducts(html).filter((x) => x.ctx === 'variant').flatMap((x) => ldIds(x.node)) : [];
  const micro = ['mpn', 'sku', 'gtin13', 'gtin'].map((k) => html.match(new RegExp(`itemprop=["']${k}["'][^>]*?(?:content=["']([^"']+)|>\\s*([^<]+)<)`, 'i'))).map((m) => m && (m[1] || m[2])).filter(Boolean);
  const ids = [...shape.ids.map((x) => x.v), ...offers, ...variants, ...(microProducts <= 1 ? micro : [])];
  const idMatch = ids.some((v) => isOurCode(p, v));

  if (named && !named.ok && !(idMatch && named.kind === 'part')) return no(`page ${named.reason}`);
  if (!idMatch && !named?.ok) {
    const other = siblingIn(p, h1) || siblingIn(p, slug);
    if (other) return no(`page is for another model (${other})`);
    for (const { k, v } of shape.ids) {
      if (/gtin|ean/i.test(k) && ean && (normGtin(v) || '').length >= 11 && normGtin(v) !== ean) return no('page barcode belongs to another product');
      const mpn = alnum(v);
      if (k === 'mpn' && mpn.length >= 4 && hasDigit(mpn) && codes.length && !codes.some((c) => c.includes(mpn) || mpn.includes(c))) return no('page part number belongs to another product');
    }
    const pats = codePatterns(p);
    if (pats.length || codes.length || ean) {
      const any = pats.length ? pats.join('|') : codes.concat(ean || []).map(reEsc).join('|');
      const text = decodeEntities(stripTags(html.replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' '))).toLowerCase();
      const LABEL = '(?:mpn|sku|part|model|code|mfr|mfg|item|ean|gtin|barcode|upc|p\\/n)';
      const labelled = new RegExp(`\\b${LABEL}\\b[^.;|]{0,30}?(?:${any})`).test(text) ||
        new RegExp(`"[a-z_ ]*(?:mpn|sku|part_?number|model|gtin|barcode|ean)[a-z0-9_ ]*"\\s*:\\s*"(?:${any})"`, 'i').test(html);
      if (!labelled && !new RegExp(any).test(text)) return no('page does not mention our identifier');
      const title = [...h1, ...slug];
      if (!maker && !wordsAgree(p, title) && !(labelled && hasOurBrand(p, title))) return no('page only mentions our identifier in passing');
    }
  }
  const og = /<meta[^>]+(?:property|name)=["']og:type["'][^>]+content=["'](?:og:)?product/i.test(html) ||
    /<meta[^>]+content=["'](?:og:)?product["'][^>]+(?:property|name)=["']og:type["']/i.test(html);
  if (shape.products || shape.group || og || microProducts === 1 || idMatch || namedIn(p, slug)?.ok) return { ok: true };
  return no('no product page signals (structured data, og:type product or identifier in url)');
}

// ---------- sitemap discovery ----------
const SITEMAP_CAP = 100000;   // stored pages per site
const PRODUCT_PATH = /product|\/p\/|\/item|\.html$/i;
const isChildSitemap = (u) => /\.xml(\.gz)?$/i.test(new URL(u).pathname);
const isProductSitemap = (u) => { const x = new URL(u); return /product/i.test(x.pathname + x.search); };
const isNonProductSitemap = (u) => { const x = new URL(u); return NON_PRODUCT_SITEMAP.test(x.pathname) || /[?&]type=(categor|brand|page|news|blog|tag)/i.test(x.search); };
const childSitemaps = (xml, locs) => (/<sitemapindex/i.test(xml) ? locs : locs.filter(isChildSitemap));
// identifiers are stored normalized: gtin digits only without leading zeros (normGtin), mpn/sku lowercase
const normText = (v) => clean(v)?.toLowerCase() || null;

async function fetchXml(env, url) {
  const r = await siteFetch(env, url, 30000);
  if (!r.ok) {
    await noteResponse(env, url, r.status);
    throw new Error(`${r.status} ${url}`);
  }
  let body = r.body;
  if (new URL(url).pathname.toLowerCase().endsWith('.gz')) body = body.pipeThrough(new DecompressionStream('gzip'));
  const text = await new Response(body).text();
  if (/^\s*<(!doctype html|html)/i.test(text) && looksChallenged(text)) throw await blockedBy(env, url, 200, null, 'bot check page instead of the sitemap');
  await noteResponse(env, url, r.status);
  return text;
}

const sitemapLocs = (xml) => [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, '&'));

// ---------- narrowing sitemap urls to our products before anything is fetched ----------
// A sitemap url is only crawled when its slug (and sitemap title, if any) looks like one of our products:
//   identifier in the url (sku / mpn / ean)                      -> always a candidate
//   otherwise brand (40) + product type (25) + model words (30 each, max 2), and
//   when the site puts brands in its urls the brand must be there; same for product types.
// Strict crawl wants two signals (score >= 55, e.g. "hp" + "mouse"); the loose option takes one.
const NON_PRODUCT_URL = /\/(product-keyword|product-tag|tags?|brands?|category|categories|search|blog|news|articles?|pages?)(\/|$)/i;
const NON_PRODUCT_SITEMAP = /(^|[/_-])(tags?|categor(y|ies)|cats?|brands?|articles?|blogs?|news|posts?|pages?)([/_.-]|\d)/i;
const STRICT_SCORE = 55;
const LOOSE_SCORE = 25;
const ID_SCORE = 100;
const productsForMatching = async (env) =>
  (await env.DB.prepare('SELECT id, brand, sku, mpn, ean, description, name FROM products').all()).results;

// page urls with the title some sitemaps carry (<image:title>, <news:title>, <title>)
function sitemapEntries(xml) {
  const out = [];
  for (const m of xml.matchAll(/<url>([\s\S]*?)<\/url>/gi)) {
    const loc = m[1].match(/<loc>\s*([^<\s]+)\s*<\/loc>/i);
    if (!loc) continue;
    const t = m[1].match(/<(?:image:|news:)?title>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/(?:image:|news:)?title>/i);
    out.push({ url: loc[1].replace(/&amp;/g, '&'), title: t ? decodeEntities(t[1]).trim().slice(0, 200) || null : null });
  }
  return out.length ? out : sitemapLocs(xml).map((url) => ({ url, title: null }));
}

// what a stored page url is: a listing (category, tag, blog, search...), a product, or something else.
// Product: a product-style path, a product-named sitemap, or a long slug carrying a digit (model or code).
function pageKind(pathname, inProductSitemap = false) {
  if (NON_PRODUCT_URL.test(pathname) || isListingUrl('https://x.invalid' + pathname)) return 'listing';
  if (inProductSitemap || PRODUCT_PATH.test(pathname)) return 'product';
  const slug = pathname.split('/').filter(Boolean).pop() || '';
  const words = slug.replace(/\.[a-z]+$/i, '').split('-').filter(Boolean);
  if (words.length >= 3 && words.some(hasDigit)) return 'product';
  return 'other';
}

// does this sitemap look like a product catalogue? decided from url structure alone
function sitemapVerdict(total, productLike, sitemapCount) {
  if (!total) {
    return { lists: false, note: sitemapCount ? 'The sitemap lists no pages on this site, so there is nothing to index.' : 'No sitemap found (robots.txt and /sitemap.xml gave nothing). This site may not list products in a sitemap; use site search instead.' };
  }
  if (productLike >= 20 && productLike / total >= 0.2) return { lists: true, note: `${productLike.toLocaleString('en-AU')} of ${total.toLocaleString('en-AU')} URLs look like product pages.` };
  return { lists: false, note: `Only ${productLike.toLocaleString('en-AU')} of ${total.toLocaleString('en-AU')} URLs look like product pages (no product sitemap, product paths or product-style slugs). This site may not list products.` };
}

// ---------- resumable sitemap indexing ----------
// A big site (index of indexes, hundreds of child sitemaps) cannot be read in one Worker request: each request
// may make only so many subrequests (50 on the free plan, 1000 on paid) and must finish in reasonable time.
// So one press reads as many sitemaps as the budget allows, saves where it got to (sitemap_progress) and the
// next press carries on. Nothing continues by itself.
const SITEMAP_DEPTH_MAX = 4;
const SITEMAP_FAIL_KEEP = 40;
const SITEMAP_TIME_MS = 90000;
// product-style names win: product-sitemap.xml, sitemap_products_1.xml, sitemap-items, catalog, shop, Woo/Shopify/Magento/BigCommerce (?type=products)
const PRODUCT_SITEMAP_HINT = /product|(^|[^a-z])items?([^a-z]|$)|catalog|merch|goods|(^|[^a-z])(shop|store)([^a-z]|$)|(^|[^a-z])sku([^a-z]|$)|variant|listing/i;
let sitemapProgressReady = false;
async function ensureSitemapProgress(env) {
  if (sitemapProgressReady) return;
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS sitemap_progress (
       site_table TEXT NOT NULL,
       site_id INTEGER NOT NULL,
       state TEXT NOT NULL,
       updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
       PRIMARY KEY (site_table, site_id))`
  ).run();
  sitemapProgressReady = true;
}

// 3 = product-named, 2 = neutral (sitemap1.xml, nested index), 0 = blog/page/category/tag/brand
function sitemapRank(u) {
  let s;
  try { const x = new URL(u); s = x.pathname + x.search; } catch { s = String(u); }
  if (PRODUCT_SITEMAP_HINT.test(s)) return 3;
  if (NON_PRODUCT_SITEMAP.test(s)) return 0;
  return 2;
}

// ---- region paths: benq.com/en-au/... instead of au.benq.com ----
const COUNTRY_SEG = new Set('au nz uk gb us ca sg hk jp kr cn de fr it es in my ph id th tw vn br mx ae za ie nl se no dk fi pl cz at ch be pt ru tr sa il ar cl co pe'.split(' '));
const LANG_SEG = new Set('en fr de es it pt nl sv da no nb fi pl cs sk sl hu ro bg hr sr el ru uk tr ar he fa ja ko zh th vi id ms hi et lv lt'.split(' '));
function localeOf(pathname) {
  const m = String(pathname || '').match(/^\/([a-z]{2})(?:[-_]([a-z]{2,4}))?(?=\/|$)/i);
  if (!m) return null;
  const a = m[1].toLowerCase(), b = m[2] && m[2].toLowerCase();
  // en-au, au-en, zh-hant are regions; tp-link, pc-case, tv-box are not
  if (b) return (LANG_SEG.has(a) && (b.length === 2 || /^(hant|hans|latn)$/.test(b))) || (COUNTRY_SEG.has(a) && LANG_SEG.has(b)) ? `${a}-${b}` : null;
  return COUNTRY_SEG.has(a) ? a : null;
}
const localeOfUrl = (u) => { try { return localeOf(new URL(u).pathname); } catch { return null; } };
// Australian region pages win when a site has several regions
const AU_FIRST = "(CASE WHEN url LIKE '%/en-au/%' OR url LIKE '%/au/%' OR url LIKE '%/au-en/%' THEN 0 ELSE 1 END)";
const AU_LOCALES = ['en-au', 'au', 'au-en'];
const pickAuLocale = (counts) => AU_LOCALES.find((l) => counts[l]) || null;
const normRegion = (v) => { const t = clean(v)?.toLowerCase().replace(/^\/+|\/+$/g, '').replace(/_/g, '-'); return t && /^[a-z]{2}(-[a-z]{2,4})?$|^all$/.test(t) ? t : null; };

// sites that publish one sitemap per region and name it in the file (www_cisco_com_en_au_index.xml): keep the Australian
// one, else US English, plus any file with no region. Needs 5+ regions so an ordinary file name is never mistaken for one.
function pickRegionRoots(urls, wanted) {
  if (wanted === 'all') return urls;
  const fileRegion = (u) => (String(u).split('/').pop().match(/[_-]([a-z]{2})[_-]([a-z]{2})(?=[_.\d-])/i) || []).slice(1).join('-').toLowerCase() || null;
  const found = new Set(urls.map(fileRegion).filter(Boolean));
  if (found.size < 5) return urls;
  const pick = [wanted, 'en-au', 'au-en', 'en-us'].find((l) => l && found.has(l));
  return pick ? urls.filter((u) => { const l = fileRegion(u); return !l || l === pick; }) : urls;
}

// one sitemap file: an index lists child sitemaps, a urlset lists pages. Relative addresses resolve against the file.
function parseSitemapXml(xml, fileUrl) {
  const abs = (u) => { try { return new URL(u.replace(/&amp;/g, '&'), fileUrl).href; } catch { return null; } };
  if (/<sitemapindex/i.test(xml) || /<sitemap[\s>]/i.test(xml)) {
    const kids = [];
    for (const m of xml.matchAll(/<sitemap[\s>]([\s\S]*?)<\/sitemap>/gi)) {
      const loc = m[1].match(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)/i);
      const u = loc && abs(loc[1]);
      if (u) kids.push(u);
    }
    if (kids.length) return { index: true, children: kids, entries: [] };
  }
  // plain-text sitemap: one address per line
  if (!/<(urlset|loc|url)[\s>]/i.test(xml) && /^\s*https?:\/\//i.test(xml)) {
    const lines = xml.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^https?:\/\//i.test(l));
    const all = lines.map((l) => abs(l)).filter(Boolean);
    return { index: false, children: all.filter(isChildSitemap), entries: all.filter((u) => !isChildSitemap(u)).map((url) => ({ url, title: null })) };
  }
  const entries = sitemapEntries(xml).map((e) => ({ ...e, url: abs(e.url) })).filter((e) => e.url);
  // some sites list child sitemap files in a plain <url> list: treat .xml / .xml.gz entries as children
  const children = entries.filter((e) => isChildSitemap(e.url)).map((e) => e.url);
  return { index: false, children, entries: entries.filter((e) => !isChildSitemap(e.url)) };
}

async function readSitemapProgress(env, t, id) {
  try {
    const row = await env.DB.prepare('SELECT state FROM sitemap_progress WHERE site_table = ? AND site_id = ?').bind(t, id).first();
    return row ? JSON.parse(row.state) : null;
  } catch { return null; }
}

// table: 'competitors' (pages in site_pages) or 'manufacturers' (pages in manufacturer_site_pages)
// opts.restart: forget saved progress and begin again from the roots
async function indexSitemap(env, competitorId, table, opts = {}) {
  const t = siteTable(table);
  const pageTable = t === 'manufacturers' ? 'manufacturer_site_pages' : 'site_pages';
  const idCol = t === 'manufacturers' ? 'manufacturer_id' : 'competitor_id';
  const c = await env.DB.prepare(`SELECT * FROM ${t} WHERE id = ?`).bind(competitorId).first();
  if (!c || !c.domain) return { error: 'website with domain not found' };
  const until = activeBlock(c);
  if (until) return { blocked: true, until };
  await ensureSitemapProgress(env);
  const base = baseOf(c);
  const host = new URL(base).host;
  const bare = (h) => h.replace(/^www\./, '');
  // same site, www or not, or a sub-domain of it (au.benq.com for benq.com)
  const sameHost = (h) => bare(h) === bare(host) || bare(h).endsWith('.' + bare(host));
  const startedAt = Date.now();
  // subrequests: one per sitemap fetched + one per stored batch; keep clear of the plan limit (env.SUBREQUESTS, default 50)
  const limit = Math.max(20, Number(env.SUBREQUESTS) || 50);
  const perPress = Math.max(6, Math.floor((limit - 14) / 2));
  const recipe0 = (() => { try { return JSON.parse(c.recipe || '{}'); } catch { return {}; } })();

  let st = opts.restart ? null : await readSitemapProgress(env, t, competitorId);
  if (st && st.done) st = null;
  const resumed = !!st;
  // a run saved before region-named files were picked out still has every region queued
  if (st) {
    const keep = new Set(pickRegionRoots(st.queue.map((q) => q.u), normRegion(recipe0.regionPath)));
    st.queue = st.queue.filter((q) => keep.has(q.u));
  }
  let fetches = 0;
  if (!st) {
    // sitemap addresses typed in or found by Re-map win over robots.txt
    let roots = [];
    const own = Array.isArray(recipe0.sitemapRoots) ? recipe0.sitemapRoots.slice(0, 20) : [];
    // typed in by hand: exactly those. Found by the app: kept, but never instead of what robots.txt lists
    if (own.length && (recipe0.manual || []).includes('sitemapRoots')) roots = own;
    else {
      try {
        fetches++;
        c._table = t;
        roots = robotsSitemaps(await loadRobots(env, c, base, { needSitemaps: true, fresh: !!opts.restart }), base);
      } catch (e) {
        if (e.blocked || e.busy) throw e;
      }
      roots.push(...own);
      if (!roots.length) roots = [`${base}/sitemap.xml`, `${base}/sitemap_index.xml`];
    }
    roots = pickRegionRoots([...new Set(roots)], normRegion(recipe0.regionPath));
    // usual locations are only tried when nothing named by the site (or typed in) could be read
    const guesses = [...new Set([...SITEMAP_GUESSES, '/sitemap.xml.gz', '/sitemap.txt', '/media/sitemap.xml', '/pub/sitemap/sitemap.xml'].map((x) => `${base}${x}`))]
      .filter((u) => !roots.includes(u)).slice(0, 8);
    st = { queue: [...roots.map((u) => ({ u, d: 0 })), ...guesses.map((u) => ({ u, d: 0, g: true }))], read: [], failed: [], skipped: [], seen: roots.slice(), found: roots.length, stored: 0, productLike: 0, capped: false, startedAt: new Date().toISOString(), rootsTried: roots.slice(0, 20), locales: {}, region: null, regionSkipped: 0 };
  }
  st.locales = st.locales || {};
  const manualRegion = normRegion(recipe0.regionPath);
  if (manualRegion && manualRegion !== 'all') st.region = manualRegion;
  else if (manualRegion === 'all') st.region = null;
  const regionActive = () => !!st.region && !!st.locales[st.region];
  const noteLocales = (urls) => {
    for (const u of urls) { const l = localeOfUrl(u); if (l && (st.locales[l] || Object.keys(st.locales).length < 80)) st.locales[l] = (st.locales[l] || 0) + 1; }
    if (!st.region && manualRegion !== 'all') st.region = pickAuLocale(st.locales);
  };
  const seen = new Set(st.seen);

  const regionRank = (u) => (st.region && localeOfUrl(u) === st.region ? 1 : 0);
  const sortQueue = () => { st.queue = st.queue.map((q, i) => [q, i]).sort((a, b) => ((a[0].g ? 1 : 0) - (b[0].g ? 1 : 0)) || (sitemapRank(b[0].u) - sitemapRank(a[0].u)) || (regionRank(b[0].u) - regionRank(a[0].u)) || (a[0].d - b[0].d) || (a[1] - b[1])).map((x) => x[0]); };
  sortQueue();
  // tag / category / blog sitemaps list no product pages: only read when there is nothing product-named waiting
  const dropNonProduct = () => {
    if (!st.queue.some((q) => sitemapRank(q.u) >= 2)) return;
    const keep = [];
    for (const q of st.queue) { if (sitemapRank(q.u) === 0) st.skipped.push(q.u); else keep.push(q); }
    st.queue = keep;
  };

  let blocked = null, busy = null;
  const flush = async (rows, product) => {
    // one statement per chunk: rows travel as a single JSON parameter (D1 allows 100 bound values per statement)
    const stmts = [];
    for (let i = 0; i < rows.length; i += 250) {
      stmts.push(env.DB.prepare(
        `INSERT INTO ${pageTable} (${idCol}, url, name)
         SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?) WHERE true
         ON CONFLICT (${idCol}, url) DO UPDATE SET name = COALESCE(${pageTable}.name, excluded.name)`
      ).bind(competitorId, JSON.stringify(rows.slice(i, i + 250))));
    }
    for (let i = 0; i < stmts.length; i += 40) { fetches++; await env.DB.batch(stmts.slice(i, i + 40)); }
  };

  while (st.queue.length && !blocked) {
    dropNonProduct();
    if (!st.queue.length) break;
    if (fetches >= perPress || Date.now() - startedAt > SITEMAP_TIME_MS) break;
    if (st.stored >= SITEMAP_CAP) { st.capped = true; break; }
    const item = st.queue.shift();
    if (item.g && st.read.length) continue;
    let xml;
    try { fetches++; xml = await fetchXml(env, item.u); }
    catch (e) {
      if (e.blocked) { blocked = e; st.queue.unshift(item); break; }
      if (e.busy) { busy = e; st.queue.unshift(item); break; } // carries on with the next press
      st.failed.push({ u: item.u, why: String(e.message || e).slice(0, 120) });
      continue;
    }
    const parsed = parseSitemapXml(xml, item.u);
    // a usual location that answered with something that is not a sitemap (a 200 page) does not count
    if (item.g && !parsed.children.length && !parsed.entries.length) { st.failed.push({ u: item.u, why: 'no sitemap here' }); continue; }
    st.read.push(item.u);
    // child sitemaps (any host: sitemaps often sit on a CDN), nested to a few levels
    noteLocales([...parsed.children, ...parsed.entries.map((e) => e.url)]);
    let fresh = parsed.children.filter((u) => !seen.has(u));
    if (regionActive()) {
      const other = fresh.filter((u) => { const l = localeOfUrl(u); return l && l !== st.region; });
      if (other.length) { for (const u of other) seen.add(u); st.skipped.push(...other.slice(0, 20)); st.regionSkipped += other.length; fresh = fresh.filter((u) => !other.includes(u)); }
      // already queued sitemaps of other regions are dropped too
      st.queue = st.queue.filter((q) => { const l = localeOfUrl(q.u); if (l && l !== st.region) { st.regionSkipped++; return false; } return true; });
    }
    if (item.d + 1 > SITEMAP_DEPTH_MAX && fresh.length) st.failed.push({ u: item.u, why: `nested deeper than ${SITEMAP_DEPTH_MAX} levels` });
    else for (const u of fresh) { seen.add(u); st.found++; st.queue.push({ u, d: item.d + 1 }); }
    if (fresh.length) sortQueue();
    // pages: same site only
    const inProduct = sitemapRank(item.u) === 3;
    const rows = [];
    const dupe = new Set();
    for (const { url: u, title } of parsed.entries) {
      if (st.stored + rows.length >= SITEMAP_CAP) { st.capped = true; break; }
      try {
        const x = new URL(u);
        if (!sameHost(x.host) || dupe.has(x.href)) continue;
        if (regionActive() && localeOf(x.pathname) && localeOf(x.pathname) !== st.region) { st.regionSkipped = (st.regionSkipped || 0) + 1; continue; }
        dupe.add(x.href);
        if (pageKind(x.pathname, inProduct) === 'product') st.productLike++;
        rows.push([x.href, title]);
      } catch {}
    }
    if (rows.length) { await flush(rows, inProduct); st.stored += rows.length; }
  }
  // turned away before anything could be read: only the place in line is saved, the site does not count as indexed
  if (!st.read.length && (blocked || busy)) {
    await env.DB.prepare('INSERT OR REPLACE INTO sitemap_progress (site_table, site_id, state, updated_at) VALUES (?,?,?,?)').bind(t, competitorId, JSON.stringify({ ...st, seen: [...seen].slice(-6000), done: false }), new Date().toISOString()).run();
    if (blocked) return { blocked: true, until: await saveBlock(env, competitorId, blocked, table) };
    return busy.limit ? { blocked: true, limit: true, until: busy.until, error: busy.message } : { error: busy.message, later: true };
  }
  if (st.failed.length > SITEMAP_FAIL_KEEP) st.failed = st.failed.slice(-SITEMAP_FAIL_KEEP);
  st.seen = [...seen].slice(-6000);
  st.done = !st.queue.length;
  if (st.stored >= SITEMAP_CAP) st.capped = true;

  const pending = st.queue.length;
  // region chosen: pages stored earlier under other regions (xx-yy paths) are dropped once indexing is complete
  if (st.done && regionActive()) {
    const others = Object.keys(st.locales).filter((l) => l !== st.region && l.includes('-')).slice(0, 40);
    for (let i = 0; i < others.length; i += 20) {
      const part = others.slice(i, i + 20);
      await env.DB.prepare(`DELETE FROM ${pageTable} WHERE ${idCol} = ? AND (${part.map(() => "url LIKE ? ESCAPE '\\'").join(' OR ')})`)
        .bind(competitorId, ...part.map((l) => `%://%/${l.replace(/[\\%_]/g, '\\$&')}/%`)).run();
    }
  }
  const countRow = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${pageTable} WHERE ${idCol} = ?`).bind(competitorId).first();
  const total = countRow?.n || 0;
  const verdict = sitemapVerdict(total || st.stored, st.productLike, st.read.length);
  const summary = {
    found: st.found, read: st.read.length, failed: st.failed.length, skipped: st.skipped.length, pending,
    done: st.done, capped: !!st.capped, failures: st.failed.slice(-8), at: new Date().toISOString(),
  };

  const fresh = await env.DB.prepare(`SELECT recipe FROM ${t} WHERE id = ?`).bind(competitorId).first();
  const recipe = {
    ...(fresh?.recipe ? JSON.parse(fresh.recipe) : {}),
    sitemaps: st.read.slice(0, 40),
    skippedSitemaps: st.skipped.slice(0, 40),
    sitemapIndex: summary,
    indexedAt: new Date().toISOString(),
    pageCount: total,
    productLike: st.productLike,
    regions: Object.entries(st.locales || {}).sort((a, b) => b[1] - a[1]).slice(0, 30).map(([k, n]) => `${k} (${n})`),
    regionAuto: pickAuLocale(st.locales || {}) || undefined,
    regionUsed: regionActive() ? st.region : null,
    regionSkipped: st.regionSkipped || 0,
  };
  if (!recipe.regionAuto) delete recipe.regionAuto;
  if (st.done || !resumed || !recipe.listsProductsNote) {
    recipe.listsProducts = verdict.lists;
    recipe.listsProductsNote = verdict.note;
  }
  // learn whether this site puts brands / product types in its urls (decides how crawl narrows)
  if (st.done) {
    try {
      const sample = (await env.DB.prepare(`SELECT url, name FROM ${pageTable} WHERE ${idCol} = ? LIMIT 20000`).bind(competitorId).all()).results;
      recipe.urlStyle = buildMatcher(await productsForMatching(env)).profile(sample);
    } catch {}
  }
  await env.DB.prepare(`UPDATE ${t} SET recipe = ? WHERE id = ?`).bind(JSON.stringify(recipe), competitorId).run();
  if (st.done) await env.DB.prepare('DELETE FROM sitemap_progress WHERE site_table = ? AND site_id = ?').bind(t, competitorId).run();
  else await env.DB.prepare('INSERT OR REPLACE INTO sitemap_progress (site_table, site_id, state, updated_at) VALUES (?,?,?,?)').bind(t, competitorId, JSON.stringify(st), new Date().toISOString()).run();
  if (blocked) return { blocked: true, until: await saveBlock(env, competitorId, blocked, table), ...summary, pages: total };
  return { pages: total, productLike: st.productLike, sitemaps: st.read.length, skippedSitemaps: st.skipped.length, ...summary, listsProducts: recipe.listsProducts, note: recipe.listsProductsNote, urlStyle: recipe.urlStyle, resumed };
}

// product identifiers from the page's own JSON-LD Product (never a related one), with microdata and price fallbacks
function productFromHtml(html, p = null) {
  const out = { gtin: null, mpn: null, sku: null, name: null, price: jsonLdPrice(html, p) };
  const setIf = (k, v) => { if (!out[k] && v != null && typeof v !== 'object' && clean(v)) out[k] = clean(v); };
  for (const { node: o } of ldProducts(html).filter((x) => x.ctx === 'top')) {
    for (const k of ['gtin', 'gtin14', 'gtin13', 'gtin12', 'gtin8', 'ean']) setIf('gtin', o[k]);
    setIf('mpn', o.mpn);
    setIf('sku', o.sku);
    setIf('name', o.name);
  }
  const attr = (name) => {
    const m = html.match(new RegExp(`itemprop=["']${name}["'][^>]*content=["']([^"']+)`, 'i')) ||
      html.match(new RegExp(`itemprop=["']${name}["'][^>]*>([^<]+)<`, 'i'));
    return m ? m[1] : null;
  };
  setIf('gtin', attr('gtin14') || attr('gtin13') || attr('gtin12') || attr('gtin8') || attr('gtin'));
  setIf('mpn', attr('mpn'));
  setIf('sku', attr('sku'));
  if (!out.name) {
    const h1 = html.match(/<h1[^>]*>([^<]+)<\/h1>/i);
    if (h1) out.name = clean(h1[1]);
  }
  if (out.price == null) out.price = priceFromHtml(html, null, false, p)?.price ?? null;
  return out;
}

// find a stored product page for this product: identifier match first, then url contains an identifier
// pages already claimed by another of our products are skipped
const UNCLAIMED =
  'url NOT IN (SELECT url FROM product_pages WHERE competitor_id = site_pages.competitor_id AND product_id != ?)';

// LIKE patterns for a product's codes inside a page address, best first: as typed, and the way shops write them in
// addresses ("AB/12.3" -> "ab-12-3"). Checked together in one pass over a site's stored pages. D1 allows patterns up to 50 bytes.
function urlLikes(p) {
  const out = [];
  for (const term of [p.mpn, p.sku, p.ean].map(clean)) {
    if (!term || term.length < 4 || term.length > 40) continue;
    for (const v of [term, term.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '')]) {
      const like = `%${v.replace(/[\\%_]/g, '\\$&')}%`;
      if (v.length >= 4 && enc.encode(like).length <= 50 && !out.includes(like)) out.push(like);
    }
  }
  return out;
}
const likeAny = (likes, from) => likes.map((_, i) => `url LIKE ?${from + i} ESCAPE '\\'`).join(' OR ');
const likeRank = (likes, from) => `CASE ${likes.map((_, i) => `WHEN url LIKE ?${from + i} ESCAPE '\\' THEN ${i}`).join(' ')} END`;

// rejected: urls the user said are not this product
async function findSitePage(env, competitorId, p, rejected = new Set()) {
  const gtin = normGtin(p.ean), mpn = normText(p.mpn), sku = normText(p.sku);
  const usable = (r) => !isListingUrl(r.url) && !rejected.has(pageKey(r.url));
  const hits = (await env.DB
    .prepare(
      `SELECT id, url, name, last_price, fetched_at FROM site_pages WHERE competitor_id = ?1 AND (
         (?2 IS NOT NULL AND gtin = ?2) OR ((mpn IS NOT NULL) AND mpn IN (?3, ?4)) OR (?4 IS NOT NULL AND sku = ?4))
         AND url NOT IN (SELECT url FROM product_pages WHERE competitor_id = ?1 AND product_id != ?5)
       ORDER BY ${AU_FIRST} LIMIT 10`
    )
    .bind(competitorId, gtin, mpn, sku, p.id)
    .all()).results;
  // the page carries our code, so only stock that is not new (open box) is passed over
  const hit = hits.find((r) => usable(r) && !notNew(p, slugTokens(r.url, r.name)));
  if (hit) return { ...hit, known: true };
  const likes = urlLikes(p);
  if (likes.length) {
    const rows = (await env.DB
      .prepare(
        `SELECT id, url, name, last_price, fetched_at FROM site_pages WHERE competitor_id = ?1 AND (${likeAny(likes, 3)})
         AND url NOT IN (SELECT url FROM product_pages WHERE competitor_id = ?1 AND product_id != ?2)
         ORDER BY ${likeRank(likes, 3)}, ${AU_FIRST} LIMIT 60`
      )
      .bind(competitorId, p.id, ...likes)
      .all()).results;
    // LIKE also finds "ma320ug" for "ma320u" and "adapter-for-ds725": the address has to name this product
    const row = rows.find((r) => usable(r) && (namedIn(p, slugTokens(r.url))?.ok || (/^\d{8,}$/.test(clean(p.ean) || '') && r.url.includes(clean(p.ean)))));
    if (row) return { ...row, known: true };
  }
  const row = await findSitePageByUrl(env, competitorId, p);
  return row && usable(row) ? row : null;
}

// no identifier match: brand + product type / model words in the stored url or title, so the live site is not searched.
// Only an agreeing model number (or the whole description) counts; the page is still checked after it is fetched.
async function findSitePageByUrl(env, competitorId, p) {
  const brand = brandSlug(p.brand);
  if (!brand) return null;
  const words = tokensOf(`${p.description || ''} ${p.name || ''} ${p.mpn || ''} ${p.sku || ''}`);
  const keys = [...new Set(words.filter((t) => (t.length >= 4 && hasDigit(t)) || PRODUCT_TYPES.has(stem(t))))].slice(0, 12);
  if (!keys.length) return null;
  const esc = (t) => t.replace(/[\\%_]/g, '\\$&');
  const rows = (await env.DB
    .prepare(
      `SELECT id, url, name, last_price, fetched_at FROM site_pages WHERE competitor_id = ? AND (url LIKE ? ESCAPE '\\' OR name LIKE ? ESCAPE '\\')
       AND (${keys.map(() => "url LIKE ? ESCAPE '\\'").join(' OR ')}) AND ${UNCLAIMED} LIMIT 300`
    )
    .bind(competitorId, `%${esc(brand.split('-')[0])}%`, `%${esc(brand.split('-')[0])}%`, ...keys.map((k) => `%${esc(k)}%`), p.id)
    .all()).results;
  if (!rows.length) return null;
  const rec = await env.DB.prepare('SELECT recipe FROM competitors WHERE id = ?').bind(competitorId).first();
  const style = rec?.recipe ? JSON.parse(rec.recipe).urlStyle || {} : {};
  const { match } = buildMatcher([p], style);
  let best = null;
  for (const r of rows) {
    if (isListingUrl(r.url) || NON_PRODUCT_URL.test(r.url)) continue;
    const m = match(r.url, r.name);
    const au = /\/(en-au|au|au-en)\//i.test(r.url) ? 1 : 0;
    if (m?.sure && (!best || m.score + au * 5 > best.score)) best = { ...r, score: m.score + au * 5 };
  }
  return best;
}

// ---------- product page index: one page per (product, competitor), each page owned by one product ----------
// The schema steps below are about a dozen round trips to the database. Once they have all run, the version is saved and a
// fresh Worker checks that one value instead. Change SCHEMA_VERSION whenever a table, column or index is added.
const SCHEMA_VERSION = '2026-12-25';
const SCHEMA_INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_own_prices_day ON own_prices(day)',
  'CREATE INDEX IF NOT EXISTS idx_web_prices_day ON web_prices(day)',
  'CREATE INDEX IF NOT EXISTS idx_wholesale_prices_day ON wholesale_prices(day)',
  'CREATE INDEX IF NOT EXISTS idx_site_pages_competitor ON site_pages(competitor_id)',
  'CREATE INDEX IF NOT EXISTS idx_web_misses_competitor ON web_misses(competitor_id, tried_at)',
];
let productPagesReady = false;
async function ensureProductPages(env) {
  if (productPagesReady) return;
  const saved = await env.DB.prepare("SELECT value FROM app_settings WHERE key = 'schema_version'").first().catch(() => null);
  if (saved?.value === SCHEMA_VERSION) {
    productPagesReady = extraTablesReady = feedColsReady = lifecycleReady = throttleReady = webMissReady = sitemapProgressReady = true;
    return;
  }
  await createProductPages(env);
  await Promise.all([ensureLifecycle(env), ensureThrottle(env), ensureWebMisses(env), ensureSitemapProgress(env)]);
  try {
    for (const q of SCHEMA_INDEXES) await env.DB.prepare(q).run();
    await env.DB.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('schema_version', ?)").bind(SCHEMA_VERSION).run();
  } catch (e) {
    console.log('indexes not created', e.message); // only slower without them; tried again by the next fresh Worker
  }
  productPagesReady = true;
}
async function createProductPages(env) {
  await env.DB
    .prepare(
      `CREATE TABLE IF NOT EXISTS product_pages (
         product_id INTEGER NOT NULL REFERENCES products(id),
         competitor_id INTEGER NOT NULL REFERENCES competitors(id),
         url TEXT NOT NULL,
         found_via TEXT,
         found_at TEXT DEFAULT CURRENT_TIMESTAMP,
         last_ok_at TEXT,
         manual INTEGER NOT NULL DEFAULT 0,
         PRIMARY KEY (product_id, competitor_id),
         UNIQUE (competitor_id, url))`
    )
    .run();
  // tables made before manual pages existed get the column added
  const cols = (await env.DB.prepare('PRAGMA table_info(product_pages)').all()).results;
  if (!cols.some((c) => c.name === 'manual')) {
    await alterTable(env, 'ALTER TABLE product_pages ADD COLUMN manual INTEGER NOT NULL DEFAULT 0');
  }
  await ensureExtraTables(env);
}

const TRACKING = /^(utm_\w+|gclid|gbraid|wbraid|fbclid|msclkid|srsltid|_pos|_sid|_ss|_psq|_fid|_ga|_gl|mc_[ce]id|phpsessid|sessionid|jsessionid|sid)$/i;
const pageKey = (u) => {
  try {
    const x = new URL(u);
    x.hash = '';
    // visit tracking is not part of the address: the same page would be stored again under every visit
    for (const k of [...x.searchParams.keys()]) if (TRACKING.test(k)) x.searchParams.delete(k);
    return x.href;
  } catch {
    return u;
  }
};

const mappedPage = (env, productId, competitorId) =>
  env.DB
    .prepare('SELECT url, manual, found_at FROM product_pages WHERE product_id = ? AND competitor_id = ?')
    .bind(productId, competitorId)
    .first();

// the user sets (or clears, with a blank url) the page for a product on one website.
// A manual page is used as is: discovery never replaces it, and a redirect or 404 is reported instead of forgetting it.
async function setManualPage(env, productId, competitorId, b) {
  const [p, c] = await Promise.all([
    env.DB.prepare('SELECT id FROM products WHERE id = ?').bind(productId).first(),
    env.DB.prepare("SELECT id, domain FROM competitors WHERE id = ? AND kind = 'web'").bind(competitorId).first(),
  ]);
  if (!p || !c) return json({ error: 'product or web competitor not found' }, 404);
  const raw = clean(b.url);
  if (!raw) {
    await unclaimPage(env, productId, competitorId);
    return json({ ok: true, cleared: true });
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    return json({ error: 'not a valid URL' }, 400);
  }
  if (!/^https?:$/.test(u.protocol)) return json({ error: 'URL must start with http:// or https://' }, 400);
  if (!clean(c.domain) || !sameSite(u.href, baseOf(c))) {
    return json({ error: `URL must be on ${clean(c.domain) || "this competitor's domain"}` }, 400);
  }
  const key = pageKey(u.href);
  const owner = await env.DB
    .prepare(
      `SELECT pr.id, pr.sku FROM product_pages pp JOIN products pr ON pr.id = pp.product_id
       WHERE pp.competitor_id = ? AND pp.url = ? AND pp.product_id != ?`
    )
    .bind(competitorId, key, productId)
    .first();
  await env.DB.prepare('DELETE FROM page_rejects WHERE product_id = ? AND competitor_id = ? AND url = ?').bind(productId, competitorId, key).run();
  if (owner) return json({ error: `That page is already set for product ${owner.sku || '#' + owner.id}. Clear it there first.` }, 409);
  const prev = await mappedPage(env, productId, competitorId);
  await env.DB.batch([
    env.DB
      .prepare(
        `INSERT INTO product_pages (product_id, competitor_id, url, found_via, found_at, last_ok_at, manual)
         VALUES (?, ?, ?, 'manual', CURRENT_TIMESTAMP, NULL, 1)
         ON CONFLICT (product_id, competitor_id) DO UPDATE SET
           url = excluded.url, found_via = 'manual', found_at = CURRENT_TIMESTAMP, last_ok_at = NULL, manual = 1`
      )
      .bind(productId, competitorId, key),
    // a price saved today from another page would stop the next pull from reading the new one
    env.DB
      .prepare('DELETE FROM web_prices WHERE product_id = ? AND competitor_id = ? AND day = ? AND (url IS NULL OR url != ?)')
      .bind(productId, competitorId, feedDay(env), key),
  ]);
  return json({ ok: true, url: key, replaced: prev && prev.url !== key ? prev.url : null });
}

// which of these urls another product already owns on this competitor
async function claimedByOthers(env, competitorId, productId, urls) {
  const list = [...new Set(urls.map(pageKey))].slice(0, 90);
  if (!list.length) return new Set();
  const rows = await env.DB
    .prepare(
      `SELECT url FROM product_pages WHERE competitor_id = ? AND product_id != ? AND url IN (${list.map(() => '?').join(',')})`
    )
    .bind(competitorId, productId, ...list)
    .all();
  return new Set(rows.results.map((r) => r.url));
}

// store the product's page on this competitor; true when it is newly indexed
async function claimPage(env, productId, competitorId, url, via) {
  const key = pageKey(url);
  if (via !== 'manual' && isListingUrl(key)) return false; // a listing page is never a product's page
  const now = new Date().toISOString();
  const r = await env.DB
    .prepare('INSERT OR IGNORE INTO product_pages (product_id, competitor_id, url, found_via, last_ok_at) VALUES (?,?,?,?,?)')
    .bind(productId, competitorId, key, via, now)
    .run();
  if (r.meta.changes) return true;
  // the second address is the one stored before tracking parts were cut off
  await env.DB
    .prepare('UPDATE OR IGNORE product_pages SET last_ok_at = ?1, url = CASE WHEN manual = 1 THEN url ELSE ?4 END WHERE product_id = ?2 AND competitor_id = ?3 AND url IN (?4, ?5)')
    .bind(now, productId, competitorId, key, url)
    .run();
  return false;
}

const unclaimPage = (env, productId, competitorId) =>
  env.DB.prepare('DELETE FROM product_pages WHERE product_id = ? AND competitor_id = ?').bind(productId, competitorId).run();

const recentWebPrice = (env, productId, competitorId, days) =>
  env.DB
    .prepare('SELECT price, url, day FROM web_prices WHERE product_id = ? AND competitor_id = ? AND day >= date(?, ?) ORDER BY day DESC LIMIT 1')
    .bind(productId, competitorId, feedDay(env), `-${days} days`)
    .first();

let webMissReady = false;
async function ensureWebMisses(env) {
  if (webMissReady) return;
  // pages the user said are not this product: never linked to it again
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS page_rejects (product_id INTEGER NOT NULL, competitor_id INTEGER NOT NULL, url TEXT NOT NULL, PRIMARY KEY (product_id, competitor_id, url))').run();
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS web_misses (product_id INTEGER NOT NULL, competitor_id INTEGER NOT NULL, tried_at TEXT NOT NULL, PRIMARY KEY (product_id, competitor_id))').run();
  webMissReady = true;
}
async function recentMiss(env, productId, competitorId) {
  await ensureWebMisses(env);
  return (await env.DB
    .prepare("SELECT tried_at FROM web_misses WHERE product_id = ? AND competitor_id = ? AND tried_at > datetime('now', '-3 days')")
    .bind(productId, competitorId).first())?.tried_at || null;
}
const noteMiss = async (env, productId, competitorId) => {
  await ensureWebMisses(env);
  await env.DB.prepare("INSERT OR REPLACE INTO web_misses (product_id, competitor_id, tried_at) VALUES (?,?,datetime('now'))").bind(productId, competitorId).run();
};

// a site set up differently (recipe edited or re-mapped) gets its products searched again
const forgetMisses = (env, competitorId) => env.DB.prepare('DELETE FROM web_misses WHERE competitor_id = ?').bind(competitorId).run();

const todaysWebPrice = (env, productId, competitorId) =>
  env.DB
    .prepare('SELECT price, url FROM web_prices WHERE product_id = ? AND competitor_id = ? AND day = ?')
    .bind(productId, competitorId, feedDay(env))
    .first();

// walks a competitor's site_pages in id order, 1000 rows at a time; sql takes (competitor_id, last_id)
async function eachPage(env, sql, competitorId, fn) {
  let after = 0;
  for (;;) {
    const chunk = (await env.DB.prepare(sql).bind(competitorId, after).all()).results;
    if (!chunk.length) return;
    after = chunk[chunk.length - 1].id;
    chunk.forEach(fn);
  }
}

const PENDING_SQL =
  'SELECT id, url, name FROM site_pages WHERE competitor_id = ? AND fetched_at IS NULL AND id > ? ORDER BY id LIMIT 1000';

// where a fetch ended up. Redirects to the home page or another host mean the product is gone.
function landing(from, to) {
  if (!to || pageKey(to) === pageKey(from)) return { moved: false, gone: false, url: pageKey(from) };
  try {
    const a = new URL(from), b = new URL(to);
    const gone = hostKey(a.host) !== hostKey(b.host) || b.pathname === '/' || b.pathname === '';
    return { moved: true, gone, url: pageKey(to) };
  } catch {
    return { moved: false, gone: false, url: pageKey(from) };
  }
}

// a page redirected for good: store the new url everywhere the old one was kept.
// UPDATE OR IGNORE: if the new url is already stored (or owned by another product) the old row stays as it is.
async function followRedirect(env, competitorId, from, to) {
  const a = pageKey(from), b = pageKey(to);
  if (a === b) return;
  await env.DB.batch([
    env.DB.prepare('UPDATE OR IGNORE site_pages SET url = ? WHERE competitor_id = ? AND url = ?').bind(b, competitorId, a),
    // manually set pages keep the url the user gave
    env.DB.prepare('UPDATE OR IGNORE product_pages SET url = ? WHERE competitor_id = ? AND url = ? AND manual = 0').bind(b, competitorId, a),
    env.DB.prepare('UPDATE web_prices SET url = ? WHERE competitor_id = ? AND url = ? AND day = ?').bind(b, competitorId, a, feedDay(env)),
  ]);
}

// the crawl plan for one site: pending sitemap urls that look like one of our products, best first.
// Urls already indexed to a product, and products that already have their page, are left out.
async function crawlPlan(env, c, loose) {
  const recipe = c.recipe ? JSON.parse(c.recipe) : {};
  const [products, mappedRows] = await Promise.all([
    productsForMatching(env),
    env.DB.prepare('SELECT product_id, url FROM product_pages WHERE competitor_id = ?').bind(c.id).all(),
  ]);
  const claimed = new Set(mappedRows.results.map((r) => r.url));
  const done = new Set(mappedRows.results.map((r) => r.product_id));
  const rows = [];
  await eachPage(env, PENDING_SQL, c.id, (r) => rows.push(r));

  let style = recipe.urlStyle;
  if (!style) {
    // indexed before url styles were learned: work it out from what is stored and save it
    style = buildMatcher(products).profile(rows);
    recipe.urlStyle = style;
    await env.DB
      .prepare('SELECT recipe FROM competitors WHERE id = ?').bind(c.id).first()
      .then((f) => {
        const r = { ...(f?.recipe ? JSON.parse(f.recipe) : {}), urlStyle: style };
        return env.DB.prepare('UPDATE competitors SET recipe = ? WHERE id = ?').bind(JSON.stringify(r), c.id).run();
      });
  }
  const { match } = buildMatcher(products.filter((p) => !done.has(p.id)), style);
  const min = loose ? LOOSE_SCORE : STRICT_SCORE;
  const picks = [];
  let ignored = 0;
  for (const r of rows) {
    if (claimed.has(r.url) || NON_PRODUCT_URL.test(r.url) || isListingUrl(r.url)) { ignored++; continue; }
    const m = match(r.url, r.name);
    if (m && m.score >= min) picks.push({ ...r, score: m.score });
    else ignored++;
  }
  picks.sort((a, b) => b.score - a.score || a.id - b.id);
  return { picks, ignored, style };
}

// a slow site (long Crawl-delay) ends its batch early; the next press carries on
const BATCH_TIME_MS = 90000;

async function crawlPages(env, competitorId, limit = 15, loose = false) {
  const c = await env.DB.prepare('SELECT * FROM competitors WHERE id = ?').bind(competitorId).first();
  if (!c) return { error: 'competitor not found' };
  if (!c.domain) return { error: 'competitor with domain not found' };
  const until = activeBlock(c);
  if (until) return { blocked: true, until };
  const lim = Math.min(Math.max(+limit || 15, 1), 15);

  // only urls that look like one of our products are ever fetched; the rest are never opened
  const { picks, ignored, style } = await crawlPlan(env, c, loose);
  const rows = picks.slice(0, lim);

  const startedAt = Date.now();
  let crawled = 0, skipped = 0, moved = 0, done = 0, blocked = null, note = null;
  try {
    const robots = await loadRobots(env, c, baseOf(c));
    const recipe = c.recipe ? JSON.parse(c.recipe) : null;
    for (const row of rows) {
      if (Date.now() - startedAt > BATCH_TIME_MS) break;
      done++;
      if (!allowed(robots, row.url)) {
        skipped++;
        await markFetched(env, row.id);
        continue;
      }
      let f = { gtin: null, mpn: null, sku: null, name: null, price: null };
      let spot = null;
      let url = row.url;
      try {
        const page = await get(env, row.url);
        const land = landing(row.url, page.url);
        if (!land.gone) {
          f = productFromHtml(page.html);
          const hit = priceFromHtml(page.html, recipe, true);
          if (hit) { f.price = hit.price; spot = hit.spot; }
        }
        if (land.moved && !land.gone) { url = land.url; moved++; }
      } catch (e) {
        if (e.blocked || e.busy) throw e;
      }
      // fetched_at is set even on failure so the page is not retried forever
      await env.DB
        .prepare('UPDATE site_pages SET gtin = ?, mpn = ?, sku = ?, name = COALESCE(?, name), last_price = ?, fetched_at = ? WHERE id = ?')
        .bind(normGtin(f.gtin), normText(f.mpn), normText(f.sku), clean(f.name), f.price, new Date().toISOString(), row.id)
        .run();
      if (url !== row.url) await followRedirect(env, c.id, row.url, url);
      if (spot && (f.gtin || f.mpn || f.sku)) await rememberPriceSpot(env, c.id, spot, recipe?.priceSpot);
      crawled++;
    }
  } catch (e) {
    if (e.busy) { done--; note = e.message; } // that page was not requested: it stays in line
    else if (!e.blocked) throw e;
    else blocked = await saveBlock(env, competitorId, e);
  }

  const out = {
    crawled,
    skipped,
    redirected: moved,
    remaining: picks.length - done,
    ignored,
    note,
    urlStyle: { brands: !!style?.brands, categories: !!style?.categories },
  };
  return blocked ? { blocked: true, until: blocked, ...out } : out;
}

// daily price refresh of stored pages that match one of our products (sitemap lastmod is unreliable)
async function refreshPrices(env, competitorId, limit = 15) {
  const c = await env.DB.prepare('SELECT * FROM competitors WHERE id = ?').bind(competitorId).first();
  if (!c || !c.domain) return { error: 'competitor with domain not found' };
  const until = activeBlock(c);
  if (until) return { blocked: true, until };
  const lim = Math.min(Math.max(+limit || 15, 1), 15);

  const byGtin = new Map(), byText = new Map();
  const products = new Map((await productsForMatching(env)).map((p) => [p.id, p]));
  for (const p of products.values()) {
    const g = normGtin(p.ean);
    if (g) byGtin.set(g, p.id);
    for (const t of [normText(p.mpn), normText(p.sku)]) if (t && !byText.has(t)) byText.set(t, p.id);
  }

  const [linkedRows, no] = await Promise.all([
    env.DB.prepare('SELECT product_id FROM product_pages WHERE competitor_id = ?').bind(competitorId).all(),
    env.DB.prepare('SELECT product_id, url FROM page_rejects WHERE competitor_id = ?').bind(competitorId).all(),
  ]);
  const hasPage = new Set(linkedRows.results.map((r) => r.product_id));
  const rejected = new Set(no.results.map((r) => `${r.product_id}|${r.url}`));
  const due = [], queued = new Set();
  let matchTotal = 0;
  // a page is read again only after the recheck window (3 days, recipe.recheckDays per site), not every day
  let days = 3;
  try { const d = Number(JSON.parse(c.recipe || '{}').recheckDays); if (d >= 1 && d <= 30) days = Math.floor(d); } catch {}
  await eachPage(
    env,
    `SELECT s.id, s.url, s.gtin, s.mpn, s.sku, pp.product_id AS linked, pp.manual FROM site_pages s
       LEFT JOIN product_pages pp ON pp.competitor_id = s.competitor_id AND pp.url = s.url
       WHERE s.competitor_id = ? AND s.id > ? AND
       (s.fetched_at IS NULL OR date(s.fetched_at) <= date('now', '-${days} days')) AND
       (pp.product_id IS NOT NULL OR s.gtin IS NOT NULL OR s.mpn IS NOT NULL OR s.sku IS NOT NULL) ORDER BY s.id LIMIT 1000`,
    competitorId,
    (r) => {
      // a page linked to a product belongs to that product; a product with a page of its own is read from that page only
      const pid = r.linked || (r.gtin && byGtin.get(r.gtin)) || (r.mpn && byText.get(r.mpn)) || (r.sku && byText.get(r.sku)) || null;
      if (!r.linked && queued.has(pid)) return; // one page per product
      if (!products.has(pid) || (!r.linked && (hasPage.has(pid) || rejected.has(`${pid}|${pageKey(r.url)}`)))) return;
      matchTotal++;
      queued.add(pid);
      if (due.length < lim) due.push({ ...r, pid });
    }
  );

  const startedAt = Date.now();
  let refreshed = 0, skipped = 0, done = 0, blocked = null, note = null;
  try {
    const robots = await loadRobots(env, c, baseOf(c));
    const recipe = c.recipe ? JSON.parse(c.recipe) : null;
    for (const row of due) {
      if (Date.now() - startedAt > BATCH_TIME_MS) break;
      done++;
      if (!allowed(robots, row.url)) {
        skipped++;
        await markFetched(env, row.id);
        continue;
      }
      try {
        const page = await get(env, row.url);
        const land = landing(row.url, page.url);
        const p = products.get(row.pid);
        const gone = land.gone || !(row.manual || productPageVerdict(page.html, land.url, p).ok);
        const hit = gone ? null : priceFromHtml(page.html, recipe, true, p);
        const price = hit?.price ?? (gone ? null : productFromHtml(page.html, p).price);
        await env.DB
          .prepare('UPDATE site_pages SET last_price = ?, fetched_at = ? WHERE id = ?')
          .bind(price ?? null, new Date().toISOString(), row.id)
          .run();
        const url = land.moved && !land.gone ? land.url : row.url;
        if (url !== row.url) await followRedirect(env, c.id, row.url, url);
        if (price != null) {
          await saveWebPrice(env, row.pid, c.id, price, url);
          if (hit?.spot) await rememberPriceSpot(env, c.id, hit.spot, recipe?.priceSpot);
          // identifier-matched page: index it unless another product already owns it
          if (!isListingUrl(url) && !(await claimedByOthers(env, c.id, row.pid, [url])).size) await claimPage(env, row.pid, c.id, url, 'sitemap');
        }
        refreshed++;
      } catch (e) {
        if (e.blocked || e.busy) throw e;
        await markFetched(env, row.id); // failed today: not retried until tomorrow
      }
    }
  } catch (e) {
    if (e.busy) { done--; note = e.message; } // that page was not requested: it stays in line
    else if (!e.blocked) throw e;
    else blocked = await saveBlock(env, competitorId, e);
  }
  const out = { refreshed, skipped, note, remaining: matchTotal - done };
  return blocked ? { blocked: true, until: blocked, ...out } : out;
}

// ---------- site structure analysis (only when the user presses "Work out recipe") ----------
// At most 5 paced requests: robots.txt, home page, one sitemap (+ one child sitemap), one product page.
// The result is the site's recipe: where products are listed, what their links look like, the search URL,
// and where the price / EAN / MPN / SKU sit on a product page. Values typed in by hand are kept.
const ANALYZE_MAX_FETCHES = 5;
const ANALYZE_SAMPLE = 3000;
const ID_LABELS = {
  gtin: /\b(ean|gtin|barcode|upc|ean13|ean-13)\b/i,
  mpn: /\b(mpn|manufacturer part(?: number| no\.?| #)?|mfr\.? part|part (?:number|no\.?|#)|model (?:number|no\.?))\b/i,
  sku: /\b(sku|product code|item code|stock code|item #|item no\.?)\b/i,
};

// one url pattern for a list of product urls: "/product/{slug}.html", "/{category}/{slug}-{id}"
function urlPattern(urls) {
  const paths = [];
  for (const u of urls) {
    try { paths.push(new URL(u).pathname.replace(/\/+$/, '') || '/'); } catch {}
  }
  if (!paths.length) return null;
  const segsOf = (p) => p.split('/').filter(Boolean);
  const depthCount = new Map();
  for (const p of paths) { const d = segsOf(p).length; depthCount.set(d, (depthCount.get(d) || 0) + 1); }
  const [depth, nDepth] = [...depthCount].sort((a, b) => b[1] - a[1])[0];
  const same = paths.map(segsOf).filter((s) => s.length === depth);
  const parts = [];
  for (let i = 0; i < depth; i++) {
    const vals = same.map((s) => s[i]);
    const distinct = new Set(vals);
    const last = i === depth - 1;
    const top = [...distinct].map((v) => [v, vals.filter((x) => x === v).length]).sort((a, b) => b[1] - a[1])[0];
    if (top[1] / vals.length >= 0.8) { parts.push(top[0]); continue; }
    if (vals.every((v) => /^\d+$/.test(v))) { parts.push('{id}'); continue; }
    if (!last) { parts.push(distinct.size <= Math.max(3, vals.length * 0.3) ? '{category}' : '{slug}'); continue; }
    const ext = vals.map((v) => (v.match(/\.[a-z0-9]{2,5}$/i) || [''])[0].toLowerCase());
    const extTop = ext.filter((e) => e === ext[0]).length / ext.length >= 0.8 ? ext[0] : '';
    const endsId = vals.filter((v) => /[-_]\d{3,}(\.[a-z]+)?$/i.test(v)).length / vals.length >= 0.8;
    parts.push(`{slug}${endsId ? '-{id}' : ''}${extTop}`);
  }
  const template = '/' + parts.join('/');
  // a literal path part shared by most product urls is what search-result links are filtered by
  const literal = parts.find((x) => !x.startsWith('{'));
  const ext = (parts[parts.length - 1] || '').match(/\.[a-z0-9]{2,5}$/i)?.[0] || null;
  const linkPattern = literal ? `/${literal}/` : ext || null;
  const withDigits = same.filter((s) => /\d/.test(s[s.length - 1] || '')).length / Math.max(1, same.length);
  return {
    template,
    share: Math.round((nDepth / paths.length) * 100),
    linkPattern,
    codeInSlug: withDigits >= 0.5,
    examples: same.slice(0, 3).map((s) => '/' + s.join('/')),
  };
}

// the search url of a site: JSON-LD WebSite SearchAction, then a search form on the page
function searchFromHome(html, base) {
  for (const b of jsonLdBlocks(html)) {
    let tpl = null;
    const walk = (o) => {
      if (tpl || !o || typeof o !== 'object') return;
      if (Array.isArray(o)) return o.forEach(walk);
      const pa = o.potentialAction;
      for (const a of [].concat(pa || [])) {
        const t = typeof a?.target === 'string' ? a.target : a?.target?.urlTemplate;
        const m = t && t.match(/\{([^}]+)\}/);
        if (m && /search/i.test([].concat(a['@type'] || []).join(' '))) tpl = t.replace(m[0], '{q}');
      }
      Object.values(o).forEach(walk);
    };
    walk(b);
    if (tpl) { try { return { url: new URL(tpl, base).href.replace('%7Bq%7D', '{q}'), via: 'JSON-LD SearchAction' }; } catch {} }
  }
  for (const f of html.matchAll(/<form\b([^>]*)>([\s\S]{0,4000}?)<\/form>/gi)) {
    const attrs = parseAttrs(f[1]);
    if ((attrs.method || 'get').toLowerCase() !== 'get') continue;
    const inputs = [...f[2].matchAll(/<input\b([^>]*)>/gi)].map((m) => parseAttrs(m[1]));
    const box = inputs.find((i) => /^(q|s|search|query|keyword|keywords|term|text|searchterm|search_query)$/i.test(i.name || '')) ||
      inputs.find((i) => (i.type || '').toLowerCase() === 'search' && i.name);
    if (!box) continue;
    const action = attrs.action || '/';
    if (!/search|find|result|\?|^\/?$/i.test(action) && !/search/i.test(f[1])) continue;
    try {
      const u = new URL(action.replace(/&amp;/g, '&'), base);
      for (const i of inputs) {
        if ((i.type || '').toLowerCase() === 'hidden' && i.name && i.value != null) u.searchParams.set(i.name, i.value);
      }
      u.searchParams.set(box.name, '__Q__');
      return { url: u.href.replace('__Q__', '{q}'), via: 'search form' };
    } catch {}
  }
  return null;
}

function platformOf(html) {
  if (/cdn\.shopify\.com|Shopify\.theme/i.test(html)) return 'Shopify';
  if (/Magento_|mage\/|data-mage-init/i.test(html)) return 'Magento';
  if (/woocommerce/i.test(html)) return 'WooCommerce';
  if (/bigcommerce/i.test(html)) return 'BigCommerce';
  if (/neto\.com\.au|NETO\b|maropost/i.test(html)) return 'Neto / Maropost';
  if (/__NEXT_DATA__/.test(html)) return 'Next.js';
  if (/prestashop/i.test(html)) return 'PrestaShop';
  if (/opencart|route=product\/product/i.test(html)) return 'OpenCart';
  return null;
}

// where the identifiers and price sit on one product page
function productPageMap(html) {
  const out = { price: null, ids: {}, jsonld: [], meta: [], microdata: [], specsTable: false };
  const hit = priceFromHtml(html, null, true);
  if (hit) out.price = { ...hit.spot, label: spotLabel(hit.spot), sample: hit.price };
  // JSON-LD Product fields present
  const fields = new Set();
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) return o.forEach(walk);
    if (/Product/i.test([].concat(o['@type'] || []).join(' '))) {
      for (const k of ['name', 'brand', 'sku', 'mpn', 'gtin', 'gtin8', 'gtin12', 'gtin13', 'gtin14', 'image', 'description', 'offers', 'additionalProperty', 'category']) {
        if (o[k] != null && o[k] !== '') fields.add(k);
      }
      const off = [].concat(o.offers || [])[0];
      if (off && (off.price != null || off.lowPrice != null)) fields.add('offers.price');
      if (off?.availability) fields.add('offers.availability');
    }
    Object.values(o).forEach(walk);
  };
  jsonLdBlocks(html).forEach(walk);
  out.jsonld = [...fields];
  for (const k of ['og:type', 'og:title', 'product:price:amount', 'og:price:amount', 'product:brand', 'product:retailer_item_id', 'product:availability']) {
    if (metaContent(html, k)) out.meta.push(k);
  }
  for (const k of ['price', 'sku', 'mpn', 'gtin13', 'gtin', 'brand', 'name']) {
    if (new RegExp(`itemprop=["']${k}["']`, 'i').test(html)) out.microdata.push(k);
  }
  const gtinKey = out.jsonld.find((k) => /^gtin/.test(k));
  const idSpot = (k, ld, md) => {
    if (ld) return `JSON-LD ${ld}`;
    if (md) return `itemprop="${md}"`;
    return null;
  };
  out.ids.gtin = idSpot('gtin', gtinKey, out.microdata.find((k) => /^gtin/.test(k)));
  out.ids.mpn = idSpot('mpn', out.jsonld.includes('mpn') && 'mpn', out.microdata.includes('mpn') && 'mpn');
  out.ids.sku = idSpot('sku', out.jsonld.includes('sku') && 'sku', out.microdata.includes('sku') && 'sku');
  if (!out.ids.sku && metaContent(html, 'product:retailer_item_id')) out.ids.sku = '<meta product:retailer_item_id>';
  // labels in a specs table / list ("EAN", "Manufacturer Part Number")
  const text = stripTags(html.replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, ' ')).replace(/\s+/g, ' ');
  for (const [k, re] of Object.entries(ID_LABELS)) {
    const m = text.match(re);
    if (m && !out.ids[k]) out.ids[k] = `page text labelled “${m[1]}”`;
  }
  out.specsTable = /<(table|dl)\b[^>]*(spec|attribute|feature|detail)/i.test(html);
  return out;
}

// one-line description of the pull method for the site (shown on the card and the common-pattern summary)
function recipeSummary(s) {
  const bits = [];
  if (s.find === 'sitemap') bits.push(`find products in the sitemap (${s.urlPattern?.template || 'urls'})`);
  else if (s.find === 'search') bits.push('find products with site search');
  else if (s.find === 'listing') bits.push('find products from category pages');
  else if (s.find === 'websearch') bits.push('find products with a web search of the site');
  if (s.page?.price) bits.push(`price from ${s.page.price.label}`);
  const ids = Object.entries(s.page?.ids || {}).filter(([, v]) => v).map(([k, v]) => `${k.toUpperCase() === 'GTIN' ? 'EAN' : k.toUpperCase()}: ${v}`);
  if (ids.length) bits.push(ids.join(', '));
  return bits.join(' · ');
}

async function analyzeSite(env, table, id) {
  const t = siteTable(table);
  const row = await env.DB.prepare(`SELECT * FROM ${t} WHERE id = ?`).bind(id).first();
  if (!row) return json({ error: 'not found' }, 404);
  if (!clean(row.domain)) return json({ error: 'Save a website address first.' }, 400);
  const until = activeBlock(row);
  if (until) return json({ blocked: true, until });
  row._table = t;
  const base = baseOf(row);
  const host = new URL(base).host;
  const notes = [];
  let fetches = 0;
  const s = { analyzedAt: new Date().toISOString(), base, requests: 0 };

  try {
    // 1. robots.txt (rules + sitemap lines), saved as the site's robots cache
    fetches++;
    const robots = await fetchRobots(env, base);
    const sitemapLines = robotsSitemaps(robots, base);
    s.robots = { found: robots.found, crawlDelay: robots.crawlDelay, disallowRules: robots.disallow.length, sitemaps: sitemapLines.slice(0, 20) };
    if (robots.crawlDelay) notes.push(`robots.txt asks for ${robots.crawlDelay}s between requests; pulls wait at least that long.`);
    const fetchOk = async (url, xml = false) => {
      if (fetches >= ANALYZE_MAX_FETCHES) return null;
      // sitemaps are published for crawlers to read, so robots.txt rules do not hold them back (pacing and back-off still apply)
      if (!xml && !allowed(robots, url)) { notes.push(`robots.txt disallows ${new URL(url).pathname}; not opened.`); return null; }
      fetches++;
      try {
        return xml ? { html: await fetchXml(env, url), url } : await get(env, url);
      } catch (e) {
        if (e.blocked || e.busy) throw e;
        notes.push(`${url}: ${e.message}`);
        return null;
      }
    };

    // 2. home page: platform and search url
    const home = await fetchOk(`${base}/`);
    if (home) {
      s.platform = platformOf(home.html);
      s.search = searchFromHome(home.html, home.url || base);
      if (s.platform === 'Shopify') notes.push('Shopify site: every product also has a /products/{handle}.json page.');
    }

    // 3. sitemap: robots.txt's (product-named first) or /sitemap.xml; an index opens its first product sitemap
    const roots = (sitemapLines.length ? sitemapLines : [`${base}/sitemap.xml`])
      .filter((u) => { try { return !NON_PRODUCT_SITEMAP.test(new URL(u).pathname); } catch { return false; } });
    roots.sort((a, b) => isProductSitemap(b) - isProductSitemap(a));
    let urls = [];
    const sm = { url: null, index: false, children: 0, productSitemaps: [] };
    if (roots[0]) {
      const x = await fetchOk(roots[0], true);
      if (x) {
        sm.url = roots[0];
        const locs = sitemapLocs(x.html);
        if (/<sitemapindex/i.test(x.html) || locs.some(isChildSitemap)) {
          // inside a <sitemapindex> every address is a child sitemap, whatever its extension
          sm.index = true;
          const kids = childSitemaps(x.html, locs);
          sm.children = kids.length;
          const wanted = kids.filter((u) => !isNonProductSitemap(u));
          sm.productSitemaps = wanted.filter(isProductSitemap).slice(0, 20);
          const pick = sm.productSitemaps[0] || wanted[0];
          if (pick) {
            const y = await fetchOk(pick, true);
            if (y) { sm.opened = pick; urls = sitemapLocs(y.html); }
          }
        } else urls = locs;
      }
    }
    // product urls only: same host, not a listing / tag / blog page
    urls = urls.filter((u) => {
      try { const x = new URL(u); return x.host === host && !isChildSitemap(u) && !NON_PRODUCT_URL.test(x.pathname) && !isListingUrl(u) && x.pathname.length > 1; } catch { return false; }
    }).slice(0, ANALYZE_SAMPLE);
    const productish = urls.filter((u) => PRODUCT_PATH.test(new URL(u).pathname) || isProductSitemap(sm.opened || sm.url || ''));
    sm.sampled = urls.length;
    s.sitemap = sm.url ? sm : null;
    s.urlPattern = urlPattern(productish.length >= 5 ? productish : urls);
    s.find = s.urlPattern && urls.length >= 5 ? 'sitemap' : s.search ? 'search' : null;
    if (!s.sitemap) notes.push('No sitemap found: products will be found with site search.');

    // 4. one product page: a page already indexed to one of our products, else one from the sitemap
    const known = t === 'competitors'
      ? await env.DB.prepare('SELECT url FROM product_pages WHERE competitor_id = ? ORDER BY manual DESC, last_ok_at DESC LIMIT 1').bind(id).first()
      : await env.DB.prepare('SELECT url FROM manufacturer_pages WHERE manufacturer_id = ? LIMIT 1').bind(id).first();
    const sampleUrl = known?.url || (productish.length ? productish[Math.floor(productish.length / 2)] : urls[Math.floor(urls.length / 2)]);
    if (sampleUrl) {
      const pg = await fetchOk(sampleUrl);
      if (pg) {
        s.page = { url: pg.url || sampleUrl, ...productPageMap(pg.html) };
        const shape = pageShape(pg.html);
        s.page.looksLikeProduct = !!(shape.products || shape.group || s.page.meta.includes('og:type'));
      }
    } else notes.push('No product page to look at yet.');

    s.requests = fetches;
    s.notes = notes;
    s.summary = recipeSummary(s);

    // save: the analysis plus the recipe keys pulls already use; values set by hand are kept
    const fresh = await env.DB.prepare(`SELECT recipe FROM ${t} WHERE id = ?`).bind(id).first();
    const recipe = fresh?.recipe ? JSON.parse(fresh.recipe) : {};
    const filled = [];
    recipe.robots = robots;
    if (s.search?.url && !recipe.searchUrl) { recipe.searchUrl = s.search.url; filled.push('searchUrl'); }
    if (s.urlPattern?.linkPattern && !recipe.linkPattern) { recipe.linkPattern = s.urlPattern.linkPattern; filled.push('linkPattern'); }
    if (s.page?.price && !recipe.priceSpot) {
      const { label, sample, ...spot } = s.page.price;
      recipe.priceSpot = { ...spot, label, learnedAt: s.analyzedAt };
      if (recipe.method !== 'regex') recipe.method = spot.type;
      filled.push('priceSpot');
    }
    if (s.sitemap && !recipe.sitemaps) {
      recipe.sitemaps = [s.sitemap.url, ...(s.sitemap.productSitemaps || [])].slice(0, 16);
      filled.push('sitemaps');
    }
    recipe.structure = s;
    recipe.auto = [...new Set([...(recipe.auto || []), ...filled])];
    await env.DB.prepare(`UPDATE ${t} SET recipe = ? WHERE id = ?`).bind(JSON.stringify(recipe), id).run();
    return json({ structure: s, filled, recipe });
  } catch (e) {
    if (!e.blocked) throw e;
    return json({ blocked: true, until: await saveBlock(env, id, e, t), requests: fetches });
  }
}


// ---------- Re-map: throw away what was learned automatically and try other ways ----------
// Only runs when the user presses "Re-map". Discards auto-learned recipe parts (never anything typed by hand:
// recipe.auto lists what automatic runs filled in, recipe.manual what the user entered here), then tries, in order:
//   1 sitemap: typed address, robots.txt, common locations, index children
//   2 category pages from the home page (product links)
//   3 a search engine "site:" search for product urls
//   4 price on one product page: typed selector, JSON-LD, meta tags, microdata, data attributes, CSS class
// and reports which way worked or why each failed. One request per site, at most REMAP_MAX_FETCHES paced fetches.
const REMAP_MAX_FETCHES = 14;
const SITEMAP_GUESSES = ['/sitemap.xml', '/sitemap_index.xml', '/sitemap-index.xml', '/sitemaps/sitemap.xml', '/wp-sitemap.xml',
  '/product-sitemap.xml', '/sitemap-products.xml', '/sitemap_products_1.xml', '/sitemap/sitemap.xml'];
const SITEMAP_TRY_MAX = 6;

// price selector typed by hand -> a spot readSpot understands
// "span.price", ".price", "[data-price]", "meta:product:price:amount", "jsonld", "itemprop", or /regex with (group)/
function parsePriceSelector(text) {
  const t = clean(text);
  if (!t) return null;
  let m;
  if (/^jsonld$/i.test(t)) return { type: 'jsonld' };
  if (/^itemprop$/i.test(t)) return { type: 'itemprop' };
  if ((m = t.match(/^meta:(.+)$/i))) return { type: 'meta', name: m[1].trim() };
  if ((m = t.match(/^\[([\w-]+)\]$/))) return { type: 'attr', attr: m[1] };
  if ((m = t.match(/^\/(.+)\/$/))) { try { new RegExp(m[1]); return { type: 'regex', regex: m[1] }; } catch { return null; } }
  if ((m = t.match(/^([a-z][a-z0-9]*)?\.([\w-]+)$/i))) return { type: 'css', tag: (m[1] || '*').toLowerCase(), cls: m[2] };
  return null;
}


// --- sitemap suggestions: where a site's sitemap might be, to pick from, edit or add by hand (no requests) ---
// GET returns candidates (robots.txt lines, what the recipe found, then usual locations), the saved list and a
// short note. POST saves the chosen addresses as the site's own sitemap list (kept by Re-map and Work out recipe).
// POST .../sitemap/test opens one address (paced, robots.txt respected) and says what it holds.
const sameSiteUrl = (base, text) => {
  try {
    const u = new URL(/^https?:\/\//i.test(text) ? text : new URL(text.startsWith('/') ? text : `/${text}`, base).href);
    const b = new URL(base);
    const bare = (h) => h.replace(/^www\./, '');
    return bare(u.host) === bare(b.host) || bare(u.host).endsWith('.' + bare(b.host)) ? u.href : null;
  } catch { return null; }
};

async function sitemapSuggestions(env, table, id) {
  const t = siteTable(table);
  const row = await env.DB.prepare(`SELECT * FROM ${t} WHERE id = ?`).bind(id).first();
  if (!row) return json({ error: 'not found' }, 404);
  if (!clean(row.domain)) return json({ error: 'Save a website address first.' }, 400);
  const base = baseOf(row);
  const recipe = (() => { try { return JSON.parse(row.recipe || '{}'); } catch { return {}; } })();
  const manual = (recipe.manual || []).includes('sitemapRoots');
  const saved = Array.isArray(recipe.sitemapRoots) ? recipe.sitemapRoots : [];
  const out = [];
  const add = (url, source) => { const u = url && sameSiteUrl(base, url); if (u && !out.some((o) => o.url === u)) out.push({ url: u, source }); };
  for (const u of saved) add(u, manual ? 'Saved by you' : 'Found earlier');
  for (const u of recipe.structure?.robots?.sitemaps || []) add(u, 'Listed in robots.txt');
  if (recipe.structure?.sitemap?.url) add(recipe.structure.sitemap.url, 'Found by Work out recipe');
  for (const p of SITEMAP_GUESSES) add(`${base}${p}`, 'Usual location (not checked)');
  const analysed = !!recipe.structure;
  return json({
    site: row.name || row.brand, base, manual, saved, candidates: out, analysed,
    note: !analysed ? 'This site has not been analysed yet, so these are only usual locations.'
      : recipe.structure?.sitemap ? 'A sitemap was found.' : 'No sitemap was found automatically. Pick likely addresses below, or type your own.',
  });
}

async function saveSitemapRoots(env, table, id, request) {
  const t = siteTable(table);
  const row = await env.DB.prepare(`SELECT * FROM ${t} WHERE id = ?`).bind(id).first();
  if (!row) return json({ error: 'not found' }, 404);
  if (!clean(row.domain)) return json({ error: 'Save a website address first.' }, 400);
  const b = await request.json().catch(() => ({}));
  const base = baseOf(row);
  const input = Array.isArray(b.roots) ? b.roots : [];
  const roots = [];
  for (const x of input.slice(0, 20)) {
    const text = clean(x);
    if (!text) continue;
    const u = sameSiteUrl(base, text);
    if (!u) return json({ error: `${text} is not on ${new URL(base).host}.` }, 400);
    if (!roots.includes(u)) roots.push(u);
  }
  const recipe = (() => { try { return JSON.parse(row.recipe || '{}'); } catch { return {}; } })();
  const manual = new Set(recipe.manual || []);
  if (roots.length) { recipe.sitemapRoots = roots; recipe.sitemaps = roots; manual.add('sitemapRoots'); manual.add('sitemaps'); }
  else if (manual.has('sitemapRoots')) { delete recipe.sitemapRoots; delete recipe.sitemaps; manual.delete('sitemapRoots'); manual.delete('sitemaps'); }
  recipe.manual = [...manual];
  // old half-read queue belongs to the old addresses
  await ensureSitemapProgress(env);
  await env.DB.prepare('DELETE FROM sitemap_progress WHERE site_table = ? AND site_id = ?').bind(t, id).run();
  await env.DB.prepare(`UPDATE ${t} SET recipe = ? WHERE id = ?`).bind(JSON.stringify(recipe), id).run();
  return json({ ok: true, saved: roots });
}

async function testSitemapRoot(env, table, id, request) {
  const t = siteTable(table);
  const row = await env.DB.prepare(`SELECT * FROM ${t} WHERE id = ?`).bind(id).first();
  if (!row) return json({ error: 'not found' }, 404);
  if (!clean(row.domain)) return json({ error: 'Save a website address first.' }, 400);
  const until = activeBlock(row);
  if (until) return json({ blocked: true, until });
  const b = await request.json().catch(() => ({}));
  const base = baseOf(row);
  const url = sameSiteUrl(base, clean(b.url) || '');
  if (!url) return json({ error: `Address must be on ${new URL(base).host}.` }, 400);
  row._table = t;
  try {
    const robots = await loadRobots(env, row, base);
    const xml = await fetchXml(env, url);
    const locs = sitemapLocs(xml);
    if (!locs.length) return json({ ok: false, detail: 'Opened, but no page addresses in it.' });
    const kids = locs.filter(isChildSitemap).length;
    return json({ ok: true, urls: locs.length, index: kids > 0, detail: kids ? `Sitemap list with ${kids} sitemaps.` : `${locs.length.toLocaleString()} page addresses.` });
  } catch (e) {
    if (e.blocked) return json({ blocked: true, until: await saveBlock(env, id, e, t) });
    return json({ ok: false, detail: String(e.message || e) });
  }
}

// POST .../sitemap/import { files: [{ name, text }] }: for sites that block the Worker (bot protection). The user opens the sitemap
// in their own browser, saves it, and picks the file(s) here; the pages are stored exactly as if the site had been indexed.
// No request is made to the site. A sitemap list (index) file returns the child sitemap addresses still to be saved and imported.
async function importSitemapFiles(env, table, id, request) {
  const t = siteTable(table);
  const c = await env.DB.prepare(`SELECT * FROM ${t} WHERE id = ?`).bind(id).first();
  if (!c) return json({ error: 'not found' }, 404);
  if (!clean(c.domain)) return json({ error: 'Save a website address first.' }, 400);
  const pageTable = t === 'manufacturers' ? 'manufacturer_site_pages' : 'site_pages';
  const idCol = t === 'manufacturers' ? 'manufacturer_id' : 'competitor_id';
  const b = (await request.json().catch(() => null)) || {};
  const files = (Array.isArray(b.files) ? b.files : []).slice(0, 60);
  if (!files.length) return json({ error: 'no files' }, 400);
  const bare = (h) => h.replace(/^www\./, '');
  const host = new URL(baseOf(c)).host;
  const sameHost = (h) => bare(h) === bare(host) || bare(h).endsWith('.' + bare(host));
  const rows = [], dupe = new Set(), children = [];
  let off = 0;
  for (const f of files) {
    const text = String(f?.text || '');
    if (!text.trim()) continue;
    const parsed = parseSitemapXml(text, clean(f.url) && /^https?:\/\//i.test(f.url) ? f.url : `${baseOf(c)}/sitemap.xml`);
    children.push(...parsed.children);
    for (const e of parsed.entries) {
      if (rows.length >= 150000) break;
      try {
        const x = new URL(e.url);
        if (!sameHost(x.host)) { off++; continue; }
        if (dupe.has(x.href)) continue;
        dupe.add(x.href);
        rows.push([x.href, e.title]);
      } catch {}
    }
  }
  const stmts = [];
  for (let i = 0; i < rows.length; i += 250) {
    stmts.push(env.DB.prepare(
      `INSERT INTO ${pageTable} (${idCol}, url, name)
       SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(?) WHERE true
       ON CONFLICT (${idCol}, url) DO UPDATE SET name = COALESCE(${pageTable}.name, excluded.name)`
    ).bind(id, JSON.stringify(rows.slice(i, i + 250))));
  }
  for (let i = 0; i < stmts.length; i += 40) await env.DB.batch(stmts.slice(i, i + 40));
  const total = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${pageTable} WHERE ${idCol} = ?`).bind(id).first())?.n || 0;
  const sample = (await env.DB.prepare(`SELECT url, name FROM ${pageTable} WHERE ${idCol} = ? LIMIT 20000`).bind(id).all()).results;
  const likely = sample.filter((r) => { try { return pageKind(new URL(r.url).pathname, true) === 'product'; } catch { return false; } }).length;
  const verdict = sitemapVerdict(total, sample.length ? Math.round((likely / sample.length) * total) : 0, files.length);
  const fresh = await env.DB.prepare(`SELECT recipe FROM ${t} WHERE id = ?`).bind(id).first();
  const recipe = { ...(fresh?.recipe ? JSON.parse(fresh.recipe) : {}), pageCount: total, indexedAt: new Date().toISOString(), importedAt: new Date().toISOString(), listsProducts: verdict.lists, listsProductsNote: verdict.note };
  try {
    recipe.urlStyle = buildMatcher(await productsForMatching(env)).profile(sample);
  } catch {}
  await env.DB.prepare(`UPDATE ${t} SET recipe = ? WHERE id = ?`).bind(JSON.stringify(recipe), id).run();
  return json({ stored: rows.length, pages: total, otherSite: off, childSitemaps: [...new Set(children)].slice(0, 100), note: verdict.note });
}

async function remapSite(env, table, id, body) {
  const t = siteTable(table);
  const row = await env.DB.prepare(`SELECT * FROM ${t} WHERE id = ?`).bind(id).first();
  if (!row) return json({ error: 'not found' }, 404);
  if (!clean(row.domain)) return json({ error: 'Save a website address first.' }, 400);
  const until = activeBlock(row);
  if (until) return json({ blocked: true, until });
  row._table = t;
  const base = baseOf(row);
  const host = new URL(base).host;
  const manualSitemap = clean(body?.sitemapUrl);
  const manualPrice = clean(body?.priceSelector);
  let manualSitemapUrl = null;
  if (manualSitemap) {
    try { const u = new URL(/^https?:\/\//i.test(manualSitemap) ? manualSitemap : `https://${manualSitemap}`); if (u.host === host || u.host === `www.${host}` || `www.${u.host}` === host) manualSitemapUrl = u.href; } catch {}
    if (!manualSitemapUrl) return json({ error: `The sitemap address must be a URL on ${host}.` }, 400);
  }
  // a sitemap address typed earlier is tried first again, and stays saved whatever this run finds
  const savedManualRoot = (() => { try { const r = JSON.parse(row.recipe || '{}'); return (r.manual || []).includes('sitemapRoots') ? r.sitemapRoots?.[0] || null : null; } catch { return null; } })();
  if (!manualSitemapUrl && savedManualRoot) manualSitemapUrl = savedManualRoot;
  const manualSpot = manualPrice ? parsePriceSelector(manualPrice) : null;
  if (manualPrice && !manualSpot) return json({ error: 'Price selector not understood. Use span.price, .price, [data-price], meta:product:price:amount, jsonld, itemprop or /regex with (group)/.' }, 400);

  // 1. discard what automatic runs learned; keep everything typed by hand
  const recipe0 = row.recipe ? JSON.parse(row.recipe) : {};
  const manual = new Set(recipe0.manual || []);
  const st0 = recipe0.structure || {};
  const auto = new Set(recipe0.auto || []);
  // recipes from before "auto" was recorded: a value equal to what the analysis derived is automatic
  if (st0.search?.url && recipe0.searchUrl === st0.search.url) auto.add('searchUrl');
  if (st0.urlPattern?.linkPattern && recipe0.linkPattern === st0.urlPattern.linkPattern) auto.add('linkPattern');
  if (recipe0.priceSpot?.learnedAt) auto.add('priceSpot');
  if (st0.sitemap && Array.isArray(recipe0.sitemaps) && recipe0.sitemaps[0] === st0.sitemap.url) auto.add('sitemaps');
  const discarded = [];
  const recipe = { ...recipe0 };
  for (const k of ['searchUrl', 'linkPattern', 'priceSpot', 'sitemaps', 'sitemapRoots']) {
    if (auto.has(k) && !manual.has(k) && recipe[k] !== undefined) { delete recipe[k]; discarded.push(k); }
  }
  if (!manual.has('priceSpot') && recipe.priceSpot === undefined && recipe.method !== 'regex') delete recipe.method;
  for (const k of ['structure', 'urlStyle', 'listsProducts', 'listsProductsNote', 'sitemapIndex', 'deadSearch']) delete recipe[k];
  // a half-read sitemap queue belongs to the old sitemap addresses: start over on the next Index
  await ensureSitemapProgress(env);
  await env.DB.prepare('DELETE FROM sitemap_progress WHERE site_table = ? AND site_id = ?').bind(t, id).run();
  const handPrice = recipe.priceSpot && (manual.has('priceSpot') || !auto.has('priceSpot')) ? recipe.priceSpot : null;

  const strategies = [];
  const strat = (id, label, ok, detail) => strategies.push({ id, label, ok, detail });
  const notes = [];
  let fetches = 0;
  const s = { analyzedAt: new Date().toISOString(), base, requests: 0, remapped: true };

  try {
    const robots = await loadRobots(env, row, base, { needSitemaps: true });
    s.robots = { found: true, crawlDelay: robots.crawlDelay, disallowRules: robots.disallow.length };
    const fetchPage = async (url, xml = false) => {
      if (fetches >= REMAP_MAX_FETCHES) return { skipped: 'fetch limit reached' };
      if (!xml && !allowed(robots, url)) return { skipped: `robots.txt disallows ${new URL(url).pathname}` };
      fetches++;
      try {
        return xml ? { text: await fetchXml(env, url), url } : { text: (await get(env, url)).html, url };
      } catch (e) {
        if (e.blocked || e.busy) throw e;
        return { skipped: e.message };
      }
    };

    // home page: platform, search url and category links
    let homeHtml = '';
    const home = await fetchPage(`${base}/`);
    if (home.text) {
      homeHtml = home.text;
      s.platform = platformOf(homeHtml);
      s.search = searchFromHome(homeHtml, home.url || base);
      strat('home', 'Home page', true, `${s.platform || 'platform not recognised'}${s.search ? `; search ${s.search.url}` : '; no search form found'}.`);
    } else strat('home', 'Home page', false, home.skipped);

    // 2. sitemap
    let urls = [];
    let sitemapRoots = [];
    const sm = { url: null, index: false, children: 0, productSitemaps: [] };
    const fromRobots = robotsSitemaps(robots, base);
    const candidates = [...new Set([manualSitemapUrl, ...fromRobots, ...SITEMAP_GUESSES.map((p) => `${base}${p}`)].filter(Boolean))].slice(0, SITEMAP_TRY_MAX + 1);
    const tried = [];
    let usedIdx = 0;
    for (const cand of candidates) {
      if (urls.length >= 5 || usedIdx >= SITEMAP_TRY_MAX) break;
      usedIdx++;
      const x = await fetchPage(cand, true);
      if (!x.text) { tried.push(`${cand} (${x.skipped})`); continue; }
      const locs = sitemapLocs(x.text);
      if (!locs.length) { tried.push(`${cand} (no urls in it)`); continue; }
      sm.url = cand;
      let got = locs;
      if (/<sitemapindex/i.test(x.text) || locs.some(isChildSitemap)) {
        sm.index = true;
        const kids = childSitemaps(x.text, locs);
        sm.children = kids.length;
        const wanted = kids.filter((u) => { try { return !isNonProductSitemap(u); } catch { return false; } });
        sm.productSitemaps = wanted.filter(isProductSitemap).slice(0, 20);
        got = [];
        for (const k of [...sm.productSitemaps, ...wanted.filter((u) => !isProductSitemap(u))].slice(0, 2)) {
          const y = await fetchPage(k, true);
          if (y.text) { sm.opened = sm.opened || k; got.push(...sitemapLocs(y.text)); } else tried.push(`${k} (${y.skipped})`);
          if (got.length >= 5) break;
        }
      }
      got = got.filter((u) => { try { const q = new URL(u); return q.host === host && !isChildSitemap(u) && !NON_PRODUCT_URL.test(q.pathname) && !isListingUrl(u) && q.pathname.length > 1; } catch { return false; } });
      if (got.length >= 5) { urls = got.slice(0, ANALYZE_SAMPLE); sitemapRoots = [cand]; break; }
      tried.push(`${cand} (${got.length} product-like urls)`);
    }
    if (urls.length) {
      s.sitemap = { ...sm, sampled: urls.length };
      strat('sitemap', 'Sitemap', true, `${sm.url}${sm.index ? ` (index of ${sm.children} sitemaps${sm.opened ? `, opened ${sm.opened}` : ''})` : ''}: ${urls.length.toLocaleString('en-AU')} product-like urls.${tried.length ? ` Tried first: ${tried.join('; ')}.` : ''}`);
    } else strat('sitemap', 'Sitemap', false, tried.length ? `Nothing usable: ${tried.join('; ')}.` : 'No sitemap address to try.');

    let found = urls.slice(0, 5000);
    let find = urls.length >= 5 ? 'sitemap' : null;
    let listUrls = [];

    // 3. category pages from the home page
    if (!find && homeHtml) {
      const cats = [];
      for (const m of homeHtml.matchAll(/<a\b[^>]*href=["']([^"'#]+)["']/gi)) {
        try {
          const u = new URL(m[1].replace(/&amp;/g, '&'), base);
          if (u.host !== host || u.search || !/^\/[\w%-]+(\/[\w%-]+)?\/?$/.test(u.pathname)) continue;
          if (/\/(cart|checkout|account|login|register|contact|about|blog|news|help|faq|terms|privacy|returns|shipping|wishlist|compare|search)\b/i.test(u.pathname)) continue;
          if (!cats.includes(u.href)) cats.push(u.href);
        } catch {}
      }
      const picked = cats.slice(0, 3);
      const got = new Set();
      const msgs = [];
      for (const cu of picked) {
        const r = await fetchPage(cu);
        if (!r.text) { msgs.push(`${new URL(cu).pathname} (${r.skipped})`); continue; }
        const links = productLinks(r.text, cu, null, 60).filter((u) => !isListingUrl(u));
        msgs.push(`${new URL(cu).pathname} (${links.length} product links)`);
        links.forEach((u) => got.add(u));
        if (got.size >= 5) break;
      }
      if (got.size >= 5) {
        listUrls = [...got];
        found = listUrls;
        find = 'listing';
        strat('listing', 'Category pages', true, `${got.size} product links from ${msgs.join(', ')}.`);
      } else strat('listing', 'Category pages', false, picked.length ? `Too few product links: ${msgs.join(', ')}.` : 'No category links found on the home page.');
    } else if (!find) strat('listing', 'Category pages', false, 'Home page was not readable.');

    // 4. web search of the site
    if (!find) {
      try {
        const res = await searchWeb(await withSearchKeys(env), `site:${bareHost(row.domain)} buy`);
        if (!res.used) throw new Error(res.failures.join(' '));
        const hits = res.results.map((x) => x.url).filter((u) => { try { return new URL(u).host.replace(/^www\./, '') === host.replace(/^www\./, '') && !isListingUrl(u); } catch { return false; } });
        if (hits.length >= 2) { found = hits; listUrls = hits; find = 'websearch'; strat('websearch', 'Search engine', true, `${hits.length} product-like pages found, e.g. ${hits[0]}`); }
        else strat('websearch', 'Search engine', false, `${res.results.length} results, ${hits.length} usable product pages.`);
      } catch (e) {
        strat('websearch', 'Search engine', false, String(e.message || e));
      }
    }
    if (!find && s.search) { find = 'search'; strat('search', 'Site search', true, `Will use the site's own search: ${s.search.url}`); }
    if (!find) notes.push('No way found to list this site\'s products. Enter a sitemap address by hand and try again.');

    s.find = find;
    const pats = found.length >= 5 ? urlPattern(found) : null;
    s.urlPattern = pats;

    // 5. price: one product page
    const known = t === 'competitors'
      ? await env.DB.prepare('SELECT url FROM product_pages WHERE competitor_id = ? ORDER BY manual DESC, last_ok_at DESC LIMIT 1').bind(id).first()
      : await env.DB.prepare('SELECT url FROM manufacturer_pages WHERE manufacturer_id = ? LIMIT 1').bind(id).first();
    const samples = [known?.url, ...found.filter((u) => PRODUCT_PATH.test(new URL(u).pathname) || find !== 'sitemap').slice(Math.floor(found.length / 2)), ...found].filter(Boolean);
    const sampleList = [...new Set(samples)].slice(0, 2);
    let spot = null, priceSample = null, priceHtml = null, priceUrl = null;
    const priceTries = [];
    const spots = [
      ...(manualSpot ? [['Your selector', manualSpot]] : []),
      ...(handPrice ? [['Price set by hand', handPrice]] : []),
      ['JSON-LD offers.price', { type: 'jsonld' }],
      ...PRICE_META.map((n) => [`<meta ${n}>`, { type: 'meta', name: n }]),
      ['itemprop="price"', { type: 'itemprop' }],
      ...PRICE_ATTRS.map((a) => [`[${a}]`, { type: 'attr', attr: a }]),
    ];
    for (const su of sampleList) {
      const pg = await fetchPage(su);
      if (!pg.text) { priceTries.push(`${new URL(su).pathname}: ${pg.skipped}`); continue; }
      priceHtml = priceHtml || pg.text;
      priceUrl = priceUrl || pg.url || su;
      const results = [];
      for (const [label, sp] of spots) {
        const v = readSpot(pg.text, sp);
        results.push(`${label} ${v ? '✓' : '✗'}`);
        if (v && !spot) { spot = sp; priceSample = v; priceUrl = pg.url || su; }
      }
      if (!spot) {
        const g = guessCssSpot(pg.text);
        results.push(`CSS class ${g ? '✓' : '✗'}`);
        if (g) { spot = g.spot; priceSample = g.price; priceUrl = pg.url || su; }
      }
      priceTries.push(`${new URL(su).pathname}: ${results.join(', ')}`);
      if (spot) { priceHtml = pg.text; break; }
    }
    if (spot) strat('price', 'Price', true, `${spotLabel(spot)} (sample ${priceSample}). ${priceTries.join(' | ')}`);
    else strat('price', 'Price', false, sampleList.length ? `Not found on ${sampleList.length} page${sampleList.length === 1 ? '' : 's'}: ${priceTries.join(' | ')}. The page may need JavaScript or be behind bot protection; enter a price selector by hand.` : 'No product page to look at.');
    if (priceHtml) {
      s.page = { url: priceUrl, ...productPageMap(priceHtml) };
      if (spot) s.page.price = { ...spot, label: spotLabel(spot), sample: priceSample };
    }

    // 6. save: what worked, plus anything typed by hand (kept for later re-maps)
    const filled = [];
    const fresh = await env.DB.prepare(`SELECT recipe FROM ${t} WHERE id = ?`).bind(id).first();
    const out = { ...recipe, ...(fresh?.recipe ? Object.fromEntries(Object.entries(JSON.parse(fresh.recipe)).filter(([k]) => k === 'robots' || k === 'blockedUntil')) : {}) };
    if (s.search?.url && !out.searchUrl) { out.searchUrl = s.search.url; filled.push('searchUrl'); }
    if (pats?.linkPattern && !out.linkPattern) { out.linkPattern = pats.linkPattern; filled.push('linkPattern'); }
    if (spot && (manualSpot || !out.priceSpot)) {
      const { type, ...rest } = spot;
      if (spot.type === 'regex') { out.priceRegex = spot.regex; out.method = 'regex'; }
      else out.priceSpot = { ...spot, label: spotLabel(spot), learnedAt: s.analyzedAt };
      if (!manualSpot) { if (out.method !== 'regex') out.method = type; filled.push('priceSpot'); }
    }
    if (manualSpot && spot && sameSpot(spot, manualSpot)) manual.add(manualSpot.type === 'regex' ? 'priceRegex' : 'priceSpot');
    const keepRoots = manual.has('sitemapRoots') && !manualSitemap;
    if (sitemapRoots.length && !keepRoots) {
      out.sitemaps = [sm.url, ...(sm.productSitemaps || [])].slice(0, 16);
      out.sitemapRoots = sitemapRoots;
      if (manualSitemapUrl && sitemapRoots[0] === manualSitemapUrl) { manual.add('sitemaps'); manual.add('sitemapRoots'); }
      else { manual.delete('sitemaps'); manual.delete('sitemapRoots'); filled.push('sitemaps'); }
    }
    // pages found without a sitemap are stored so View pages and crawl have something to work from
    if (listUrls.length) {
      const pageTable = t === 'manufacturers' ? 'manufacturer_site_pages' : 'site_pages';
      const idCol = t === 'manufacturers' ? 'manufacturer_id' : 'competitor_id';
      const stmts = listUrls.slice(0, 200).map((u) => env.DB.prepare(`INSERT OR IGNORE INTO ${pageTable} (${idCol}, url) VALUES (?,?)`).bind(id, u));
      for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
      out.indexedAt = s.analyzedAt;
      out.pageCount = Math.max(out.pageCount || 0, listUrls.length);
    }
    s.requests = fetches;
    s.notes = notes;
    s.strategies = strategies;
    s.summary = recipeSummary(s);
    out.structure = s;
    out.auto = [...new Set([...auto].filter((k) => out[k] !== undefined && !manual.has(k)).concat(filled))];
    out.manual = [...manual];
    await env.DB.prepare(`UPDATE ${t} SET recipe = ? WHERE id = ?`).bind(JSON.stringify(out), id).run();
    if (t === 'competitors') await forgetMisses(env, id);
    return json({ structure: s, strategies, discarded, filled, worked: { sitemap: !!sitemapRoots.length, find, price: !!spot }, recipe: out });
  } catch (e) {
    if (!e.blocked) throw e;
    return json({ blocked: true, until: await saveBlock(env, id, e, t), requests: fetches });
  }
}

// the method most analysed sites share: what to rely on first when pulling product data
async function structureSummary(env) {
  const [comps, mfrs] = await Promise.all([
    env.DB.prepare("SELECT id, name, domain, recipe FROM competitors WHERE kind = 'web'").all(),
    env.DB.prepare('SELECT id, brand AS name, domain, recipe FROM manufacturers').all(),
  ]);
  const sites = [];
  for (const [kind, rows] of [['retail', comps.results], ['manufacturer', mfrs.results]]) {
    for (const r of rows) {
      const st = r.recipe ? JSON.parse(r.recipe).structure : null;
      if (st) sites.push({ kind, id: r.id, name: r.name, domain: r.domain, s: st });
    }
  }
  const tally = (fn) => {
    const m = new Map();
    for (const x of sites) for (const v of [].concat(fn(x.s) || [])) m.set(v, (m.get(v) || 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]).map(([value, n]) => ({ value, n }));
  };
  const out = {
    analysed: sites.length,
    find: tally((s) => s.find || 'unknown'),
    price: tally((s) => s.page?.price?.label || 'not found'),
    gtin: tally((s) => s.page?.ids?.gtin?.replace(/“.*”/, 'label') || 'not found'),
    mpn: tally((s) => s.page?.ids?.mpn?.replace(/“.*”/, 'label') || 'not found'),
    sku: tally((s) => s.page?.ids?.sku?.replace(/“.*”/, 'label') || 'not found'),
    platform: tally((s) => s.platform || 'unknown'),
    sites: sites.map((x) => ({ kind: x.kind, id: x.id, name: x.name, domain: x.domain, summary: x.s.summary, analyzedAt: x.s.analyzedAt })),
  };
  // the common denominator: the most shared source for each field, with how many sites have it
  const top = (list) => list.find((x) => x.value !== 'not found' && x.value !== 'unknown') || null;
  out.common = { find: top(out.find), price: top(out.price), gtin: top(out.gtin), mpn: top(out.mpn), sku: top(out.sku) };
  return json(out);
}

// "Clear pause": lifts the pause, but the site is still asked slowly (slow and strikes stay)
const liftPause = (env, domain) => clean(domain) ? env.DB.prepare('UPDATE site_throttle SET paused_until = 0 WHERE host = ?').bind(throttleHost(baseOf({ domain }))).run() : null;
async function unblock(env, id) {
  const c = await env.DB.prepare('SELECT domain, recipe FROM competitors WHERE id = ?').bind(id).first();
  if (!c) return json({ error: 'not found' }, 404);
  const recipe = c.recipe ? JSON.parse(c.recipe) : {};
  delete recipe.blockedUntil;
  await env.DB.prepare('UPDATE competitors SET recipe = ? WHERE id = ?').bind(JSON.stringify(recipe), id).run();
  await liftPause(env, c.domain);
  return json({ ok: true });
}

// every stored page of one website, newest sitemap order, with a search box and paging (read only)
async function sitePages(env, id, url, table) {
  const mfr = siteTable(table) === 'manufacturers';
  const c = await env.DB.prepare(mfr ? 'SELECT id, brand AS name, domain FROM manufacturers WHERE id = ?' : 'SELECT id, name, domain FROM competitors WHERE id = ?').bind(id).first();
  if (!c) return json({ error: 'not found' }, 404);
  const q = clean(url.searchParams.get('q'));
  const limit = Math.min(200, Math.max(1, +url.searchParams.get('limit') || 100));
  const offset = Math.max(0, +url.searchParams.get('offset') || 0);
  const text = q && lowerAscii(q);
  const where = `sp.${mfr ? 'manufacturer_id' : 'competitor_id'} = ?1 AND (?2 IS NULL OR ${has(['sp.url', 'sp.name', 'sp.sku', 'sp.mpn'], '?2')})`;
  const [total, rows] = await Promise.all([
    env.DB.prepare(`SELECT COUNT(*) AS n FROM ${mfr ? 'manufacturer_site_pages' : 'site_pages'} sp WHERE ${where}`).bind(id, text).first(),
    env.DB
      .prepare(
        mfr
          ? `SELECT sp.id, sp.url, sp.name, sp.sku, sp.mpn, NULL AS last_price, NULL AS fetched_at, pr.sku AS product_sku
             FROM manufacturer_site_pages sp
             LEFT JOIN manufacturer_pages mp ON mp.manufacturer_id = sp.manufacturer_id AND mp.url = sp.url
             LEFT JOIN products pr ON pr.id = mp.product_id
             WHERE ${where} ORDER BY sp.id LIMIT ?3 OFFSET ?4`
          : `SELECT sp.id, sp.url, sp.name, sp.sku, sp.mpn, sp.last_price, sp.fetched_at, pr.sku AS product_sku
             FROM site_pages sp
             LEFT JOIN product_pages pp ON pp.competitor_id = sp.competitor_id AND pp.url = sp.url
             LEFT JOIN products pr ON pr.id = pp.product_id
             WHERE ${where} ORDER BY sp.id LIMIT ?3 OFFSET ?4`
      )
      .bind(id, text, limit, offset)
      .all(),
  ]);
  const pages = rows.results.map((r) => {
    let kind = 'other';
    try { kind = pageKind(new URL(r.url).pathname); } catch {}
    return { ...r, kind };
  });
  return json({ site: c.name, total: total.n, offset, limit, pages });
}

async function siteStatus(env, id) {
  const c = await env.DB.prepare('SELECT id, name, domain, recipe FROM competitors WHERE id = ?').bind(id).first();
  if (!c) return json({ error: 'not found' }, 404);
  const s = await env.DB
    .prepare(
      `SELECT COUNT(*) AS total, COUNT(fetched_at) AS crawled,
         SUM(CASE WHEN gtin IS NOT NULL OR mpn IS NOT NULL OR sku IS NOT NULL THEN 1 ELSE 0 END) AS withIdentifiers
       FROM site_pages WHERE competitor_id = ?`
    )
    .bind(id)
    .first();
  const recipe = c.recipe ? JSON.parse(c.recipe) : null;
  return json({
    total: s.total,
    crawled: s.crawled,
    withIdentifiers: s.withIdentifiers || 0,
    recipe,
    blockedUntil: recipe?.blockedUntil ?? null,
  });
}

const SEARCH_ASKS = 12, SEARCH_ASKS_BULK = 6; // most requests one product may cost while searching a site
const DEAD_SEARCH_AFTER = 3;

// true when bulk pulls should not search this site: its search never led to a page, and either a full page list is stored
// (what is not in the list is hardly ever found by the search) or several products were searched for in vain lately
const FULL_LIST = 500;
async function searchIsUseless(env, competitorId, hasPages) {
  const r = await env.DB
    .prepare(
      `SELECT (SELECT COUNT(*) FROM web_misses WHERE competitor_id = ?1 AND tried_at > datetime('now', '-14 days')
           AND product_id NOT IN (SELECT product_id FROM product_pages WHERE competitor_id = ?1)) AS misses,
         EXISTS (SELECT 1 FROM product_pages WHERE competitor_id = ?1 AND found_via = 'search') AS found,
         (SELECT COUNT(*) FROM (SELECT 1 FROM site_pages WHERE competitor_id = ?1 LIMIT ${FULL_LIST})) AS stored`
    )
    .bind(competitorId).first();
  return !r.found && (r.stored >= FULL_LIST || r.misses >= (hasPages ? 5 : 12));
}

// opts.bulk: a price saved lately is reused, and sites that never answer a search are not searched (bulk pulls)
async function checkPrice(env, productId, competitorId, opts = {}) {
  const [p, c, mapped0, last, missed, no] = await Promise.all([
    env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(productId).first(),
    env.DB.prepare("SELECT * FROM competitors WHERE id = ? AND kind = 'web'").bind(competitorId).first(),
    mappedPage(env, productId, competitorId),
    opts.bulk ? recentWebPrice(env, productId, competitorId, 30) : null,
    opts.bulk ? recentMiss(env, productId, competitorId) : null,
    env.DB.prepare('SELECT url FROM page_rejects WHERE product_id = ? AND competitor_id = ?').bind(productId, competitorId).all(),
  ]);
  const rejected = new Set(no.results.map((r) => r.url));
  if (!p || !c || !clean(c.domain)) return { error: 'product or web competitor (with domain) not found' };
  const until = activeBlock(c);
  if (until) return { blocked: true, until };
  if (opts.bulk) {
    // bulk pulls skip a product checked within the recheck window (3 days; recipe.recheckDays sets it per site)
    // and one that was searched for without success within the last 3 days, so a site is not asked again and again
    let days = 3;
    try { const d = Number(JSON.parse(c.recipe || '{}').recheckDays); if (d >= 1 && d <= 30) days = Math.floor(d); } catch {}
    const since = new Date(Date.parse(feedDay(env)) - days * 86400000).toISOString().slice(0, 10);
    if (last && last.day >= since) return { price: last.price, url: last.url, method: last.day === feedDay(env) ? 'already-today' : 'recent', checkedDay: last.day };
    // a page set or matched since then is still read
    if (missed && mapped0 && !mapped0.manual && mapped0.found_at < missed) return { error: 'its page showed no price in the last 3 days, skipped (use Check on the product page to try again)', skipped: true };
    if (missed && !mapped0) return { error: 'not found in the last 3 days, skipped (use Check on the product page to try again)', skipped: true };
  }
  const base = baseOf(c);
  const terms = [...new Set([p.ean, p.mpn, p.sku].map(clean).filter(Boolean))];
  const seen = new Set(); // no url is fetched twice in one check
  const tried = [];

  try {
    const robots = await loadRobots(env, c, base);
    const recipe = c.recipe ? JSON.parse(c.recipe) : null;
    const polite = async (url) => {
      if (seen.has(url)) throw new Error('already fetched in this check');
      if (!allowed(robots, url)) throw new Error('disallowed by robots.txt');
      seen.add(url);
      return get(env, url);
    };
    // a found page is indexed to this product unless another product owns it
    // the url is where the page ended up after redirects; spot is where its price was read
    const found = async (price, url, method, via, spot) => {
      const [indexed] = await Promise.all([
        claimPage(env, p.id, c.id, url, via),
        saveWebPrice(env, p.id, c.id, price, url),
        spot && rememberPriceSpot(env, c.id, spot, recipe?.priceSpot),
      ]);
      return { price, url, method, indexed, ...(spot ? { priceAt: spotLabel(spot) } : {}) };
    };
    // a fetched page that redirected: keep the final url (unless it is a redirect to the home page / off site)
    const settle = async (from, page) => {
      const land = landing(from, page.url);
      if (land.moved && !land.gone) await followRedirect(env, c.id, from, land.url);
      return land;
    };

    // 0. the page already indexed for this product: no searching
    let mapped = mapped0;
    if (mapped && !mapped.manual && isListingUrl(mapped.url)) {
      // indexed before listing pages were refused: forget it and look for the real product page
      await unclaimPage(env, p.id, c.id);
      tried.push(`${mapped.url}: a search / listing page, searching for the product page`);
      mapped = null;
    }
    if (mapped) {
      try {
        const page = await polite(mapped.url);
        const land = await settle(mapped.url, page);
        if (land.gone && mapped.manual) {
          return { error: `manually set page now redirects to ${page.url}. Edit or clear it on the product page.`, url: mapped.url, manual: true };
        } else if (land.gone) {
          // redirected to the home page or off site: the product is gone there
          await unclaimPage(env, p.id, c.id);
          tried.push(`${mapped.url}: now redirects to ${page.url}, searching again`);
        } else {
          const verdict = mapped.manual ? { ok: true } : productPageVerdict(page.html, land.url, p);
          const fallback = productFromHtml(page.html, p).price;
          const hit = !verdict.ok ? null
            : priceFromHtml(page.html, recipe, true, p) || (fallback != null ? { price: fallback, method: 'jsonld' } : null);
          if (!verdict.ok) {
            await unclaimPage(env, p.id, c.id);
            tried.push(`${land.url}: not this product's page (${verdict.reason}), searching again`);
          } else if (hit) {
            const res = await found(hit.price, land.url, mapped.manual ? 'manual' : 'indexed', 'indexed', hit.spot);
            if (mapped.manual) {
              await env.DB
                .prepare('UPDATE product_pages SET last_ok_at = ? WHERE product_id = ? AND competitor_id = ?')
                .bind(new Date().toISOString(), p.id, c.id)
                .run();
            }
            return { ...res, ...(land.moved ? { redirectedFrom: mapped.url } : {}) };
          } else {
            if (opts.bulk) await noteMiss(env, p.id, c.id);
            return { error: 'indexed page found but it shows no price', url: land.url, tried: [land.url] };
          }
        }
      } catch (e) {
        if (e.blocked || e.busy) throw e;
        // manual page: never forgotten silently, the user decides
        if (mapped.manual) return { error: `manually set page could not be loaded: ${e.message}. Edit or clear it on the product page.`, url: mapped.url, manual: true };
        // page gone: forget it and look again
        if (e.status === 404 || e.status === 410) await unclaimPage(env, p.id, c.id);
        else {
          if (opts.bulk) await noteMiss(env, p.id, c.id);
          return { error: `indexed page could not be loaded: ${e.message}`, url: mapped.url };
        }
        tried.push(`${mapped.url}: gone (${e.status}), searching again`);
      }
    }

    // 1. product pages discovered from the sitemap. A site never indexed has its sitemap read first (bulk pulls only:
    // one site per request there), so pages come from the list the site publishes rather than from guessed searches
    let hint = null;
    const anyPages = async () => !!(await env.DB.prepare('SELECT 1 FROM site_pages WHERE competitor_id = ? LIMIT 1').bind(c.id).first());
    let hasPages = await anyPages();
    let justIndexed = false;
    if (opts.bulk && !hasPages && !recipe?.indexedAt) {
      const idx = await indexSitemap(env, c.id, 'competitors');
      if (idx.blocked) return { blocked: true, until: idx.until, limit: idx.limit };
      if (idx.later) return { error: idx.error, skipped: true, later: true };
      hasPages = await anyPages();
      justIndexed = true;
    }
    if (hasPages) {
      let sp = await findSitePage(env, c.id, p, rejected);
      if (sp && isListingUrl(sp.url)) sp = null;
      // a price stored by Crawl was read without knowing the product (it may be another variant's): that page is read again
      if (sp && sp.fetched_at?.slice(0, 10) === today() && !(sp.last_price != null && sp.known)) {
        tried.push(`${sp.url}: fetched today, no price`);
      } else if (sp && !allowed(robots, sp.url)) {
        await markFetched(env, sp.id);
        tried.push(`${sp.url}: disallowed by robots.txt`);
      } else if (sp) {
        try {
          const page = await polite(sp.url);
          const land = landing(sp.url, page.url);
          const verdict = land.gone ? { ok: false } : productPageVerdict(page.html, land.url, p);
          if (!verdict.ok && !land.gone) tried.push(`${land.url}: not this product's page (${verdict.reason})`);
          const hit = verdict.ok ? priceFromHtml(page.html, recipe, true, p) : null;
          await env.DB
            .prepare('UPDATE site_pages SET last_price = ?, fetched_at = ? WHERE id = ?')
            .bind(hit?.price ?? null, new Date().toISOString(), sp.id)
            .run();
          if (land.moved && !land.gone) await followRedirect(env, c.id, sp.url, land.url);
          if (hit) return await found(hit.price, land.url, 'sitemap', 'sitemap', hit.spot);
        } catch (e) {
          if (e.blocked || e.busy) throw e;
        }
      } else if (!opts.bulk) {
        const counts = await env.DB
          .prepare('SELECT COUNT(*) AS total, COUNT(fetched_at) AS crawled FROM site_pages WHERE competitor_id = ?')
          .bind(c.id).first();
        if (counts.total > counts.crawled) hint = `not found in ${counts.crawled} crawled pages; ${counts.total - counts.crawled} pages not crawled yet, run Crawl`;
      }
    }

    // reading the sitemap used up this request's fetches: searching waits for the next pull, and no miss is recorded
    if (justIndexed) return { error: 'sitemap read first, no page matched in it yet; pull again to search', skipped: true, later: true };

    // a site whose own search never finds our products is not searched again and again by bulk pulls: those requests
    // bring nothing and are what gets us blocked. The count covers two weeks, so it is tried again after that.
    if (opts.bulk && await searchIsUseless(env, c.id, hasPages)) {
      return { error: "not in this site's stored pages, and its own search has never found our products, so it was not searched (use Check on the product page to search anyway)", skipped: true };
    }

    // 2. guess search urls; result links another product already owns are skipped, not fetched,
    // and only links whose url looks like this product (identifier, or brand/type as the site uses them) are opened
    const { match: linkMatch } = buildMatcher([p], recipe?.urlStyle || {});
    const likely = (links) => {
      const scored = links.map((l) => ({ l, m: linkMatch(l) }));
      const sure = scored.filter((x) => x.m?.sure);
      if (sure.length) return sure.map((x) => x.l);
      // links that name an accessory for this product or a neighbouring model are never opened
      const fair = links.filter((l) => { const t = slugTokens(l); return !namedIn(p, t) && !siblingIn(p, t); });
      if (!recipe?.urlStyle?.brands && !recipe?.urlStyle?.categories) return fair.slice(0, 2);
      return scored.filter((x) => x.m && fair.includes(x.l)).sort((a, b) => b.m.score - a.m.score).map((x) => x.l).slice(0, 3);
    };
    // with a sitemap stored, only two guessed search addresses are tried: every miss is a request that can get us blocked
    // and a guessed address that keeps answering 404 is dropped for this site. The whole search has a request limit.
    const dead = { ...(recipe?.deadSearch || {}) };
    const searches = recipe?.searchUrl ? [recipe.searchUrl]
      : SEARCH_GUESSES.filter((g) => (dead[g] || 0) < DEAD_SEARCH_AFTER).slice(0, hasPages ? 2 : undefined).map((g) => base + g);
    const gone = new Set();
    let asks = opts.bulk ? SEARCH_ASKS_BULK : SEARCH_ASKS;
    for (const term of terms) {
      for (const tpl of searches) {
        if (gone.has(tpl) || asks <= 0) continue;
        asks--;
        const searchUrl = tpl.replace('{q}', encodeURIComponent(term));
        try {
          const s = await polite(searchUrl);
          // the search may land straight on the product page (a redirect); a results page itself never counts
          let hit = null;
          let pageUrl = s.url;
          if (s.html.includes(term) && !rejected.has(pageKey(s.url)) && productPageVerdict(s.html, s.url, p).ok &&
            !(await claimedByOthers(env, c.id, p.id, [s.url])).size) {
            hit = priceFromHtml(s.html, recipe, true, p);
          }
          if (!hit) {
            // search, category and "featured" links are never opened
            const links = productLinks(s.html, s.url, recipe?.linkPattern, 40).filter((l) => !isListingUrl(l) && !rejected.has(pageKey(l)));
            const taken = await claimedByOthers(env, c.id, p.id, links);
            const open = links.filter((l) => !taken.has(pageKey(l)));
            const free = likely(open).slice(0, 5);
            if (taken.size) tried.push(`${searchUrl}: skipped ${taken.size} page(s) already indexed to other products`);
            if (open.length > free.length) tried.push(`${searchUrl}: left ${open.length - free.length} result link(s) that do not look like this product`);
            for (const link of free) {
              if (asks-- <= 0) break;
              let page;
              try {
                page = await polite(link);
              } catch (e) {
                if (e.blocked || e.busy) throw e;
                continue;
              }
              if (!page.html.includes(term)) continue; // must mention our identifier
              const land = landing(link, page.url);
              if (land.gone) continue;
              const verdict = productPageVerdict(page.html, land.url, p);
              if (!verdict.ok) { tried.push(`${land.url}: skipped, ${verdict.reason}`); continue; }
              hit = priceFromHtml(page.html, recipe, true, p);
              if (hit) { pageUrl = land.url; break; }
            }
          }
          if (hit) {
            const now = await env.DB.prepare('SELECT recipe FROM competitors WHERE id = ?').bind(c.id).first();
            const cur = now?.recipe ? JSON.parse(now.recipe) : {};
            const learned = { ...cur, searchUrl: tpl, method: cur.method || hit.method };
            await env.DB.prepare('UPDATE competitors SET recipe = ? WHERE id = ?').bind(JSON.stringify(learned), c.id).run();
            return { ...(await found(hit.price, pageKey(pageUrl), hit.method, 'search', hit.spot)), learned: !recipe?.searchUrl };
          }
          tried.push(`${searchUrl}: no price`);
        } catch (e) {
          if (e.blocked || e.busy) throw e;
          if (e.status === 404 || e.status === 410) {
            gone.add(tpl); // not asked again for this product's other codes
            const guess = !recipe?.searchUrl && tpl.slice(base.length);
            if (guess) {
              dead[guess] = (dead[guess] || 0) + 1;
              await env.DB.prepare("UPDATE competitors SET recipe = json_set(COALESCE(recipe, '{}'), '$.deadSearch', json(?)) WHERE id = ?").bind(JSON.stringify(dead), c.id).run();
            }
          }
          tried.push(String(e.message || e));
        }
      }
    }
    if (opts.bulk) await noteMiss(env, p.id, c.id);
    return {
      error: 'price not found. Set a recipe for this domain.' + (hint ? ` Hint: ${hint}.` : ''),
      tried: tried.slice(0, 6),
    };
  } catch (e) {
    if (e.limit) return { blocked: true, limit: true, until: e.until, error: e.message };
    if (e.busy) return { error: e.message, skipped: true, later: true };
    if (!e.blocked) throw e;
    return { blocked: true, until: await saveBlock(env, competitorId, e) };
  }
}

// POST /api/sites/:id/match: links products to pages already stored from the sitemap, by address alone. Nothing is
// requested from the site, so it works while the site blocks us. A product that has a page (typed or found) is left
// alone, and the next price check still verifies each page before trusting it.
async function matchStoredPages(env, competitorId) {
  const c = await env.DB.prepare("SELECT * FROM competitors WHERE id = ? AND kind = 'web'").bind(competitorId).first();
  if (!c) return json({ error: 'not found' }, 404);
  await ensureProductPages(env);
  const products = await productsForMatching(env);
  const byId = new Map(products.map((p) => [p.id, p]));
  const [haveRows, no] = await Promise.all([
    env.DB.prepare('SELECT product_id, url, manual, last_ok_at FROM product_pages WHERE competitor_id = ?').bind(c.id).all(),
    env.DB.prepare('SELECT product_id, url FROM page_rejects WHERE competitor_id = ?').bind(c.id).all(),
  ]);
  // links made by an earlier, looser match and never read since: the ones today's rules would not make are dropped first
  const agrees = (p, url) => { const t = slugTokens(url), v = namedIn(p, t); return v ? v.ok : wordsAgree(p, t); };
  const stale = haveRows.results.filter((r) => !r.manual && !r.last_ok_at && byId.has(r.product_id) && !agrees(byId.get(r.product_id), r.url));
  for (let i = 0; i < stale.length; i += 100) {
    await env.DB.batch(stale.slice(i, i + 100).map((r) =>
      env.DB.prepare('DELETE FROM product_pages WHERE product_id = ? AND competitor_id = ? AND manual = 0 AND last_ok_at IS NULL').bind(r.product_id, c.id)));
  }
  const have = haveRows.results.filter((r) => !stale.includes(r));
  const linked = new Set(have.map((r) => r.product_id)), taken = new Set(have.map((r) => r.url));
  const rejected = new Set(no.results.map((r) => `${r.product_id}|${r.url}`));
  const { match } = buildMatcher(products, {});
  const pages = (await env.DB.prepare(`SELECT url, name FROM site_pages WHERE competitor_id = ? ORDER BY ${AU_FIRST}, id`).bind(c.id).all()).results;
  const best = new Map();   // product id -> { url, score, tie }
  for (const r of pages) {
    const url = pageKey(r.url);
    if (taken.has(url) || isListingUrl(url) || NON_PRODUCT_URL.test(url)) continue;
    const m = match(url, r.name);
    if (!m?.sure || linked.has(m.pid) || rejected.has(`${m.pid}|${url}`)) continue;
    const cur = best.get(m.pid);
    if (!cur || m.score > cur.score) best.set(m.pid, { url, score: m.score, tie: false });
    // two different pages fitting equally well on words alone (colours, sizes): too unsure to pick one
    else if (m.score === cur.score && m.score < ID_SCORE && url !== cur.url) cur.tie = true;
  }
  const rows = [...best].filter(([, v]) => !v.tie).map(([pid, v]) => [pid, v.url]);
  let added = 0;
  for (let i = 0; i < rows.length; i += 250) {
    const r = await env.DB.prepare(
      `INSERT OR IGNORE INTO product_pages (product_id, competitor_id, url, found_via)
       SELECT json_extract(value, '$[0]'), ?, json_extract(value, '$[1]'), 'sitemap' FROM json_each(?) WHERE true`
    ).bind(c.id, JSON.stringify(rows.slice(i, i + 250))).run();
    added += r.meta.changes;
  }
  // a product with a page now is looked up again, even if it was not found a few days ago
  return json({ pages: pages.length, matched: added, unsure: best.size - rows.length, already: linked.size, dropped: stale.length });
}

// ---------- matches to check ----------
// Automatic matches whose address, title or price does not fit our product. They stay out of the dashboard's lowest and
// median prices until the user says what they are. Pages set or confirmed by hand are never listed.
const OWN_DAYS = 30, WEB_DAYS = 14; // how old a price may be and still be shown
// each product's newest price of ours up to a day
const ownLatest = (env, day) => env.DB
  .prepare(`SELECT product_id, price, MAX(day) AS day FROM own_prices WHERE day <= ?1 AND day >= date(?1, '-${OWN_DAYS} days') GROUP BY product_id`).bind(day).all();
// each site's newest price per product up to a day, with what is needed to judge the match
const webLatest = (env, day, productId = null) => env.DB
  .prepare(
    `SELECT w.product_id, w.competitor_id, w.price, w.url, MAX(w.day) AS day, COALESCE(pp.manual, 0) AS manual
     FROM web_prices w LEFT JOIN product_pages pp ON pp.product_id = w.product_id AND pp.competitor_id = w.competitor_id
     WHERE w.day <= ?1 AND w.day >= date(?1, '-${WEB_DAYS} days') AND (?2 IS NULL OR w.product_id = ?2)
     GROUP BY w.product_id, w.competitor_id`
  ).bind(day, productId).all();
const doubtOf = (p, r, own) => (r.manual || !p ? null : matchDoubt(p, r.url || '', null, r.price, own));

// GET /api/matches/review
async function reviewList(env) {
  const day = feedDay(env);
  const [products, own, web, sites] = await Promise.all([
    productsForMatching(env), ownLatest(env, day), webLatest(env, day),
    env.DB.prepare("SELECT id, name FROM competitors WHERE kind = 'web'").all(),
  ]);
  const byId = new Map(products.map((p) => [p.id, p])), ownBy = new Map(own.results.map((r) => [r.product_id, r.price]));
  const site = new Map(sites.results.map((c) => [c.id, c.name]));
  const items = [];
  for (const r of web.results) {
    const p = byId.get(r.product_id);
    if (!p || !r.url || !site.has(r.competitor_id)) continue;
    const reason = doubtOf(p, r, ownBy.get(p.id));
    if (reason) items.push({ product_id: p.id, sku: p.sku || p.mpn || p.ean, label: p.name || p.description, own: ownBy.get(p.id) ?? null, competitor_id: r.competitor_id, site: site.get(r.competitor_id), url: r.url, price: r.price, day: r.day, reason });
  }
  items.sort((a, b) => String(a.sku).localeCompare(String(b.sku)));
  return json({ items });
}

// POST /api/matches/review { product_id, competitor_id, url, right }
// right: the page is kept like one set by hand. Wrong: the page and the prices read from it are forgotten, and it is never linked again
async function reviewAnswer(env, b) {
  const pid = +b.product_id, cid = +b.competitor_id, url = clean(b.url);
  if (!pid || !cid || !url || typeof b.right !== 'boolean') return json({ error: 'product_id, competitor_id, url and right are needed' }, 400);
  const key = pageKey(url);
  if (b.right) {
    const owner = await env.DB.prepare('SELECT pr.sku FROM product_pages pp JOIN products pr ON pr.id = pp.product_id WHERE pp.competitor_id = ? AND pp.url IN (?, ?) AND pp.product_id != ?').bind(cid, key, url, pid).first();
    if (owner) return json({ error: `That page is already linked to ${owner.sku}. Clear it there first.` }, 409);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO product_pages (product_id, competitor_id, url, found_via, last_ok_at, manual) VALUES (?, ?, ?, 'confirmed', ?, 1)
         ON CONFLICT (product_id, competitor_id) DO UPDATE SET url = excluded.url, found_via = 'confirmed', manual = 1`
      ).bind(pid, cid, key, new Date().toISOString()),
      env.DB.prepare('DELETE FROM page_rejects WHERE product_id = ? AND competitor_id = ? AND url = ?').bind(pid, cid, key),
    ]);
  } else {
    await env.DB.batch([
      env.DB.prepare('INSERT OR IGNORE INTO page_rejects (product_id, competitor_id, url) VALUES (?, ?, ?)').bind(pid, cid, key),
      env.DB.prepare('DELETE FROM product_pages WHERE product_id = ? AND competitor_id = ? AND url IN (?, ?)').bind(pid, cid, key, url),
      env.DB.prepare('DELETE FROM web_prices WHERE product_id = ? AND competitor_id = ? AND url IN (?, ?)').bind(pid, cid, key, url),
    ]);
  }
  return json({ ok: true });
}

// ---------- one manufacturer page covering several products (a series data sheet) ----------
// Each table row naming one of the brand's part numbers becomes that product's details, keyed by the table's headings.
function rowsForProducts(html, products) {
  const text = (c) => decodeEntities(c.replace(/<[^>]+>/g, ' ').replace(/&nbsp;|&#160;/g, ' ')).replace(/\s*●\s*/g, '; ').replace(/\s+/g, ' ').replace(/^; /, '').trim();
  const want = new Map();
  for (const p of products) for (const v of [p.sku, p.mpn]) { const a = alnum(v); if (a.length >= 4) want.set(a, p.id); }
  const out = new Map();   // product id -> { description, specs }
  for (const t of html.matchAll(/<table[\s\S]*?<\/table>/gi)) {
    const rows = [...t[0].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)].map((r) => [...r[1].matchAll(/<(th|td)[^>]*>([\s\S]*?)<\/\1>/gi)].map((c) => text(c[2])));
    rows.forEach((cells, i) => {
      // the part number sits in the first or second cell ("Model | Product ID | ...")
      const pid = want.get(alnum(cells[0])) ?? want.get(alnum(cells[1]));
      if (pid == null || cells.length < 2) return;
      // heading: the nearest "Model / Product / SKU" row above. If its cells don't line up, the columns can't be trusted
      let head = null;
      for (let j = i - 1; j >= 0 && !head; j--) if (rows[j].length > 1 && /^(model|product|sku|part|switch)\b/i.test(rows[j][0])) head = rows[j];
      if (!head || head.length !== cells.length) return;
      const got = out.get(pid) || { description: null, specs: {} };
      cells.forEach((v, k) => {
        const key = (head[k] || '').slice(0, 60);
        if (!key || !v || want.has(alnum(v)) || /^(model|product id|sku|part (number|no))/i.test(key)) return;
        if (/^description$/i.test(key)) got.description = got.description || v.slice(0, 600);
        else if (!got.specs[key] && Object.keys(got.specs).length < 40) got.specs[key] = v.slice(0, 200);
      });
      out.set(pid, got);
    });
  }
  return out;
}

// POST /api/manufacturers/:id/page { url } reads that one page (or { html } from a saved copy, which requests nothing),
// and { apply: true, items } saves what was shown. Only empty fields and new attributes are filled.
async function manufacturerDataPage(env, id, request) {
  const m = await env.DB.prepare('SELECT * FROM manufacturers WHERE id = ?').bind(id).first();
  if (!m) return json({ error: 'not found' }, 404);
  const b = (await request.json().catch(() => null)) || {};
  const url = clean(b.url);
  if (url && !(clean(m.domain) && sameSite(url, baseOf(m)))) return json({ error: `The link must be a page on ${m.domain}.` }, 400);
  const products = (await env.DB.prepare('SELECT id, sku, mpn, description, specs FROM products WHERE TRIM(brand) = ? COLLATE NOCASE').bind(m.brand).all()).results;

  if (b.apply) {
    const byId = new Map(products.map((p) => [p.id, p]));
    let saved = 0;
    for (const it of (Array.isArray(b.items) ? b.items : []).slice(0, 200)) {
      const p = byId.get(Number(it.id));
      if (!p) continue;
      const specs = { ...(it.specs || {}), ...(parseSpecs(p.specs) || {}) };
      await env.DB.prepare(
        `UPDATE products SET description = COALESCE(NULLIF(description, ''), ?), specs = ?, source_url = COALESCE(?, source_url), enriched_at = ? WHERE id = ?`
      ).bind(clean(it.description), Object.keys(specs).length ? JSON.stringify(specs) : null, url, new Date().toISOString(), p.id).run();
      saved++;
    }
    return json({ saved });
  }

  let html = typeof b.html === 'string' ? b.html : '';
  if (!html) {
    if (!url) return json({ error: 'Paste a page link or pick a saved page.' }, 400);
    const paused = activeBlock(m);
    if (paused) return json({ error: `${m.brand} site is paused until ${paused}. Save the page from your browser and pick the file instead.` }, 409);
    m._table = 'manufacturers';
    const fetchPage = await fetcherFor(env, m);
    if (fetchPage && !allowed(fetchPage.robots, url)) return json({ error: 'robots.txt does not allow the app to read that page. Save it from your browser and pick the file instead.' }, 409);
    html = fetchPage ? await fetchPage(url) : null;
    if (!html) return json({ error: `The app could not read that page${fetchPage?.blockedUntil ? ' (the site asked us to back off)' : ''}. Save it from your browser and pick the file instead.` }, 409);
  }
  const found = rowsForProducts(html, products);
  return json({
    total: products.length,
    items: products.filter((p) => found.has(p.id)).map((p) => ({ id: p.id, sku: p.sku || p.mpn, ...found.get(p.id) })),
  });
}

// ---------- login and session ----------
// cookie: session=<expiryMs>.<hmacSHA256hex(expiryMs, secret)>
const SESSION_MS = 30 * 24 * 3600 * 1000;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60 * 1000;
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const digest = async (s) => new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(String(s ?? ''))));
// constant-time byte comparison
const sameBytes = (a, b) => {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
};

async function sign(env, msg) {
  const secret = env.SESSION_SECRET || hex(await digest(`session:${env.APP_PASSWORD}`));
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(String(msg))));
}

async function validSession(env, request) {
  if (!env.APP_PASSWORD) return false;
  const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)session=([^;]+)/);
  if (!m) return false;
  const [exp, sig = ''] = m[1].split('.');
  if (!/^\d+$/.test(exp) || Number(exp) <= Date.now()) return false;
  return sameBytes(enc.encode(sig), enc.encode(await sign(env, exp)));
}

let loginTableReady = false;
async function ensureLoginTable(env) {
  if (loginTableReady) return;
  await env.DB
    .prepare('CREATE TABLE IF NOT EXISTS login_fails (ip TEXT PRIMARY KEY, count INTEGER, locked_until TEXT)')
    .run();
  loginTableReady = true;
}

async function login(env, request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
  await ensureLoginTable(env);
  // counted before the password is looked at, in one statement, so many tries at once cannot slip past the limit
  const row = await env.DB.prepare(
    `INSERT INTO login_fails (ip, count, locked_until) VALUES (?1, 1, NULL)
     ON CONFLICT(ip) DO UPDATE SET count = CASE WHEN locked_until <= ?2 THEN 1 ELSE count + 1 END,
       locked_until = CASE WHEN locked_until > ?2 THEN locked_until END
     RETURNING count, locked_until`
  ).bind(ip, new Date(Date.now()).toISOString()).first();
  const lock = () => env.DB.prepare('UPDATE login_fails SET locked_until = ? WHERE ip = ?').bind(new Date(Date.now() + LOCK_MS).toISOString(), ip).run();
  if (row.locked_until || row.count > MAX_FAILS) {
    if (!row.locked_until) await lock();
    return json({ error: 'too many failed attempts, try again later' }, 429);
  }
  const b = await request.json().catch(() => ({}));
  if (sameBytes(await digest(b?.password), await digest(env.APP_PASSWORD))) {
    await env.DB.prepare('DELETE FROM login_fails WHERE ip = ?').bind(ip).run();
    const exp = Date.now() + SESSION_MS;
    const res = json({ ok: true });
    res.headers.set(
      'set-cookie',
      `session=${exp}.${await sign(env, exp)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`
    );
    return res;
  }
  if (row.count >= MAX_FAILS) {
    await lock();
    return json({ error: 'too many failed attempts, try again later' }, 429);
  }
  return json({ error: 'wrong password' }, 401);
}

function logout() {
  const res = json({ ok: true });
  res.headers.set('set-cookie', 'session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0');
  return res;
}

// ---------- manual products and enrichment ----------
const str = (v) => (typeof v === 'string' || typeof v === 'number' ? clean(v) : null);
const abs = (u, base) => {
  try {
    return u ? new URL(u, base).href : null;
  } catch {
    return null;
  }
};

async function addProduct(env, request) {
  const b = await request.json().catch(() => ({}));
  const r = { ean: clean(b.ean), mpn: clean(b.mpn), sku: clean(b.sku), name: clean(b.name), brand: clean(b.brand) };
  const hasPrice = b.price != null && String(b.price).trim() !== '';
  const price = hasPrice ? num(b.price) : null;
  if (!(r.ean || r.mpn || r.sku)) return json({ error: 'ean, mpn or sku required' }, 400);
  if (hasPrice && price == null) return json({ error: 'price must be a number' }, 400);
  await ensureFeedCols(env);
  const known = productIndex((await env.DB.prepare('SELECT id, ean, mpn, sku, added_via FROM products ORDER BY id').all()).results, true).find(r);
  let id = known?.id;
  if (id) {
    // already listed: only blanks are filled in
    await env.DB.prepare(
      `UPDATE products SET ean = COALESCE(ean, ?), mpn = COALESCE(mpn, ?), sku = COALESCE(sku, ?),
       name = COALESCE(name, ?), brand = COALESCE(brand, ?) WHERE id = ?`
    ).bind(r.ean, r.mpn, r.sku, r.name, r.brand, id).run();
  } else {
    id = (await env.DB.prepare('INSERT INTO products (ean, mpn, sku, name, brand) VALUES (?,?,?,?,?)')
      .bind(r.ean, r.mpn, r.sku, r.name, r.brand).run()).meta.last_row_id;
  }
  if (price != null) {
    await env.DB
      .prepare('INSERT OR REPLACE INTO own_prices (product_id, day, price) VALUES (?,?,?)')
      .bind(id, feedDay(env), price)
      .run();
  }
  // adding a product never fetches a website: details are looked up only when the user asks (enrich: true / Re-lookup button)
  if (b.enrich === true) return json(await enrichedBody(env, id));
  const p = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
  return json({ id, enriched: false, product: productRow(p) });
}

async function enrichedBody(env, id) {
  const enriched = await enrichProduct(env, id);
  const p = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
  return { id, enriched, product: productRow(p) };
}

// after a brand change: auto-found manufacturer pages of another brand's site are dropped; hand-set pages move to the new brand's manufacturer when it has one
async function afterRetag(env, ids) {
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50), q = part.map(() => '?').join(',');
    await env.DB.batch([
      env.DB.prepare(
        `DELETE FROM manufacturer_pages WHERE manual = 0 AND product_id IN (${q}) AND manufacturer_id IS NOT (
           SELECT m.id FROM products p JOIN manufacturers m ON TRIM(m.brand) = TRIM(p.brand) COLLATE NOCASE WHERE p.id = manufacturer_pages.product_id)`
      ).bind(...part),
      env.DB.prepare(
        `UPDATE manufacturer_pages SET manufacturer_id = COALESCE((
           SELECT m.id FROM products p JOIN manufacturers m ON TRIM(m.brand) = TRIM(p.brand) COLLATE NOCASE WHERE p.id = manufacturer_pages.product_id), manufacturer_id)
         WHERE manual = 1 AND product_id IN (${q})`
      ).bind(...part),
      env.DB.prepare(`DELETE FROM manufacturer_misses WHERE product_id IN (${q})`).bind(...part),
    ]);
  }
}

// POST /api/products/retag { ids: [..] | from_brand, brand, domain? } sets the brand on many products; domain creates the manufacturer when none exists
async function retagProducts(env, request) {
  await ensureExtraTables(env);
  const b = (await request.json().catch(() => null)) || {};
  const brand = clean(b.brand);
  if (!brand) return json({ error: 'brand required' }, 400);
  let ids = Array.isArray(b.ids) ? b.ids.map(Number).filter(Number.isInteger) : [];
  if (!ids.length && clean(b.from_brand)) {
    ids = (await env.DB.prepare('SELECT id FROM products WHERE TRIM(brand) = ? COLLATE NOCASE').bind(clean(b.from_brand)).all()).results.map((r) => r.id);
  }
  if (!ids.length) return json({ error: 'no products to retag' }, 400);
  if (ids.length > 5000) return json({ error: 'too many products at once (max 5000)' }, 400);
  // keep the spelling of an existing manufacturer or brand; a new name creates a manufacturer without a website
  const known = await env.DB.prepare('SELECT brand FROM manufacturers WHERE brand = ? COLLATE NOCASE').bind(brand).first()
    || await env.DB.prepare('SELECT TRIM(brand) AS brand FROM products WHERE TRIM(brand) = ? COLLATE NOCASE LIMIT 1').bind(brand).first();
  const name = known?.brand || brand;
  let createdMfr = false;
  if (!(await env.DB.prepare('SELECT id FROM manufacturers WHERE brand = ? COLLATE NOCASE').bind(name).first())) {
    await env.DB.prepare('INSERT INTO manufacturers (brand, domain) VALUES (?, NULL)').bind(name).run();
    createdMfr = true;
  }
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    await env.DB.prepare(`UPDATE products SET brand = ? WHERE id IN (${part.map(() => '?').join(',')})`).bind(name, ...part).run();
  }
  await afterRetag(env, ids);
  return json({ ok: true, brand: name, retagged: ids.length, createdManufacturer: createdMfr });
}

// PUT /api/products/:id/manufacturer-page { url } saves a hand-picked page without fetching it; DELETE clears it
async function setManufacturerPage(env, id, request, del) {
  await ensureExtraTables(env);
  const p = await env.DB.prepare('SELECT id, brand, source_url FROM products WHERE id = ?').bind(id).first();
  if (!p) return json({ error: 'not found' }, 404);
  if (del) {
    await env.DB.prepare('DELETE FROM manufacturer_pages WHERE product_id = ?').bind(id).run();
    return json({ ok: true, cleared: true });
  }
  const b = (await request.json().catch(() => null)) || {};
  const raw = clean(b.url);
  let u;
  try { u = new URL(raw); } catch { return json({ error: 'not a valid URL' }, 400); }
  if (!/^https?:$/.test(u.protocol)) return json({ error: 'URL must start with http:// or https://' }, 400);
  const brand = clean(p.brand);
  if (!brand) return json({ error: 'Set the product brand first: the page belongs to the brand’s manufacturer.' }, 400);
  let m = await env.DB.prepare('SELECT id, domain FROM manufacturers WHERE brand = ? COLLATE NOCASE').bind(brand).first();
  if (!m) {
    const r = await env.DB.prepare('INSERT INTO manufacturers (brand, domain) VALUES (?, ?)').bind(brand, u.hostname.replace(/^www\./, '')).run();
    m = { id: r.meta.last_row_id };
  } else if (!clean(m.domain)) {
    await env.DB.prepare('UPDATE manufacturers SET domain = ? WHERE id = ?').bind(u.hostname.replace(/^www\./, ''), m.id).run();
  }
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO manufacturer_pages (product_id, manufacturer_id, url, checked_at, manual) VALUES (?1, ?2, ?3, NULL, 1)
       ON CONFLICT (product_id) DO UPDATE SET manufacturer_id = ?2, url = ?3, manual = 1`
    ).bind(id, m.id, u.href),
    env.DB.prepare('UPDATE products SET source_url = COALESCE(source_url, ?) WHERE id = ?').bind(u.href, id),
    env.DB.prepare('DELETE FROM manufacturer_misses WHERE product_id = ?').bind(id),
  ]);
  return json({ ok: true, url: u.href });
}

// product status set by hand (never touched by feeds or sites): null = normal, else one of LIFECYCLES
const LIFECYCLES = ['made_to_order', 'end_of_life', 'discontinued', 'coming_soon', 'special_order'];
let lifecycleReady = false;
async function ensureLifecycle(env) {
  if (lifecycleReady) return;
  const pc = (await env.DB.prepare('PRAGMA table_info(products)').all()).results.map((c) => c.name);
  if (!pc.includes('lifecycle')) await alterTable(env, 'ALTER TABLE products ADD COLUMN lifecycle TEXT');
  if (!pc.includes('extras')) await alterTable(env, 'ALTER TABLE products ADD COLUMN extras TEXT');
  lifecycleReady = true;
}
const lifecycleOf = (v) => (LIFECYCLES.includes(v) ? v : null);

// POST /api/products/lifecycle { ids: [..], status: '' | made_to_order | end_of_life | ... } sets the status by hand
async function setLifecycle(env, request) {
  await ensureLifecycle(env);
  const b = (await request.json().catch(() => null)) || {};
  const status = clean(b.status) ? lifecycleOf(b.status) : null;
  if (clean(b.status) && !status) return json({ error: 'unknown status' }, 400);
  const ids = Array.isArray(b.ids) ? b.ids.map(Number).filter(Number.isInteger) : [];
  if (!ids.length) return json({ error: 'no products' }, 400);
  if (ids.length > 5000) return json({ error: 'too many products at once (max 5000)' }, 400);
  for (let i = 0; i < ids.length; i += 50) {
    const part = ids.slice(i, i + 50);
    await env.DB.prepare(`UPDATE products SET lifecycle = ? WHERE id IN (${part.map(() => '?').join(',')})`).bind(status, ...part).run();
  }
  return json({ ok: true, status, updated: ids.length });
}

async function updateProduct(env, id, request) {
  await ensureLifecycle(env);
  const b = await request.json().catch(() => ({}));
  const specs = b.specs && typeof b.specs === 'object' && !Array.isArray(b.specs) ? JSON.stringify(b.specs) : null;
  const r = await env.DB
    .prepare(
      `UPDATE products SET name = COALESCE(?, name), brand = COALESCE(?, brand),
       description = COALESCE(?, description), specs = COALESCE(?, specs) WHERE id = ?`
    )
    .bind(clean(b.name), clean(b.brand), clean(b.description), specs, id)
    .run();
  if (!r.meta.changes) return json({ error: 'not found' }, 404);
  if (typeof b.lifecycle === 'string') {
    await env.DB.prepare('UPDATE products SET lifecycle = ? WHERE id = ?').bind(lifecycleOf(b.lifecycle), id).run();
  }
  if (clean(b.brand)) await afterRetag(env, [id]);
  const p = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
  return json({ ok: true, product: productRow(p) });
}

// a stored product page from any competitor, matched like findSitePage but across all competitors
async function findAnySitePage(env, p) {
  const gtin = normGtin(p.ean), mpn = normText(p.mpn), sku = normText(p.sku);
  await ensureWebMisses(env);
  const no = new Set((await env.DB.prepare('SELECT competitor_id, url FROM page_rejects WHERE product_id = ?').bind(p.id).all()).results.map((r) => `${r.competitor_id}|${r.url}`));
  const ok = (r) => !no.has(`${r.competitor_id}|${pageKey(r.url)}`);
  const hit = (await env.DB
    .prepare(
      `SELECT competitor_id, url FROM site_pages WHERE
         (?1 IS NOT NULL AND gtin = ?1) OR (?2 IS NOT NULL AND mpn = ?2) OR (?3 IS NOT NULL AND sku = ?3)
       LIMIT 40`
    )
    .bind(gtin, mpn, sku)
    .all()).results.find(ok);
  if (hit) return hit;
  const likes = urlLikes(p);
  if (!likes.length) return null;
  const rows = (await env.DB
    .prepare(`SELECT competitor_id, url FROM site_pages WHERE ${likeAny(likes, 1)} ORDER BY ${likeRank(likes, 1)} LIMIT 60`)
    .bind(...likes)
    .all()).results;
  return rows.find((r) => ok(r) && !isListingUrl(r.url) && namedIn(p, slugTokens(r.url))?.ok) || null;
}

// a paced, robots-aware fetcher for one competitor; resolves to html or null (throws only when the site is busy, see Busy)
// fetchPage.lastUrl is where the last successful fetch ended up after redirects.
async function fetcherFor(env, c) {
  if (!c?.domain || activeBlock(c)) return null;
  try {
    const robots = await loadRobots(env, c, baseOf(c));
    let stopped = false;
    const fetchPage = async (url) => {
      if (stopped || !allowed(robots, url)) return null;
      try {
        const page = await get(env, url);
        fetchPage.lastUrl = page.url || url;
        fetchPage.answered = true;
        fetchPage.status = 200;
        return page.html;
      } catch (e) {
        fetchPage.status = e.status || null;
        if (e.status < 500) fetchPage.answered = true;
        if (e.blocked) {
          stopped = true;
          fetchPage.blockedUntil = await saveBlock(env, c.id, e, c._table);
        }
        if (e.busy) throw e;
        return null;
      }
    };
    fetchPage.robots = robots;
    return fetchPage;
  } catch (e) {
    if (e.busy) throw e;
    if (e.blocked) await saveBlock(env, c.id, e, c._table);
    return null;
  }
}

// same search guesses as checkPrice; a search page counts only if it landed on the product page itself
async function findOnCompetitor(env, c, term, p) {
  const fetchPage = await fetcherFor(env, c);
  if (!fetchPage) return null;
  const recipe = c.recipe ? JSON.parse(c.recipe) : null;
  // filling in details is never worth a block: two guesses that have not failed before, and only links that look like this product
  const dead = recipe?.deadSearch || {};
  const searches = recipe?.searchUrl ? [recipe.searchUrl] : SEARCH_GUESSES.filter((g) => (dead[g] || 0) < DEAD_SEARCH_AFTER).slice(0, 2).map((s) => baseOf(c) + s);
  const { match } = buildMatcher([p]);
  for (const tpl of searches) {
    const searchUrl = tpl.replace('{q}', encodeURIComponent(term));
    const html = await fetchPage(searchUrl);
    if (!html) continue;
    const landed = fetchPage.lastUrl;
    if (html.includes(term) && productPageVerdict(html, landed, p).ok) return { url: landed, html };
    for (const link of productLinks(html, landed, recipe?.linkPattern, 40).filter((l) => !isListingUrl(l) && match(l)?.sure).slice(0, 2)) {
      const page = await fetchPage(link);
      if (page && page.includes(term) && productPageVerdict(page, fetchPage.lastUrl, p).ok) return { url: fetchPage.lastUrl, html: page };
    }
  }
  return null;
}

// product details from a competitor page: JSON-LD Product, og meta, two-cell spec tables
const SPEC_SKIP = new Set([
  'name', 'description', 'image', 'url', 'sku', 'mpn', 'gtin', 'gtin8', 'gtin12', 'gtin13', 'gtin14', 'ean',
  'brand', 'offers', 'price', 'lowprice', 'highprice', 'pricecurrency', 'availability', 'aggregaterating',
  'review', 'additionalproperty', 'itemcondition', 'category',
]);

const metaTag = (html, prop) => {
  const m =
    html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']*)`, 'i')) ||
    html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${prop}["']`, 'i'));
  return clean(m?.[1]);
};

const firstUrl = (v) => {
  if (!v) return null;
  if (typeof v === 'string') return clean(v);
  if (Array.isArray(v)) {
    for (const x of v) {
      const u = firstUrl(x);
      if (u) return u;
    }
    return null;
  }
  return typeof v === 'object' ? firstUrl(v.url ?? v.contentUrl ?? null) : null;
};

function detailsFromHtml(html) {
  const pf = productFromHtml(html);
  const products = [];
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const walk = (o) => {
        if (!o || typeof o !== 'object') return;
        if (Array.isArray(o)) return o.forEach(walk);
        if (/Product/i.test([].concat(o['@type'] || []).join(' '))) products.push(o);
        Object.values(o).forEach(walk);
      };
      walk(JSON.parse(m[1]));
    } catch {}
  }
  const ld = products[0] || {};

  const specs = new Map();
  const addSpec = (k, v) => {
    const key = str(k), val = str(v);
    if (!key || val == null || specs.has(key) || specs.size >= 40) return;
    specs.set(key, val.slice(0, 200));
  };
  for (const ap of [].concat(ld.additionalProperty || [])) {
    if (ap && typeof ap === 'object') addSpec(ap.name, ap.value);
  }
  for (const [k, v] of Object.entries(ld)) {
    if (!k.startsWith('@') && !SPEC_SKIP.has(k.toLowerCase())) addSpec(k, v);
  }
  // rows of two cells (th/td) in a table inside an element whose class or id contains "spec"
  for (const open of html.matchAll(/<[a-z][^>]*\b(?:class|id)=["'][^"']*spec[^"']*["'][^>]*>/gi)) {
    const table = html.slice(open.index, open.index + 20000).match(/<table[\s\S]*?<\/table>/i);
    if (!table) continue;
    for (const row of table[0].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
      const cells = [...row[1].matchAll(/<(th|td)[^>]*>([\s\S]*?)<\/\1>/gi)].map((c) =>
        c[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
      );
      if (cells.length === 2) addSpec(cells[0], cells[1]);
    }
  }

  const brand = typeof ld.brand === 'string' ? ld.brand : ld.brand?.name;
  return {
    name: str(ld.name) || metaTag(html, 'og:title') || pf.name,
    brand: str(brand),
    description: str(ld.description) || metaTag(html, 'og:description'),
    image: firstUrl(ld.image) || metaTag(html, 'og:image'),
    gtin: pf.gtin,
    mpn: pf.mpn,
    specs: Object.fromEntries(specs),
  };
}

// a value we may write to products.col without colliding with another product
async function freeValue(db, col, val, productId) {
  if (!val) return null;
  const hit = await db.prepare(`SELECT id FROM products WHERE ${col} = ? AND id != ?`).bind(val, productId).first();
  return hit ? null : val;
}

// fills blank product fields from a competitor page. A competitor price is never saved as ours.
async function enrichProduct(env, productId) {
  const p = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(productId).first();
  if (!p) return false;
  const term = [p.ean, p.mpn, p.sku].map(clean).find(Boolean);
  if (!term) return false;

  // 1. a stored page from any competitor carrying one of our identifiers
  let page = null;
  const sp = await findAnySitePage(env, p);
  if (sp && !isListingUrl(sp.url)) {
    const c = await env.DB.prepare('SELECT * FROM competitors WHERE id = ?').bind(sp.competitor_id).first();
    const fetchPage = await fetcherFor(env, c);
    const html = fetchPage ? await fetchPage(sp.url) : null;
    if (html && productPageVerdict(html, fetchPage.lastUrl || sp.url, p).ok) page = { url: sp.url, html };
  }
  // 2. otherwise search the web competitors (max 3)
  if (!page) {
    const webs = (await env.DB
      .prepare(`SELECT * FROM competitors WHERE ${WEB_WITH_DOMAIN} ORDER BY id LIMIT 3`)
      .all()).results;
    for (const c of webs) {
      page = await findOnCompetitor(env, c, term, p);
      if (page) break;
    }
  }
  if (!page) return false;

  const d = detailsFromHtml(page.html);
  const ean = await freeValue(env.DB, 'ean', d.gtin, p.id);
  const mpn = await freeValue(env.DB, 'mpn', d.mpn, p.id);
  // existing (manual) specs win over page specs
  const merged = { ...d.specs, ...(parseSpecs(p.specs) || {}) };
  await env.DB
    .prepare(
      `UPDATE products SET ean = COALESCE(ean, ?), mpn = COALESCE(mpn, ?), name = COALESCE(name, ?),
       brand = COALESCE(brand, ?), description = COALESCE(description, ?), image = COALESCE(image, ?),
       specs = ?, source_url = ?, enriched_at = ? WHERE id = ?`
    )
    .bind(
      ean, mpn, d.name, d.brand, d.description, abs(d.image, page.url),
      Object.keys(merged).length ? JSON.stringify(merged) : null,
      page.url, new Date().toISOString(), p.id
    )
    .run();
  return true;
}

// ---------- equivalents, manufacturer sites, custom columns, settings ----------
// Created on first API call (like product_pages); listed in schema.sql for reference.
// once per isolate: every call used to repeat ~10 schema round trips to D1
let extraTablesReady = false;
async function ensureExtraTables(env) {
  if (extraTablesReady) return;
  await ensureExtraTablesOnce(env);
  extraTablesReady = true;
}
async function ensureExtraTablesOnce(env) {
  await env.DB.batch(
    [
      `CREATE TABLE IF NOT EXISTS product_equivalents (
         product_id INTEGER PRIMARY KEY REFERENCES products(id),
         group_id INTEGER NOT NULL)`,
      'CREATE INDEX IF NOT EXISTS idx_product_equivalents_group ON product_equivalents(group_id)',
      `CREATE TABLE IF NOT EXISTS manufacturers (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         brand TEXT NOT NULL UNIQUE COLLATE NOCASE,
         domain TEXT,
         recipe TEXT,
         created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
      `CREATE TABLE IF NOT EXISTS manufacturer_pages (
         product_id INTEGER PRIMARY KEY REFERENCES products(id),
         manufacturer_id INTEGER NOT NULL REFERENCES manufacturers(id),
         url TEXT NOT NULL,
         checked_at TEXT)`,
      // every page url in a manufacturer's sitemap (same idea as site_pages for retail websites)
      `CREATE TABLE IF NOT EXISTS manufacturer_site_pages (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         manufacturer_id INTEGER NOT NULL REFERENCES manufacturers(id),
         url TEXT NOT NULL,
         gtin TEXT, mpn TEXT, sku TEXT, name TEXT,
         UNIQUE (manufacturer_id, url))`,
      `CREATE TABLE IF NOT EXISTS custom_columns (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         label TEXT NOT NULL UNIQUE COLLATE NOCASE,
         created_at TEXT DEFAULT CURRENT_TIMESTAMP)`,
      `CREATE TABLE IF NOT EXISTS product_custom_values (
         product_id INTEGER NOT NULL REFERENCES products(id),
         column_id INTEGER NOT NULL REFERENCES custom_columns(id),
         value TEXT NOT NULL,
         PRIMARY KEY (product_id, column_id))`,
      'CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT)',
      // products a manufacturer lookup did not find, so a bulk index skips them for a while
      // when a brand's website was last looked for automatically (found = saved host or null)
      `CREATE TABLE IF NOT EXISTS manufacturer_discovery (
         brand TEXT PRIMARY KEY COLLATE NOCASE,
         tried_at TEXT NOT NULL,
         found TEXT)`,
      // cleaned spec values (number in a base unit + unit + tidy text); products.specs is never changed, so deleting these undoes a cleanup
      `CREATE TABLE IF NOT EXISTS product_spec_clean (
         product_id INTEGER NOT NULL REFERENCES products(id),
         key TEXT NOT NULL,
         text TEXT,
         num REAL,
         unit TEXT,
         raw TEXT NOT NULL,
         PRIMARY KEY (product_id, key))`,
      `CREATE TABLE IF NOT EXISTS manufacturer_misses (
         product_id INTEGER PRIMARY KEY REFERENCES products(id),
         manufacturer_id INTEGER NOT NULL,
         tried_at TEXT NOT NULL)`,
    ].map((q) => env.DB.prepare(q))
  );
  const mcols = (await env.DB.prepare('PRAGMA table_info(manufacturer_pages)').all()).results;
  if (!mcols.some((c) => c.name === 'manual')) {
    await alterTable(env, 'ALTER TABLE manufacturer_pages ADD COLUMN manual INTEGER NOT NULL DEFAULT 0');
  }
  await ensureFeedCols(env);
  await dropListingPages(env);
  await ensureCategoryTables(env);
}

// one-off: pages found automatically before listing pages were refused (search results, "featured", categories)
// are forgotten so the next pull finds the real product page. Manually set pages are kept.
async function dropListingPages(env) {
  const KEY = 'listing_pages_dropped_v1';
  if (await env.DB.prepare('SELECT 1 FROM app_settings WHERE key = ?').bind(KEY).first()) return;
  const [pp, mp] = await Promise.all([
    env.DB.prepare('SELECT product_id, competitor_id, url FROM product_pages WHERE manual = 0').all(),
    env.DB.prepare('SELECT product_id, url FROM manufacturer_pages').all(),
  ]);
  const stmts = [
    ...pp.results.filter((r) => isListingUrl(r.url)).map((r) =>
      env.DB.prepare('DELETE FROM product_pages WHERE product_id = ? AND competitor_id = ? AND manual = 0').bind(r.product_id, r.competitor_id)),
    ...mp.results.filter((r) => isListingUrl(r.url)).map((r) =>
      env.DB.prepare('DELETE FROM manufacturer_pages WHERE product_id = ?').bind(r.product_id)),
  ];
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  await env.DB.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').bind(KEY, String(stmts.length)).run();
}

const lowest = (arr) => {
  const v = arr.filter((x) => x != null);
  return v.length ? Math.min(...v) : null;
};

// --- spec cleanup: button-triggered, reads saved specs only (no fetching), keeps the original values ---
async function cleanScan(env) {
  const rows = (await env.DB.prepare('SELECT id, specs FROM products WHERE specs IS NOT NULL').all()).results;
  const products = rows.map((r) => ({ id: r.id, specs: parseSpecs(r.specs) })).filter((p) => p.specs);
  return { products: products.length, ...analyse(products) };
}

// GET /api/clean/preview -> what Clean up would change, without saving anything
async function cleanPreview(env) {
  const r = await cleanScan(env);
  const have = await env.DB.prepare('SELECT COUNT(*) AS n, COUNT(DISTINCT product_id) AS p FROM product_spec_clean').first();
  return json({
    products: r.products, values: r.values, textCleaned: r.textCleaned, numeric: r.numeric, skipped: r.skipped,
    rows: r.rows.length,
    saved: have?.n || 0,
    attributes: r.attributes.slice(0, 80),
    attributeCount: r.attributes.length,
  });
}

// POST /api/clean/apply -> replaces the saved cleaned values with a fresh pass
async function cleanApply(env) {
  const r = await cleanScan(env);
  const stmts = [env.DB.prepare('DELETE FROM product_spec_clean')];
  for (const x of r.rows) {
    stmts.push(
      env.DB.prepare('INSERT OR REPLACE INTO product_spec_clean (product_id, key, text, num, unit, raw) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(x.pid, x.key, x.text, x.n, x.u, x.raw)
    );
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return json({ ok: true, saved: r.rows.length, numeric: r.numeric, textCleaned: r.textCleaned, skipped: r.skipped });
}

// POST /api/clean/revert -> forgets every cleaned value; the original specs were never changed
async function cleanRevert(env) {
  const r = await env.DB.prepare('DELETE FROM product_spec_clean').run();
  return json({ ok: true, removed: r.meta?.changes ?? 0 });
}

// --- equivalents: products in the same group are interchangeable ---
const groupOf = async (env, id) =>
  (await env.DB.prepare('SELECT group_id FROM product_equivalents WHERE product_id = ?').bind(id).first())?.group_id ?? null;

async function equivalentsOf(env, id, day) {
  const g = await groupOf(env, id);
  if (g == null) return [];
  // the same prices the dashboard shows: the newest of each, leaving out matches still to be checked
  const rows = (
    await env.DB
      .prepare(
        `SELECT p.id, p.sku, p.name, p.brand, p.mpn, p.ean, p.image, p.description,
           (SELECT price FROM own_prices WHERE product_id = p.id AND day <= ?2 AND day >= date(?2, '-${OWN_DAYS} days') ORDER BY day DESC LIMIT 1) AS own,
           (SELECT MIN(price) FROM wholesale_prices WHERE product_id = p.id AND day <= ?2 AND day >= date(?2, '-${OWN_DAYS} days')) AS wholesaleLow
         FROM product_equivalents e JOIN products p ON p.id = e.product_id
         WHERE e.group_id = ?1 AND p.id != ?3
         ORDER BY p.sku IS NULL, p.sku, p.name`
      )
      .bind(g, day, id)
      .all()
  ).results;
  return Promise.all(rows.map(async (p) => ({
    ...p,
    webLow: lowest((await webLatest(env, day, p.id)).results.filter((w) => !doubtOf(p, w, p.own)).map((w) => w.price)),
  })));
}

async function linkEquivalent(env, id, request) {
  const b = await request.json().catch(() => ({}));
  const other = Number(b.product_id);
  if (!Number.isInteger(other) || other === id) return json({ error: 'product_id of another product required' }, 400);
  const found = await env.DB.prepare('SELECT COUNT(*) AS n FROM products WHERE id IN (?, ?)').bind(id, other).first();
  if (found.n !== 2) return json({ error: 'product not found' }, 404);
  const [ga, gb] = await Promise.all([groupOf(env, id), groupOf(env, other)]);
  if (ga != null && ga === gb) return json({ ok: true, group_id: ga });
  let g = ga ?? gb;
  if (g == null) g = ((await env.DB.prepare('SELECT MAX(group_id) AS m FROM product_equivalents').first())?.m || 0) + 1;
  const stmts = [];
  // both already grouped: merge b's group into a's
  if (ga != null && gb != null) stmts.push(env.DB.prepare('UPDATE product_equivalents SET group_id = ? WHERE group_id = ?').bind(ga, gb));
  stmts.push(
    env.DB.prepare('INSERT OR IGNORE INTO product_equivalents (product_id, group_id) VALUES (?, ?)').bind(id, g),
    env.DB.prepare('INSERT OR IGNORE INTO product_equivalents (product_id, group_id) VALUES (?, ?)').bind(other, g)
  );
  await env.DB.batch(stmts);
  return json({ ok: true, group_id: g });
}

// takes `other` out of id's group; a group left with one product is dissolved
async function unlinkEquivalent(env, id, other) {
  const g = await groupOf(env, id);
  if (g == null || (await groupOf(env, other)) !== g) return json({ error: 'not linked' }, 404);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM product_equivalents WHERE product_id = ?').bind(other),
    env.DB
      .prepare(
        'DELETE FROM product_equivalents WHERE group_id = ?1 AND (SELECT COUNT(*) FROM product_equivalents WHERE group_id = ?1) < 2'
      )
      .bind(g),
  ]);
  return json({ ok: true });
}

// light product search for pickers: SKU first, then name
// product picker search: free text plus optional brand / category / attribute filters (all must match).
// attr: repeated "name=value" pairs matched against products.specs (case-insensitive, exact value)
async function searchProducts(env, url) {
  const q = clean(url.searchParams.get('q'));
  const brand = clean(url.searchParams.get('brand'));
  const category = Number(url.searchParams.get('category')) || null;
  const attrs = url.searchParams.getAll('attr').map((a) => {
    const i = a.indexOf('=');
    return i > 0 ? [a.slice(0, i).trim(), a.slice(i + 1).trim()] : null;
  }).filter((a) => a && a[0] && a[1]).slice(0, 8);
  const where = [];
  const bind = [];
  if (q) {
    const cols = ['sku', 'name', 'mpn', 'ean', 'brand', 'description'];
    where.push(has(cols, '?'));
    bind.push(...cols.map(() => lowerAscii(q)));
  }
  if (brand) {
    if (brand === NO_BRAND) where.push("(brand IS NULL OR TRIM(brand) = '')");
    else { where.push('TRIM(brand) = ? COLLATE NOCASE'); bind.push(brand); }
  }
  if (category) { where.push('category_id = ?'); bind.push(category); }
  for (const [k, v] of attrs) {
    where.push('EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(products.specs) THEN products.specs ELSE \'{}\' END) WHERE key = ? COLLATE NOCASE AND CAST(value AS TEXT) = ? COLLATE NOCASE)');
    bind.push(k, v);
  }
  const rows = await env.DB
    .prepare(
      `SELECT id, sku, name, brand, mpn, ean, description FROM products
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY sku IS NULL, sku, name LIMIT 30`
    )
    .bind(...bind)
    .all();
  return json({ products: rows.results });
}

// what the picker can filter on: categories in use, and attribute names with their distinct values (2 to 60 each)
async function productFacets(env, url) {
  const category = Number(url.searchParams.get('category')) || null;
  const [cats, rows] = await Promise.all([
    env.DB.prepare('SELECT c.id, c.name, COUNT(p.id) AS n FROM categories c JOIN products p ON p.category_id = c.id GROUP BY c.id ORDER BY c.name COLLATE NOCASE').all(),
    category
      ? env.DB.prepare('SELECT specs FROM products WHERE category_id = ? AND specs IS NOT NULL').bind(category).all()
      : env.DB.prepare('SELECT specs FROM products WHERE specs IS NOT NULL').all(),
  ]);
  const attrs = new Map();
  for (const r of rows.results) {
    const sp = parseSpecs(r.specs) || {};
    for (const [k, v] of Object.entries(sp)) {
      if (v === null || typeof v === 'object') continue;
      const t = String(v).trim();
      if (!t || t.length > 80) continue;
      const m = attrs.get(k) || attrs.set(k, new Map()).get(k);
      m.set(t, (m.get(t) || 0) + 1);
    }
  }
  return json({
    categories: cats.results,
    attrs: [...attrs].filter(([, m]) => m.size >= 2 && m.size <= 60)
      .map(([key, m]) => ({ key, values: [...m].sort((a, b) => b[1] - a[1]).map((x) => x[0]) }))
      .sort((a, b) => a.key.localeCompare(b.key)),
  });
}

// --- custom columns the user adds and fills ---
const listColumns = async (env) =>
  (await env.DB.prepare('SELECT id, label FROM custom_columns ORDER BY id').all()).results;

async function customValues(env, productId) {
  const rows = (
    await env.DB
      .prepare(
        productId == null
          ? 'SELECT product_id, column_id, value FROM product_custom_values'
          : 'SELECT product_id, column_id, value FROM product_custom_values WHERE product_id = ?'
      )
      .bind(...(productId == null ? [] : [productId]))
      .all()
  ).results;
  const m = new Map();
  for (const r of rows) (m.get(r.product_id) || m.set(r.product_id, {}).get(r.product_id))[r.column_id] = r.value;
  return m;
}

async function addColumn(env, request) {
  const b = await request.json().catch(() => ({}));
  const label = clean(b.label)?.slice(0, 60);
  if (!label) return json({ error: 'label required' }, 400);
  if (await env.DB.prepare('SELECT id FROM custom_columns WHERE label = ? COLLATE NOCASE').bind(label).first()) {
    return json({ error: `A column called “${label}” already exists` }, 409);
  }
  const r = await env.DB.prepare('INSERT INTO custom_columns (label) VALUES (?)').bind(label).run();
  return json({ id: r.meta.last_row_id, label });
}

async function renameColumn(env, id, request) {
  const b = await request.json().catch(() => ({}));
  const label = clean(b.label)?.slice(0, 60);
  if (!label) return json({ error: 'label required' }, 400);
  if (await env.DB.prepare('SELECT id FROM custom_columns WHERE label = ? COLLATE NOCASE AND id != ?').bind(label, id).first()) {
    return json({ error: `A column called “${label}” already exists` }, 409);
  }
  const r = await env.DB.prepare('UPDATE custom_columns SET label = ? WHERE id = ?').bind(label, id).run();
  if (!r.meta.changes) return json({ error: 'not found' }, 404);
  return json({ ok: true });
}

async function deleteColumn(env, id) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM product_custom_values WHERE column_id = ?').bind(id),
    env.DB.prepare('DELETE FROM custom_columns WHERE id = ?').bind(id),
  ]);
  return json({ ok: true });
}

// blank value clears the cell
async function setCustomValue(env, productId, columnId, request) {
  const b = await request.json().catch(() => ({}));
  const [p, c] = await Promise.all([
    env.DB.prepare('SELECT id FROM products WHERE id = ?').bind(productId).first(),
    env.DB.prepare('SELECT id FROM custom_columns WHERE id = ?').bind(columnId).first(),
  ]);
  if (!p || !c) return json({ error: 'not found' }, 404);
  const value = clean(b.value)?.slice(0, 1000) ?? null;
  if (value == null) {
    await env.DB.prepare('DELETE FROM product_custom_values WHERE product_id = ? AND column_id = ?').bind(productId, columnId).run();
  } else {
    await env.DB
      .prepare('INSERT OR REPLACE INTO product_custom_values (product_id, column_id, value) VALUES (?, ?, ?)')
      .bind(productId, columnId, value)
      .run();
  }
  return json({ ok: true, value });
}

// --- small app settings (e.g. which dashboard columns are shown) ---
const SETTING_KEYS = new Set(['dash_columns']);

async function getSetting(env, key) {
  if (!SETTING_KEYS.has(key)) return json({ error: 'unknown setting' }, 404);
  const row = await env.DB.prepare('SELECT value FROM app_settings WHERE key = ?').bind(key).first();
  let value = null;
  try {
    value = row ? JSON.parse(row.value) : null;
  } catch {}
  return json({ key, value });
}

async function putSetting(env, key, request) {
  if (!SETTING_KEYS.has(key)) return json({ error: 'unknown setting' }, 404);
  const b = await request.json().catch(() => ({}));
  const v = b.value;
  if (!Array.isArray(v) || v.length > 100 || !v.every((x) => typeof x === 'string' && x.length <= 200)) {
    return json({ error: 'value must be a list of column keys' }, 400);
  }
  await env.DB.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').bind(key, JSON.stringify(v)).run();
  return json({ ok: true });
}

// --- manufacturer websites, one per brand; same polite crawler rules as competitor sites ---
const MFR_MAX_FETCHES = 12;

const mfrOut = (m) => {
  const recipe = m.recipe ? JSON.parse(m.recipe) : {};
  return {
    id: m.id, brand: m.brand, domain: m.domain, products: m.products ?? undefined,
    searchUrl: recipe.searchUrl || null, linkPattern: recipe.linkPattern || null,
    regionPath: recipe.regionPath || null, regionAuto: recipe.regionAuto || null, regionUsed: recipe.regionUsed || null, regions: recipe.regions || null,
    blockedUntil: activeBlock(m),
    discovered: recipe.discovered || null,
    structure: recipe.structure || null,
    sitemapRoots: recipe.sitemapRoots || null, sitemapsManual: (recipe.manual || []).includes('sitemapRoots'),
    indexedAt: recipe.indexedAt || null, pageCount: recipe.pageCount ?? null, sitemapIndex: recipe.sitemapIndex || null,
    listsProducts: recipe.listsProducts ?? null, listsProductsNote: recipe.listsProductsNote || null,
  };
};

async function listManufacturers(env) {
  const rows = (
    await env.DB
      .prepare(
        `SELECT m.*, (SELECT COUNT(*) FROM products p WHERE TRIM(p.brand) = m.brand COLLATE NOCASE) AS products
         FROM manufacturers m ORDER BY m.brand COLLATE NOCASE`
      )
      .all()
  ).results;
  return json({ manufacturers: rows.map(mfrOut) });
}

// recipe values changed by the user are marked as typed by hand, so Re-map and price checks never replace them
const HAND_KEYS = ['searchUrl', 'linkPattern', 'priceSpot', 'priceRegex', 'sitemaps', 'sitemapRoots'];
function markManual(old, recipe) {
  const manual = new Set(recipe.manual || old.manual || []), auto = new Set(recipe.auto || old.auto || []);
  for (const k of HAND_KEYS) {
    if (JSON.stringify(old[k]) === JSON.stringify(recipe[k])) continue;
    auto.delete(k);
    if (recipe[k] === undefined || recipe[k] === null) manual.delete(k); else manual.add(k);
  }
  if (manual.size || recipe.manual) recipe.manual = [...manual];
  if (auto.size || recipe.auto) recipe.auto = [...auto];
  return recipe;
}

// the website address changed to another site: what was learned about the old one is dropped, along with its stored pages.
// Pages set by hand and saved prices stay.
const movedSite = (from, to) => !!normalHost(to) && hostKey(normalHost(from) || '') !== hostKey(normalHost(to));
function recipeForNewSite(recipe, domain) {
  const manual = (recipe.manual || []).filter((k) => ['searchUrl', 'linkPattern', 'priceSpot', 'priceRegex'].includes(k) && recipe[k] !== undefined
    && (k !== 'searchUrl' || sameSite(recipe.searchUrl, baseOf({ domain }))));
  const out = {};
  for (const k of [...manual, 'regionPath', 'recheckDays']) if (recipe[k] !== undefined) out[k] = recipe[k];
  if (manual.includes('priceRegex')) out.method = 'regex';
  if (manual.length) out.manual = manual;
  return out;
}
const forgetSite = (env, table, id) => table === 'manufacturers' ? [
  env.DB.prepare('DELETE FROM manufacturer_site_pages WHERE manufacturer_id = ?').bind(id),
  env.DB.prepare('DELETE FROM manufacturer_pages WHERE manufacturer_id = ? AND manual = 0').bind(id),
  env.DB.prepare('DELETE FROM manufacturer_misses WHERE manufacturer_id = ?').bind(id),
  env.DB.prepare("DELETE FROM sitemap_progress WHERE site_table = 'manufacturers' AND site_id = ?").bind(id),
] : [
  env.DB.prepare('DELETE FROM site_pages WHERE competitor_id = ?').bind(id),
  env.DB.prepare('DELETE FROM product_pages WHERE competitor_id = ? AND manual = 0').bind(id),
  env.DB.prepare('DELETE FROM web_misses WHERE competitor_id = ?').bind(id),
  env.DB.prepare("DELETE FROM sitemap_progress WHERE site_table = 'competitors' AND site_id = ?").bind(id),
];

// searchUrl must be an http(s) URL with a {q} placeholder; blank clears
function recipePatch(recipe, b) {
  const old = { ...recipe };
  if ('searchUrl' in b) {
    const v = clean(b.searchUrl);
    if (v && !(/^https?:\/\//i.test(v) && v.includes('{q}'))) throw Object.assign(new Error('searchUrl must start with http(s):// and contain {q}'), { userError: true });
    if (v) recipe.searchUrl = v;
    else delete recipe.searchUrl;
  }
  if ('linkPattern' in b) {
    const v = clean(b.linkPattern);
    if (v) recipe.linkPattern = v;
    else delete recipe.linkPattern;
  }
  if ('regionPath' in b) {
    const v = normRegion(b.regionPath);
    if (clean(b.regionPath) && !v) throw Object.assign(new Error('region path looks like en-au, au or zh-tw ("all" turns region filtering off); leave blank to auto-detect'), { userError: true });
    if (v) recipe.regionPath = v;
    else delete recipe.regionPath;
  }
  if (b.unblock === true) delete recipe.blockedUntil;
  return markManual(old, recipe);
}

async function createManufacturer(env, request) {
  const b = await request.json().catch(() => ({}));
  const brand = clean(b.brand), domain = clean(b.domain);
  if (!brand) return json({ error: 'brand required' }, 400);
  if (await env.DB.prepare('SELECT id FROM manufacturers WHERE brand = ? COLLATE NOCASE').bind(brand).first()) {
    return json({ error: `${brand} already has a manufacturer website` }, 409);
  }
  const recipe = recipePatch({}, b);
  const r = await env.DB
    .prepare('INSERT INTO manufacturers (brand, domain, recipe) VALUES (?, ?, ?)')
    .bind(brand, domain, Object.keys(recipe).length ? JSON.stringify(recipe) : null)
    .run();
  return json({ id: r.meta.last_row_id });
}

// a key present (null/blank clears) is changed; a key left out is kept
async function updateManufacturer(env, id, request) {
  const b = (await request.json().catch(() => null)) || {};
  const m = await env.DB.prepare('SELECT * FROM manufacturers WHERE id = ?').bind(id).first();
  if (!m) return json({ error: 'not found' }, 404);
  let recipe = recipePatch(m.recipe ? JSON.parse(m.recipe) : {}, b);
  if (b.unblock === true) await liftPause(env, m.domain);
  let domain = m.domain;
  if ('domain' in b) {
    domain = clean(b.domain);
    if (domain !== m.domain) {
      delete recipe.robots; // fetch its robots.txt again
      delete recipe.discovered; // typed in by hand, no longer a guess
    }
    if (movedSite(m.domain, domain)) {
      recipe = recipeForNewSite(recipe, domain);
      await ensureSitemapProgress(env);
      await env.DB.batch(forgetSite(env, 'manufacturers', id));
    }
  }
  await env.DB
    .prepare('UPDATE manufacturers SET domain = ?, recipe = ? WHERE id = ?')
    .bind(domain, Object.keys(recipe).length ? JSON.stringify(recipe) : null, id)
    .run();
  return json({ ok: true });
}

async function deleteManufacturer(env, id) {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM manufacturer_pages WHERE manufacturer_id = ?').bind(id),
    env.DB.prepare('DELETE FROM manufacturer_site_pages WHERE manufacturer_id = ?').bind(id),
    env.DB.prepare('DELETE FROM manufacturers WHERE id = ?').bind(id),
  ]);
  return json({ ok: true });
}

// ---------- finding a brand's own website (driven from the browser, one brand per call) ----------
// No search engine: likely addresses are tried (brand.com, brand.com.au, ...) and a site only counts when its
// address and/or its page title name the brand. Results are shown for review; nothing is saved here.
const DISCOVER_RETRY_DAYS = 7;
const DISCOVER_TIMEOUT_MS = 8000;
const GENERIC_BRANDS = new Set(['generic', 'unbranded', 'nobrand', 'oem', 'na', 'none', 'various', 'other', 'unknown', 'misc', 'assorted', 'nil']);
const PARKED_RE = /domain (?:name )?(?:is )?for sale|buy this domain|this domain (?:may be|is) for sale|parked (?:free|domain)|hugedomains|sedo(?:parking)?\.com|dan\.com|afternic|godaddy\.com\/domainsearch|domain has expired|account suspended|website coming soon|under construction/i;

const htmlText = (s) =>
  String(s || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/gi, '&').replace(/&#0*39;|&apos;/gi, "'").replace(/&quot;/gi, '"')
    .replace(/&nbsp;|&#160;/gi, ' ').replace(/&#x?[0-9a-f]+;/gi, ' ')
    .replace(/\s+/g, ' ').trim();

// candidate addresses for a brand, most likely first
function brandDomainGuesses(brand) {
  const words = String(brand).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9\s-]/g, '').split(/[\s-]+/).filter(Boolean);
  if (!words.length) return [];
  const joined = words.join(''), hyph = words.join('-');
  const names = [joined];
  if (hyph !== joined) names.push(hyph);
  const out = [];
  for (const n of names) {
    if (n.length < 2 || n.length > 40) continue;
    out.push(`${n}.com`, `${n}.com.au`);
  }
  // a long brand like "Logitech International" is often just logitech.com
  if (words.length > 1 && words[0].length >= 4) out.push(`${words[0]}.com`);
  return [...new Set(out)].slice(0, 5);
}

// one polite look at a candidate's home page: robots.txt first, paced and paused like every other site
async function probeSite(env, host) {
  const base = `https://${host}`;
  const failed = (e) => ({ host, busy: !!e.busy, error: e.blocked ? `asked us to back off (${e.message})` : e.busy ? e.message : /no answer/.test(e.message) ? 'no answer' : 'does not exist or cannot be reached' });
  let r;
  try {
    const robots = await fetchRobots(env, base, DISCOVER_TIMEOUT_MS);
    if (robots.failed) return { host, error: 'does not exist or cannot be reached' };
    if (!allowed(robots, `${base}/`)) return { host, error: 'robots.txt disallows the home page' };
    r = await siteFetch(env, `${base}/`, DISCOVER_TIMEOUT_MS);
    await noteResponse(env, `${base}/`, r.status);
  } catch (e) {
    return failed(e);
  }
  if (!r.ok) return { host, error: `HTTP ${r.status}` };
  if (!/html/i.test(r.headers.get('content-type') || 'text/html')) return { host, error: 'not a web page' };
  const html = (await r.text()).slice(0, 300000);
  let finalHost = host;
  try { finalHost = new URL(r.url || base).hostname.toLowerCase(); } catch {}
  const title = htmlText((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]).slice(0, 200);
  const siteName = htmlText(metaContent(html, 'og:site_name')).slice(0, 120);
  const ogTitle = htmlText(metaContent(html, 'og:title')).slice(0, 200);
  // plain page text (scripts and styles left out), to count how often the brand is named
  const body = alnum(htmlText(html.slice(0, 200000).replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, ' ')).slice(0, 60000));
  return { host, finalHost, url: r.url || `${base}/`, title, siteName, ogTitle, body, parked: PARKED_RE.test(title + ' ' + html.slice(0, 20000)) };
}

function metaContent(html, prop) {
  const p = reEsc(prop);
  const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${p}["'][^>]*content=["']([^"']*)`, 'i')) ||
    html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${p}["']`, 'i'));
  return m ? m[1] : '';
}

// high: the address and the page both name the brand; medium: one of them does; otherwise rejected
function scoreProbe(brand, p) {
  if (p.error) return { ...p, confidence: null, reason: p.error };
  if (p.parked) return { ...p, confidence: null, reason: 'looks like a parked or for-sale domain' };
  const key = alnum(brand);
  const label = alnum(siteLabel(p.finalHost));
  const domainNames = label === key || (key.length >= 4 && (label.startsWith(key) || (key.startsWith(label) && label.length >= 4)));
  const text = alnum(`${p.title} ${p.siteName} ${p.ogTitle}`);
  const pageNames = key.length >= 2 && text.includes(key);
  const moved = hostKey(p.finalHost) !== hostKey(p.host);
  if (domainNames && pageNames) return { ...p, confidence: 'high', reason: `address and page title both name ${brand}${moved ? ` (redirected from ${p.host})` : ''}` };
  if (pageNames) return { ...p, confidence: 'medium', reason: `page title names ${brand}, address ${p.finalHost} does not match exactly` };
  const mentions = key.length >= 3 && p.body ? p.body.split(key).length - 1 : 0;
  if (domainNames && mentions >= 3) return { ...p, confidence: 'medium', reason: `address matches and the page names ${brand} ${mentions} times, but not in its title` };
  if (domainNames && !moved) return { ...p, confidence: 'low', reason: `address matches but the page barely mentions ${brand}` };
  return { ...p, confidence: null, reason: `page does not mention ${brand}` };
}

const CONF_RANK = { high: 3, medium: 2, low: 1 };

// brands on products that have no manufacturer website yet
async function discoverList(env, url) {
  const retry = url.searchParams.get('retry') === '1';
  const since = new Date(Date.now() - DISCOVER_RETRY_DAYS * 86400000).toISOString();
  const [brandRows, mfrs, tries] = await Promise.all([
    env.DB.prepare("SELECT TRIM(brand) AS brand, COUNT(*) AS n FROM products WHERE brand IS NOT NULL AND TRIM(brand) != '' GROUP BY TRIM(brand) COLLATE NOCASE ORDER BY COUNT(*) DESC").all(),
    env.DB.prepare('SELECT brand, domain FROM manufacturers').all(),
    env.DB.prepare('SELECT brand, tried_at, found FROM manufacturer_discovery').all(),
  ]);
  const hasSite = new Set(mfrs.results.filter((m) => clean(m.domain)).map((m) => m.brand.toLowerCase()));
  const tried = new Map(tries.results.map((t) => [t.brand.toLowerCase(), t]));
  const brands = [], recent = [];
  let withSite = 0, generic = 0;
  for (const r of brandRows.results) {
    const k = r.brand.toLowerCase();
    if (hasSite.has(k)) { withSite++; continue; }
    if (GENERIC_BRANDS.has(alnum(r.brand))) { generic++; continue; }
    const t = tried.get(k);
    const row = { brand: r.brand, products: r.n, triedAt: t?.tried_at || null };
    if (t && !t.found && t.tried_at > since && !retry) recent.push(row);
    else brands.push(row);
  }
  return json({ retryDays: DISCOVER_RETRY_DAYS, brands, recentMisses: recent, withSite, generic });
}

// tries the likely addresses for one brand; returns the best match (or none) and what was tried. Saves nothing
// except the time of the attempt, so a "not found" brand is not retried for a week unless asked.
async function discoverBrand(env, request) {
  const b = (await request.json().catch(() => null)) || {};
  const brand = clean(b.brand);
  if (!brand) return json({ error: 'brand required' }, 400);
  const guesses = brandDomainGuesses(brand);
  const tried = [];
  let best = null, unasked = false;
  for (const host of guesses) {
    const s = scoreProbe(brand, await probeSite(env, host));
    if (s.busy) unasked = true;
    tried.push({ host, finalHost: s.finalHost || null, title: s.title || s.siteName || null, confidence: s.confidence, reason: s.reason });
    if (s.confidence && (!best || CONF_RANK[s.confidence] > CONF_RANK[best.confidence])) best = s;
    if (best?.confidence === 'high') break;
  }
  // an address that was never asked (busy, or its daily limit) does not make this brand "not found" for a week
  if (best || !unasked) await env.DB
    .prepare('INSERT OR REPLACE INTO manufacturer_discovery (brand, tried_at, found) VALUES (?, ?, ?)')
    .bind(brand, new Date().toISOString(), best ? normalHost(best.finalHost) : null)
    .run();
  return json({
    brand,
    found: best ? { domain: normalHost(best.finalHost), url: best.url, title: best.title || best.siteName || best.ogTitle || '', confidence: best.confidence, reason: best.reason } : null,
    tried,
  });
}

// saves reviewed results: { items: [{ brand, domain, confidence? }] }. A brand that already has a website is
// left alone (edit it in the table instead). The confidence is kept so the table can show it was found automatically.
async function saveDiscovered(env, request) {
  const b = (await request.json().catch(() => null)) || {};
  const items = Array.isArray(b.items) ? b.items.slice(0, 500) : [];
  const existing = new Map((await env.DB.prepare('SELECT id, brand, domain, recipe FROM manufacturers').all()).results.map((m) => [m.brand.toLowerCase(), m]));
  const stmts = [];
  const result = { saved: 0, skipped: [] };
  for (const it of items) {
    const brand = clean(it?.brand);
    const host = normalHost(it?.domain);
    if (!brand || !host) { result.skipped.push(`${brand || '?'}: no valid website`); continue; }
    const conf = ['high', 'medium', 'low'].includes(it.confidence) ? it.confidence : null;
    const discovered = conf ? { confidence: conf, at: new Date().toISOString() } : null;
    const m = existing.get(brand.toLowerCase());
    if (m && clean(m.domain)) { result.skipped.push(`${m.brand}: already has ${m.domain}`); continue; }
    if (m) {
      const recipe = m.recipe ? JSON.parse(m.recipe) : {};
      delete recipe.robots;
      if (discovered) recipe.discovered = discovered; else delete recipe.discovered;
      stmts.push(env.DB.prepare('UPDATE manufacturers SET domain = ?, recipe = ? WHERE id = ?').bind(host, Object.keys(recipe).length ? JSON.stringify(recipe) : null, m.id));
    } else {
      stmts.push(env.DB.prepare('INSERT INTO manufacturers (brand, domain, recipe) VALUES (?, ?, ?)').bind(brand, host, discovered ? JSON.stringify({ discovered }) : null));
    }
    existing.set(brand.toLowerCase(), { brand, domain: host });
    result.saved++;
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return json(result);
}

// ---------- bulk manufacturer indexing (driven from the browser, one product at a time per site) ----------
const MISS_RETRY_DAYS = 7;

// products whose brand has a manufacturer website and whose page there is not indexed yet, grouped by manufacturer.
// Products the site did not have in the last 7 days are left out unless retry=1.
async function manufacturerPending(env, url) {
  const retry = url.searchParams.get('retry') === '1';
  const since = new Date(Date.now() - MISS_RETRY_DAYS * 86400000).toISOString();
  const [rows, mfrs, done, missed] = await Promise.all([
    env.DB
      .prepare(
        `SELECT p.id, p.sku, p.mpn, p.ean, m.id AS manufacturer_id
         FROM products p JOIN manufacturers m ON TRIM(p.brand) = m.brand
         WHERE m.domain IS NOT NULL AND TRIM(m.domain) != ''
           AND (p.sku IS NOT NULL OR p.mpn IS NOT NULL OR p.ean IS NOT NULL)
           AND NOT EXISTS (SELECT 1 FROM manufacturer_pages mp WHERE mp.product_id = p.id AND mp.manufacturer_id = m.id)
           AND (?1 = 1 OR NOT EXISTS (SELECT 1 FROM manufacturer_misses x WHERE x.product_id = p.id AND x.tried_at > ?2))
         ORDER BY m.id, p.id`
      )
      .bind(retry ? 1 : 0, since)
      .all(),
    env.DB.prepare("SELECT * FROM manufacturers WHERE domain IS NOT NULL AND TRIM(domain) != '' ORDER BY brand COLLATE NOCASE").all(),
    env.DB.prepare('SELECT manufacturer_id, COUNT(*) AS n FROM manufacturer_pages GROUP BY manufacturer_id').all(),
    env.DB.prepare('SELECT manufacturer_id, COUNT(*) AS n FROM manufacturer_misses WHERE tried_at > ? GROUP BY manufacturer_id').bind(since).all(),
  ]);
  const doneBy = new Map(done.results.map((r) => [r.manufacturer_id, r.n]));
  const missBy = new Map(missed.results.map((r) => [r.manufacturer_id, r.n]));
  const byMfr = new Map();
  for (const r of rows.results) (byMfr.get(r.manufacturer_id) || byMfr.set(r.manufacturer_id, []).get(r.manufacturer_id)).push(r.id);
  return json({
    retryDays: MISS_RETRY_DAYS,
    manufacturers: mfrs.results.map((m) => ({
      id: m.id, brand: m.brand, domain: m.domain, blockedUntil: activeBlock(m),
      indexed: doneBy.get(m.id) || 0,
      recentMisses: missBy.get(m.id) || 0,
      pending: byMfr.get(m.id) || [],
    })),
  });
}

// ---------- bulk import of website domains (manufacturers or retail competitor websites) ----------
const IMPORT_MAX_LINES = 1000;
const URLISH = /(?:https?:\/\/)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d+)?(?:\/[^\s,;|"'<>]*)?/i;
const SECOND_LEVEL = new Set(['com', 'net', 'org', 'co', 'gov', 'edu', 'ac', 'id', 'asn', 'ltd', 'plc', 'or', 'ne']);

// "https://www.Logitech.com/en-au/products" -> host "www.logitech.com" (the path is dropped)
function normalHost(raw) {
  const m = String(raw || '').match(URLISH);
  if (!m) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(m[0]) ? m[0] : `https://${m[0]}`);
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    return host.includes('.') ? host : null;
  } catch {
    return null;
  }
}

// the name part of a host: "global.dell.com" -> "dell", "www.umart.com.au" -> "umart"
function siteLabel(host) {
  const parts = hostKey(host).split('.');
  let cut = 1;
  if (parts.length >= 3 && parts[parts.length - 1].length === 2 && SECOND_LEVEL.has(parts[parts.length - 2])) cut = 2;
  const rest = parts.slice(0, parts.length - cut);
  return rest[rest.length - 1] || parts[0];
}
const titleCase = (s) => s.replace(/(^|[-\s])([a-z])/g, (_, a, b) => a + b.toUpperCase());

// one entry per line: "url", "name, url" or "url, name" (comma, tab, semicolon or | between them)
function parseImportLines(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/).slice(0, IMPORT_MAX_LINES)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const cells = line.split(/[,\t;|]/).map((c) => c.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    const urlCell = cells.find((c) => normalHost(c) && !/\s/.test(c)) || cells.find((c) => normalHost(c));
    const host = urlCell ? normalHost(urlCell) : null;
    const name = cells.filter((c) => c !== urlCell).join(' ').trim() || null;
    out.push({ line, host, name });
  }
  return out;
}

// "Check for products first" when importing: reads one domain's sitemap (robots.txt, then common places; for an
// index, at most two child sitemaps) and says whether it lists products. Nothing is saved. One site per call,
// paced, at most 6 requests; the browser calls it once per domain, only when the user asks for the check.
async function checkDomainSitemap(env, request) {
  const b = (await request.json().catch(() => null)) || {};
  // https unless the address was typed with an explicit http:// (local testing)
  let base, host;
  if (/^http:\/\//i.test(String(b.domain))) { try { base = new URL(b.domain).origin; host = new URL(b.domain).hostname; } catch {} }
  else { host = normalHost(b.domain); base = host && `https://${host}`; }
  if (!host || !base) return json({ error: 'not a website address' }, 400);
  let fetches = 0;
  const tried = [];
  const step = async (url) => {
    if (fetches >= 6) return null;
    fetches++;
    try {
      return await fetchXml(env, url);
    } catch (e) {
      if (e.blocked || e.busy) throw e;
      tried.push(`${url} (${String(e.message || e).slice(0, 60)})`);
      return null;
    }
  };
  try {
    fetches++;
    const robots = await fetchRobots(env, base);
    const lines = robotsSitemaps(robots, base);
    const roots = (lines.length ? lines : [`${base}/sitemap.xml`, `${base}/sitemap_index.xml`].filter((u) => allowed(robots, u)))
      .filter((u) => { try { return !NON_PRODUCT_SITEMAP.test(new URL(u).pathname); } catch { return false; } })
      .sort((x, y) => isProductSitemap(y) - isProductSitemap(x));
    let total = 0, productLike = 0, used = null;
    const count = (locs, inProduct) => {
      for (const u of locs) {
        try {
          const x = new URL(u);
          if (isChildSitemap(u) || x.hostname.replace(/^www\./, '') !== host.replace(/^www\./, '')) continue;
          total++;
          if (pageKind(x.pathname, inProduct) === 'product') productLike++;
        } catch {}
      }
    };
    for (const root of roots.slice(0, 3)) {
      const xml = await step(root);
      if (!xml) continue;
      const locs = sitemapLocs(xml);
      if (!locs.length) continue;
      used = root;
      if (/<sitemapindex/i.test(xml) || locs.some(isChildSitemap)) {
        const kids = locs.filter(isChildSitemap).filter((u) => { try { return !NON_PRODUCT_SITEMAP.test(new URL(u).pathname); } catch { return false; } })
          .sort((x, y) => isProductSitemap(y) - isProductSitemap(x));
        for (const k of kids.slice(0, 2)) {
          const y = await step(k);
          if (y) count(sitemapLocs(y), isProductSitemap(k));
        }
        // an index with a product-named child counts as listing products even if only two children were opened
        if (kids.some(isProductSitemap) && !productLike && total) productLike = total;
      } else count(locs, isProductSitemap(root));
      break;
    }
    const v = sitemapVerdict(total, productLike, used ? 1 : 0);
    return json({ domain: host, lists: v.lists, note: v.note, sitemap: used, total, productLike, tried });
  } catch (e) {
    if (!e.blocked) throw e;
    return json({ domain: host, lists: false, blocked: true, note: 'The site asked us to back off, so it was not checked. Try again later.' });
  }
}

// body: { target: 'manufacturers' | 'web', text, dryRun?, replace? }
// replace: a manufacturer brand that already has a different website gets the imported one
async function importDomains(env, request) {
  const b = (await request.json().catch(() => null)) || {};
  const target = b.target === 'web' ? 'web' : b.target === 'manufacturers' ? 'manufacturers' : null;
  if (!target) return json({ error: "target must be 'manufacturers' or 'web'" }, 400);
  const entries = parseImportLines(b.text);
  if (!entries.length) return json({ error: 'Paste at least one website address.' }, 400);
  const dry = b.dryRun === true, replace = b.replace === true;
  const rows = [];
  const seen = new Set();
  const stmts = [];

  if (target === 'manufacturers') {
    const [mfrs, brandRows] = await Promise.all([
      env.DB.prepare('SELECT id, brand, domain, recipe FROM manufacturers').all(),
      env.DB.prepare("SELECT TRIM(brand) AS brand, COUNT(*) AS n FROM products WHERE brand IS NOT NULL AND TRIM(brand) != '' GROUP BY TRIM(brand) COLLATE NOCASE").all(),
      ensureSitemapProgress(env),
    ]);
    const byHost = new Map(), byBrand = new Map();
    for (const m of mfrs.results) {
      byBrand.set(m.brand.toLowerCase(), m);
      const h = normalHost(m.domain);
      if (h) byHost.set(hostKey(h), m);
    }
    const brands = brandRows.results.map((r) => ({ brand: r.brand, key: alnum(r.brand), n: r.n }));
    // the product brand a site belongs to: exact name match, then a brand starting with the site name ("hp" -> "HP Inc")
    const brandFor = (label) => {
      const key = alnum(label);
      return brands.find((x) => x.key === key) ||
        brands.filter((x) => key.length >= 2 && x.key.startsWith(key)).sort((a, z) => z.n - a.n)[0] ||
        brands.filter((x) => x.key.length >= 3 && key.startsWith(x.key)).sort((a, z) => z.key.length - a.key.length)[0] || null;
    };
    for (const e of entries) {
      const row = { line: e.line, domain: e.host, name: null, action: 'skip', note: null };
      rows.push(row);
      if (!e.host) { row.note = 'no website address found on this line'; continue; }
      const k = hostKey(e.host);
      if (seen.has(k)) { row.note = 'listed twice'; continue; }
      seen.add(k);
      const fromName = e.name ? brands.find((x) => x.key === alnum(e.name)) : null;
      const guess = fromName || (e.name ? null : brandFor(siteLabel(e.host)));
      row.name = e.name ? (fromName?.brand || e.name) : guess?.brand || titleCase(siteLabel(e.host));
      row.products = guess?.n || 0;
      if (!guess) row.note = 'no products with this brand yet';
      const sameHost = byHost.get(k);
      if (sameHost) {
        row.note = `already saved for ${sameHost.brand}`;
        continue;
      }
      const sameBrand = byBrand.get(row.name.toLowerCase());
      if (sameBrand && clean(sameBrand.domain) && !replace) {
        row.note = `${sameBrand.brand} already has ${sameBrand.domain} (tick "replace" to use this one)`;
        continue;
      }
      if (sameBrand && !sameBrand.id) { row.note = `${sameBrand.brand} is already on another line`; continue; }
      if (sameBrand) {
        row.action = 'update';
        const recipe = recipeForNewSite(sameBrand.recipe ? JSON.parse(sameBrand.recipe) : {}, e.host);
        stmts.push(env.DB.prepare('UPDATE manufacturers SET domain = ?, recipe = ? WHERE id = ?').bind(e.host, Object.keys(recipe).length ? JSON.stringify(recipe) : null, sameBrand.id),
          ...forgetSite(env, 'manufacturers', sameBrand.id));
        byBrand.set(row.name.toLowerCase(), { brand: sameBrand.brand, domain: e.host });
      } else {
        row.action = 'add';
        byBrand.set(row.name.toLowerCase(), { brand: row.name, domain: e.host });
        stmts.push(env.DB.prepare('INSERT INTO manufacturers (brand, domain) VALUES (?, ?)').bind(row.name, e.host));
      }
    }
  } else {
    const comps = (await env.DB.prepare("SELECT id, name, domain FROM competitors WHERE kind = 'web'").all()).results;
    const byHost = new Map(), byName = new Map();
    for (const c of comps) {
      byName.set(c.name.toLowerCase(), c);
      const h = normalHost(c.domain);
      if (h) byHost.set(hostKey(h), c);
    }
    for (const e of entries) {
      const row = { line: e.line, domain: e.host, name: null, action: 'skip', note: null };
      rows.push(row);
      if (!e.host) { row.note = 'no website address found on this line'; continue; }
      const k = hostKey(e.host);
      if (seen.has(k)) { row.note = 'listed twice'; continue; }
      seen.add(k);
      const same = byHost.get(k);
      if (same) { row.name = same.name; row.note = `already saved as ${same.name}`; continue; }
      let name = e.name || titleCase(siteLabel(e.host));
      const named = byName.get(name.toLowerCase());
      if (named && !clean(named.domain)) {
        row.name = named.name;
        row.action = 'update';
        stmts.push(env.DB.prepare('UPDATE competitors SET domain = ? WHERE id = ?').bind(e.host, named.id));
        byHost.set(k, named);
        continue;
      }
      if (named) name = hostKey(e.host); // that name is taken by another site: use the address as the name
      if (byName.has(name.toLowerCase())) { row.name = name; row.note = 'name already used'; continue; }
      row.name = name;
      row.action = 'add';
      byName.set(name.toLowerCase(), { name, domain: e.host });
      byHost.set(k, { name });
      stmts.push(env.DB.prepare("INSERT INTO competitors (name, kind, domain) VALUES (?, 'web', ?)").bind(name, e.host));
    }
  }

  if (!dry) for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  const count = (a) => rows.filter((r) => r.action === a).length;
  return json({ target, dryRun: dry, added: count('add'), updated: count('update'), skipped: count('skip'), rows });
}

const manufacturerFor = (env, brand) =>
  brand ? env.DB.prepare('SELECT * FROM manufacturers WHERE brand = ? COLLATE NOCASE').bind(brand.trim()).first() : null;

const hostKey = (h) => h.toLowerCase().replace(/^www\./, '');
const sameSite = (url, base) => {
  try {
    const a = hostKey(new URL(url).host), b = hostKey(new URL(base).host);
    return a === b || a.endsWith('.' + b);
  } catch {
    return false;
  }
};
const hasTerm = (html, term) => html.toLowerCase().includes(term.toLowerCase());

// finds the product on its manufacturer's site and saves the details.
// body: { url?: a page on the manufacturer site to read directly, overwrite?: replace existing name/description/image/specs }
async function manufacturerLookup(env, productId, request) {
  const b = (await request.json().catch(() => null)) || {};
  const p = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(productId).first();
  if (!p) return json({ error: 'not found' }, 404);
  const brand = clean(p.brand);
  if (!brand) return json({ error: 'Set the product brand first: the manufacturer website is chosen by brand.' }, 400);
  const m = await manufacturerFor(env, brand);
  if (!m || !clean(m.domain)) {
    return json({ error: `No manufacturer website saved for ${brand}.`, needsManufacturer: true, brand }, 400);
  }
  m._table = 'manufacturers';
  const base = baseOf(m);
  const paused = activeBlock(m);
  if (paused) return json({ error: `${brand} site is paused until ${paused} (it asked us to back off).`, blocked: true, until: paused }, 409);

  const fetchPage = await fetcherFor(env, m);
  if (!fetchPage) {
    const now = await env.DB.prepare('SELECT recipe FROM manufacturers WHERE id = ?').bind(m.id).first();
    const until = activeBlock(now || {});
    return json({ error: until ? `${brand} site is paused until ${until}.` : `Could not reach ${m.domain}.`, blocked: !!until, until }, 409);
  }
  const tried = [];
  let fetches = 0;
  const read = async (url) => {
    fetchPage.status = null;
    if (fetches >= MFR_MAX_FETCHES || fetchPage.blockedUntil) return null;
    if (!allowed(fetchPage.robots, url)) {
      tried.push(`${url} (robots.txt disallows)`);
      return null;
    }
    fetches++;
    const html = await fetchPage(url);
    tried.push(html ? url : `${url} (no page)`);
    return html;
  };
  // a page only counts when it is this product's own page, never a search, category or "featured" listing
  const productPage = (html, url) => {
    const v = productPageVerdict(html, url, p, { maker: true });
    if (!v.ok) tried.push(`${url}: skipped, ${v.reason}`);
    return v.ok;
  };

  let page = null, via = null, learned = null, storedManual = false;
  const terms = [...new Set([p.mpn, p.sku, p.ean].map(clean).filter((t) => t && t.length >= 3))].slice(0, 2);

  if (clean(b.url)) {
    const u = clean(b.url);
    if (!/^https?:\/\//i.test(u) || !sameSite(u, base)) return json({ error: `The link must be a page on ${m.domain}.` }, 400);
    const html = await read(u);
    if (html) { page = { url: u, html }; via = 'url'; }
  } else {
    const stored = await env.DB
      .prepare('SELECT url, manual FROM manufacturer_pages WHERE product_id = ? AND manufacturer_id = ?')
      .bind(productId, m.id)
      .first();
    if (stored && !isListingUrl(stored.url)) {
      const html = await read(stored.url);
      // redirected to the home page or another site: the product is gone there
      if (html && landing(stored.url, fetchPage.lastUrl).gone) tried.push(`${stored.url}: now redirects to ${fetchPage.lastUrl}`);
      else if (html) { page = { url: stored.url, html }; via = 'stored'; }
    }
    storedManual = !!stored?.manual;
    if (!page && stored && b.storedOnly) {
      return json({ error: `The saved page could not be read (${stored.url}).`, tried, saved: stored.url }, 404);
    }
    // pages already known from the site's sitemap, before its search is used
    const likes = !page && !b.storedOnly ? urlLikes(p) : [];
    if (likes.length) {
      const known = (await env.DB
        .prepare(
          `SELECT url FROM manufacturer_site_pages WHERE manufacturer_id = ?1 AND (${likeAny(likes, 2)})
           ORDER BY ${likeRank(likes, 2)}, ${AU_FIRST}, LENGTH(url) LIMIT 6`
        )
        .bind(m.id, ...likes).all()).results;
      for (const { url } of known.filter((r) => !isListingUrl(r.url) && !/\.(pdf|jpe?g|png|zip)$/i.test(r.url)).slice(0, 2)) {
        const html = await read(url);
        if (html && productPage(html, fetchPage.lastUrl || url)) { page = { url: fetchPage.lastUrl || url, html }; via = 'sitemap'; break; }
      }
    }
    if (!page && terms.length && !b.storedOnly) {
      const gone = new Set();
      const recipe = m.recipe ? JSON.parse(m.recipe) : {};
      // a guessed search address that keeps answering "not found" is dropped for this site
      const dead = { ...(recipe.deadSearch || {}) };
      const searches = recipe.searchUrl ? [recipe.searchUrl] : SEARCH_GUESSES.filter((g) => (dead[g] || 0) < DEAD_SEARCH_AFTER).map((s) => base + s);
      search: for (const term of terms) {
        for (const tpl of searches) {
          if (gone.has(tpl)) continue;
          const searchUrl = tpl.replace('{q}', encodeURIComponent(term));
          const html = await read(searchUrl);
          if (!html) {
            gone.add(tpl);
            if (!recipe.searchUrl && [404, 410].includes(fetchPage.status) && !fetchPage.blockedUntil) {
              const guess = tpl.slice(base.length);
              dead[guess] = (dead[guess] || 0) + 1;
              await env.DB.prepare("UPDATE manufacturers SET recipe = json_set(COALESCE(recipe, '{}'), '$.deadSearch', json(?)) WHERE id = ?").bind(JSON.stringify(dead), m.id).run();
            }
            continue;
          }
          const landed = fetchPage.lastUrl || searchUrl;
          // a search that redirects straight to the product page
          if (hasTerm(html, term) && productPage(html, landed)) {
            page = { url: landed, html }; via = 'search'; learned = tpl;
            break search;
          }
          const links = productLinks(html, landed, recipe.linkPattern, 20).filter((l) => !isListingUrl(l)).slice(0, 5);
          for (const link of links) {
            const ph = await read(link);
            if (ph && hasTerm(ph, term) && productPage(ph, fetchPage.lastUrl || link)) {
              page = { url: fetchPage.lastUrl || link, html: ph }; via = 'search'; learned = tpl;
              break search;
            }
          }
        }
      }
    }
  }

  if (!page) {
    const until = fetchPage.blockedUntil;
    // remembered so a bulk index does not ask the site again for a while; not when the site never answered
    if (!until && fetchPage.answered) {
      await env.DB
        .prepare('INSERT OR REPLACE INTO manufacturer_misses (product_id, manufacturer_id, tried_at) VALUES (?, ?, ?)')
        .bind(p.id, m.id, new Date().toISOString())
        .run();
    }
    return json(
      {
        error: until
          ? `${brand} site asked us to back off; paused until ${until}.`
          : terms.length || b.url
            ? `Product not found on ${m.domain}. Paste the product page link to read it directly.`
            : 'The product has no MPN, SKU or EAN to search for.',
        blocked: !!until, until, tried,
      },
      until ? 409 : 404
    );
  }

  const d = detailsFromHtml(page.html);
  const ow = b.overwrite === true;
  const pick = (cur, found) => (ow ? found ?? cur : cur ?? found);
  const old = parseSpecs(p.specs) || {};
  let specs = ow ? { ...old, ...d.specs } : { ...d.specs, ...old };
  // the product's category decides which attributes to read from the page (CPU, RAM, ...); set values are kept
  const cat = await categoryOf(env, p);
  if (cat) {
    const pageText = htmlText(page.html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')).slice(0, 60000);
    specs = withAttributes(specs, attributesFrom(cat.attributes, d.specs, `${d.name || ''} ${d.description || ''} ${pageText.slice(0, 4000)}`), ow).specs;
  }
  const next = {
    ean: p.ean ?? (await freeValue(env.DB, 'ean', d.gtin, p.id)),
    mpn: p.mpn ?? (await freeValue(env.DB, 'mpn', d.mpn, p.id)),
    name: pick(p.name, d.name),
    description: pick(p.description, d.description),
    image: pick(p.image, abs(d.image, page.url)),
  };
  const filled = Object.keys(next).filter((k) => next[k] !== p[k]);
  if (Object.keys(specs).length !== Object.keys(old).length || JSON.stringify(specs) !== JSON.stringify(old)) filled.push('specs');
  const now = new Date().toISOString();
  const stmts = [
    env.DB
      .prepare(
        `UPDATE products SET ean = ?, mpn = ?, name = ?, description = ?, image = ?, specs = ?,
         source_url = ?, enriched_at = ? WHERE id = ?`
      )
      .bind(
        next.ean, next.mpn, next.name, next.description, next.image,
        Object.keys(specs).length ? JSON.stringify(specs) : null, page.url, now, p.id
      ),
    // a page set by hand is kept unless the user pasted another link; a pasted link becomes the hand-set page
    env.DB
      .prepare(
        `INSERT INTO manufacturer_pages (product_id, manufacturer_id, url, checked_at, manual) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT (product_id) DO UPDATE SET checked_at = ?4,
           manufacturer_id = CASE WHEN ?6 = 1 THEN manufacturer_id ELSE ?2 END,
           url = CASE WHEN ?6 = 1 THEN url ELSE ?3 END,
           manual = CASE WHEN ?6 = 1 THEN 1 ELSE ?5 END`
      )
      .bind(p.id, m.id, page.url, now, via === 'url' || (via === 'stored' && storedManual) ? 1 : 0, storedManual && via !== 'url' && via !== 'stored' ? 1 : 0),
    env.DB.prepare('DELETE FROM manufacturer_misses WHERE product_id = ?').bind(p.id),
  ];
  if (learned && !JSON.parse(m.recipe || '{}').searchUrl) {
    stmts.push(env.DB.prepare("UPDATE manufacturers SET recipe = json_set(COALESCE(recipe, '{}'), '$.searchUrl', ?) WHERE id = ?").bind(learned, m.id));
  }
  await env.DB.batch(stmts);
  const updated = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(p.id).first();
  return json({ ok: true, url: page.url, via, filled, learned: !!learned, product: productRow(updated) });
}

// ---------- extra product data: manuals, datasheets, features, key facts (one saved page, one press) ----------
const DOC_WORDS = /manual|data ?sheet|spec(?:ification)? ?sheet|user ?guide|quick ?(?:start|guide)|install|setup guide|warranty|brochure|white ?paper|driver|firmware|software|download|release notes|safety|compliance|certificate|energy label|\bguide\b|\bpdf\b/i;
const docKind = (t) => {
  if (/warranty/i.test(t)) return 'warranty';
  if (/data ?sheet|spec(?:ification)? ?sheet/i.test(t)) return 'datasheet';
  if (/quick ?(?:start|guide)|install|setup guide/i.test(t)) return 'quick start';
  if (/manual|user ?guide|\bguide\b/i.test(t)) return 'manual';
  if (/driver|firmware|software|release notes/i.test(t)) return 'software';
  if (/brochure|white ?paper/i.test(t)) return 'brochure';
  if (/safety|compliance|certificate|energy label/i.test(t)) return 'compliance';
  return 'document';
};

function extrasFromHtml(html, pageUrl) {
  const text = (h) => h.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
  const docs = new Map();
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const href = m[1].match(/\bhref=["']([^"']+)["']/i)?.[1];
    if (!href || /^(#|mailto:|tel:|javascript:)/i.test(href)) continue;
    const url = abs(href.replace(/&amp;/g, '&'), pageUrl);
    if (!url || !/^https?:/i.test(url)) continue;
    const title = text(m[2]).slice(0, 120) || m[1].match(/\b(?:title|aria-label)=["']([^"']+)["']/i)?.[1] || '';
    const isPdf = /\.pdf(?:$|[?#])/i.test(url);
    const hay = `${title} ${url.split('?')[0].split('/').pop()}`;
    // a PDF always counts; anything else needs a document-like label and a download-like address
    if (!isPdf && !(DOC_WORDS.test(title) && /download|manual|datasheet|support|document|resource|\.(docx?|zip)(?:$|[?#])/i.test(url))) continue;
    if (docs.has(url) || docs.size >= 40) continue;
    const file = decodeURIComponent(url.split('?')[0].split('/').pop() || '').replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ');
    docs.set(url, { title: title || file || url, url, kind: docKind(hay) });
  }
  // bullet lists inside a "features" / "highlights" block
  const features = [];
  for (const open of html.matchAll(/<[a-z][^>]*\b(?:class|id)=["'][^"']*(?:feature|highlight|key-?points?|benefit)[^"']*["'][^>]*>/gi)) {
    for (const li of html.slice(open.index, open.index + 8000).matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)) {
      const t = text(li[1]);
      if (t.length >= 6 && t.length <= 240 && !features.includes(t)) features.push(t);
      if (features.length >= 20) break;
    }
    if (features.length >= 20) break;
  }
  // key facts from the JSON-LD Product (weight, size, colour, model, warranty, origin ...)
  const facts = {};
  const val = (v) => {
    if (v == null) return null;
    if (typeof v === 'string' || typeof v === 'number') return clean(v);
    if (Array.isArray(v)) return v.map(val).filter(Boolean).join(', ') || null;
    if (typeof v === 'object') {
      if (v.value != null) return clean(`${val(v.value)} ${val(v.unitText || v.unitCode) || ''}`);
      if (v.name) return val(v.name);
      if (v.durationOfWarranty) return val(v.durationOfWarranty);
    }
    return null;
  };
  const images = [];
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const walk = (o) => {
        if (!o || typeof o !== 'object') return;
        if (Array.isArray(o)) return o.forEach(walk);
        if (/Product/i.test([].concat(o['@type'] || []).join(' '))) {
          for (const k of ['weight', 'width', 'height', 'depth', 'color', 'material', 'model', 'category', 'countryOfOrigin', 'warranty', 'releaseDate', 'productID', 'pattern', 'size']) {
            const v = val(o[k]);
            if (v && !facts[k]) facts[k] = v.slice(0, 160);
          }
          for (const im of [].concat(o.image || [])) { const u = abs(firstUrl(im), pageUrl); if (u && !images.includes(u) && images.length < 8) images.push(u); }
        }
        Object.values(o).forEach(walk);
      };
      walk(JSON.parse(m[1]));
    } catch {}
  }
  return { documents: [...docs.values()], features, facts, images };
}

// POST /api/products/:id/extras { url? } reads ONE page (the saved manufacturer page, else the page last used for details)
// and stores manuals / datasheets / features / key facts. Existing specs are never overwritten. Button only, one fetch.
async function pullExtras(env, id, request) {
  await ensureLifecycle(env);
  await ensureExtraTables(env);
  const b = (await request.json().catch(() => null)) || {};
  const p = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
  if (!p) return json({ error: 'not found' }, 404);
  const saved = await env.DB.prepare('SELECT url FROM manufacturer_pages WHERE product_id = ?').bind(id).first();
  const target = clean(b.url) || saved?.url || clean(p.source_url);
  if (!target || !/^https?:\/\//i.test(target)) {
    return json({ error: 'No product page saved yet. Search the manufacturer site above or save its page link first.' }, 400);
  }
  if (isListingUrl(target)) return json({ error: 'That is a listing page, not a product page.' }, 400);
  // paced + robots-aware fetch through the owner of the page: the brand's manufacturer or a competitor on that host
  const host = (() => { try { return new URL(target).host; } catch { return ''; } })();
  let owner = await manufacturerFor(env, clean(p.brand));
  if (owner) owner._table = 'manufacturers';
  if (!owner || !clean(owner.domain) || !sameSite(target, baseOf(owner))) {
    const comps = (await env.DB.prepare(`SELECT * FROM competitors WHERE ${WEB_WITH_DOMAIN}`).all()).results;
    owner = comps.find((c) => sameSite(target, baseOf(c))) || null;
  }
  if (!owner) return json({ error: `${host} is not a saved manufacturer or competitor site. Add it under References first so requests are paced and back-off is honoured.` }, 400);
  const paused = activeBlock(owner);
  if (paused) return json({ error: `${host} is paused until ${paused} (it asked us to back off).`, blocked: true, until: paused }, 409);
  const fetchPage = await fetcherFor(env, owner);
  const html = fetchPage ? await fetchPage(target) : null;
  if (!html) {
    const until = fetchPage?.blockedUntil;
    return json({ error: until ? `${host} asked us to back off; paused until ${until}.` : `Could not read ${target}.`, blocked: !!until, until }, until ? 409 : 404);
  }
  const landed = fetchPage.lastUrl || target;
  if (landing(target, landed).gone) return json({ error: `The saved page now redirects to ${landed}, so there is nothing to read. Save its new link first.` }, 404);
  const ex = extrasFromHtml(html, landed);
  const old = parseSpecs(p.extras) || {};
  // newest documents first, earlier ones kept (a hand-collected link is never dropped)
  const seen = new Set(), documents = [];
  for (const d of [...ex.documents, ...(old.documents || [])]) if (!seen.has(d.url)) { seen.add(d.url); documents.push(d); }
  const extras = { documents: documents.slice(0, 60), features: ex.features.length ? ex.features : old.features || [], images: ex.images.length ? ex.images : old.images || [], page: landed, pulled_at: new Date().toISOString() };
  // key facts go into specs only where the spec is blank
  const specs = parseSpecs(p.specs) || {};
  const label = { weight: 'Weight', width: 'Width', height: 'Height', depth: 'Depth', color: 'Colour', material: 'Material', model: 'Model', category: 'Category', countryOfOrigin: 'Country of origin', warranty: 'Warranty', releaseDate: 'Release date', productID: 'Product ID', pattern: 'Pattern', size: 'Size' };
  const addedSpecs = [];
  for (const [k, v] of Object.entries(ex.facts)) {
    const key = label[k] || k;
    if (!Object.keys(specs).some((s) => s.toLowerCase() === key.toLowerCase())) { specs[key] = v; addedSpecs.push(key); }
  }
  await env.DB.prepare('UPDATE products SET extras = ?, specs = ? WHERE id = ?')
    .bind(JSON.stringify(extras), Object.keys(specs).length ? JSON.stringify(specs) : null, id).run();
  const row = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
  return json({ ok: true, url: landed, documents: extras.documents.length, newDocuments: ex.documents.filter((d) => !(old.documents || []).some((o) => o.url === d.url)).length, features: extras.features.length, addedSpecs, product: productRow(row) });
}

// ---------- match a brand's products to its manufacturer pages (stored sitemap pages only, nothing is fetched) ----------
const MATCH_MAX_PAGES = 60000;

// body-less POST. Scores every stored page of the manufacturer against each of the brand's products and
// returns the best few pages per product with a confidence. Products with a saved page keep it as "current".
async function matchManufacturer(env, id) {
  const m = await env.DB.prepare('SELECT * FROM manufacturers WHERE id = ?').bind(id).first();
  if (!m) return json({ error: 'not found' }, 404);
  const [prods, saved, count] = await Promise.all([
    env.DB
      .prepare(
        `SELECT id, brand, sku, mpn, ean, name, description, source_url, enriched_at FROM products
         WHERE TRIM(brand) = ? COLLATE NOCASE ORDER BY sku, id`
      )
      .bind(m.brand)
      .all(),
    env.DB.prepare('SELECT product_id, url, manual FROM manufacturer_pages WHERE manufacturer_id = ?').bind(id).all(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM manufacturer_site_pages WHERE manufacturer_id = ?').bind(id).first(),
  ]);
  const products = prods.results;
  const out = { id, brand: m.brand, domain: m.domain, indexed: count.n, scanned: 0, capped: false, products: [] };
  const savedBy = new Map(saved.results.map((r) => [r.product_id, r]));
  const cands = new Map(products.map((p) => [p.id, []]));
  if (count.n && products.length) {
    const { match } = buildMatcher(products, {});
    const byId = new Map(products.map((p) => [p.id, p]));
    // on the maker's own site a page named exactly after the part number is that product, even a short one (atdec.com/awm-hn)
    const bySlug = new Map();
    for (const p of products) for (const v of [p.sku, p.mpn]) { const a = alnum(v); if (a.length >= 4) bySlug.set(a, p.id); }
    let last = 0;
    while (out.scanned < MATCH_MAX_PAGES) {
      const rows = (await env.DB
        .prepare('SELECT id, url, name FROM manufacturer_site_pages WHERE manufacturer_id = ? AND id > ? ORDER BY id LIMIT 2000')
        .bind(id, last).all()).results;
      if (!rows.length) break;
      for (const r of rows) {
        last = r.id;
        out.scanned++;
        if (isListingUrl(r.url) || NON_PRODUCT_URL.test(r.url)) continue;
        // the brand is the site itself, so it counts as present in every url
        let slug = '';
        try { slug = alnum(new URL(r.url).pathname.split('/').filter(Boolean).pop()?.replace(/\.[a-z]+$/i, '')); } catch {}
        const hit = bySlug.has(slug) ? { pid: bySlug.get(slug), via: 'id', score: ID_SCORE } : match(r.url, `${m.brand} ${r.name || ''}`);
        if (!hit || hit.pid == null || !byId.has(hit.pid)) continue;
        if (hit.via !== 'id' && hit.score < 70) continue; // brand + product type alone is a category, not a product
        const au = /\/(en-au|au|au-en)\//i.test(r.url) ? 5 : 0;
        cands.get(hit.pid).push({ url: r.url, name: r.name || null, via: hit.via, score: hit.score, rank: hit.score + au });
      }
    }
    out.capped = out.scanned >= MATCH_MAX_PAGES && out.scanned < count.n;
  }
  for (const p of products) {
    const list = cands.get(p.id).sort((a, b) => b.rank - a.rank || a.url.length - b.url.length).slice(0, 3);
    const cur = savedBy.get(p.id);
    out.products.push({
      id: p.id, sku: p.sku, mpn: p.mpn, ean: p.ean, description: p.description || p.name,
      current: cur ? { url: cur.url, manual: !!cur.manual } : null,
      pulled: !!(p.enriched_at && p.source_url),
      candidates: list.map((c) => ({
        url: c.url, name: c.name, score: c.score,
        confidence: c.via === 'id' ? 'high' : c.score >= 95 ? 'medium' : 'low',
      })),
    });
  }
  return json(out);
}

// body: { items: [{ product_id, url, manual? }] }. Saves the pages the user confirmed. A page set by hand is never replaced
// by a suggested one; only an entry marked manual (typed or picked by the user) replaces it. A blank manual url clears it.
async function saveMatches(env, id, request) {
  const b = (await request.json().catch(() => null)) || {};
  const m = await env.DB.prepare('SELECT * FROM manufacturers WHERE id = ?').bind(id).first();
  if (!m) return json({ error: 'not found' }, 404);
  const items = Array.isArray(b.items) ? b.items.slice(0, 500) : [];
  const base = baseOf(m);
  const mine = new Map((await env.DB
    .prepare('SELECT product_id, manual FROM manufacturer_pages WHERE manufacturer_id = ?').bind(id).all()).results.map((r) => [r.product_id, r]));
  const brandOf = new Set((await env.DB
    .prepare('SELECT id FROM products WHERE TRIM(brand) = ? COLLATE NOCASE').bind(m.brand).all()).results.map((r) => r.id));
  const res = { saved: 0, cleared: 0, keptManual: 0, rejected: [] };
  const stmts = [];
  for (const it of items) {
    const pid = +it.product_id;
    if (!brandOf.has(pid)) { res.rejected.push({ product_id: pid, reason: `not a ${m.brand} product` }); continue; }
    const prev = mine.get(pid);
    const raw = clean(it.url);
    const hand = it.manual === true;
    if (!raw) {
      if (hand && prev) { stmts.push(env.DB.prepare('DELETE FROM manufacturer_pages WHERE product_id = ?').bind(pid)); res.cleared++; }
      continue;
    }
    let u;
    try { u = new URL(raw); } catch { res.rejected.push({ product_id: pid, reason: 'not a valid URL' }); continue; }
    if (!/^https?:$/.test(u.protocol) || !sameSite(u.href, base)) { res.rejected.push({ product_id: pid, reason: `the link must be a page on ${m.domain}` }); continue; }
    if (!hand && (isListingUrl(u.href) || NON_PRODUCT_URL.test(u.pathname))) { res.rejected.push({ product_id: pid, reason: 'that is a listing page, not a product page' }); continue; }
    if (prev?.manual && !hand) { res.keptManual++; continue; }
    stmts.push(
      env.DB
        .prepare(
          `INSERT INTO manufacturer_pages (product_id, manufacturer_id, url, checked_at, manual) VALUES (?1, ?2, ?3, NULL, ?4)
           ON CONFLICT (product_id) DO UPDATE SET manufacturer_id = ?2, url = ?3, manual = ?4,
             checked_at = CASE WHEN url = ?3 THEN checked_at ELSE NULL END`
        )
        .bind(pid, id, pageKey(u.href), hand ? 1 : 0),
      env.DB.prepare('DELETE FROM manufacturer_misses WHERE product_id = ?').bind(pid)
    );
    res.saved++;
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return json(res);
}

// ---------- search-engine page lookup (only when a button is pressed) ----------
// One search-engine API call per press. Results are shown for review; nothing is saved until the user picks one.
// ---------- find new retail websites (button only, never automatic) ----------
// curated starter list of Australian technology retailers: name, domain
const AU_TECH_RETAILERS = [
  ['Scorptec', 'scorptec.com.au'], ['Umart', 'umart.com.au'], ['PC Case Gear', 'pccasegear.com'], ['Mwave', 'mwave.com.au'],
  ['Centre Com', 'centrecom.com.au'], ['Computer Alliance', 'computeralliance.com.au'], ['MSY Technology', 'msy.com.au'],
  ['PLE Computers', 'ple.com.au'], ['Shopping Express', 'shoppingexpress.com.au'], ['Austin Computers', 'austin.net.au'],
  ['Techbuy', 'techbuy.com.au'], ['Bing Lee', 'binglee.com.au'], ['JB Hi-Fi', 'jbhifi.com.au'], ['Harvey Norman', 'harveynorman.com.au'],
  ['The Good Guys', 'thegoodguys.com.au'], ['Officeworks', 'officeworks.com.au'], ['Kogan', 'kogan.com'], ['Amazon Australia', 'amazon.com.au'],
  ['Wireless 1', 'wireless1.com.au'], ['Cartridge Save', 'cartridgesave.com.au'], ['Ink Station', 'inkstation.com.au'],
  ['Digital Era', 'digitalera.com.au'], ['Netplus', 'netplus.com.au'], ['Leader Computers', 'leadercomputers.com.au'],
  ['Cyber Shack', 'cybershack.com.au'], ['Evatech', 'evatech.com.au'], ['AusPCMarket', 'auspcmarket.com.au'], ['Aus Computer Parts', 'auscomputerparts.com.au'],
  ['Computer Lounge', 'computerlounge.com.au'], ['Gamedude', 'gamedude.com.au'], ['Tech Supply', 'techsupply.com.au'], ['BrightStar Tech', 'brightstartech.com.au'],
  ['Computer Choice', 'computerchoice.com.au'], ['Dick Smith', 'dicksmith.com.au'], ['Toner Giant', 'tonergiant.com.au'], ['Pbtech Australia', 'pbtech.com.au'],
].map(([name, domain]) => ({ name, domain }));

// search results from these are not shops we want to compare with
const DISCOVER_SKIP = /(^|\.)(google|bing|duckduckgo|yahoo|facebook|instagram|youtube|reddit|wikipedia|linkedin|twitter|x|pinterest|tiktok|ebay|gumtree|productreview|choice|whirlpool|ozbargain|staticice|pricespy|getprice|pricehipster|gov|abc\.net|news|smh|theage|gizmodo|techradar|pcworld|cnet|trustpilot)\./i;

const hostOf = (u) => { try { return new URL(/^https?:/i.test(u) ? u : `https://${u}`).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; } };

async function knownHosts(env) {
  const rows = (await env.DB.prepare('SELECT domain FROM competitors').all()).results;
  return new Set(rows.map((r) => hostOf(r.domain || '')).filter(Boolean));
}

async function retailerList(env) {
  const known = await knownHosts(env);
  return json({ retailers: AU_TECH_RETAILERS.map((r) => ({ ...r, added: known.has(r.domain) })) });
}

// one search per press: result sites not already in Retail websites, one row per host
async function retailerSearch(env, b) {
  const q = clean(b.q);
  if (!q) throw userError('Type something to search for.');
  env = await withSearchKeys(env);
  const { results, used, failures } = await searchWeb(env, q.slice(0, 200));
  if (!used) throw userError(failures.join(' '));
  const known = await knownHosts(env);
  const seen = new Set();
  const out = [];
  for (const r of results) {
    const host = hostOf(r.url);
    if (!host || seen.has(host)) continue;
    seen.add(host);
    if (DISCOVER_SKIP.test(host + '.')) continue;
    out.push({ domain: host, title: r.title || host, snippet: r.snippet || '', added: known.has(host) });
  }
  return json({ query: q, results: out });
}

// Search engines with a saved key are asked first, in the order below. DuckDuckGo's keyless page is the fallback: it is
// not an API and blocks quickly. The site's own search is the last. Every search is paced like a site (paceHost).
const SEARCH_RESULTS = 10;
const SEARCH_TIMEOUT_MS = 10000;

const userError = (msg) => Object.assign(new Error(msg), { userError: true });

// engines to try in order for one button press
// Keys saved in the app (Search APIs tab) win over Worker secrets. Any keyed engine is tried before keyless DuckDuckGo.
function searchProviders(env) {
  const out = [];
  for (const id of Object.keys(SEARCH_APIS)) if (searchKey(env, id)) out.push(id);
  out.push('duckduckgo');
  return out;
}

// free: searches a month the app allows itself, so a free plan is never exceeded (total: the allowance is given once).
// Allowances checked 2026-12-24 on each provider's pricing page.
const SEARCH_APIS = {
  keenable: { label: 'Keenable', signup: 'https://keenable.ai', free: 100000, note: 'Free: 100,000 searches a month, no card needed. Searches one website and exact codes.' },
  tavily: { label: 'Tavily', signup: 'https://tavily.com', free: 1000, note: 'Free: 1,000 searches a month, no card needed. Stops when they are used up, never bills.' },
  exa: { label: 'Exa', signup: 'https://exa.ai', free: 1400, note: 'Free: $10 of credit a month (about 1,400 searches). It may ask for a card to verify the account.' },
  serper: { label: 'Serper (Google results)', signup: 'https://serper.dev', free: 2500, total: true, note: 'Google results. 2,500 free searches once, no card needed; paid after that.' },
  brave: { label: 'Brave Search', signup: 'https://brave.com/search/api/', free: 1000, note: 'About 1,000 free searches a month, but a card is required to sign up.' },
  perplexity: { label: 'Perplexity Search API', signup: 'https://www.perplexity.ai/settings/api', paid: true, note: 'Paid: no free allowance.' },
  google: { label: 'Google Programmable Search', signup: 'https://programmablesearch.google.com', free: 3000, note: 'Closed to new customers, and Google switches it off on 1 January 2027.', cx: true },
};
const SEARCH_ENV = { brave: ['BRAVE_SEARCH_KEY'], google: ['GOOGLE_CSE_KEY', 'GOOGLE_CSE_CX'] };
const PROVIDER_LABEL = { duckduckgo: 'DuckDuckGo', ...Object.fromEntries(Object.entries(SEARCH_APIS).map(([k, v]) => [k, v.label])) };

// env with saved search keys merged in: env.__sk = { id: { key, cx } }
async function withSearchKeys(env) {
  const sk = {};
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS search_api_keys (provider TEXT PRIMARY KEY, api_key TEXT, cx TEXT, enabled INTEGER NOT NULL DEFAULT 1)').run();
    const rows = await env.DB.prepare('SELECT provider, api_key, cx, enabled FROM search_api_keys').all();
    for (const r of rows.results) if (SEARCH_APIS[r.provider] && r.enabled) sk[r.provider] = { key: clean(r.api_key), cx: clean(r.cx) };
  } catch {}
  for (const [id, [k, cx]] of Object.entries(SEARCH_ENV)) {
    if (!sk[id] && clean(env[k]) && (!cx || clean(env[cx]))) sk[id] = { key: clean(env[k]), cx: cx ? clean(env[cx]) : null };
  }
  return Object.assign(Object.create(env), { __sk: sk });
}
function searchKey(env, id) {
  const k = env.__sk?.[id];
  if (k) return !!k.key && (!SEARCH_APIS[id].cx || !!k.cx);
  // not hydrated: fall back to raw secrets
  const e = SEARCH_ENV[id];
  return !!e && e.every((n) => clean(env[n]));
}

// searches made per engine and month, so the free allowance is not passed. Counted before asking.
const searchPeriod = (env, id) => (SEARCH_APIS[id].total ? 'all' : feedDay(env).slice(0, 7));
async function ensureSearchUse(env) {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS search_use (provider TEXT NOT NULL, period TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (provider, period))').run();
}
async function countSearch(env, id) {
  const free = SEARCH_APIS[id].free;
  if (!free) return;
  await ensureSearchUse(env);
  const row = await env.DB.prepare(
    `INSERT INTO search_use (provider, period, used) VALUES (?1, ?2, 1)
     ON CONFLICT(provider, period) DO UPDATE SET used = used + 1 WHERE used < ?3 RETURNING used`
  ).bind(id, searchPeriod(env, id), free).first();
  if (!row) throw userError(`${PROVIDER_LABEL[id]}: the ${free.toLocaleString('en-AU')} free searches${SEARCH_APIS[id].total ? '' : ' for this month'} are used up, so it was not asked.`);
}

const bareHost = (d) =>
  clean(d)?.replace(/^https?:\/\//i, '').replace(/[/?#].*$/, '').replace(/^www\./i, '').toLowerCase() || null;

// identifiers worth searching for, most specific first (SKU first: that is what Matt searches by)
const lookupIds = (p) => [...new Set([p.sku, p.mpn, p.ean].map(clean).filter((t) => t && t.length >= 3))];

// ready-made queries for one product on one site: "SKU" site:domain, then variants
function lookupQueries(p, host, siteName) {
  const ids = lookupIds(p);
  const out = [];
  const add = (label, q) => q && !out.some((x) => x.q === q) && out.push({ label, q });
  const brand = clean(p.brand);
  if (ids[0] && host) add('SKU on the site', `"${ids[0]}" site:${host}`);
  if (clean(p.mpn) && host) add('MPN on the site', `"${clean(p.mpn)}" site:${host}`);
  if (ids[0] && siteName) add('SKU + site name', `${ids[0]} ${siteName}`);
  if (brand && ids[0] && host) add('Brand + SKU on the site', `${brand} ${ids[0]} site:${host}`);
  const words = clean(p.name) || clean(p.description)?.split(/\s+/).slice(0, 8).join(' ');
  if (words && host) add('Description on the site', `${words} site:${host}`);
  return out;
}

const searchLinks = (q) => ({
  google: `https://www.google.com/search?q=${encodeURIComponent(q)}`,
  bing: `https://www.bing.com/search?q=${encodeURIComponent(q)}`,
  duckduckgo: `https://duckduckgo.com/?q=${encodeURIComponent(q)}`,
});

// DuckDuckGo result links are redirects: //duckduckgo.com/l/?uddg=<encoded target>&rut=...
function ddgTarget(href) {
  let h = String(href || '').replace(/&amp;/g, '&');
  if (h.startsWith('//')) h = 'https:' + h;
  try {
    const u = new URL(h, 'https://duckduckgo.com');
    if (/(^|\.)duckduckgo\.com$/i.test(u.hostname)) {
      const t = u.searchParams.get('uddg');
      return t && /^https?:\/\//i.test(t) ? t : null;   // ads (y.js) and internal links have no uddg
    }
    return /^https?:\/\//i.test(u.href) ? u.href : null;
  } catch { return null; }
}

// parses html.duckduckgo.com/html/ result markup into { url, title, snippet }
function parseDdg(html) {
  const out = [];
  const blocks = html.split(/<div[^>]+class="[^"]*\bresult\b[^"]*"/i).slice(1);
  for (const blk of blocks) {
    if (/result--ad/.test(blk.slice(0, 80))) continue;
    const a = blk.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    if (!a) continue;
    const href = a[0].match(/href="([^"]*)"/i)?.[1];
    const url = ddgTarget(href);
    if (!url) continue;
    const sn = blk.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|td|div)>/i);
    out.push({ url, title: a[1], snippet: sn ? sn[1] : '' });
  }
  return out;
}

const DDG_URL = 'https://html.duckduckgo.com/html/';
const DDG_PAUSE_S = 3600;
async function ddgSearch(env, q) {
  let r;
  try {
    r = await fetch(DDG_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'accept-language': 'en-AU,en;q=0.8', ...uaHeaders(env), accept: 'text/html' },
      body: new URLSearchParams({ q, kl: 'au-en' }).toString(),
      signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
    });
  } catch {
    throw userError('DuckDuckGo did not answer.');
  }
  const html = await r.text().catch(() => '');
  const hits = parseDdg(html).slice(0, SEARCH_RESULTS);
  // the words are only looked for on a page without results: a result about captchas is not a captcha
  const challenged = r.status === 202 || r.status === 403 || r.status === 429 || (!hits.length && /anomaly|unusual traffic|captcha|challenge-form/i.test(html));
  if (challenged) {
    const b = await blockedBy(env, DDG_URL, r.status, r.headers.get('retry-after') || String(DDG_PAUSE_S));
    throw userError(`DuckDuckGo is limiting us or asking for a captcha. It is left alone for ${Math.round(b.ms / 60000)} minutes. A free key under References > Search APIs avoids this.`);
  }
  if (!r.ok) throw userError(`DuckDuckGo error: HTTP ${r.status}.`);
  await noteResponse(env, DDG_URL, r.status);
  return hits;
}

// "SKU" site:shop.com split up for the engines that take the website as its own setting instead of inside the query
function splitSite(q) {
  const site = q.match(/(?:^|\s)site:(\S+)/i)?.[1]?.toLowerCase() || null;
  const text = q.replace(/(?:^|\s)site:\S+/gi, ' ').replace(/\s+/g, ' ').trim();
  return { site, text: text || q };
}

// waits for this engine's turn; one that asked us to back off is not asked again until its pause ends
async function paceSearch(env, url, label) {
  try {
    await paceHost(env, url);
  } catch (e) {
    if (e.blocked) throw userError(`${label} asked us to back off; it is not asked again for ${Math.max(1, Math.ceil(e.ms / 60000))} minutes.`);
    throw e.busy ? userError(e.message) : e;
  }
}

// one search: the engines in order until one answers. { results, used, failures }; used is null when none did
async function searchWeb(env, q) {
  const failures = [];
  for (const pv of searchProviders(env)) {
    try {
      return { results: (await webSearch(env, q, pv)).results, used: pv, failures };
    } catch (e) {
      if (!e.userError) throw e;
      failures.push(e.message);
    }
  }
  return { results: [], used: null, failures };
}

async function webSearch(env, q, provider) {
  let raw;
  if (provider === 'duckduckgo') {
    await paceSearch(env, DDG_URL, 'DuckDuckGo');
    raw = await ddgSearch(env, q);
  } else {
    const sk = env.__sk?.[provider] || { key: clean(env[SEARCH_ENV[provider]?.[0]]), cx: clean(env[SEARCH_ENV[provider]?.[1]]) };
    const q1 = encodeURIComponent(q);
    const { site, text } = splitSite(q);
    let url, init = { headers: { accept: 'application/json' } };
    if (provider === 'brave') {
      url = `https://api.search.brave.com/res/v1/web/search?q=${q1}&count=${SEARCH_RESULTS}`;
      init.headers['x-subscription-token'] = sk.key;
    } else if (provider === 'google') {
      url = `https://www.googleapis.com/customsearch/v1?key=${encodeURIComponent(sk.key)}&cx=${encodeURIComponent(sk.cx)}&num=${SEARCH_RESULTS}&q=${q1}`;
    } else {
      const post = (u, headers, body) => { url = u; init = { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }; };
      if (provider === 'keenable') post('https://api.keenable.ai/v1/search', { 'x-api-key': sk.key }, { query: text, max_results: SEARCH_RESULTS, ...(site ? { site } : {}) });
      else if (provider === 'serper') post('https://google.serper.dev/search', { 'x-api-key': sk.key }, { q, num: SEARCH_RESULTS, gl: 'au' });
      else if (provider === 'tavily') post('https://api.tavily.com/search', { authorization: `Bearer ${sk.key}` }, { query: text, max_results: SEARCH_RESULTS, search_depth: 'basic', ...(site ? { include_domains: [site] } : { country: 'australia' }), ...(/"[^"]+"/.test(text) ? { exact_match: true } : {}) });
      else if (provider === 'exa') post('https://api.exa.ai/search', { 'x-api-key': sk.key }, { query: text, numResults: SEARCH_RESULTS, userLocation: 'AU', ...(site ? { includeDomains: [site] } : {}) });
      else if (provider === 'perplexity') post('https://api.perplexity.ai/search', { authorization: `Bearer ${sk.key}` }, { query: text, max_results: SEARCH_RESULTS, country: 'AU', ...(site ? { search_domain_filter: [site] } : {}) });
    }
    await paceSearch(env, url, PROVIDER_LABEL[provider]);
    await countSearch(env, provider);
    let r;
    try {
      r = await fetch(url, { ...init, signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) });
    } catch {
      throw userError(`${PROVIDER_LABEL[provider]} did not answer. Try again in a minute.`);
    }
    if (r.status === 429) {
      const b = await blockedBy(env, url, 429, r.headers.get('retry-after') || '300');
      throw userError(`${PROVIDER_LABEL[provider]} says too many searches right now; it is left alone for ${Math.ceil(b.ms / 60000)} minutes.`);
    }
    if ([402, 432, 433].includes(r.status)) throw userError(`${PROVIDER_LABEL[provider]}: the free allowance is used up.`);
    if (r.status === 401 || r.status === 403) throw userError(`${PROVIDER_LABEL[provider]} refused the API key (HTTP ${r.status}). Check the secret.`);
    if (!r.ok) throw userError(`${PROVIDER_LABEL[provider]} error: HTTP ${r.status}.`);
    await noteResponse(env, url, r.status);
    const data = await r.json().catch(() => ({}));
    const pick = {
      keenable: () => (data.results || []).map((x) => ({ url: x.url, title: x.title, snippet: x.snippet })),
      brave: () => (data.web?.results || []).map((x) => ({ url: x.url, title: x.title, snippet: x.description })),
      google: () => (data.items || []).map((x) => ({ url: x.link, title: x.title, snippet: x.snippet })),
      serper: () => (data.organic || []).map((x) => ({ url: x.link, title: x.title, snippet: x.snippet })),
      tavily: () => (data.results || []).map((x) => ({ url: x.url, title: x.title, snippet: x.content })),
      exa: () => (data.results || []).map((x) => ({ url: x.url, title: x.title, snippet: x.text || x.summary })),
      perplexity: () => (data.results || []).map((x) => ({ url: x.url, title: x.title, snippet: x.snippet })),
    };
    raw = pick[provider]();
  }
  return {
    provider,
    results: raw
      .filter((x) => typeof x.url === 'string' && /^https?:\/\//i.test(x.url))
      .map((x) => ({ url: x.url, title: htmlText(x.title).slice(0, 200), snippet: htmlText(x.snippet).slice(0, 300) })),
  };
}

// the site a lookup is for: a retail website (competitors, kind web) or the product's manufacturer
async function lookupTarget(env, p, b) {
  if (b.target === 'manufacturer') {
    const m = await manufacturerFor(env, clean(p.brand));
    if (!m || !clean(m.domain)) throw userError(`No manufacturer website saved for ${clean(p.brand) || 'this brand'}.`);
    m._table = 'manufacturers';
    return { kind: 'manufacturer', site: m, host: bareHost(m.domain), name: m.brand };
  }
  const c = await env.DB.prepare(`SELECT * FROM competitors WHERE id = ? AND ${WEB_WITH_DOMAIN}`).bind(+b.siteId || 0).first();
  if (!c) throw userError('Website not found (or it has no domain).');
  return { kind: 'web', site: c, host: bareHost(c.domain), name: c.name };
}

// Without a search API key: the site's own search page (recipe searchUrl or the usual guesses), SKU first.
// Product links found there become candidates. Paced and robots.txt-respecting; stops at the first term that finds any.
const SITE_SEARCH_PAGES = 2;
async function siteSearchResults(env, t, p) {
  const fetchPage = await fetcherFor(env, t.site);
  if (!fetchPage) return { results: [], note: `Could not reach ${t.host} (or it asked us to back off).` };
  const recipe = t.site.recipe ? JSON.parse(t.site.recipe) : null;
  const dead = recipe?.deadSearch || {};
  const tpls = recipe?.searchUrl ? [recipe.searchUrl] : SEARCH_GUESSES.filter((g) => (dead[g] || 0) < DEAD_SEARCH_AFTER).map((s) => `https://${t.host}${s}`);
  const terms = lookupIds(p).slice(0, 2);
  const found = new Map();
  let tried = 0;
  for (const term of terms) {
    for (const tpl of tpls) {
      if (tried >= SITE_SEARCH_PAGES + (recipe?.searchUrl ? 0 : 2)) break;
      tried++;
      const searchUrl = tpl.replace('{q}', encodeURIComponent(term));
      const html = await fetchPage(searchUrl);
      if (fetchPage.blockedUntil) return { results: [], note: `${t.name} asked us to back off; paused until ${fetchPage.blockedUntil}.` };
      if (!html) continue;
      const landed = fetchPage.lastUrl || searchUrl;
      if (!isListingUrl(landed) && productPageVerdict(html, landed, p).ok) found.set(pageKey(landed), { url: landed, title: '', snippet: '' });
      for (const l of productLinks(html, landed, recipe?.linkPattern, 30)) if (!isListingUrl(l)) found.set(pageKey(l), { url: l, title: '', snippet: '' });
      if (found.size) break;
    }
    if (found.size) break;
  }
  const results = [...found.values()].slice(0, 8);
  return { results, note: results.length ? `Read ${t.host}'s own search page (no search engine key is set).` : `${t.host}'s own search page showed no product links. Set a search key or paste a link.` };
}

// Reads up to 3 on-site product candidates (paced, robots.txt-aware) to add the page title, description,
// price and SKU, so the match can be confirmed in the list without leaving the app.
const ENRICH_MAX = 3;
async function enrichResults(env, t, p, results) {
  const host = `https://${t.host}`;
  const todo = results.filter((r) => sameSite(r.url, host) && !isListingUrl(r.url)).slice(0, ENRICH_MAX);
  if (!todo.length) return results;
  const fetchPage = await fetcherFor(env, t.site);
  if (!fetchPage) return results;
  const recipe = t.site.recipe ? JSON.parse(t.site.recipe) : {};
  for (const r of todo) {
    const html = await fetchPage(r.url);
    if (fetchPage.blockedUntil) break;
    if (!html) { r.page = { error: 'page did not load' }; continue; }
    const pf = productFromHtml(html, p);
    const title = metaTag(html, 'og:title') || htmlText(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').slice(0, 200);
    const desc = metaTag(html, 'og:description') || metaTag(html, 'description');
    const v = productPageVerdict(html, fetchPage.lastUrl || r.url, p);
    const price = t.kind === 'web' ? priceFromHtml(html, recipe, false, p)?.price ?? pf.price ?? null : null;
    if (title && !r.title) r.title = title;
    if (desc && !r.snippet) r.snippet = htmlText(desc).slice(0, 300);
    r.page = { title: title || null, price, sku: pf.sku || null, mpn: pf.mpn || null, gtin: pf.gtin || null, ok: v.ok, reason: v.ok ? null : v.reason };
  }
  return results;
}

// --- AI / search API keys, saved in the app (never sent back to the browser, only masked) ---
const maskKey = (k) => (k ? (k.length > 8 ? `${k.slice(0, 3)}…${k.slice(-4)}` : '••••') : null);

async function searchApiList(env) {
  const e = await withSearchKeys(env);
  const rows = await env.DB.prepare('SELECT provider, api_key, cx, enabled FROM search_api_keys').all();
  const saved = new Map(rows.results.map((r) => [r.provider, r]));
  await ensureSearchUse(env);
  const use = new Map((await env.DB.prepare('SELECT provider, period, used FROM search_use').all()).results.map((r) => [`${r.provider}|${r.period}`, r.used]));
  return json({
    apis: Object.entries(SEARCH_APIS).map(([id, a]) => {
      const r = saved.get(id);
      return { id, label: a.label, signup: a.signup, note: a.note, free: a.free || null, total: !!a.total, used: use.get(`${id}|${searchPeriod(env, id)}`) || 0, needsCx: !!a.cx, saved: !!r, enabled: r ? !!r.enabled : null,
        masked: r ? maskKey(r.api_key) : null, hasCx: !!r?.cx, fromSecret: !r && searchKey(e, id), active: !!e.__sk[id] };
    }),
    order: searchProviders(e),
  });
}

async function searchApiSave(env, id, request) {
  if (!SEARCH_APIS[id]) return json({ error: 'unknown search API' }, 404);
  const b = (await request.json().catch(() => null)) || {};
  await withSearchKeys(env);
  const cur = await env.DB.prepare('SELECT api_key, cx FROM search_api_keys WHERE provider = ?').bind(id).first();
  const key = clean(b.key)?.slice(0, 400) || cur?.api_key || null;
  const cx = SEARCH_APIS[id].cx ? clean(b.cx)?.slice(0, 200) || cur?.cx || null : null;
  if (!key) return json({ error: 'Paste the API key first.' }, 400);
  if (/\s/.test(key)) return json({ error: 'An API key has no spaces. Check what was pasted.' }, 400);
  if (SEARCH_APIS[id].cx && !cx) return json({ error: 'Google also needs the search engine ID (cx).' }, 400);
  const enabled = b.enabled === false ? 0 : 1;
  await env.DB.prepare('INSERT OR REPLACE INTO search_api_keys (provider, api_key, cx, enabled) VALUES (?, ?, ?, ?)').bind(id, key, cx, enabled).run();
  return json({ ok: true });
}

async function searchApiDelete(env, id) {
  if (!SEARCH_APIS[id]) return json({ error: 'unknown search API' }, 404);
  await withSearchKeys(env);
  await env.DB.prepare('DELETE FROM search_api_keys WHERE provider = ?').bind(id).run();
  return json({ ok: true });
}

// one search with the saved key, only when the Test button is pressed
async function searchApiTest(env, id) {
  if (!SEARCH_APIS[id]) return json({ error: 'unknown search API' }, 404);
  const e = await withSearchKeys(env);
  if (!e.__sk[id]) return json({ error: 'No key saved (or it is switched off).' }, 400);
  try {
    const r = await webSearch(e, 'site:wikipedia.org espresso machine', id);
    return json({ ok: r.results.length > 0, count: r.results.length, first: r.results[0]?.url || null });
  } catch (err) {
    if (!err.userError) throw err;
    return json({ ok: false, error: err.message });
  }
}

// POST /api/lookup/search { productId, target: 'web'|'manufacturer', siteId?, q? }
// -> { provider, query, queries, links, results: [{ url, title, snippet, onSite, listing, idMatch, takenBy, current }] }
async function lookupSearch(env, request) {
  const b = (await request.json().catch(() => null)) || {};
  const p = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(+b.productId || 0).first();
  if (!p) return json({ error: 'product not found' }, 404);
  const t = await lookupTarget(env, p, b);
  const queries = lookupQueries(p, t.host, t.name);
  const q = clean(b.q)?.slice(0, 300) || queries[0]?.q;
  if (!q) return json({ error: 'The product has no SKU, MPN, EAN or description to search for.' }, 400);
  env = await withSearchKeys(env);
  const providers = searchProviders(env);
  const base = { provider: providers[0], providerLabel: PROVIDER_LABEL[providers[0]], query: q, queries, links: searchLinks(q), host: t.host };
  // suggest: only the ready-made queries and links, no search is made
  if (b.suggest === true) return json({ ...base, results: [] });

  // engines with a key first, then DuckDuckGo, the site's own search page last. One engine answers per press.
  let source = 'engine', note = null;
  const found = await searchWeb(env, q);
  let results = found.results;
  const { used, failures } = found;
  if (used) {
    base.provider = used;
    base.providerLabel = PROVIDER_LABEL[used];
    if (failures.length) note = `${failures[0]} Used ${PROVIDER_LABEL[used]} instead.`;
  } else {
    source = 'site';
    const r = await siteSearchResults(env, t, p);
    results = r.results;
    note = `${failures.join(' ')} ${r.note}`.trim();
  }
  try {
    results = await enrichResults(env, t, p, results);
  } catch (e) {
    if (!e.busy) throw e; // the search is done: its links are shown even when the pages cannot be read now
    note = `${note ? `${note} ` : ''}${e.message}`;
  }
  const current = t.kind === 'web'
    ? await mappedPage(env, p.id, t.site.id)
    : await env.DB.prepare('SELECT url FROM manufacturer_pages WHERE product_id = ?').bind(p.id).first();
  // which result urls another product already owns on this website
  let owners = new Map();
  if (t.kind === 'web' && results.length) {
    const keys = results.map((r) => pageKey(r.url));
    const rows = await env.DB
      .prepare(
        `SELECT pp.url, pr.id, pr.sku FROM product_pages pp JOIN products pr ON pr.id = pp.product_id
         WHERE pp.competitor_id = ? AND pp.product_id != ? AND pp.url IN (${keys.map(() => '?').join(',')})`
      )
      .bind(t.site.id, p.id, ...keys)
      .all();
    owners = new Map(rows.results.map((r) => [r.url, r.sku || `#${r.id}`]));
  }
  const ids = lookupIds(p).map(alnum).filter((x) => x.length >= 3);
  const out = results.map((r) => {
    const key = pageKey(r.url);
    const onSite = sameSite(r.url, `https://${t.host}`);
    let path = '';
    try { path = alnum(decodeURIComponent(new URL(r.url).pathname)); } catch {}
    const text = alnum(`${r.title} ${r.snippet}`);
    return {
      ...r,
      url: key,
      onSite,
      listing: isListingUrl(key),
      idInUrl: ids.some((x) => path.includes(x)),
      idMatch: ids.some((x) => path.includes(x) || text.includes(x)),
      takenBy: owners.get(key) || null,
      current: !!current && pageKey(current.url) === key,
    };
  });
  // usable pages first, then the ones mentioning our identifier
  const score = (r) => (r.onSite && !r.listing && !r.takenBy ? 4 : 0) + (r.idInUrl ? 2 : 0) + (r.idMatch ? 1 : 0);
  out.sort((a, b2) => score(b2) - score(a));
  return json({ ...base, source, note, results: out });
}

// POST /api/lookup/check { productId, target, siteId?, url } -> reads that one page (robots.txt + pacing) and says
// whether it looks like this product's own page: { ok, reason, price, title, url }
async function lookupCheck(env, request) {
  const b = (await request.json().catch(() => null)) || {};
  const p = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(+b.productId || 0).first();
  if (!p) return json({ error: 'product not found' }, 404);
  const t = await lookupTarget(env, p, b);
  const u = clean(b.url);
  if (!u || !/^https?:\/\//i.test(u)) return json({ error: 'Give a full http(s) link.' }, 400);
  if (!sameSite(u, `https://${t.host}`)) return json({ ok: false, url: u, reason: `not on ${t.host}` });
  if (isListingUrl(u)) return json({ ok: false, url: u, reason: 'search, category or listing page, not a product page' });
  const paused = activeBlock(t.site);
  if (paused) return json({ error: `${t.name} asked us to back off; paused until ${paused}.`, blocked: true, until: paused }, 409);
  const fetchPage = await fetcherFor(env, t.site);
  if (!fetchPage) return json({ error: `Could not reach ${t.host}.` }, 409);
  if (!allowed(fetchPage.robots, u)) return json({ ok: false, url: u, reason: 'robots.txt does not allow reading this page' });
  const html = await fetchPage(u);
  if (fetchPage.blockedUntil) return json({ error: `${t.name} asked us to back off; paused until ${fetchPage.blockedUntil}.`, blocked: true }, 409);
  if (!html) return json({ ok: false, url: u, reason: 'page did not load (gone or not found)' });
  const landed = pageKey(fetchPage.lastUrl || u);
  const v = productPageVerdict(html, landed, p);
  const recipe = t.site.recipe ? JSON.parse(t.site.recipe) : {};
  const price = t.kind === 'web' ? priceFromHtml(html, recipe, false, p)?.price ?? null : null;
  const title = metaTag(html, 'og:title') || htmlText(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').slice(0, 200) || null;
  return json({ ok: v.ok, reason: v.ok ? null : v.reason, url: landed, redirected: landed !== pageKey(u), price, title });
}

// ---------- product categories and their attributes ----------
// Categories (laptop, router, ...) each hold attribute definitions (CPU, RAM, Wi-Fi standard, ...).
// Values are stored in products.specs under the attribute label, so the dashboard attribute filters pick them up.
// Nothing here fetches: sorting and filling use saved data; "Pull specs" runs the manufacturer lookup per button press.
const CATEGORY_SEED_KEY = 'categories_seeded_v1';
const CATEGORY_PULL_MAX = 10;
const DEFAULT_CATEGORIES = [
  ['Laptop', 'laptop, notebook, ultrabook, chromebook, macbook, 2-in-1', [
    ['Processor', 'cpu, processor, processor model, processor type, processor name'],
    ['RAM', 'memory, ram, installed memory, system memory, installed ram, standard memory'],
    ['Storage', 'storage, ssd, hard drive, hdd, storage capacity, total storage capacity, drive capacity, internal storage'],
    ['Screen size', 'screen size, display size, diagonal size, display diagonal, screen'],
    ['Resolution', 'resolution, display resolution, native resolution, screen resolution'],
    ['Graphics', 'graphics, gpu, graphics card, video card, graphics processor, graphics adapter'],
    ['Operating system', 'operating system, os, platform'],
    ['Weight', 'weight, product weight, net weight'],
  ]],
  ['Desktop', 'desktop, pc, workstation, tower, mini pc, all-in-one, aio, small form factor, sff', [
    ['Processor', 'cpu, processor, processor model, processor type'],
    ['RAM', 'memory, ram, installed memory, system memory'],
    ['Storage', 'storage, ssd, hard drive, hdd, storage capacity, drive capacity'],
    ['Graphics', 'graphics, gpu, graphics card, video card'],
    ['Operating system', 'operating system, os'],
    ['Form factor', 'form factor, chassis, case type'],
  ]],
  ['Monitor', 'monitor, display, lcd, led monitor', [
    ['Screen size', 'screen size, display size, diagonal size, panel size, viewable size'],
    ['Resolution', 'resolution, native resolution, max resolution, display resolution'],
    ['Panel type', 'panel type, panel, panel technology, display technology'],
    ['Refresh rate', 'refresh rate, max refresh rate, vertical refresh rate'],
    ['Response time', 'response time'],
    ['Inputs', 'inputs, video inputs, ports, connectivity, interfaces, connectors, input ports'],
    ['Brightness', 'brightness, luminance'],
  ]],
  ['Router', 'router, modem router, wireless router, mesh, mesh system, gateway', [
    ['Wi-Fi standard', 'wi-fi standard, wifi standard, wireless standard, wireless standards, wi-fi, wifi, wlan, standards, 802.11'],
    ['Speed', 'speed, wireless speed, wi-fi speed, max speed, data rate, wireless data rate, throughput'],
    ['Bands', 'bands, frequency band, frequency, frequency bands, band'],
    ['WAN port', 'wan, wan port, wan ports, internet port'],
    ['LAN ports', 'lan, lan ports, ethernet ports, ethernet, ports'],
    ['Mesh', 'mesh, easymesh, mesh support'],
    ['Antennas', 'antennas, antenna'],
  ]],
  ['Switch', 'switch, network switch, ethernet switch, poe switch', [
    ['Ports', 'ports, number of ports, port count, ethernet ports, rj45 ports'],
    ['Port speed', 'port speed, speed, ethernet, data transfer rate, interface'],
    ['Managed', 'managed, management, switch type, management type'],
    ['PoE', 'poe, poe budget, power over ethernet, poe ports, poe power budget'],
    ['SFP / uplink', 'sfp, sfp ports, uplink, uplink ports, fibre ports'],
    ['Rack mountable', 'rack mountable, rack mount, mounting'],
  ]],
  ['Access point', 'access point, wireless access point, wap', [
    ['Wi-Fi standard', 'wi-fi standard, wifi standard, wireless standard, wi-fi, wifi, 802.11'],
    ['Speed', 'speed, wireless speed, data rate, max speed'],
    ['Bands', 'bands, frequency band, frequency'],
    ['PoE', 'poe, power over ethernet, power supply, power'],
    ['Ports', 'ports, ethernet ports, lan'],
  ]],
  ['NAS', 'nas, network attached storage, diskstation', [
    ['Drive bays', 'drive bays, bays, number of bays, hdd bays'],
    ['Processor', 'cpu, processor'],
    ['RAM', 'memory, ram, system memory'],
    ['Network ports', 'lan, lan ports, network ports, ethernet'],
    ['RAID', 'raid, raid levels, raid support'],
  ]],
  ['Storage drive', 'ssd, hdd, hard drive, solid state drive, nvme, m.2, portable drive, external drive', [
    ['Capacity', 'capacity, storage capacity, size'],
    ['Interface', 'interface, connection, bus'],
    ['Form factor', 'form factor'],
    ['Read speed', 'read speed, sequential read, max read speed'],
    ['Write speed', 'write speed, sequential write, max write speed'],
  ]],
  ['Memory', 'ram, memory module, dimm, sodimm, so-dimm, ddr4, ddr5', [
    ['Capacity', 'capacity, memory size, size, total capacity'],
    ['Memory type', 'memory type, type, technology'],
    ['Speed', 'speed, memory speed, frequency, data rate'],
    ['Form factor', 'form factor, module type'],
  ]],
  ['Graphics card', 'graphics card, video card, gpu, geforce, radeon', [
    ['GPU', 'gpu, graphics processor, chipset, graphics engine'],
    ['Video memory', 'memory, video memory, memory size, vram'],
    ['Outputs', 'outputs, ports, display outputs, interfaces'],
    ['Power', 'power, power consumption, recommended psu, tdp'],
  ]],
  ['Printer', 'printer, multifunction, mfp, all-in-one printer, laser printer, inkjet', [
    ['Print technology', 'print technology, printing technology, technology'],
    ['Colour', 'colour, color, print colour, colour printing'],
    ['Print speed', 'print speed, print speed black, printing speed, ppm'],
    ['Functions', 'functions, functionality, type'],
    ['Duplex', 'duplex, automatic duplex, double-sided printing'],
    ['Connectivity', 'connectivity, interfaces, connection'],
  ]],
  ['Tablet', 'tablet, ipad', [
    ['Screen size', 'screen size, display size, display'],
    ['Storage', 'storage, capacity, internal storage'],
    ['RAM', 'memory, ram'],
    ['Processor', 'processor, cpu, chip'],
    ['Connectivity', 'connectivity, network, cellular, wireless'],
    ['Operating system', 'operating system, os'],
  ]],
  ['UPS', 'ups, uninterruptible power supply', [
    ['Capacity (VA)', 'capacity, va, power capacity, output power capacity'],
    ['Power (W)', 'watts, output power, real power, power'],
    ['Outlets', 'outlets, output connections, sockets'],
    ['Topology', 'topology, ups type, type'],
  ]],
  ['Headset', 'headset, headphones, headphone, earbuds, earphones', [
    ['Connection', 'connection, connectivity, connector, interface'],
    ['Wireless', 'wireless, bluetooth'],
    ['Noise cancelling', 'noise cancelling, noise canceling, anc, active noise cancellation'],
    ['Microphone', 'microphone, mic'],
  ]],
  ['Keyboard', 'keyboard', [
    ['Connection', 'connection, connectivity, interface, connection type'],
    ['Layout', 'layout, keyboard layout'],
    ['Key switch', 'switch, key switch, switch type'],
  ]],
  ['Mouse', 'mouse, mice', [
    ['Connection', 'connection, connectivity, interface, connection type'],
    ['DPI', 'dpi, resolution, sensor resolution, max dpi'],
    ['Buttons', 'buttons, number of buttons'],
  ]],
];

// words that turn "Laptop Bag" or "Monitor Arm" into an accessory, not the product itself
const ACCESSORY_WORDS = new Set(`bag backpack sleeve case cover stand mount arm bracket charger adapter adaptor cable dock
  docking battery lock protector skin cooler tray rail kit replacement spare cleaning cleaner`.split(/\s+/).filter(Boolean));

// fallback readers for common attributes when the spec table does not carry them (applied to page text)
const ATTR_PATTERNS = {
  processor: /\b((?:intel\s+)?core\s+(?:ultra\s+)?[3579]\s*[- ]?\w*\d\w*|(?:intel\s+)?core\s+i[3579][- ]\w+|(?:amd\s+)?ryzen\s+(?:ai\s+)?[3579]\s+\w*\d\w*|apple\s+m\d(?:\s+(?:pro|max|ultra))?|snapdragon\s+x\s*\w*|(?:intel\s+)?(?:celeron|pentium|xeon)\s+[\w-]+)/i,
  ram: /\b(\d{1,3}\s?GB)\s*(?:of\s+)?(?:LP)?(?:DDR\d\w*\s*)?(?:RAM|memory)\b/i,
  storage: /\b(\d+(?:\.\d+)?\s?(?:TB|GB))\s*(?:PCIe\s*)?(?:NVMe\s*)?(?:M\.2\s*)?(?:SSD|HDD|eMMC|storage)\b/i,
  'screen size': /\b(\d{1,2}(?:\.\d)?)\s?(?:"|”|''|-?\s?inch(?:es)?\b|in\b)/i,
  resolution: /\b(\d{3,4}\s?x\s?\d{3,4}|4K(?:\s?UHD)?|QHD|WQHD|FHD|Full HD|UHD|1080p|1440p|2160p)\b/i,
  'refresh rate': /\b(\d{2,3}\s?Hz)\b/i,
  'wi fi standard': /\b(Wi-?Fi\s?(?:7|6E|6|5)|802\.11\s?(?:be|ax|ac|n))\b/i,
  speed: /\b(AX\d{3,5}|BE\d{3,5}|AC\d{3,5}|\d+(?:\.\d+)?\s?[GM]bps)\b/i,
  ports: /\b(\d{1,2})[-\s]?ports?\b/i,
  poe: /\b(PoE\+{0,2}|802\.3a[ft]|802\.3bt)\b/i,
  'operating system': /\b(Windows\s+1[01]\s*(?:Home|Pro)?|macOS|ChromeOS|Chrome OS)\b/i,
  capacity: /\b(\d+(?:\.\d+)?\s?(?:TB|GB))\b/i,
  'drive bays': /\b(\d{1,2})[-\s]?bay\b/i,
};

const normKey = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9.+]+/g, ' ').trim();
const splitList = (s) => [...new Set(String(s || '').split(/[,\n;]/).map((x) => x.trim().toLowerCase()).filter(Boolean))].slice(0, 30);
const wordsIn = (text) => ` ${normKey(text)} `;

async function ensureCategoryTables(env) {
  await env.DB.batch([
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS categories (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         name TEXT NOT NULL UNIQUE COLLATE NOCASE,
         keywords TEXT,
         created_at TEXT DEFAULT CURRENT_TIMESTAMP)`
    ),
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS category_attributes (
         id INTEGER PRIMARY KEY AUTOINCREMENT,
         category_id INTEGER NOT NULL REFERENCES categories(id),
         label TEXT NOT NULL,
         aliases TEXT,
         sort INTEGER NOT NULL DEFAULT 0,
         UNIQUE (category_id, label COLLATE NOCASE))`
    ),
  ]);
  const cols = (await env.DB.prepare('PRAGMA table_info(products)').all()).results;
  if (!cols.some((c) => c.name === 'category_id')) {
    await alterTable(env, 'ALTER TABLE products ADD COLUMN category_id INTEGER');
  }
  if (await env.DB.prepare('SELECT 1 FROM app_settings WHERE key = ?').bind(CATEGORY_SEED_KEY).first()) return;
  // first use: create the starter categories and their attributes (kept, edited or deleted by the user afterwards)
  for (const [name, keywords, attrs] of DEFAULT_CATEGORIES) {
    await env.DB.prepare('INSERT OR IGNORE INTO categories (name, keywords) VALUES (?, ?)').bind(name, keywords).run();
    const c = await env.DB.prepare('SELECT id FROM categories WHERE name = ? COLLATE NOCASE').bind(name).first();
    await env.DB.batch(attrs.map(([label, aliases], i) =>
      env.DB.prepare('INSERT OR IGNORE INTO category_attributes (category_id, label, aliases, sort) VALUES (?, ?, ?, ?)')
        .bind(c.id, label, aliases, i)));
  }
  await env.DB.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').bind(CATEGORY_SEED_KEY, new Date().toISOString()).run();
}

async function loadCategories(env) {
  const [cats, attrs] = await Promise.all([
    env.DB.prepare('SELECT id, name, keywords FROM categories ORDER BY name COLLATE NOCASE').all(),
    env.DB.prepare('SELECT id, category_id, label, aliases, sort FROM category_attributes ORDER BY sort, id').all(),
  ]);
  const by = new Map(cats.results.map((c) => [c.id, { ...c, attributes: [] }]));
  for (const a of attrs.results) by.get(a.category_id)?.attributes.push({ id: a.id, label: a.label, aliases: a.aliases || '' });
  return [...by.values()];
}

// the category a product belongs to from its name/description, or null.
// The earliest keyword wins; a keyword followed closely by an accessory word ("laptop bag") does not count.
function detectCategory(cats, text) {
  const hay = wordsIn(text);
  const toks = normKey(text).split(' ');
  let best = null;
  for (const c of cats) {
    for (const kw of splitList(c.keywords)) {
      const k = normKey(kw);
      if (!k) continue;
      const at = hay.indexOf(` ${k} `);
      const plural = at < 0 ? hay.indexOf(` ${k}s `) : -1;
      const pos = at >= 0 ? at : plural;
      if (pos < 0) continue;
      // token index of the word after the keyword
      const before = hay.slice(0, pos).trim();
      const idx = (before ? before.split(' ').length : 0) + k.split(' ').length;
      if (toks.slice(idx, idx + 2).some((w) => ACCESSORY_WORDS.has(w) || ACCESSORY_WORDS.has(w.replace(/s$/, '')))) continue;
      if (!best || pos < best.pos || (pos === best.pos && k.length > best.len)) best = { id: c.id, pos, len: k.length };
    }
  }
  return best?.id ?? null;
}

// values for a category's attributes from a spec table (and page/description text as a fallback)
// -> { label: value } for the attributes found; existing values are not looked at here
function attributesFrom(attrs, specs, text) {
  const entries = Object.entries(specs || {})
    .filter(([, v]) => v != null && typeof v !== 'object' && String(v).trim())
    .map(([k, v]) => [normKey(k), String(v).trim().slice(0, 200), k]);
  const labels = new Set(attrs.map((a) => normKey(a.label)));
  const out = {};
  for (const a of attrs) {
    const names = [a.label, ...splitList(a.aliases)].map(normKey).filter(Boolean);
    // 1. a spec key equal to the label or an alias; 2. a spec key containing one as a whole word
    let hit = null;
    for (const n of names) {
      hit = entries.find(([k, , orig]) => k === n && orig !== a.label);
      if (hit) break;
    }
    if (!hit) {
      for (const n of names) {
        if (n.length < 3) continue;
        hit = entries.find(([k, , orig]) => orig !== a.label && !labels.has(k) && ` ${k} `.includes(` ${n} `));
        if (hit) break;
      }
    }
    if (hit) { out[a.label] = hit[1]; continue; }
    const re = ATTR_PATTERNS[normKey(a.label)];
    const m = re && text ? String(text).match(re) : null;
    if (m) out[a.label] = (m[1] || m[0]).replace(/\s+/g, ' ').trim();
  }
  return out;
}

// merge attribute values into a product's specs; set values win unless overwrite. Returns { specs, filled }
function withAttributes(specs, found, overwrite = false) {
  const next = { ...(specs || {}) };
  const filled = [];
  for (const [k, v] of Object.entries(found)) {
    const cur = next[k];
    if (cur != null && String(cur).trim() !== '' && !overwrite) continue;
    if (cur === v) continue;
    next[k] = v;
    filled.push(k);
  }
  return { specs: next, filled };
}

async function categoryOf(env, p) {
  if (!p.category_id) return null;
  const cats = await loadCategories(env);
  return cats.find((c) => c.id === p.category_id) || null;
}

const productText = (p, extra = '') => [p.name, p.description, extra].map(clean).filter(Boolean).join(' \n ');

async function listCategories(env) {
  const [cats, counts, none] = await Promise.all([
    loadCategories(env),
    env.DB.prepare('SELECT category_id, specs FROM products WHERE category_id IS NOT NULL').all(),
    env.DB.prepare('SELECT COUNT(*) AS n FROM products WHERE category_id IS NULL').first(),
  ]);
  const stats = new Map();
  for (const r of counts.results) {
    const s = stats.get(r.category_id) || stats.set(r.category_id, { products: 0, complete: 0 }).get(r.category_id);
    s.products++;
    const c = cats.find((x) => x.id === r.category_id);
    const sp = parseSpecs(r.specs) || {};
    if (c && c.attributes.length && c.attributes.every((a) => clean(sp[a.label] == null ? null : String(sp[a.label])))) s.complete++;
  }
  return json({
    categories: cats.map((c) => ({ ...c, ...(stats.get(c.id) || { products: 0, complete: 0 }) })),
    uncategorised: none?.n || 0,
    pullBatch: CATEGORY_PULL_MAX,
  });
}

async function saveCategory(env, id, request) {
  const b = (await request.json().catch(() => null)) || {};
  const name = clean(b.name)?.slice(0, 60);
  const keywords = b.keywords === undefined ? undefined : splitList(b.keywords).join(', ');
  if (id == null) {
    if (!name) return json({ error: 'name required' }, 400);
    if (await env.DB.prepare('SELECT id FROM categories WHERE name = ? COLLATE NOCASE').bind(name).first()) {
      return json({ error: `A category called “${name}” already exists` }, 409);
    }
    const r = await env.DB.prepare('INSERT INTO categories (name, keywords) VALUES (?, ?)').bind(name, keywords ?? name.toLowerCase()).run();
    return json({ id: r.meta.last_row_id });
  }
  if (name && await env.DB.prepare('SELECT id FROM categories WHERE name = ? COLLATE NOCASE AND id != ?').bind(name, id).first()) {
    return json({ error: `A category called “${name}” already exists` }, 409);
  }
  const r = await env.DB
    .prepare('UPDATE categories SET name = COALESCE(?, name), keywords = COALESCE(?, keywords) WHERE id = ?')
    .bind(name ?? null, keywords ?? null, id)
    .run();
  if (!r.meta.changes) return json({ error: 'not found' }, 404);
  return json({ ok: true });
}

async function deleteCategory(env, id) {
  // products keep their attribute values in specs; only the category link and definitions go
  await env.DB.batch([
    env.DB.prepare('UPDATE products SET category_id = NULL WHERE category_id = ?').bind(id),
    env.DB.prepare('DELETE FROM category_attributes WHERE category_id = ?').bind(id),
    env.DB.prepare('DELETE FROM categories WHERE id = ?').bind(id),
  ]);
  return json({ ok: true });
}

async function saveAttribute(env, categoryId, attrId, request) {
  const b = (await request.json().catch(() => null)) || {};
  const label = clean(b.label)?.slice(0, 60);
  const aliases = b.aliases === undefined ? undefined : splitList(b.aliases).join(', ');
  if (attrId == null) {
    if (!label) return json({ error: 'label required' }, 400);
    if (!(await env.DB.prepare('SELECT id FROM categories WHERE id = ?').bind(categoryId).first())) return json({ error: 'not found' }, 404);
    if (await env.DB.prepare('SELECT id FROM category_attributes WHERE category_id = ? AND label = ? COLLATE NOCASE').bind(categoryId, label).first()) {
      return json({ error: `This category already has “${label}”` }, 409);
    }
    const max = await env.DB.prepare('SELECT MAX(sort) AS s FROM category_attributes WHERE category_id = ?').bind(categoryId).first();
    const r = await env.DB
      .prepare('INSERT INTO category_attributes (category_id, label, aliases, sort) VALUES (?, ?, ?, ?)')
      .bind(categoryId, label, aliases ?? '', (max?.s ?? -1) + 1)
      .run();
    return json({ id: r.meta.last_row_id });
  }
  const cur = await env.DB.prepare('SELECT * FROM category_attributes WHERE id = ?').bind(attrId).first();
  if (!cur) return json({ error: 'not found' }, 404);
  if (label && await env.DB.prepare('SELECT id FROM category_attributes WHERE category_id = ? AND label = ? COLLATE NOCASE AND id != ?').bind(cur.category_id, label, attrId).first()) {
    return json({ error: `This category already has “${label}”` }, 409);
  }
  await env.DB
    .prepare('UPDATE category_attributes SET label = COALESCE(?, label), aliases = COALESCE(?, aliases) WHERE id = ?')
    .bind(label ?? null, aliases ?? null, attrId)
    .run();
  return json({ ok: true });
}

async function deleteAttribute(env, attrId) {
  await env.DB.prepare('DELETE FROM category_attributes WHERE id = ?').bind(attrId).run();
  return json({ ok: true });
}

// ---- spec suggestions: spec names found on our products that no category attribute covers yet, and
// product types with no category. Reads saved data only; nothing is fetched or changed until Add is pressed. ----
const SPEC_NOISE = /^(weight|unit of measure|status|stock|price|url|link|links|image|images|manuals?|datasheets?|downloads?|source|sku|mpn|ean|gtin|brand|name|description)$/;
const SPEC_MIN = 2;

function specKeyStats(rows, skip) {
  const stats = new Map(); // normKey -> { n, shown: Map(original -> count), sample }
  for (const r of rows) {
    const sp = parseSpecs(r.specs) || {};
    const seen = new Set();
    for (const [k, v] of Object.entries(sp)) {
      const nk = normKey(k);
      if (!nk || nk.length > 40 || nk.startsWith('_') || SPEC_NOISE.test(nk) || skip.has(nk) || seen.has(nk)) continue;
      if (v == null || typeof v === 'object' || !String(v).trim() || String(v).length > 120) continue;
      seen.add(nk);
      const s = stats.get(nk) || stats.set(nk, { n: 0, shown: new Map(), sample: String(v).trim() }).get(nk);
      s.n++;
      s.shown.set(k, (s.shown.get(k) || 0) + 1);
    }
  }
  return [...stats].map(([nk, s]) => ({
    key: nk, count: s.n, sample: s.sample.slice(0, 60),
    label: [...s.shown].sort((a, b) => b[1] - a[1])[0][0].replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase()).slice(0, 60),
  }));
}

async function categorySuggestions(env) {
  const cats = await loadCategories(env);
  const rows = (await env.DB.prepare('SELECT id, name, description, specs, category_id FROM products').all()).results;
  const attributes = [];
  for (const c of cats) {
    const mine = rows.filter((r) => r.category_id === c.id);
    if (mine.length < SPEC_MIN) continue;
    const skip = new Set(c.attributes.flatMap((a) => [a.label, ...splitList(a.aliases)]).map(normKey));
    for (const s of specKeyStats(mine, skip)) {
      if (s.count >= SPEC_MIN && s.count / mine.length >= 0.1) {
        attributes.push({ categoryId: c.id, categoryName: c.name, label: s.label, count: s.count, of: mine.length, sample: s.sample });
      }
    }
  }
  attributes.sort((a, b) => b.count / b.of - a.count / a.of || b.count - a.count);
  // product types with no category: one suggestion per type word found in names/descriptions
  const covered = new Set(cats.flatMap((c) => splitList(c.keywords)).map((k) => stem(normKey(k))));
  const groups = new Map();
  for (const r of rows.filter((r) => !r.category_id)) {
    const t = productType(productText(r));
    if (!t || covered.has(t) || covered.has(stem(t))) continue;
    if (!groups.has(t)) groups.set(t, []);
    groups.get(t).push(r);
  }
  const categories = [];
  for (const [t, list] of groups) {
    if (list.length < SPEC_MIN) continue;
    const name = t.replace(/^./, (c) => c.toUpperCase());
    const attrs = specKeyStats(list, new Set()).filter((s) => s.count >= SPEC_MIN && s.count / list.length >= 0.3).slice(0, 8);
    categories.push({ name, keywords: t, products: list.length, attributes: attrs.map((s) => s.label) });
  }
  categories.sort((a, b) => b.products - a.products);
  return json({ attributes: attributes.slice(0, 60), categories: categories.slice(0, 30) });
}

// POST { attributes: [{categoryId, label}], categories: [{name, keywords, attributes: [label]}] }
async function applySuggestions(env, request) {
  const b = (await request.json().catch(() => null)) || {};
  let attrs = 0, cats = 0;
  const addAttr = async (categoryId, label) => {
    label = clean(label)?.slice(0, 60);
    if (!label) return;
    if (await env.DB.prepare('SELECT id FROM category_attributes WHERE category_id = ? AND label = ? COLLATE NOCASE').bind(categoryId, label).first()) return;
    const max = await env.DB.prepare('SELECT MAX(sort) AS s FROM category_attributes WHERE category_id = ?').bind(categoryId).first();
    await env.DB.prepare('INSERT INTO category_attributes (category_id, label, aliases, sort) VALUES (?, ?, ?, ?)').bind(categoryId, label, '', (max?.s ?? -1) + 1).run();
    attrs++;
  };
  for (const a of (Array.isArray(b.attributes) ? b.attributes : []).slice(0, 200)) {
    if (await env.DB.prepare('SELECT id FROM categories WHERE id = ?').bind(+a.categoryId).first()) await addAttr(+a.categoryId, a.label);
  }
  for (const c of (Array.isArray(b.categories) ? b.categories : []).slice(0, 50)) {
    const name = clean(c.name)?.slice(0, 60);
    if (!name) continue;
    let row = await env.DB.prepare('SELECT id FROM categories WHERE name = ? COLLATE NOCASE').bind(name).first();
    if (!row) {
      await env.DB.prepare('INSERT INTO categories (name, keywords) VALUES (?, ?)').bind(name, splitList(c.keywords).join(', ') || name.toLowerCase()).run();
      row = await env.DB.prepare('SELECT id FROM categories WHERE name = ? COLLATE NOCASE').bind(name).first();
      cats++;
    }
    for (const l of (Array.isArray(c.attributes) ? c.attributes : []).slice(0, 20)) await addAttr(row.id, l);
  }
  // products without a category join a new one by its keywords (saved names/descriptions only)
  let sorted = 0;
  if (cats) sorted = (await (await sortCategories(env, new Request('https://x.invalid', { method: 'POST', body: '{}' }))).json()).sorted;
  return json({ ok: true, attributes: attrs, categories: cats, sorted });
}

// POST /api/categories/sort { all? } -> puts uncategorised products (or all with all:true) into a category by keywords.
// Uses saved names/descriptions only: nothing is fetched.
async function sortCategories(env, request) {
  const b = (await request.json().catch(() => null)) || {};
  const cats = await loadCategories(env);
  const rows = (await env.DB
    .prepare(`SELECT id, name, description, category_id FROM products ${b.all === true ? '' : 'WHERE category_id IS NULL'}`)
    .all()).results;
  const stmts = [];
  const counts = {};
  let none = 0;
  for (const p of rows) {
    const id = detectCategory(cats, productText(p));
    if (!id) { none++; continue; }
    if (id === p.category_id) continue;
    stmts.push(env.DB.prepare('UPDATE products SET category_id = ? WHERE id = ?').bind(id, p.id));
    const name = cats.find((c) => c.id === id).name;
    counts[name] = (counts[name] || 0) + 1;
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return json({ ok: true, sorted: stmts.length, notMatched: none, byCategory: counts });
}

async function setProductCategory(env, productId, request) {
  const b = (await request.json().catch(() => null)) || {};
  const cid = b.categoryId == null || b.categoryId === '' ? null : +b.categoryId;
  if (cid != null && !(await env.DB.prepare('SELECT id FROM categories WHERE id = ?').bind(cid).first())) {
    return json({ error: 'category not found' }, 404);
  }
  const r = await env.DB.prepare('UPDATE products SET category_id = ? WHERE id = ?').bind(cid, productId).run();
  if (!r.meta.changes) return json({ error: 'not found' }, 404);
  return json({ ok: true });
}

// PUT /api/products/:id/attributes { values: { label: value } } -> blank clears; other specs are kept
async function setProductAttributes(env, productId, request) {
  const b = (await request.json().catch(() => null)) || {};
  const p = await env.DB.prepare('SELECT id, specs FROM products WHERE id = ?').bind(productId).first();
  if (!p) return json({ error: 'not found' }, 404);
  const specs = parseSpecs(p.specs) || {};
  for (const [k, v] of Object.entries(b.values || {})) {
    const key = clean(k)?.slice(0, 60);
    if (!key) continue;
    const val = v == null ? null : clean(String(v))?.slice(0, 200);
    if (val == null) delete specs[key];
    else specs[key] = val;
  }
  await env.DB.prepare('UPDATE products SET specs = ? WHERE id = ?')
    .bind(Object.keys(specs).length ? JSON.stringify(specs) : null, productId).run();
  return json({ ok: true, specs });
}

// POST /api/categories/:id/apply -> fills blank attribute values from each product's saved specs and description (no fetching)
async function applyCategory(env, categoryId) {
  const cat = (await loadCategories(env)).find((c) => c.id === categoryId);
  if (!cat) return json({ error: 'not found' }, 404);
  const rows = (await env.DB.prepare('SELECT id, name, description, specs FROM products WHERE category_id = ?').bind(categoryId).all()).results;
  const stmts = [];
  let values = 0;
  for (const p of rows) {
    const old = parseSpecs(p.specs) || {};
    const { specs, filled } = withAttributes(old, attributesFrom(cat.attributes, old, productText(p)));
    if (!filled.length) continue;
    values += filled.length;
    stmts.push(env.DB.prepare('UPDATE products SET specs = ? WHERE id = ?').bind(JSON.stringify(specs), p.id));
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return json({ ok: true, products: stmts.length, values });
}

// GET /api/categories/:id/pending?after= -> next products in the category missing an attribute value
// whose brand has a manufacturer website. The browser pulls them one by one, then stops (one batch per click).
async function categoryPending(env, categoryId, url) {
  const cat = (await loadCategories(env)).find((c) => c.id === categoryId);
  if (!cat) return json({ error: 'not found' }, 404);
  const after = +url.searchParams.get('after') || 0;
  const rows = (await env.DB
    .prepare(
      `SELECT p.id, p.sku, p.brand, p.specs, m.blocked FROM products p
       JOIN (SELECT brand, recipe AS blocked FROM manufacturers WHERE domain IS NOT NULL AND TRIM(domain) != '') m
         ON TRIM(p.brand) = m.brand COLLATE NOCASE
       WHERE p.category_id = ? AND NOT EXISTS (SELECT 1 FROM manufacturer_misses x WHERE x.product_id = p.id AND x.tried_at > ?)
       ORDER BY p.id`
    )
    .bind(categoryId, new Date(Date.now() - MISS_RETRY_DAYS * 86400000).toISOString())
    .all()).results;
  const missing = rows.filter((p) => {
    const sp = parseSpecs(p.specs) || {};
    return cat.attributes.some((a) => sp[a.label] == null || String(sp[a.label]).trim() === '');
  });
  const next = missing.filter((p) => p.id > after).slice(0, CATEGORY_PULL_MAX);
  const total = (await env.DB.prepare('SELECT COUNT(*) AS n FROM products WHERE category_id = ?').bind(categoryId).first())?.n || 0;
  return json({
    products: next.map((p) => {
      const sp = parseSpecs(p.specs) || {};
      return { id: p.id, sku: p.sku, brand: p.brand, missing: cat.attributes.filter((a) => sp[a.label] == null || String(sp[a.label]).trim() === '').map((a) => a.label) };
    }),
    waiting: missing.length,
    noSite: total - rows.length,
    total,
  });
}

// ---------- feed parsers ----------
// parseFeed(text, formatHint) -> { format, headers, rows: [{ col: "value" }] }
const isScalar = (v) => v == null || typeof v !== 'object';
const uniqueHeaders = (rows) => {
  const set = new Set();
  for (const r of rows) for (const k of Object.keys(r)) set.add(k);
  return [...set];
};

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const decodeEntities = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n <= 0x10ffff ? String.fromCodePoint(n) : all;
    }
    const k = e.toLowerCase();
    return Object.hasOwn(ENT, k) ? ENT[k] : all;
  });

function detectFormat(body, hint) {
  if (['csv', 'json', 'xml', 'html'].includes(hint) && !(hint === 'xml' && /^\s*<(!doctype html|html)/i.test(body))) return hint;
  const t = body.trimStart();
  if (/^<(!doctype html|html)/i.test(t)) return 'html';
  if (t.startsWith('<')) return 'xml';
  if (t.startsWith('[') || t.startsWith('{')) return 'json';
  return 'csv';
}

// CSV: delimiter is the most common of , ; tab | outside quotes in the header line
const DELIMS = [',', ';', '\t', '|'];
function sniffDelimiter(text) {
  const first = text.split('\n', 1)[0] || '';
  const n = Object.fromEntries(DELIMS.map((d) => [d, 0]));
  let q = false;
  for (const ch of first) {
    if (ch === '"') q = !q;
    else if (!q && Object.hasOwn(n, ch)) n[ch]++;
  }
  return DELIMS.reduce((best, d) => (n[d] > n[best] ? d : best), ',');
}

// RFC 4180 style tokenizer: "" escapes, quoted newlines, CRLF or LF or CR line ends
function csvTable(text, d) {
  const out = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else q = false;
      } else field += c;
    } else if (c === '"' && !field) q = true;
    else if (c === d) { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); out.push(row); row = []; field = '';
    } else field += c;
  }
  if (field || row.length) { row.push(field); out.push(row); }
  return out.filter((r) => r.some((v) => v.trim() !== ''));
}

function csvRows(text) {
  const table = csvTable(text, sniffDelimiter(text));
  if (!table.length) return { headers: [], rows: [] };
  const headers = table[0].map((h, i) => clean(h) || `column${i + 1}`);
  const rows = table.slice(1).map((cells) => {
    const o = Object.create(null);
    headers.forEach((h, i) => { if (!(h in o)) o[h] = (cells[i] ?? '').trim(); });
    return o;
  });
  return { headers: [...new Set(headers)], rows };
}

// JSON: a top-level array, or an object holding the first array of objects; one level of nesting flattens to a.b
const flatRow = (obj) => {
  const o = Object.create(null);
  for (const [k, v] of Object.entries(obj)) {
    if (isScalar(v)) o[k] = v == null ? '' : String(v);
    else if (!Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v)) if (isScalar(v2)) o[`${k}.${k2}`] = v2 == null ? '' : String(v2);
    }
  }
  return o;
};

function jsonRows(data) {
  let list = Array.isArray(data) ? data : null;
  if (!list) {
    list = Object.values(data || {}).find((v) => Array.isArray(v) && v.some((x) => x && typeof x === 'object')) || [];
  }
  const rows = list.filter((x) => x && typeof x === 'object' && !Array.isArray(x)).map(flatRow);
  return { headers: uniqueHeaders(rows), rows };
}

// XML: small tokenizer into a tree; the item is the most repeated element that has child elements
const XML_TOKEN =
  /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<![^>]*>|<\/([^\s>]+)\s*>|<([^\s/>]+)((?:\s+[^\s=/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
const XML_ATTR = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function parseAttrs(s = '') {
  const o = Object.create(null);
  for (const m of s.matchAll(XML_ATTR)) o[m[1]] = decodeEntities(m[2] ?? m[3] ?? '');
  return o;
}

function parseXml(xml) {
  const root = { name: '', attrs: {}, children: [], text: '' };
  const stack = [root];
  for (const m of xml.matchAll(XML_TOKEN)) {
    const top = stack[stack.length - 1];
    if (m[1] !== undefined) top.text += m[1];
    else if (m[6] !== undefined) top.text += decodeEntities(m[6]);
    else if (m[2] !== undefined) { if (stack.length > 1) stack.pop(); }
    else if (m[3] !== undefined) {
      const node = { name: m[3], attrs: parseAttrs(m[4]), children: [], text: '' };
      top.children.push(node);
      if (!m[5]) stack.push(node);
    }
  }
  return root;
}

// a child's leaf text and attributes become columns; one nested level becomes child.grandchild
function itemRow(n) {
  const row = Object.create(null);
  const put = (k, v) => { if (!(k in row)) row[k] = v; };
  for (const [k, v] of Object.entries(n.attrs)) put(k, v);
  for (const c of n.children) {
    if (!c.children.length) put(c.name, c.text.trim());
    else for (const g of c.children) if (!g.children.length) put(`${c.name}.${g.name}`, g.text.trim());
    for (const [k, v] of Object.entries(c.attrs)) put(`${c.name}.${k}`, v);
  }
  return row;
}

function xmlRows(root) {
  const counts = new Map(), nodes = [];
  const walk = (n) => {
    for (const c of n.children) {
      if (c.children.length) { counts.set(c.name, (counts.get(c.name) || 0) + 1); nodes.push(c); }
      walk(c);
    }
  };
  walk(root);
  if (!counts.size) return { headers: [], rows: [] };
  // the element that repeats most, but one that carries a price beats one that does not (a product's <attribute> list)
  const priced = (name) => nodes.filter((n) => n.name === name).slice(0, 20).some((n) => Object.keys(itemRow(n)).some((k) => /price|cost|rrp/i.test(k)));
  const names = [...counts].sort((a, b) => b[1] - a[1]).map((x) => x[0]);
  const item = names.find(priced) || names[0];
  const rows = nodes.filter((n) => n.name === item).map(itemRow);
  return { headers: uniqueHeaders(rows), rows };
}

// a web page of prices: the table with the most rows, its first row as headers
function htmlTableRows(html) {
  const cell = (h) => decodeEntities(h.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  let best = null;
  for (const t of html.matchAll(/<table[\s\S]*?<\/table>/gi)) {
    const trs = [...t[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)].map((m) => [...m[0].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((c) => cell(c[1])));
    if (trs.length > 1 && (!best || trs.length > best.length)) best = trs;
  }
  if (!best) return { headers: [], rows: [] };
  const head = best[0].map((h, i) => h || `Column ${i + 1}`);
  const rows = best.slice(1).filter((r) => r.some(Boolean)).map((r) => {
    const o = Object.create(null);
    head.forEach((h, i) => { o[h] = r[i] ?? ''; });
    return o;
  });
  return { headers: uniqueHeaders(rows), rows };
}

function parseFeed(text, formatHint) {
  const body = String(text ?? '').replace(/^﻿/, '');
  const format = detectFormat(body, formatHint);
  const { headers, rows } =
    format === 'json' ? jsonRows(JSON.parse(body)) : format === 'xml' ? xmlRows(parseXml(body)) : format === 'html' ? htmlTableRows(body) : csvRows(body);
  return { format, headers, rows };
}

// ---------- feed column mapping ----------
// our field -> header-name hints, most specific first; processed in MAP_FIELDS order so identifiers claim their columns first
const MAP_FIELDS = ['mpn', 'ean', 'sku', 'price', 'name', 'brand', 'image', 'description', 'weight', 'unit', 'status', 'stock'];
const MAP_HINTS = {
  mpn: [/\b(mpn|manufacturer part|vendor part|mfr part|mfg part)\b/],
  ean: [/\b(ean|gtin|upc|barcode|bar code|bc)\b/],
  sku: [/\b(sku|code|part|item (no|number|num|code)|product code|stock code|article)\b/],
  price: [/\bex (gst|tax)\b/, /\bprice\b/, /\bcost\b/, /\bsell\b/, /\brrp\b/],
  name: [/^(product |item )?(name|title)$/, /\bshort description\b|\bdescription short\b/, /\bproduct name\b|\btitle\b/],
  brand: [/\b(brand|manufacturer|vendor|supplier|make)\b/],
  image: [/\blarge image\b/, /\bstandard image\b/, /\bimage url\b/, /\bthumbnail\b/, /\bimage\b/, /\bpicture\b/],
  description: [/\bdot points?\b/, /\blong description\b/, /\bfeatures?\b/, /\bdescription\b/],
  weight: [/\b(weight|wt)\b/],
  unit: [/\b(unit measure|unit of measure|uom|um)\b/, /^unit$/],
  status: [/\b(status|availability)\b/],
  stock: [/\b(stock|qty|quantity|available|inventory|on hand)\b/],
};

// our field -> feed header, matched case-insensitively on the header's words
function guessMapping(headers) {
  const used = new Set(), out = {};
  const norm = headers.map((h) => [h, String(h).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()]);
  for (const f of MAP_FIELDS) {
    for (const re of MAP_HINTS[f]) {
      const hit = norm.find(([h, n]) => !used.has(h) && re.test(n));
      if (hit) { out[f] = hit[0]; used.add(hit[0]); break; }
    }
  }
  return out;
}

const cleanMapping = (m) => {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return null;
  const o = {};
  for (const f of MAP_FIELDS) if (typeof m[f] === 'string' && m[f] !== '') o[f] = m[f];
  return Object.keys(o).length ? JSON.stringify(o) : null;
};

// ---------- feed sources: fetching, masking, routes ----------
const SECRET_PARAMS = new Set(['tk', 'token', 'key', 'apikey', 'password', 'secret', 'auth']);
// safe to return: no userinfo, no fragment, secret query values replaced
function maskUrl(u) {
  try {
    const x = new URL(u);
    x.username = '';
    x.password = '';
    x.hash = '';
    for (const k of new Set(x.searchParams.keys())) if (SECRET_PARAMS.has(k.toLowerCase())) x.searchParams.set(k, '***');
    return x.href;
  } catch {
    return '***';
  }
}

// error text with every url reduced to scheme, host and path
const safeError = (e) =>
  String(e?.message || e).replace(/https?:\/\/[^\s'"]+/g, (u) => u.replace(/[?#].*$/, '').replace(/^(https?:\/\/)[^/@]*@/, '$1'));

const validUrl = (u) => {
  try {
    return ['https:', 'http:'].includes(new URL(u).protocol);
  } catch {
    return false;
  }
};

const feedHeaders = (env) => ({
  'user-agent': `ITAnalysisPriceBot/1.0 (feed import; contact: ${env.CONTACT || 'set CONTACT var'})`,
  accept: 'text/csv, application/json, application/xml, text/xml;q=0.9, */*;q=0.5',
});

// credentials (own fields, or user:pass@ in the url) go out as a Basic header, never in the url
async function fetchFeedText(env, url, auth) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const headers = feedHeaders(env);
    let target = url;
    try {
      const u = new URL(url);
      let user = auth?.user || '', pass = auth?.pass || '';
      if (!user && u.username) { user = decodeURIComponent(u.username); pass = decodeURIComponent(u.password); }
      u.username = '';
      u.password = '';
      target = u.href;
      if (user) headers.authorization = 'Basic ' + btoa(unescape(encodeURIComponent(`${user}:${pass}`)));
    } catch {}
    const r = await fetch(target, { headers, redirect: 'follow', signal: ctrl.signal, cf: { cacheTtl: 0 } });
    if (r.status === 401 || r.status === 403) throw new Error(`HTTP ${r.status}: login rejected, check the username, password or token`);
    if (r.status !== 200) throw new Error(`HTTP ${r.status}`);
    const text = await r.text();
    if (!text.trim()) throw new Error('empty response body');
    return text;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('timed out after 60s');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

const feedAuth = (f) => ({ user: f.auth_user || '', pass: f.auth_pass || '' });

// feed_sources gets login fields and "add new products"; products remember which feed or site added them
let feedColsReady = false;
async function ensureFeedCols(env) {
  if (feedColsReady) return;
  const fc = (await env.DB.prepare('PRAGMA table_info(feed_sources)').all()).results.map((c) => c.name);
  const add = [];
  if (!fc.includes('auth_user')) add.push('ALTER TABLE feed_sources ADD COLUMN auth_user TEXT');
  if (!fc.includes('auth_pass')) add.push('ALTER TABLE feed_sources ADD COLUMN auth_pass TEXT');
  if (!fc.includes('add_new')) add.push('ALTER TABLE feed_sources ADD COLUMN add_new INTEGER NOT NULL DEFAULT 1');
  if (!fc.includes('last_added')) add.push('ALTER TABLE feed_sources ADD COLUMN last_added INTEGER');
  const pc = (await env.DB.prepare('PRAGMA table_info(products)').all()).results.map((c) => c.name);
  if (!pc.includes('added_via')) add.push('ALTER TABLE products ADD COLUMN added_via TEXT');
  for (const q of add) await alterTable(env, q);
  feedColsReady = true;
}

async function listFeeds(env) {
  await ensureFeedCols(env);
  const rows = (await env.DB
    .prepare(
      `SELECT f.id, f.name, f.kind, f.competitor_id, f.url, f.format, f.mapping, f.enabled,
         f.last_pulled_at, f.last_status, f.last_count, f.last_added, f.add_new, f.auth_user,
         (f.auth_pass IS NOT NULL AND f.auth_pass != '') AS has_pass, c.name AS competitor_name
       FROM feed_sources f LEFT JOIN competitors c ON c.id = f.competitor_id ORDER BY f.kind, f.name`
    )
    .all()).results;
  return json(rows.map((f) => ({ ...f, url: maskUrl(f.url), mapping: parseSpecs(f.mapping), enabled: !!f.enabled, add_new: f.add_new !== 0, has_pass: !!f.has_pass })));
}

async function createFeed(env, request) {
  const b = (await request.json().catch(() => null)) || {};
  const name = clean(b.name), url = clean(b.url);
  let competitor_id = b.competitor_id ? +b.competitor_id : null;
  if (!name) return json({ error: 'name required' }, 400);
  if (!['own', 'wholesale'].includes(b.kind)) return json({ error: 'kind must be own|wholesale' }, 400);
  if (!validUrl(url)) return json({ error: 'url must start with http:// or https://' }, 400);
  if (b.kind === 'wholesale' && !competitor_id) {
    // no competitor chosen: use (or create) a wholesale competitor named like the feed
    const ex = await env.DB.prepare("SELECT id FROM competitors WHERE name = ? AND kind = 'wholesale'").bind(name).first();
    competitor_id = ex
      ? ex.id
      : (await env.DB.prepare("INSERT INTO competitors (name, kind) VALUES (?, 'wholesale')").bind(name).run()).meta.last_row_id;
  }
  await ensureFeedCols(env);
  const r = await env.DB
    .prepare('INSERT INTO feed_sources (name, kind, competitor_id, url, enabled, auth_user, auth_pass, add_new) VALUES (?,?,?,?,1,?,?,?)')
    .bind(name, b.kind, b.kind === 'own' ? null : competitor_id, url, clean(b.username), clean(b.password), b.add_new === false ? 0 : 1)
    .run();
  return json({ id: r.meta.last_row_id });
}

async function updateFeed(env, id, request) {
  await ensureFeedCols(env);
  const cur = await env.DB.prepare('SELECT * FROM feed_sources WHERE id = ?').bind(id).first();
  if (!cur) return json({ error: 'not found' }, 404);
  const b = (await request.json().catch(() => null)) || {};
  const url = clean(b.url);
  if (url && !validUrl(url)) return json({ error: 'url must start with http:// or https://' }, 400);
  const competitor_id =
    cur.kind === 'own' ? null : b.competitor_id !== undefined ? (+b.competitor_id || null) : cur.competitor_id;
  if (cur.kind === 'wholesale' && !competitor_id) return json({ error: 'competitor_id required' }, 400);
  const mapping = b.mapping === undefined ? cur.mapping : cleanMapping(b.mapping);
  // a new url may serve a different format; let the next pull detect it again
  const urlChanged = !!url && url !== cur.url;
  await env.DB
    .prepare('UPDATE feed_sources SET name = ?, url = ?, mapping = ?, enabled = ?, competitor_id = ?, format = ?, auth_user = ?, auth_pass = ?, add_new = ? WHERE id = ?')
    .bind(
      clean(b.name) ?? cur.name,
      url ?? cur.url,
      mapping,
      b.enabled === undefined ? cur.enabled : b.enabled ? 1 : 0,
      competitor_id,
      urlChanged ? null : cur.format,
      b.username === undefined ? cur.auth_user : clean(b.username),
      b.password === undefined ? cur.auth_pass : clean(b.password),
      b.add_new === undefined ? cur.add_new : b.add_new ? 1 : 0,
      id
    )
    .run();
  return json({ ok: true });
}

async function deleteFeed(env, id) {
  const r = await env.DB.prepare('DELETE FROM feed_sources WHERE id = ?').bind(id).run();
  return r.meta.changes ? json({ ok: true }) : json({ error: 'not found' }, 404);
}

async function previewFeed(env, id) {
  await ensureFeedCols(env);
  const feed = await env.DB.prepare('SELECT * FROM feed_sources WHERE id = ?').bind(id).first();
  if (!feed) return json({ error: 'not found' }, 404);
  try {
    const p = parseFeed(await fetchFeedText(env, feed.url, feedAuth(feed)));
    if (!p.rows.length) return json({ error: 'no rows found' }, 422);
    return json({
      format: p.format,
      headers: p.headers,
      sample: p.rows.slice(0, 5),
      guessedMapping: guessMapping(p.headers),
      rowCount: p.rows.length,
    });
  } catch (e) {
    return json({ error: safeError(e) }, 422);
  }
}

async function pullFeedById(env, id) {
  await ensureFeedCols(env);
  const feed = await env.DB.prepare('SELECT * FROM feed_sources WHERE id = ?').bind(id).first();
  if (!feed) return json({ error: 'not found' }, 404);
  return json(await pullFeed(env, feed));
}

// same rules as upload(), run for a whole feed: product ids are preloaded, unknown own products are created,
// blank product fields are filled but never overwritten, and writes go out in batches of 100 rows
async function pullFeed(env, feed) {
  let added = null;
  const finish = (status, count = null, format = null) =>
    env.DB
      .prepare(
        'UPDATE feed_sources SET last_pulled_at = ?, last_status = ?, last_count = COALESCE(?, last_count), format = COALESCE(?, format), last_added = COALESCE(?, last_added) WHERE id = ?'
      )
      .bind(new Date().toISOString(), status.slice(0, 300), count, format, added, feed.id)
      .run()
      .then(
        () => ({ ok: status.startsWith('ok'), status }),
        () => ({ ok: false, status })
      );
  try {
    if (feed.kind === 'wholesale' && !feed.competitor_id) return await finish('error: competitor not set');
    let parsed;
    try {
      parsed = parseFeed(await fetchFeedText(env, feed.url, feedAuth(feed)));
    } catch (e) {
      return await finish(`error: ${safeError(e)}`);
    }
    if (!parsed.rows.length) return await finish('error: no rows found', null, parsed.format);
    const saved = parseSpecs(feed.mapping);
    const mapping = saved && Object.keys(saved).length ? saved : guessMapping(parsed.headers);
    const missing = Object.values(mapping).filter((h) => !parsed.headers.includes(h));
    if (missing.length) return await finish(`error: mapped column missing from feed: ${missing.join(', ')}`, null, parsed.format);
    if (!mapping.price) return await finish('error: no price column mapped', null, parsed.format);
    if (!mapping.ean && !mapping.mpn && !mapping.sku) {
      return await finish('error: no ean, mpn or sku column mapped', null, parsed.format);
    }

    const day = feedDay(env);
    const own = feed.kind === 'own';
    const val = (raw, f) => (mapping[f] ? raw[mapping[f]] : null);
    // find() gives a product ref { id }; id stays null until a pending new product is inserted
    const { find, register } = productIndex((await env.DB.prepare('SELECT id, ean, mpn, sku, added_via FROM products ORDER BY id').all()).results, own);

    const rows = parsed.rows;
    let matched = 0, skipped = 0;
    const addNew = own || feed.add_new !== 0; // wholesale feeds add products we do not list yet
    added = 0;
    for (let i = 0; i < rows.length; i += 100) {
      const writes = [], created = [], priced = [];
      for (const raw of rows.slice(i, i + 100)) {
        const price = num(val(raw, 'price'));
        const r = {
          ean: clean(val(raw, 'ean')), mpn: clean(val(raw, 'mpn')), sku: clean(val(raw, 'sku')),
          name: clean(val(raw, 'name')), brand: clean(val(raw, 'brand')),
        };
        if (price == null || !(r.ean || r.mpn || r.sku)) { skipped++; continue; }
        const img = clean(val(raw, 'image'));
        const specs = {};
        for (const [f, key] of [['weight', 'weight'], ['unit', 'unit_of_measure'], ['status', 'status'], ['stock', 'stock']]) {
          const v = clean(val(raw, f));
          if (v != null) specs[key] = v;
        }
        const x = {
          image: img && /^https?:\/\//i.test(img) ? img : null,
          description: clean(val(raw, 'description')),
          specs: JSON.stringify(specs),
        };
        let ref = find(r);
        if (!ref && !addNew) { skipped++; continue; } // this feed is set to attach to known products only
        if (!ref) {
          ref = { id: null, ours: own, ins: { ...r, ...x, specs: x.specs === '{}' ? null : x.specs } };
          created.push(ref);
        } else if (ref.id != null) {
          writes.push(
            env.DB
              .prepare(
                `UPDATE products SET ean = COALESCE(ean, ?1), mpn = COALESCE(mpn, ?2), sku = COALESCE(sku, ?3),
                 name = COALESCE(name, ?4), brand = COALESCE(brand, ?5), image = COALESCE(image, ?6),
                 description = COALESCE(description, ?7),
                 specs = CASE WHEN specs IS NULL THEN NULLIF(?8, '{}')
                              WHEN json_valid(specs) THEN NULLIF(json_patch(?8, specs), '{}')
                              ELSE specs END
                 WHERE id = ?9`
              )
              .bind(r.ean, r.mpn, r.sku, r.name, r.brand, x.image, x.description, x.specs, ref.id)
          );
        }
        register(ref, r);
        priced.push({ ref, price });
      }

      const inserts = created.map((ref) => {
        const i = ref.ins;
        return env.DB
          .prepare('INSERT INTO products (ean, mpn, sku, name, brand, image, description, specs, added_via) VALUES (?,?,?,?,?,?,?,?,?)')
          .bind(i.ean, i.mpn, i.sku, i.name, i.brand, i.image, i.description, i.specs, own ? null : `feed: ${feed.name}`);
      });
      if (!own) added += created.length;
      if (writes.length || inserts.length) {
        const res = await env.DB.batch([...writes, ...inserts]);
        created.forEach((ref, j) => { ref.id = res[writes.length + j].meta.last_row_id; });
      }
      const prices = priced.map(({ ref, price }) =>
        own
          ? env.DB.prepare('INSERT OR REPLACE INTO own_prices (product_id, day, price) VALUES (?,?,?)').bind(ref.id, day, price)
          : env.DB
              .prepare('INSERT OR REPLACE INTO wholesale_prices (product_id, competitor_id, day, price) VALUES (?,?,?,?)')
              .bind(ref.id, feed.competitor_id, day, price)
      );
      if (prices.length) await env.DB.batch(prices);
      matched += prices.length;
    }
    return await finish(`ok: ${rows.length} rows, ${matched} priced, ${added} new products added to the list, ${skipped} skipped`, matched, parsed.format);
  } catch (e) {
    return await finish(`error: ${safeError(e)}`);
  }
}


// ---------- suggestions: equivalents and same-product replacements ----------
const WORD_STOP = new Set(['the', 'and', 'with', 'for', 'new', 'of', 'a', 'in', 'to']);
const nameTokens = (s) => String(s || '').toLowerCase().match(/[a-z0-9]+/g) || [];
// a model/part code mixes letters and digits ("MX500", "WD40EZAZ"); changing only that is a SKU change
const isCodeToken = (t) => t.length >= 4 && /\d/.test(t) && /[a-z]/.test(t);
const IGNORE_SPEC = new Set(['status', 'stock', 'weight', 'unit_of_measure']);

function suggestProfile(p) {
  const codes = new Set([p.sku, p.mpn, p.ean].filter(Boolean).map((x) => String(x).toLowerCase()));
  const toks = nameTokens(p.name).filter((t) => !WORD_STOP.has(t) && !codes.has(t));
  const words = new Set(toks.filter((t) => !isCodeToken(t)));
  const spec = {};
  const sp = parseSpecs(p.specs);
  if (sp) for (const [k, v] of Object.entries(sp)) if (!IGNORE_SPEC.has(k) && v != null && v !== '') spec[k] = String(v).trim().toLowerCase();
  return { words, spec, codes };
}

function suggestScore(a, b) {
  let inter = 0;
  for (const w of a.words) if (b.words.has(w)) inter++;
  const union = a.words.size + b.words.size - inter;
  const sim = union ? inter / union : 0;
  let shared = 0, same = 0;
  for (const k of Object.keys(a.spec)) if (k in b.spec) { shared++; if (a.spec[k] === b.spec[k]) same++; }
  return { sim, shared, same, conflicts: shared - same };
}

async function productSuggestions(env, id) {
  await ensureExtraTables(env);
  const p = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
  if (!p) return json({ error: 'not found' }, 404);
  const me = suggestProfile(p);
  const g = await groupOf(env, id);
  const linked = new Set(
    g == null ? [] : (await env.DB.prepare('SELECT product_id FROM product_equivalents WHERE group_id = ?').bind(g).all()).results.map((r) => r.product_id)
  );
  const hook = [...me.words].filter((w) => w.length >= 4 && !/^\d+$/.test(w))[0];
  const cands = (
    await env.DB
      .prepare(
        `SELECT id, sku, mpn, ean, name, brand, specs, added_via FROM products
         WHERE id != ?1 AND ((?2 IS NOT NULL AND TRIM(brand) = ?2 COLLATE NOCASE)
           OR (?3 IS NOT NULL AND category_id = ?3) OR (?4 IS NOT NULL AND name LIKE ?4)) LIMIT 2000`
      )
      .bind(id, clean(p.brand), p.category_id ?? null, hook ? `%${hook.slice(0, 40)}%` : null)
      .all()
  ).results;
  const sameBrand = (c) => !!p.brand && !!c.brand && p.brand.trim().toLowerCase() === c.brand.trim().toLowerCase();
  const replacements = [], equivalents = [];
  for (const c of cands) {
    if (linked.has(c.id)) continue;
    const cp = suggestProfile(c);
    const sc = suggestScore(me, cp);
    const codeDiffers = ![c.sku, c.mpn, c.ean].filter(Boolean).some((x) => me.codes.has(String(x).toLowerCase())) || (c.sku && p.sku && c.sku !== p.sku);
    const row = { id: c.id, sku: c.sku, mpn: c.mpn, name: c.name, brand: c.brand, added_via: c.added_via };
    if (sameBrand(c) && me.words.size >= 2 && sc.sim >= 0.85 && sc.conflicts === 0 && codeDiffers) {
      replacements.push({ ...row, score: sc.sim + sc.same * 0.05, reason: `Same brand and description, only the SKU differs${sc.shared ? `; ${sc.same} spec${sc.same === 1 ? '' : 's'} identical` : ''}` });
    } else if (sc.sim >= 0.5 && sc.conflicts <= Math.max(0, Math.floor(sc.shared / 4)) && (sc.shared > 0 || sc.sim >= 0.65)) {
      equivalents.push({ ...row, score: sc.sim + sc.same * 0.05 - sc.conflicts * 0.1, reason: `${Math.round(sc.sim * 100)}% same description words${sc.shared ? `, ${sc.same} of ${sc.shared} shared specs match` : ''}${sameBrand(c) ? '' : ' (different brand)'}` });
    }
  }
  const top = (a, n) => a.sort((x, y) => y.score - x.score).slice(0, n);
  return json({ replacements: top(replacements, 8), equivalents: top(equivalents, 12) });
}

// lists products that retail sites carry (from the sitemap pages already stored) but our list does not; no fetching
async function addProductsFromSites(env, request) {
  await ensureExtraTables(env);
  const b = (await request.json().catch(() => null)) || {};
  const cid = b.competitor_id ? +b.competitor_id : null;
  const limit = Math.min(Math.max(+b.limit || 500, 1), 2000);
  // barcodes without leading zeros; a shop's part number may be what we call the SKU, so those two are one set
  const codesOf = (ean, mpn, sku) => [normGtin(ean) && `e:${normGtin(ean)}`, ...[mpn, sku].map((v) => normText(v) && `c:${normText(v)}`)].filter(Boolean);
  const have = new Set();
  for (const r of (await env.DB.prepare('SELECT ean, mpn, sku FROM products').all()).results) {
    codesOf(r.ean, r.mpn, r.sku).forEach((k) => have.add(k));
  }
  const pages = (
    await env.DB
      .prepare(
        `SELECT s.gtin, s.mpn, s.sku, s.name, c.name AS site FROM site_pages s JOIN competitors c ON c.id = s.competitor_id
         WHERE c.kind = 'web' AND (?1 IS NULL OR c.id = ?1) AND s.name IS NOT NULL AND TRIM(s.name) != ''
           AND (s.gtin IS NOT NULL OR s.mpn IS NOT NULL OR s.sku IS NOT NULL)`
      )
      .bind(cid)
      .all()
  ).results;
  const stmts = [];
  let candidates = 0;
  for (const r of pages) {
    const keys = codesOf(r.gtin, r.mpn, r.sku);
    if (!keys.length || keys.some((k) => have.has(k))) continue;
    candidates++;
    if (stmts.length >= limit) continue;
    keys.forEach((k) => have.add(k));
    stmts.push(
      env.DB
        .prepare('INSERT INTO products (ean, mpn, sku, name, added_via) VALUES (?,?,?,?,?)')
        .bind(clean(r.gtin), clean(r.mpn), clean(r.sku), clean(r.name), `site: ${r.site}`)
    );
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return json({ added: stmts.length, remaining: candidates - stmts.length });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      if (path === '/api/session' && method === 'GET') {
        return json({ authed: await validSession(env, request), configured: !!env.APP_PASSWORD });
      }
      // fail closed: no password configured means no API at all
      if (!env.APP_PASSWORD) return json({ error: 'APP_PASSWORD not set' }, 503);
      if (path === '/api/login' && method === 'POST') return await login(env, request);
      if (!(await validSession(env, request))) return json({ error: 'login required' }, 401);
      if (['POST', 'PUT', 'DELETE'].includes(method) && request.headers.get('x-requested-with') !== 'fetch') {
        return json({ error: 'x-requested-with: fetch header required' }, 403);
      }
      if (path === '/api/logout' && method === 'POST') return logout();

      await ensureProductPages(env);
      if (path === '/api/dashboard') return await dashboard(env, url);
      if (path === '/api/matches/review' && method === 'GET') return await reviewList(env);
      if (path === '/api/matches/review' && method === 'POST') return await reviewAnswer(env, (await request.json().catch(() => null)) || {});
      if (path === '/api/brands' && method === 'GET') return await brands(env);
      if (path === '/api/retailer-odds' && method === 'GET') return await retailerOdds(env, url);
      if (path === '/api/upload' && method === 'POST') return await upload(env, await request.json());
      let m;
      if (path === '/api/products/lifecycle' && method === 'POST') return await setLifecycle(env, request);
      if (path === '/api/products/retag' && method === 'POST') return await retagProducts(env, request);
      if ((m = path.match(/^\/api\/products\/(\d+)\/manufacturer-page$/)) && (method === 'PUT' || method === 'DELETE')) {
        return await setManufacturerPage(env, +m[1], request, method === 'DELETE');
      }
      if (path === '/api/products/add-from-sites' && method === 'POST') return await addProductsFromSites(env, request);
      if ((m = path.match(/^\/api\/products\/(\d+)\/suggestions$/)) && method === 'GET') return await productSuggestions(env, +m[1]);
      if (path === '/api/products' && method === 'POST') return await addProduct(env, request);
      if (path === '/api/products' && method === 'GET') return await searchProducts(env, url);
      if (path === '/api/products/facets' && method === 'GET') return await productFacets(env, url);
      if ((m = path.match(/^\/api\/products\/(\d+)\/equivalents$/)) && method === 'POST') return await linkEquivalent(env, +m[1], request);
      if ((m = path.match(/^\/api\/products\/(\d+)\/equivalents\/(\d+)$/)) && method === 'DELETE') {
        return await unlinkEquivalent(env, +m[1], +m[2]);
      }
      if ((m = path.match(/^\/api\/products\/(\d+)\/pages\/(\d+)$/)) && (method === 'PUT' || method === 'DELETE')) {
        const body = method === 'DELETE' ? {} : (await request.json().catch(() => null)) || {};
        return await setManualPage(env, +m[1], +m[2], body);
      }
      if ((m = path.match(/^\/api\/products\/(\d+)\/manufacturer$/)) && method === 'POST') {
        return await manufacturerLookup(env, +m[1], request);
      }
      if ((m = path.match(/^\/api\/products\/(\d+)\/custom\/(\d+)$/)) && method === 'PUT') {
        return await setCustomValue(env, +m[1], +m[2], request);
      }
      if (path === '/api/search-apis' && method === 'GET') return await searchApiList(env);
      if ((m = path.match(/^\/api\/search-apis\/([a-z]+)$/)) && method === 'PUT') return await searchApiSave(env, m[1], request);
      if ((m = path.match(/^\/api\/search-apis\/([a-z]+)$/)) && method === 'DELETE') return await searchApiDelete(env, m[1]);
      if ((m = path.match(/^\/api\/search-apis\/([a-z]+)\/test$/)) && method === 'POST') return await searchApiTest(env, m[1]);
      if (path === '/api/lookup/search' && method === 'POST') return await lookupSearch(env, request);
      if (path === '/api/lookup/check' && method === 'POST') return await lookupCheck(env, request);
      if (path === '/api/categories' && method === 'GET') return await listCategories(env);
      if (path === '/api/categories' && method === 'POST') return await saveCategory(env, null, request);
      if (path === '/api/categories/sort' && method === 'POST') return await sortCategories(env, request);
      if (path === '/api/categories/suggestions' && method === 'GET') return await categorySuggestions(env);
      if (path === '/api/categories/suggestions/apply' && method === 'POST') return await applySuggestions(env, request);
      if ((m = path.match(/^\/api\/categories\/(\d+)$/)) && method === 'PUT') return await saveCategory(env, +m[1], request);
      if ((m = path.match(/^\/api\/categories\/(\d+)$/)) && method === 'DELETE') return await deleteCategory(env, +m[1]);
      if ((m = path.match(/^\/api\/categories\/(\d+)\/attributes$/)) && method === 'POST') return await saveAttribute(env, +m[1], null, request);
      if ((m = path.match(/^\/api\/categories\/(\d+)\/apply$/)) && method === 'POST') return await applyCategory(env, +m[1]);
      if ((m = path.match(/^\/api\/categories\/(\d+)\/pending$/)) && method === 'GET') return await categoryPending(env, +m[1], url);
      if ((m = path.match(/^\/api\/attributes\/(\d+)$/)) && method === 'PUT') return await saveAttribute(env, null, +m[1], request);
      if ((m = path.match(/^\/api\/attributes\/(\d+)$/)) && method === 'DELETE') return await deleteAttribute(env, +m[1]);
      if ((m = path.match(/^\/api\/products\/(\d+)\/category$/)) && method === 'PUT') return await setProductCategory(env, +m[1], request);
      if ((m = path.match(/^\/api\/products\/(\d+)\/attributes$/)) && method === 'PUT') return await setProductAttributes(env, +m[1], request);
      if (path === '/api/clean/preview' && method === 'GET') return await cleanPreview(env);
      if (path === '/api/clean/apply' && method === 'POST') return await cleanApply(env);
      if (path === '/api/clean/revert' && method === 'POST') return await cleanRevert(env);
      if (path === '/api/columns' && method === 'GET') return json({ columns: await listColumns(env) });
      if (path === '/api/columns' && method === 'POST') return await addColumn(env, request);
      if ((m = path.match(/^\/api\/columns\/(\d+)$/)) && method === 'PUT') return await renameColumn(env, +m[1], request);
      if ((m = path.match(/^\/api\/columns\/(\d+)$/)) && method === 'DELETE') return await deleteColumn(env, +m[1]);
      if ((m = path.match(/^\/api\/settings\/([a-z_]+)$/)) && method === 'GET') return await getSetting(env, m[1]);
      if ((m = path.match(/^\/api\/settings\/([a-z_]+)$/)) && method === 'PUT') return await putSetting(env, m[1], request);
      if (path === '/api/manufacturers' && method === 'GET') return await listManufacturers(env);
      if (path === '/api/manufacturers/pending' && method === 'GET') return await manufacturerPending(env, url);
      if (path === '/api/manufacturers/discover' && method === 'GET') return await discoverList(env, url);
      if (path === '/api/manufacturers/discover' && method === 'POST') return await discoverBrand(env, request);
      if (path === '/api/manufacturers/discovered' && method === 'POST') return await saveDiscovered(env, request);
      if (path === '/api/import/domains' && method === 'POST') return await importDomains(env, request);
      if (path === '/api/import/check' && method === 'POST') return await checkDomainSitemap(env, request);
      if (path === '/api/manufacturers' && method === 'POST') return await createManufacturer(env, request);
      if ((m = path.match(/^\/api\/manufacturers\/(\d+)$/)) && method === 'PUT') return await updateManufacturer(env, +m[1], request);
      if ((m = path.match(/^\/api\/manufacturers\/(\d+)$/)) && method === 'DELETE') return await deleteManufacturer(env, +m[1]);
      if ((m = path.match(/^\/api\/products\/(\d+)\/extras$/)) && method === 'POST') return await pullExtras(env, +m[1], request);
      if ((m = path.match(/^\/api\/products\/(\d+)\/enrich$/)) && method === 'POST') {
        if (!(await env.DB.prepare('SELECT id FROM products WHERE id = ?').bind(+m[1]).first())) {
          return json({ error: 'not found' }, 404);
        }
        return json(await enrichedBody(env, +m[1]));
      }
      if ((m = path.match(/^\/api\/products\/(\d+)$/)) && method === 'PUT') return await updateProduct(env, +m[1], request);
      if ((m = path.match(/^\/api\/products\/(\d+)$/)) && method === 'GET') return await productDetail(env, +m[1], url);
      if (path === '/api/feeds' && method === 'GET') return await listFeeds(env);
      if (path === '/api/feeds' && method === 'POST') return await createFeed(env, request);
      if ((m = path.match(/^\/api\/feeds\/(\d+)$/)) && method === 'PUT') return await updateFeed(env, +m[1], request);
      if ((m = path.match(/^\/api\/feeds\/(\d+)$/)) && method === 'DELETE') return await deleteFeed(env, +m[1]);
      if ((m = path.match(/^\/api\/feeds\/(\d+)\/preview$/)) && method === 'POST') return await previewFeed(env, +m[1]);
      if ((m = path.match(/^\/api\/feeds\/(\d+)\/pull$/)) && method === 'POST') return await pullFeedById(env, +m[1]);
      if (path === '/api/competitors' && method === 'GET') {
        return json((await env.DB.prepare('SELECT * FROM competitors ORDER BY kind, name').all()).results);
      }
      if (path === '/api/competitors' && method === 'POST') {
        const b = await request.json();
        if (!b.name || !['wholesale', 'web'].includes(b.kind)) return json({ error: 'name and kind required' }, 400);
        const r = await env.DB
          .prepare('INSERT INTO competitors (name, kind, domain, recipe) VALUES (?,?,?,?)')
          .bind(b.name, b.kind, clean(b.domain), b.recipe ? JSON.stringify(b.recipe) : null).run();
        return json({ id: r.meta.last_row_id });
      }
      if ((m = path.match(/^\/api\/competitors\/(\d+)$/)) && method === 'PUT') {
        // a field left out is kept; null (or an empty domain) clears it
        const b = (await request.json().catch(() => null)) || {};
        const cur = await env.DB.prepare('SELECT domain, recipe FROM competitors WHERE id = ?').bind(+m[1]).first();
        if (!cur) return json({ error: 'not found' }, 404);
        const sets = [], vals = [];
        const old = cur.recipe ? JSON.parse(cur.recipe) : {};
        let recipe = 'recipe' in b ? b.recipe && markManual(old, b.recipe) : old;
        const moved = 'domain' in b && movedSite(cur.domain, clean(b.domain));
        if (moved) recipe = recipeForNewSite(recipe || {}, clean(b.domain));
        if ('domain' in b) { sets.push('domain = ?'); vals.push(clean(b.domain)); }
        if ('recipe' in b || moved) { sets.push('recipe = ?'); vals.push(recipe == null ? null : JSON.stringify(recipe)); }
        if (!sets.length) return json({ ok: true });
        const r = await env.DB.prepare(`UPDATE competitors SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, +m[1]).run();
        if (!r.meta.changes) return json({ error: 'not found' }, 404);
        await ensureSitemapProgress(env);
        if (moved) await env.DB.batch(forgetSite(env, 'competitors', +m[1]));
        await forgetMisses(env, +m[1]);
        return json({ ok: true });
      }
      if ((m = path.match(/^\/api\/competitors\/(\d+)$/)) && method === 'DELETE') {
        const id = +m[1];
        await ensureSitemapProgress(env);
        await env.DB.batch([
          env.DB.prepare('DELETE FROM web_prices WHERE competitor_id = ?').bind(id),
          env.DB.prepare('DELETE FROM wholesale_prices WHERE competitor_id = ?').bind(id),
          env.DB.prepare('DELETE FROM product_pages WHERE competitor_id = ?').bind(id),
          env.DB.prepare('DELETE FROM site_pages WHERE competitor_id = ?').bind(id),
          env.DB.prepare('DELETE FROM web_misses WHERE competitor_id = ?').bind(id),
          env.DB.prepare('DELETE FROM page_rejects WHERE competitor_id = ?').bind(id),
          env.DB.prepare("DELETE FROM sitemap_progress WHERE site_table = 'competitors' AND site_id = ?").bind(id),
          env.DB.prepare('UPDATE feed_sources SET competitor_id = NULL WHERE competitor_id = ?').bind(id),
          env.DB.prepare('DELETE FROM competitors WHERE id = ?').bind(id),
        ]);
        return json({ ok: true });
      }
      if (path === '/api/check' && method === 'POST') {
        const { product_id, competitor_id, bulk } = await request.json();
        // checking every site at once always follows the gentle rules
        const opts = { bulk: bulk === true || !competitor_id };
        if (competitor_id) return json(await checkPrice(env, product_id, competitor_id, opts));
        const webs = (await env.DB.prepare(`SELECT id, name FROM competitors WHERE ${WEB_WITH_DOMAIN}`).all()).results;
        const results = await Promise.all(webs.map(async (c) => ({ competitor_id: c.id, name: c.name, ...(await checkPrice(env, product_id, c.id, opts)) })));
        return json({ results });
      }
      if ((m = path.match(/^\/api\/sites\/(\d+)\/index$/)) && method === 'POST') {
        return json(await guard(env, +m[1], async () => indexSitemap(env, +m[1], undefined, { restart: !!(await request.clone().json().catch(() => ({})))?.restart })));
      }
      if ((m = path.match(/^\/api\/sites\/(\d+)\/crawl$/)) && method === 'POST') {
        const b = await request.json().catch(() => ({}));
        return json(await crawlPages(env, +m[1], b.limit, b.all === true));
      }
      if ((m = path.match(/^\/api\/sites\/(\d+)\/refresh$/)) && method === 'POST') {
        const b = await request.json().catch(() => ({}));
        return json(await refreshPrices(env, +m[1], b.limit));
      }
      if ((m = path.match(/^\/api\/sites\/(\d+)\/match$/)) && method === 'POST') return await matchStoredPages(env, +m[1]);
      if ((m = path.match(/^\/api\/sites\/(\d+)\/unblock$/)) && method === 'POST') return await unblock(env, +m[1]);
      if ((m = path.match(/^\/api\/(sites|manufacturers)\/(\d+)\/sitemap-suggestions$/)) && method === 'GET') return await sitemapSuggestions(env, m[1] === 'sites' ? 'competitors' : 'manufacturers', +m[2]);
      if ((m = path.match(/^\/api\/(sites|manufacturers)\/(\d+)\/sitemap$/)) && method === 'POST') return await saveSitemapRoots(env, m[1] === 'sites' ? 'competitors' : 'manufacturers', +m[2], request);
      if ((m = path.match(/^\/api\/(sites|manufacturers)\/(\d+)\/sitemap\/test$/)) && method === 'POST') return await testSitemapRoot(env, m[1] === 'sites' ? 'competitors' : 'manufacturers', +m[2], request);
      if ((m = path.match(/^\/api\/(sites|manufacturers)\/(\d+)\/sitemap\/import$/)) && method === 'POST') return await importSitemapFiles(env, m[1] === 'sites' ? 'competitors' : 'manufacturers', +m[2], request);
      if ((m = path.match(/^\/api\/sites\/(\d+)\/analyze$/)) && method === 'POST') return await analyzeSite(env, 'competitors', +m[1]);
      if ((m = path.match(/^\/api\/manufacturers\/(\d+)\/analyze$/)) && method === 'POST') return await analyzeSite(env, 'manufacturers', +m[1]);
      if ((m = path.match(/^\/api\/sites\/(\d+)\/remap$/)) && method === 'POST') return await remapSite(env, 'competitors', +m[1], await request.json().catch(() => ({})));
      if ((m = path.match(/^\/api\/manufacturers\/(\d+)\/remap$/)) && method === 'POST') return await remapSite(env, 'manufacturers', +m[1], await request.json().catch(() => ({})));
      if (path === '/api/structure' && method === 'GET') return await structureSummary(env);
      if ((m = path.match(/^\/api\/sites\/(\d+)\/pages$/)) && method === 'GET') return await sitePages(env, +m[1], new URL(request.url));
      if ((m = path.match(/^\/api\/manufacturers\/(\d+)\/page$/)) && method === 'POST') return await manufacturerDataPage(env, +m[1], request);
      if ((m = path.match(/^\/api\/manufacturers\/(\d+)\/match$/)) && method === 'POST') return await matchManufacturer(env, +m[1]);
      if ((m = path.match(/^\/api\/manufacturers\/(\d+)\/matches$/)) && method === 'POST') return await saveMatches(env, +m[1], request);
      if ((m = path.match(/^\/api\/manufacturers\/(\d+)\/pages$/)) && method === 'GET') return await sitePages(env, +m[1], new URL(request.url), 'manufacturers');
      if ((m = path.match(/^\/api\/manufacturers\/(\d+)\/index$/)) && method === 'POST') {
        return json(await guard(env, +m[1], async () => indexSitemap(env, +m[1], 'manufacturers', { restart: !!(await request.clone().json().catch(() => ({})))?.restart }), 'manufacturers'));
      }
      if (path === '/api/discover' && method === 'GET') return await retailerList(env);
      if (path === '/api/discover/search' && method === 'POST') return await retailerSearch(env, await request.json().catch(() => ({})));
      if ((m = path.match(/^\/api\/sites\/(\d+)$/)) && method === 'GET') return await siteStatus(env, +m[1]);
      return json({ error: 'not found' }, 404);
    } catch (e) {
      if (e.busy) return json({ error: e.message, busy: true, limit: !!e.limit, until: e.until }, 409);
      return json({ error: String(e.message || e) }, e.userError ? 400 : 500);
    }
  },
  // no scheduled handler: feeds and websites are only fetched when the user presses a button
};
