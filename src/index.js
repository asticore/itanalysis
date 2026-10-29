const today = () => new Date().toISOString().slice(0, 10);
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
  if (!prices.length) return { low: null, medianRest: null, count: 0 };
  const s = [...prices].sort((a, b) => a - b);
  return { low: s[0], medianRest: median(s.slice(1)), count: s.length };
};

const clean = (v) => (v == null ? null : String(v).trim() || null);
const num = (v) => {
  const n = parseFloat(String(v ?? '').replace(/[^0-9.,-]/g, '').replace(/,(\d{2})$/, '.$1').replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
};

async function findProduct(db, r) {
  for (const [col, val] of [['ean', r.ean], ['mpn', r.mpn], ['sku', r.sku]]) {
    if (!val) continue;
    const hit = await db.prepare(`SELECT id FROM products WHERE ${col} = ?`).bind(val).first();
    if (hit) return hit.id;
  }
  return null;
}

async function upsertProduct(db, r, create) {
  let id = await findProduct(db, r);
  if (id) {
    // fill in blanks only
    await db
      .prepare(
        `UPDATE products SET ean = COALESCE(ean, ?), mpn = COALESCE(mpn, ?), sku = COALESCE(sku, ?),
         name = COALESCE(name, ?), brand = COALESCE(brand, ?) WHERE id = ?`
      )
      .bind(r.ean, r.mpn, r.sku, r.name, r.brand, id)
      .run();
    return id;
  }
  if (!create) return null;
  const res = await db
    .prepare('INSERT INTO products (ean, mpn, sku, name, brand) VALUES (?,?,?,?,?)')
    .bind(r.ean, r.mpn, r.sku, r.name, r.brand)
    .run();
  return res.meta.last_row_id;
}

async function upload(env, body) {
  const { kind, competitor_id, rows } = body;
  const day = body.day || today();
  if (!['own', 'wholesale'].includes(kind)) return json({ error: 'kind must be own|wholesale' }, 400);
  if (kind === 'wholesale' && !competitor_id) return json({ error: 'competitor_id required' }, 400);
  let ok = 0, skipped = 0, unmatched = 0;
  const stmts = [];
  for (const raw of rows || []) {
    const r = {
      ean: clean(raw.ean), mpn: clean(raw.mpn), sku: clean(raw.sku),
      name: clean(raw.name), brand: clean(raw.brand),
    };
    const price = num(raw.price);
    if (price == null || !(r.ean || r.mpn || r.sku)) { skipped++; continue; }
    // own feed creates products; competitor feeds only attach to known ones
    const id = await upsertProduct(env.DB, r, kind === 'own');
    if (!id) { unmatched++; continue; }
    stmts.push(
      kind === 'own'
        ? env.DB.prepare('INSERT OR REPLACE INTO own_prices (product_id, day, price) VALUES (?,?,?)').bind(id, day, price)
        : env.DB
            .prepare('INSERT OR REPLACE INTO wholesale_prices (product_id, competitor_id, day, price) VALUES (?,?,?,?)')
            .bind(id, competitor_id, day, price)
    );
    ok++;
  }
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));
  return json({ ok, skipped, unmatched, day });
}

async function dashboard(env, url) {
  const day = url.searchParams.get('day') || today();
  const q = url.searchParams.get('q');
  const like = q ? `%${q}%` : null;
  const prods = await env.DB
    .prepare(
      `SELECT p.id, p.ean, p.mpn, p.sku, p.name, p.brand, o.price AS own
       FROM products p JOIN own_prices o ON o.product_id = p.id AND o.day = ?1
       WHERE (?2 IS NULL OR p.name LIKE ?2 OR p.ean LIKE ?2 OR p.mpn LIKE ?2 OR p.sku LIKE ?2)
       ORDER BY p.name LIMIT 500`
    )
    .bind(day, like)
    .all();
  const [web, whole] = await Promise.all([
    env.DB.prepare('SELECT product_id, price FROM web_prices WHERE day = ?').bind(day).all(),
    env.DB.prepare('SELECT product_id, price FROM wholesale_prices WHERE day = ?').bind(day).all(),
  ]);
  const group = (rows) => {
    const m = new Map();
    for (const r of rows) (m.get(r.product_id) || m.set(r.product_id, []).get(r.product_id)).push(r.price);
    return m;
  };
  const w = group(web.results), h = group(whole.results);
  const out = prods.results.map((p) => {
    const ws = stats(w.get(p.id) || []), hs = stats(h.get(p.id) || []);
    return {
      ...p,
      web: ws, wholesale: hs,
      // undercutting: someone on the web is cheaper than us
      webUndercut: ws.low != null && ws.low < p.own,
      wholesaleUndercut: hs.low != null && hs.low < p.own,
    };
  });
  return json({ day, products: out });
}

