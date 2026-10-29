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

const UA = { 'user-agent': 'Mozilla/5.0 (compatible; PriceCheck/1.0)', accept: 'text/html,application/xhtml+xml' };
const SEARCH_GUESSES = ['/search?q={q}', '/search?query={q}', '/?s={q}&post_type=product', '/catalogsearch/result/?q={q}', '/search?type=product&q={q}'];

async function get(url) {
  const r = await fetch(url, { headers: UA, redirect: 'follow', cf: { cacheTtl: 0 } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return { html: await r.text(), url: r.url };
}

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

async function fetchXml(url) {
  const r = await fetch(url, { headers: UA, redirect: 'follow', cf: { cacheTtl: 0 } });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  let body = r.body;
  if (new URL(url).pathname.toLowerCase().endsWith('.gz')) body = body.pipeThrough(new DecompressionStream('gzip'));
  return new Response(body).text();
}

const sitemapLocs = (xml) => [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1].replace(/&amp;/g, '&'));

async function indexSitemap(env, competitorId) {
  const c = await env.DB.prepare('SELECT * FROM competitors WHERE id = ?').bind(competitorId).first();
  if (!c || !c.domain) return { error: 'competitor with domain not found' };
  const base = c.domain.startsWith('http') ? c.domain : `https://${c.domain}`;
  const host = new URL(base).host;

  let roots = [];
  try {
    const robots = await get(`${base}/robots.txt`);
    roots = [...robots.html.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]);
  } catch {}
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
    try { xml = await fetchXml(root); } catch { continue; }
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
    try { xml = await fetchXml(child); } catch { continue; }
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
      `SELECT id, url FROM site_pages WHERE competitor_id = ?1 AND (
         (?2 IS NOT NULL AND gtin = ?2) OR (?3 IS NOT NULL AND mpn = ?3) OR (?4 IS NOT NULL AND sku = ?4))
       LIMIT 1`
    )
    .bind(competitorId, gtin, mpn, sku)
    .first();
  if (hit) return hit;
  for (const term of [p.mpn, p.sku, p.ean].map(clean).filter((t) => t && t.length >= 4)) {
    const like = term.replace(/[\\%_]/g, '\\$&');
    const row = await env.DB
      .prepare("SELECT id, url FROM site_pages WHERE competitor_id = ? AND url LIKE ? ESCAPE '\\' LIMIT 1")
      .bind(competitorId, `%${like}%`)
      .first();
    if (row) return row;
  }
  return null;
}

async function crawlPages(env, competitorId, limit = 40) {
  const c = await env.DB.prepare('SELECT id FROM competitors WHERE id = ?').bind(competitorId).first();
  if (!c) return { error: 'competitor not found' };
  const lim = Math.min(Math.max(+limit || 40, 1), 40);
  const rows = (
    await env.DB
      .prepare('SELECT id, url FROM site_pages WHERE competitor_id = ? AND fetched_at IS NULL LIMIT ?')
      .bind(competitorId, lim)
      .all()
  ).results;
  let crawled = 0;
  const crawl = async (row) => {
    let f = { gtin: null, mpn: null, sku: null, name: null, price: null };
    try {
      f = productFromHtml((await get(row.url)).html);
    } catch {}
    // fetched_at is set even on failure so the page is not retried forever
    await env.DB
      .prepare('UPDATE site_pages SET gtin = ?, mpn = ?, sku = ?, name = ?, last_price = ?, fetched_at = ? WHERE id = ?')
      .bind(normGtin(f.gtin), normText(f.mpn), normText(f.sku), clean(f.name), f.price, new Date().toISOString(), row.id)
      .run();
    crawled++;
  };
  for (let i = 0; i < rows.length; i += 5) await Promise.all(rows.slice(i, i + 5).map(crawl));
  const { n } = await env.DB
    .prepare('SELECT COUNT(*) AS n FROM site_pages WHERE competitor_id = ? AND fetched_at IS NULL')
    .bind(competitorId)
    .first();
  return { crawled, remaining: n };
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
  return json({
    total: s.total,
    crawled: s.crawled,
    withIdentifiers: s.withIdentifiers || 0,
    recipe: c.recipe ? JSON.parse(c.recipe) : null,
  });
}