async function productDetail(env, id, url) {
  const day = url.searchParams.get('day') || today();
  const p = await env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(id).first();
  if (!p) return json({ error: 'not found' }, 404);
  const [own, web, whole, comps] = await Promise.all([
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
    env.DB.prepare('SELECT id, name, kind, domain, recipe FROM competitors ORDER BY name').all(),
  ]);
  return json({ day, product: p, own: own.results, web: web.results, wholesale: whole.results, competitors: comps.results });
}

// ---------- web price checker ----------
// A recipe is learned per domain and saved on competitors.recipe:
// { searchUrl: "https://x.com/search?q={q}", linkPattern: "/product", priceSelector?: "regex", method: "jsonld|meta|regex" }
// It also carries robots: {fetchedAt, disallow, crawlDelay} and blockedUntil (ISO) after a back-off.

const SEARCH_GUESSES = ['/search?q={q}', '/search?query={q}', '/?s={q}&post_type=product', '/catalogsearch/result/?q={q}', '/search?type=product&q={q}'];
const BLOCK_STATUS = [429, 403, 503];
const DEFAULT_BLOCK_MS = 6 * 3600 * 1000;
const ROBOTS_TTL_MS = 24 * 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// honest identification: who we are and how to reach the operator
const uaHeaders = (env) => ({
  'user-agent': `ITAnalysisPriceBot/1.0 (price comparison; contact: ${env.CONTACT || 'set CONTACT var'})`,
  accept: 'text/html,application/xhtml+xml',
});

// thrown when a site signals it does not want us right now
class Blocked extends Error {
  constructor(status, ms) {
    super(`blocked: HTTP ${status}`);
    this.blocked = true;
    this.ms = ms;
  }
}

const retryMs = (ra) => {
  if (ra == null) return DEFAULT_BLOCK_MS;
  const ms = /^\s*\d+\s*$/.test(ra) ? +ra * 1000 : Date.parse(ra) - Date.now();
  return Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_BLOCK_MS;
};

function checkBlock(r) {
  if (BLOCK_STATUS.includes(r.status) || r.headers.has('retry-after')) {
    throw new Blocked(r.status, retryMs(r.headers.get('retry-after')));
  }
}

async function get(env, url) {
  const r = await fetch(url, { headers: uaHeaders(env), redirect: 'follow', cf: { cacheTtl: 0 } });
  checkBlock(r);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return { html: await r.text(), url: r.url };
}

// the active back-off until (ISO) for a competitor, or null
const activeBlock = (c) => {
  const until = c.recipe ? JSON.parse(c.recipe).blockedUntil : null;
  return until && Date.parse(until) > Date.now() ? until : null;
};

async function saveBlock(env, competitorId, e) {
  const until = new Date(Date.now() + e.ms).toISOString();
  const row = await env.DB.prepare('SELECT recipe FROM competitors WHERE id = ?').bind(competitorId).first();
  const recipe = { ...(row?.recipe ? JSON.parse(row.recipe) : {}), blockedUntil: until };
  await env.DB.prepare('UPDATE competitors SET recipe = ? WHERE id = ?').bind(JSON.stringify(recipe), competitorId).run();
  return until;
}

// wraps a one-shot fetch step so a block is saved and reported instead of thrown
async function guard(env, competitorId, fn) {
  try {
    return await fn();
  } catch (e) {
    if (!e.blocked) throw e;
    return { blocked: true, until: await saveBlock(env, competitorId, e) };
  }
}

const baseOf = (c) => (c.domain.startsWith('http') ? c.domain : `https://${c.domain}`);

// robots.txt rules for our bot and for *; the cached copy is refreshed after 24h
function parseRobots(txt) {
  const disallow = [];
  let crawlDelay = 0, active = false, lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const i = line.indexOf(':');
    if (i < 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    const val = line.slice(i + 1).trim();
    if (key === 'user-agent') {
      const ua = val.toLowerCase();
      active = ua === '*' || ua === 'itanalysispricebot' || (lastWasAgent && active);
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!active) continue;
    if (key === 'disallow' && val) disallow.push(val);
    if (key === 'crawl-delay') crawlDelay = Math.max(crawlDelay, parseFloat(val) || 0);
  }
  return { disallow, crawlDelay };
}

async function loadRobots(env, comp, base) {
  const recipe = comp.recipe ? JSON.parse(comp.recipe) : {};
  if (recipe.robots && Date.now() - Date.parse(recipe.robots.fetchedAt) < ROBOTS_TTL_MS) return recipe.robots;
  let robots;
  try {
    const r = await fetch(`${base}/robots.txt`, { headers: uaHeaders(env), redirect: 'follow', cf: { cacheTtl: 0 } });
    checkBlock(r);
    if (r.status === 404 || r.status === 410) robots = { disallow: [], crawlDelay: 0 };
    // unreadable robots.txt: fail closed for the cache period
    else if (!r.ok) robots = { disallow: ['/'], crawlDelay: 0 };
    else robots = parseRobots(await r.text());
  } catch (e) {
    if (e.blocked) throw e;
    robots = { disallow: ['/'], crawlDelay: 0 };
  }
  robots = { fetchedAt: new Date().toISOString(), ...robots };
  recipe.robots = robots;
  comp.recipe = JSON.stringify(recipe); // keep the in-memory row in step with the saved one
  await env.DB.prepare('UPDATE competitors SET recipe = ? WHERE id = ?').bind(comp.recipe, comp.id).run();
  return robots;
}

// Google-style rule: prefix match, '*' wildcard, trailing '$' anchors the end
const ruleToRe = (rule) => {
  const end = rule.endsWith('$');
  const body = end ? rule.slice(0, -1) : rule;
  const src = body.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp('^' + src + (end ? '$' : ''));
};

function allowed(robots, url) {
  if (!robots) return true;
  const u = new URL(url);
  const path = u.pathname + u.search;
  return !robots.disallow.some((rule) => ruleToRe(rule).test(path));
}

// sequential pacing: at least crawlDelay (min 2s) plus 0-1.5s jitter before each request after the first
function throttle(robots) {
  const wait = Math.max((robots?.crawlDelay || 0) * 1000, 2000);
  let first = true;
  return async () => {
    if (!first) await sleep(wait + Math.random() * 1500);
    first = false;
  };
}

const markFetched = (env, id) =>
  env.DB.prepare('UPDATE site_pages SET fetched_at = ? WHERE id = ?').bind(new Date().toISOString(), id).run();

const saveWebPrice = (env, productId, competitorId, price, url) =>
  env.DB
    .prepare('INSERT OR REPLACE INTO web_prices (product_id, competitor_id, day, price, url) VALUES (?,?,?,?,?)')
    .bind(productId, competitorId, today(), price, url)
    .run();

function priceFromHtml(html, recipe) {
  if (recipe?.method === 'regex' && recipe.priceRegex) {
    const m = html.match(new RegExp(recipe.priceRegex));
    const n = m && num(m[1] ?? m[0]);
    if (n) return { price: n, method: 'regex' };
  }
  // JSON-LD offers
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const found = [];
      const walk = (o) => {
        if (!o || typeof o !== 'object') return;
        if (Array.isArray(o)) return o.forEach(walk);
        if (o.price != null || o.lowPrice != null) found.push(num(o.price ?? o.lowPrice));
        Object.values(o).forEach(walk);
      };
      walk(JSON.parse(m[1]));
      const n = found.find((x) => x);
      if (n) return { price: n, method: 'jsonld' };
    } catch {}
  }
  const meta = html.match(/(?:product:price:amount|og:price:amount)["'][^>]*content=["']([^"']+)/i) ||
    html.match(/content=["']([^"']+)["'][^>]*(?:product:price:amount|og:price:amount)/i);
  if (meta && num(meta[1])) return { price: num(meta[1]), method: 'meta' };
  return null;
}