async function checkPrice(env, productId, competitorId) {
  const [p, c] = await Promise.all([
    env.DB.prepare('SELECT * FROM products WHERE id = ?').bind(productId).first(),
    env.DB.prepare("SELECT * FROM competitors WHERE id = ? AND kind = 'web'").bind(competitorId).first(),
  ]);
  if (!p || !c || !c.domain) return { error: 'product or web competitor (with domain) not found' };
  const base = c.domain.startsWith('http') ? c.domain : `https://${c.domain}`;
  const recipe = c.recipe ? JSON.parse(c.recipe) : null;
  const terms = [p.ean, p.mpn, p.sku].filter(Boolean);

  // 1. product pages discovered from the sitemap, if any are stored for this competitor
  let hint = null;
  const counts = await env.DB
    .prepare('SELECT COUNT(*) AS total, COUNT(fetched_at) AS crawled FROM site_pages WHERE competitor_id = ?')
    .bind(c.id)
    .first();
  if (counts.total) {
    const sp = await findSitePage(env, c.id, p);
    if (sp) {
      try {
        const page = await get(sp.url);
        const hit = priceFromHtml(page.html, recipe);
        if (hit) {
          await env.DB.batch([
            env.DB.prepare('UPDATE site_pages SET last_price = ?, fetched_at = ? WHERE id = ?').bind(hit.price, new Date().toISOString(), sp.id),
            env.DB
              .prepare('INSERT OR REPLACE INTO web_prices (product_id, competitor_id, day, price, url) VALUES (?,?,?,?,?)')
              .bind(p.id, c.id, today(), hit.price, sp.url),
          ]);
          return { price: hit.price, url: sp.url, method: 'sitemap' };
        }
      } catch {}
    } else if (counts.total > counts.crawled) {
      hint = `not found in ${counts.crawled} crawled pages; ${counts.total - counts.crawled} pages not crawled yet, run Crawl`;
    }
  }

  // 2. guess search urls
  const searches = recipe?.searchUrl ? [recipe.searchUrl] : SEARCH_GUESSES.map((s) => base + s);
  const tried = [];
  for (const term of terms) {
    for (const tpl of searches) {
      const searchUrl = tpl.replace('{q}', encodeURIComponent(term));
      try {
        const s = await get(searchUrl);
        // search page may itself be a product page
        let hit = priceFromHtml(s.html, recipe);
        let pageUrl = s.url;
        if (!hit || !s.html.includes(term)) {
          hit = null;
          for (const link of productLinks(s.html, s.url, recipe?.linkPattern)) {
            const page = await get(link);
            if (!page.html.includes(term)) continue; // must mention our identifier
            hit = priceFromHtml(page.html, recipe);
            if (hit) { pageUrl = link; break; }
          }
        }
        if (hit) {
          const learned = { ...(recipe || {}), searchUrl: tpl, method: recipe?.method || hit.method };
          await env.DB.prepare('UPDATE competitors SET recipe = ? WHERE id = ?').bind(JSON.stringify(learned), c.id).run();
          await env.DB
            .prepare('INSERT OR REPLACE INTO web_prices (product_id, competitor_id, day, price, url) VALUES (?,?,?,?,?)')
            .bind(p.id, c.id, today(), hit.price, pageUrl).run();
          return { price: hit.price, url: pageUrl, method: hit.method, learned: !recipe };
        }
        tried.push(`${searchUrl}: no price`);
      } catch (e) {
        tried.push(String(e.message || e));
      }
    }
  }
  return {
    error: 'price not found. Set a recipe for this domain.' + (hint ? ` Hint: ${hint}.` : ''),
    tried: tried.slice(0, 6),
  };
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
      if ((m = path.match(/^\/api\/sites\/(\d+)\/index$/)) && method === 'POST') return json(await indexSitemap(env, +m[1]));
      if ((m = path.match(/^\/api\/sites\/(\d+)\/crawl$/)) && method === 'POST') {
        const b = await request.json().catch(() => ({}));
        return json(await crawlPages(env, +m[1], b.limit));
      }
      if ((m = path.match(/^\/api\/sites\/(\d+)$/)) && method === 'GET') return await siteStatus(env, +m[1]);
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  },
};