function productLinks(html, base, pattern) {
  const links = new Set();
  for (const m of html.matchAll(/href=["']([^"'#]+)["']/gi)) {
    try {
      const u = new URL(m[1], base);
      if (u.host !== new URL(base).host) continue;
      if (pattern ? u.pathname.includes(pattern) : /product|\/p\/|\.html$|\/item/i.test(u.pathname)) links.add(u.href);
    } catch {}
  }
  return [...links].slice(0, 5);
}

// ---------- sitemap discovery ----------
const SITEMAP_CAP = 50000;
const MAX_CHILD_SITEMAPS = 15;
const PRODUCT_PATH = /product|\/p\/|\/item|\.html$/i;
const isChildSitemap = (u) => /\.xml(\.gz)?$/i.test(new URL(u).pathname);
const isProductSitemap = (u) => /product/i.test(new URL(u).pathname);
// identifiers are stored normalized: gtin digits only without leading zeros, mpn/sku lowercase
const normGtin = (v) => clean(v)?.replace(/\D/g, '').replace(/^0+/, '') || null;
const normText = (v) => clean(v)?.toLowerCase() || null;

async function fetchXml(env, url) {
  const r = await fetch(url, { headers: uaHeaders(env), redirect: 'follow', cf: { cacheTtl: 0 } });
  checkBlock(r);
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  let body = r.body;
  if (new URL(url).pathname.toLowerCase().endsWith('.gz')) body = body.pipeThrough(new DecompressionStream('gzip'));
  return new Response(body).text();
}

const sitemapLocs = (xml) => [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, '&'));

async function indexSitemap(env, competitorId) {
  const c = await env.DB.prepare('SELECT * FROM competitors WHERE id = ?').bind(competitorId).first();
  if (!c || !c.domain) return { error: 'competitor with domain not found' };
  const until = activeBlock(c);
  if (until) return { blocked: true, until };
  const base = baseOf(c);
  const host = new URL(base).host;

  let roots = [];
  try {
    const robots = await fetch(`${base}/robots.txt`, { headers: uaHeaders(env), redirect: 'follow', cf: { cacheTtl: 0 } });
    checkBlock(robots);
    if (robots.ok) roots = [...(await robots.text()).matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]);
  } catch (e) {
    if (e.blocked) throw e;
  }
  if (!roots.length) roots = [`${base}/sitemap.xml`];

  const sitemaps = [];
  const pages = new Set();
  const takePages = (urls, product) => {
    for (const u of urls) {
      if (pages.size >= SITEMAP_CAP) return;
      try {
        const x = new URL(u);
        if (x.host !== host || isChildSitemap(u)) continue;
        if (product || PRODUCT_PATH.test(x.pathname)) pages.add(x.href);
      } catch {}
    }
  };

  // root sitemaps: either direct url lists or indexes of child sitemaps
  const children = [];
  for (const root of roots) {
    let xml;
    try { xml = await fetchXml(env, root); } catch (e) { if (e.blocked) throw e; continue; }
    sitemaps.push(root);
    const locs = sitemapLocs(xml);
    if (/<sitemapindex/i.test(xml) || locs.some(isChildSitemap)) children.push(...locs.filter(isChildSitemap));
    else takePages(locs, isProductSitemap(root));
  }

  // child sitemaps: product-named ones first, at most 15
  const childUrls = [...new Set(children)]
    .sort((a, b) => isProductSitemap(b) - isProductSitemap(a))
    .slice(0, MAX_CHILD_SITEMAPS);
  for (const child of childUrls) {
    if (pages.size >= SITEMAP_CAP) break;
    let xml;
    try { xml = await fetchXml(env, child); } catch (e) { if (e.blocked) throw e; continue; }
    sitemaps.push(child);
    takePages(sitemapLocs(xml), isProductSitemap(child));
  }

  const list = [...pages].slice(0, SITEMAP_CAP);
  const stmts = list.map((u) =>
    env.DB.prepare('INSERT OR IGNORE INTO site_pages (competitor_id, url) VALUES (?,?)').bind(competitorId, u)
  );
  for (let i = 0; i < stmts.length; i += 100) await env.DB.batch(stmts.slice(i, i + 100));

  const recipe = {
    ...(c.recipe ? JSON.parse(c.recipe) : {}),
    sitemaps,
    indexedAt: new Date().toISOString(),
    pageCount: list.length,
  };
  await env.DB.prepare('UPDATE competitors SET recipe = ? WHERE id = ?').bind(JSON.stringify(recipe), competitorId).run();
  return { pages: list.length, sitemaps };
}

// product identifiers from JSON-LD Product objects, with microdata and price fallbacks
function productFromHtml(html) {
  const out = { gtin: null, mpn: null, sku: null, name: null, price: null };
  const setIf = (k, v) => { if (!out[k] && clean(v)) out[k] = clean(v); };
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o)) return o.forEach(walk);
    if (/Product/i.test([].concat(o['@type'] || []).join(' '))) {
      for (const k of ['gtin', 'gtin14', 'gtin13', 'gtin12', 'gtin8', 'ean']) setIf('gtin', o[k]);
      setIf('mpn', o.mpn);
      setIf('sku', o.sku);
      setIf('name', o.name);
    }
    if (out.price == null && (o.price != null || o.lowPrice != null)) out.price = num(o.price ?? o.lowPrice) || null;
    Object.values(o).forEach(walk);
  };
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { walk(JSON.parse(m[1])); } catch {}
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
  if (out.price == null) out.price = priceFromHtml(html)?.price ?? null;
  return out;
}

// find a stored product page for this product: identifier match first, then url contains an identifier
async function findSitePage(env, competitorId, p) {
  const gtin = normGtin(p.ean), mpn = normText(p.mpn), sku = normText(p.sku);
  const hit = await env.DB
    .prepare(
      `SELECT id, url, last_price, fetched_at FROM site_pages WHERE competitor_id = ?1 AND (
         (?2 IS NOT NULL AND gtin = ?2) OR (?3 IS NOT NULL AND mpn = ?3) OR (?4 IS NOT NULL AND sku = ?4))
       LIMIT 1`
    )
    .bind(competitorId, gtin, mpn, sku)
    .first();
  if (hit) return hit;
  for (const term of [p.mpn, p.sku, p.ean].map(clean).filter((t) => t && t.length >= 4)) {
    const like = term.replace(/[\\%_]/g, '\\$&');
    const row = await env.DB
      .prepare("SELECT id, url, last_price, fetched_at FROM site_pages WHERE competitor_id = ? AND url LIKE ? ESCAPE '\\' LIMIT 1")
      .bind(competitorId, `%${like}%`)
      .first();
    if (row) return row;
  }
  return null;
}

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
  'SELECT id, url FROM site_pages WHERE competitor_id = ? AND fetched_at IS NULL AND id > ? ORDER BY id LIMIT 1000';

// our products' identifiers, lowercased, min length 4
async function ourTerms(env) {
  const terms = new Set();
  for (const p of (await env.DB.prepare('SELECT ean, mpn, sku FROM products').all()).results) {
    for (const v of [p.ean, p.mpn, p.sku]) {
      const t = clean(v)?.toLowerCase();
      if (t && t.length >= 4) terms.add(t);
    }
  }
  return [...terms];
}

async function crawlPages(env, competitorId, limit = 15, all = false) {
  const c = await env.DB.prepare('SELECT * FROM competitors WHERE id = ?').bind(competitorId).first();
  if (!c) return { error: 'competitor not found' };
  if (!c.domain) return { error: 'competitor with domain not found' };
  const until = activeBlock(c);
  if (until) return { blocked: true, until };
  const lim = Math.min(Math.max(+limit || 15, 1), 15);

  // urls containing one of our identifiers go first; others only when all is set
  const terms = await ourTerms(env);
  const prio = [], rest = [];
  let prioTotal = 0;
  await eachPage(env, PENDING_SQL, competitorId, (r) => {
    const low = r.url.toLowerCase();
    if (terms.some((t) => low.includes(t))) { prioTotal++; if (prio.length < lim) prio.push(r); }
    else if (all && rest.length < lim) rest.push(r);
  });
  const rows = [...prio, ...rest].slice(0, lim);
  const prioIds = new Set(prio.map((r) => r.id));

  let crawled = 0, skipped = 0, prioDone = 0, blocked = null;
  try {
    const robots = await loadRobots(env, c, baseOf(c));
    const pace = throttle(robots);
    for (const row of rows) {
      if (!allowed(robots, row.url)) {
        skipped++;
        await markFetched(env, row.id);
      } else {
        await pace();
        let f = { gtin: null, mpn: null, sku: null, name: null, price: null };
        try {
          f = productFromHtml((await get(env, row.url)).html);
        } catch (e) {
          if (e.blocked) throw e;
        }
        // fetched_at is set even on failure so the page is not retried forever
        await env.DB
          .prepare('UPDATE site_pages SET gtin = ?, mpn = ?, sku = ?, name = ?, last_price = ?, fetched_at = ? WHERE id = ?')
          .bind(normGtin(f.gtin), normText(f.mpn), normText(f.sku), clean(f.name), f.price, new Date().toISOString(), row.id)
          .run();
        crawled++;
      }
      if (prioIds.has(row.id)) prioDone++;
    }
  } catch (e) {
    if (!e.blocked) throw e;
    blocked = await saveBlock(env, competitorId, e);
  }

  const { n } = await env.DB
    .prepare('SELECT COUNT(*) AS n FROM site_pages WHERE competitor_id = ? AND fetched_at IS NULL')
    .bind(competitorId)
    .first();
  const out = { crawled, skipped, remaining: n, prioritised: prioTotal - prioDone };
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
  for (const p of (await env.DB.prepare('SELECT id, ean, mpn, sku FROM products').all()).results) {
    const g = normGtin(p.ean);
    if (g) byGtin.set(g, p.id);
    for (const t of [normText(p.mpn), normText(p.sku)]) if (t && !byText.has(t)) byText.set(t, p.id);
  }

  const due = [];
  let matchTotal = 0;
  await eachPage(
    env,
    `SELECT id, url, gtin, mpn, sku FROM site_pages WHERE competitor_id = ? AND id > ? AND
       (fetched_at IS NULL OR date(fetched_at) < date('now')) AND
       (gtin IS NOT NULL OR mpn IS NOT NULL OR sku IS NOT NULL) ORDER BY id LIMIT 1000`,
    competitorId,
    (r) => {
      const pid = (r.gtin && byGtin.get(r.gtin)) || (r.mpn && byText.get(r.mpn)) || (r.sku && byText.get(r.sku)) || null;
      if (!pid) return;
      matchTotal++;
      if (due.length < lim) due.push({ ...r, pid });
    }
  );

  let refreshed = 0, skipped = 0, done = 0, blocked = null;
  try {
    const robots = await loadRobots(env, c, baseOf(c));
    const recipe = c.recipe ? JSON.parse(c.recipe) : null;
    const pace = throttle(robots);
    for (const row of due) {
      done++;
      if (!allowed(robots, row.url)) {
        skipped++;
        await markFetched(env, row.id);
        continue;
      }
      await pace();
      try {
        const html = (await get(env, row.url)).html;
        const price = priceFromHtml(html, recipe)?.price ?? productFromHtml(html).price;
        await env.DB
          .prepare('UPDATE site_pages SET last_price = ?, fetched_at = ? WHERE id = ?')
          .bind(price ?? null, new Date().toISOString(), row.id)
          .run();
        if (price != null) await saveWebPrice(env, row.pid, c.id, price, row.url);
        refreshed++;
      } catch (e) {
        if (e.blocked) throw e;
        await markFetched(env, row.id); // failed today: not retried until tomorrow
      }
    }
  } catch (e) {
    if (!e.blocked) throw e;
    blocked = await saveBlock(env, competitorId, e);
  }
  const out = { refreshed, skipped, remaining: matchTotal - done };
  return blocked ? { blocked: true, until: blocked, ...out } : out;
}

async function unblock(env, id) {
  const c = await env.DB.prepare('SELECT recipe FROM competitors WHERE id = ?').bind(id).first();
  if (!c) return json({ error: 'not found' }, 404);
  const recipe = c.recipe ? JSON.parse(c.recipe) : {};
  delete recipe.blockedUntil;
  await env.DB.prepare('UPDATE competitors SET recipe = ? WHERE id = ?').bind(JSON.stringify(recipe), id).run();
  return json({ ok: true });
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

async function checkPrice(env, productId, competitorId) {
  const [p, c] = await Promise.all([
    env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(productId).first(),
    env.DB.prepare("SELECT * FROM competitors WHERE id = ? AND kind = 'web'").bind(competitorId).first(),
  ]);
  if (!p || !c || !c.domain) return { error: 'product or web competitor (with domain) not found' };
  const until = activeBlock(c);
  if (until) return { blocked: true, until };
  const base = baseOf(c);
  const terms = [p.ean, p.mpn, p.sku].filter(Boolean);
  const seen = new Set(); // no url is fetched twice in one check
  const tried = [];

  try {
    const robots = await loadRobots(env, c, base);
    const recipe = c.recipe ? JSON.parse(c.recipe) : null;
    const pace = throttle(robots);
    const polite = async (url) => {
      if (seen.has(url)) throw new Error('already fetched in this check');
      if (!allowed(robots, url)) throw new Error('disallowed by robots.txt');
      seen.add(url);
      await pace();
      return get(env, url);
    };

    // 1. product pages discovered from the sitemap, if any are stored for this competitor
    let hint = null;
    const counts = await env.DB
      .prepare('SELECT COUNT(*) AS total, COUNT(fetched_at) AS crawled FROM site_pages WHERE competitor_id = ?')
      .bind(c.id)
      .first();
    if (counts.total) {
      const sp = await findSitePage(env, c.id, p);
      if (sp && sp.fetched_at?.slice(0, 10) === today()) {
        // already fetched today: reuse the stored price, never fetch again
        if (sp.last_price != null) {
          await saveWebPrice(env, p.id, c.id, sp.last_price, sp.url);
          return { price: sp.last_price, url: sp.url, method: 'sitemap-cached' };
        }
        tried.push(`${sp.url}: fetched today, no price`);
      } else if (sp && !allowed(robots, sp.url)) {
        await markFetched(env, sp.id);
        tried.push(`${sp.url}: disallowed by robots.txt`);
      } else if (sp) {
        try {
          const page = await polite(sp.url);
          const hit = priceFromHtml(page.html, recipe);
          await env.DB
            .prepare('UPDATE site_pages SET last_price = ?, fetched_at = ? WHERE id = ?')
            .bind(hit?.price ?? null, new Date().toISOString(), sp.id)
            .run();
          if (hit) {
            await saveWebPrice(env, p.id, c.id, hit.price, sp.url);
            return { price: hit.price, url: sp.url, method: 'sitemap' };
          }
        } catch (e) {
          if (e.blocked) throw e;
        }
      } else if (counts.total > counts.crawled) {
        hint = `not found in ${counts.crawled} crawled pages; ${counts.total - counts.crawled} pages not crawled yet, run Crawl`;
      }
    }

    // 2. guess search urls
    const searches = recipe?.searchUrl ? [recipe.searchUrl] : SEARCH_GUESSES.map((s) => base + s);
    for (const term of terms) {
      for (const tpl of searches) {
        const searchUrl = tpl.replace('{q}', encodeURIComponent(term));
        try {
          const s = await polite(searchUrl);
          // search page may itself be a product page
          let hit = priceFromHtml(s.html, recipe);
          let pageUrl = s.url;
          if (!hit || !s.html.includes(term)) {
            hit = null;
            for (const link of productLinks(s.html, s.url, recipe?.linkPattern)) {
              let page;
              try {
                page = await polite(link);
              } catch (e) {
                if (e.blocked) throw e;
                continue;
              }
              if (!page.html.includes(term)) continue; // must mention our identifier
              hit = priceFromHtml(page.html, recipe);
              if (hit) { pageUrl = link; break; }
            }
          }
          if (hit) {
            const learned = { ...(recipe || {}), searchUrl: tpl, method: recipe?.method || hit.method };
            await env.DB.prepare('UPDATE competitors SET recipe = ? WHERE id = ?').bind(JSON.stringify(learned), c.id).run();
            await saveWebPrice(env, p.id, c.id, hit.price, pageUrl);
            return { price: hit.price, url: pageUrl, method: hit.method, learned: !recipe?.searchUrl };
          }
          tried.push(`${searchUrl}: no price`);
        } catch (e) {
          if (e.blocked) throw e;
          tried.push(String(e.message || e));
        }
      }
    }
    return {
      error: 'price not found. Set a recipe for this domain.' + (hint ? ` Hint: ${hint}.` : ''),
      tried: tried.slice(0, 6),
    };
  } catch (e) {
    if (!e.blocked) throw e;
    return { blocked: true, until: await saveBlock(env, competitorId, e) };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    if (!path.startsWith('/api/')) return env.ASSETS.fetch(request);
    try {
      if (path === '/api/dashboard') return await dashboard(env, url);
      if (path === '/api/upload' && method === 'POST') return await upload(env, await request.json());
      let m;
      if ((m = path.match(/^\/api\/products\/(\d+)$/))) return await productDetail(env, +m[1], url);
      if (path === '/api/competitors' && method === 'GET') {
        return json((await env.DB.prepare('SELECT * FROM competitors ORDER BY kind, name').all()).results);
      }
      if (path === '/api/competitors' && method === 'POST') {
        const b = await request.json();
        if (!b.name || !['wholesale', 'web'].includes(b.kind)) return json({ error: 'name and kind required' }, 400);
        const r = await env.DB
          .prepare('INSERT INTO competitors (name, kind, domain, recipe) VALUES (?,?,?,?)')
          .bind(b.name, b.kind, b.domain || null, b.recipe ? JSON.stringify(b.recipe) : null).run();
        return json({ id: r.meta.last_row_id });
      }
      if ((m = path.match(/^\/api\/competitors\/(\d+)$/)) && method === 'PUT') {
        const b = await request.json();
        await env.DB
          .prepare('UPDATE competitors SET domain = COALESCE(?, domain), recipe = COALESCE(?, recipe) WHERE id = ?')
          .bind(b.domain ?? null, b.recipe ? JSON.stringify(b.recipe) : null, +m[1]).run();
        return json({ ok: true });
      }
      if ((m = path.match(/^\/api\/competitors\/(\d+)$/)) && method === 'DELETE') {
        const id = +m[1];
        await env.DB.batch([
          env.DB.prepare('DELETE FROM web_prices WHERE competitor_id = ?').bind(id),
          env.DB.prepare('DELETE FROM wholesale_prices WHERE competitor_id = ?').bind(id),
          env.DB.prepare('DELETE FROM competitors WHERE id = ?').bind(id),
        ]);
        return json({ ok: true });
      }
      if (path === '/api/check' && method === 'POST') {
        const { product_id, competitor_id } = await request.json();
        if (competitor_id) return json(await checkPrice(env, product_id, competitor_id));
        const webs = (await env.DB.prepare("SELECT id, name FROM competitors WHERE kind = 'web' AND domain IS NOT NULL").all()).results;
        const results = await Promise.all(webs.map(async (c) => ({ competitor_id: c.id, name: c.name, ...(await checkPrice(env, product_id, c.id)) })));
        return json({ results });
      }
      if ((m = path.match(/^\/api\/sites\/(\d+)\/index$/)) && method === 'POST') {
        return json(await guard(env, +m[1], () => indexSitemap(env, +m[1])));
      }
      if ((m = path.match(/^\/api\/sites\/(\d+)\/crawl$/)) && method === 'POST') {
        const b = await request.json().catch(() => ({}));
        return json(await crawlPages(env, +m[1], b.limit, b.all === true));
      }
      if ((m = path.match(/^\/api\/sites\/(\d+)\/refresh$/)) && method === 'POST') {
        const b = await request.json().catch(() => ({}));
        return json(await refreshPrices(env, +m[1], b.limit));
      }
      if ((m = path.match(/^\/api\/sites\/(\d+)\/unblock$/)) && method === 'POST') return await unblock(env, +m[1]);
      if ((m = path.match(/^\/api\/sites\/(\d+)$/)) && method === 'GET') return await siteStatus(env, +m[1]);
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  },
};
