import test from 'node:test';
import assert from 'node:assert/strict';
import { makeApp } from './helpers.mjs';

const page = (sku, price) => `<html><head><title>${sku}</title><script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name: `Thing ${sku}`, sku, mpn: sku, offers: { '@type': 'Offer', price } })}</script></head><body><h1>Thing ${sku}</h1></body></html>`;
const app = async (t, site) => { const a = await makeApp(site); t.after(a.stop); return a; };
const addSite = (a, id, domain, recipe) => a.DB.raw.prepare("INSERT INTO competitors (id, name, kind, domain, recipe) VALUES (?,?,'web',?,?)").run(id, domain, domain, recipe ? JSON.stringify(recipe) : null);
const addProduct = (a, id, mpn) => a.DB.raw.prepare('INSERT INTO products (id, mpn, brand, name) VALUES (?,?,?,?)').run(id, mpn, 'Acme', `Acme ${mpn}`);
const addPage = (a, site, url) => a.DB.raw.prepare('INSERT INTO site_pages (competitor_id, url) VALUES (?,?)').run(site, url);
const recipeOf = (a, id) => JSON.parse(a.DB.raw.prepare('SELECT recipe FROM competitors WHERE id = ?').get(id).recipe);
const check = (a, product_id, bulk = true) => a.call('/api/check', 'POST', { product_id, competitor_id: 1, bulk });

test('Crawl-delay is honoured when the site redirects between www and non-www', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { body: 'User-agent: *\nCrawl-delay: 30' } : { body: page('ABC-1001', 10) });
  addSite(a, 1, 'shop.test');
  for (const n of [1, 2, 3]) { addProduct(a, n, `ABC-100${n}`); addPage(a, 1, `https://www.shop.test/product/abc-100${n}`); }
  for (const n of [1, 2, 3]) await check(a, n);
  const pages = a.log.filter((x) => x.url.includes('/product/'));
  assert.equal(pages.length, 3);
  for (let i = 1; i < 3; i++) assert.ok(pages[i].at - pages[i - 1].at >= 30000, `gap ${pages[i].at - pages[i - 1].at}`);
});

test('parallel checks reach one site one at a time; a far-away slot is refused and nothing is sent', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { body: page('ABC-1001', 10) });
  addSite(a, 1, 'shop.test');
  addProduct(a, 1, 'ABC-1001'); addPage(a, 1, 'https://shop.test/product/abc-1001');
  a.DB.raw.prepare('INSERT INTO site_throttle (host, next_at) VALUES (?, ?)').run('shop.test', a.clock.now + 200000);
  const r = await check(a, 1);
  assert.equal(r.skipped, true);
  assert.equal(a.log.length, 0);
});

test('a blocked site is paused, for longer each time, and later requests are slower', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { status: 403 });
  addSite(a, 1, 'shop.test');
  addProduct(a, 1, 'ABC-1001'); addPage(a, 1, 'https://shop.test/product/abc-1001');
  const hours = async () => { const t0 = a.clock.now; const r = await check(a, 1); assert.equal(r.blocked, true); return Math.round((Date.parse(r.until) - t0) / 3600000); };
  assert.equal(await hours(), 6);
  const sent = a.log.length;
  assert.equal((await check(a, 1)).blocked, true);
  assert.equal(a.log.length, sent, 'nothing sent while paused');
  a.clock.now += 7 * 3600000;
  assert.equal(await hours(), 12);
  assert.equal(a.DB.raw.prepare("SELECT slow FROM site_throttle WHERE host = 'shop.test'").get().slow > 3000, true);
});

test('Retry-After is obeyed', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { status: 429, headers: { 'retry-after': '7200' } });
  addSite(a, 1, 'shop.test');
  addProduct(a, 1, 'ABC-1001'); addPage(a, 1, 'https://shop.test/product/abc-1001');
  const r = await check(a, 1);
  assert.equal(Math.round((Date.parse(r.until) - a.clock.now) / 60000), 120);
});

test('robots.txt: our own group wins over *, and the longest rule decides', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt')
    ? { body: 'User-agent: *\nDisallow: /\n\nUser-agent: ITAnalysisPriceBot\nDisallow: /product\nAllow: /product/abc' } : { body: page(u.includes('abc') ? 'ABC-1001' : 'XYZ-2002', 10) });
  addSite(a, 1, 'shop.test', { indexedAt: 'x' });
  addProduct(a, 1, 'ABC-1001'); addPage(a, 1, 'https://shop.test/product/abc-1001');
  addProduct(a, 2, 'XYZ-2002'); addPage(a, 1, 'https://shop.test/product/xyz-2002');
  assert.equal((await check(a, 1)).price, 10);
  await check(a, 2);
  assert.ok(!a.log.some((x) => x.url.includes('xyz-2002') && x.url.includes('/product/')));
});

test('a site whose search never finds anything stops being searched by bulk pulls, not by a single check', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { body: '<html><body>No results</body></html>' });
  addSite(a, 1, 'shop.test', { indexedAt: 'x', searchUrl: 'https://shop.test/search?q={q}' });
  addPage(a, 1, 'https://shop.test/product/other-thing');
  for (let n = 1; n <= 8; n++) addProduct(a, n, `ABC-100${n}`);
  for (let n = 1; n <= 7; n++) await check(a, n);
  assert.equal(a.log.filter((x) => x.url.includes('/search')).length, 5);
  await check(a, 8, false);
  assert.equal(a.log.filter((x) => x.url.includes('/search')).length, 6);
  // editing the recipe gives the search another chance
  await a.call('/api/competitors/1', 'PUT', { recipe: { searchUrl: 'https://shop.test/find?q={q}' } });
  await check(a, 7);
  assert.equal(a.log.filter((x) => x.url.includes('/find')).length, 1);
});

test('guessed search addresses that answer 404 are dropped, and one product cannot cost more than 6 search requests', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { status: 404 });
  addSite(a, 1, 'shop.test', { indexedAt: 'x' });
  for (let n = 1; n <= 5; n++) { addProduct(a, n, `ABC-100${n}`); a.DB.raw.prepare('UPDATE products SET sku = ?, ean = ? WHERE id = ?').run(`SKU-90${n}`, `931000000000${n}`, n); }
  await check(a, 1);
  assert.equal(a.log.length, 1 + 5); // robots + each guess once, not once per code
  for (let n = 2; n <= 5; n++) await check(a, n);
  assert.equal(a.log.length, 1 + 15); // after three 404s each guess is gone
  assert.equal(Object.keys(recipeOf(a, 1).deadSearch).length, 5);
});

test('a code written differently in the page address is still matched from the stored sitemap', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { body: page('AB/12.34', 55) });
  addSite(a, 1, 'shop.test', { indexedAt: 'x' });
  addProduct(a, 1, 'AB/12.34'); addPage(a, 1, 'https://shop.test/product/acme-ab-12-34');
  const r = await check(a, 1);
  assert.equal(r.price, 55);
  assert.equal(a.log.length, 2);
  // asked again: the saved price is used
  assert.equal((await check(a, 1)).method, 'already-today');
  assert.equal(a.log.length, 2);
});

test('sitemap index reads robots.txt once and stores the pages', async (t) => {
  const urls = Array.from({ length: 30 }, (_, i) => `<url><loc>https://shop.test/product/thing-${i}</loc></url>`).join('');
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { body: 'Sitemap: https://shop.test/products.xml\nUser-agent: *\nDisallow: /cart' }
    : u.endsWith('/products.xml') ? { body: `<urlset>${urls}</urlset>` } : null);
  addSite(a, 1, 'shop.test');
  const r = await a.call('/api/sites/1/index', 'POST', {});
  assert.equal(r.pages, 30);
  assert.equal(r.done, true);
  addProduct(a, 1, 'NOPE-9999');
  await check(a, 1);
  assert.equal(a.log.filter((x) => x.url.endsWith('/robots.txt')).length, 1);
  const an = await a.call('/api/sites/1/analyze', 'POST', {});
  assert.ok(an.structure.sitemap);
  const re = await a.call('/api/sites/1/remap', 'POST', {});
  assert.equal(re.worked.sitemap, true);
});

test('crawl and refresh', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { body: page('ABC-1001', 20) });
  addSite(a, 1, 'shop.test');
  addProduct(a, 1, 'ABC-1001'); addPage(a, 1, 'https://shop.test/product/abc-1001');
  assert.equal((await a.call('/api/sites/1/crawl', 'POST', {})).crawled, 1);
  a.DB.raw.exec("UPDATE site_pages SET fetched_at = '2020-01-01T00:00:00Z'");
  assert.equal((await a.call('/api/sites/1/refresh', 'POST', {})).refreshed, 1);
  assert.equal(a.DB.raw.prepare('SELECT price FROM web_prices').get().price, 20);
});

test('manufacturer lookup uses the stored sitemap page before the site search', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { body: page('ABC-1001', 0) });
  a.DB.raw.exec("INSERT INTO manufacturers (id, brand, domain) VALUES (1, 'Acme', 'acme.test')");
  a.DB.raw.exec("INSERT INTO manufacturer_site_pages (manufacturer_id, url) VALUES (1, 'https://acme.test/product/abc-1001')");
  addProduct(a, 1, 'ABC-1001');
  const r = await a.call('/api/products/1/manufacturer', 'POST', { bulk: true });
  assert.equal(r.via, 'sitemap');
  assert.equal(a.log.length, 2);
});

test('upload: creates, matches and fills blanks; wholesale only attaches', async (t) => {
  const a = await app(t, () => null);
  addProduct(a, 1, 'ABC-1001');
  const rows = [{ mpn: 'ABC-1001', sku: 'S1', price: '10' }, { sku: 'S2', name: 'New', price: '$1,200.50' }, { sku: 'S2', price: '5' }, { sku: 'S3' }];
  const before = a.DB.trips();
  const r = await a.call('/api/upload', 'POST', { kind: 'own', day: '2026-01-01', rows });
  assert.deepEqual([r.ok, r.skipped, r.unmatched], [3, 1, 0]);
  assert.ok(a.DB.trips() - before <= 4);
  assert.deepEqual(a.DB.raw.prepare('SELECT product_id, price FROM own_prices ORDER BY 1').all().map((x) => [x.product_id, x.price]), [[1, 10], [2, 5]]);
  assert.equal(a.DB.raw.prepare('SELECT sku FROM products WHERE id = 1').get().sku, 'S1');
  addSite(a, 1, 'w.test');
  const w = await a.call('/api/upload', 'POST', { kind: 'wholesale', competitor_id: 1, day: '2026-01-01', rows: [{ sku: 'S1', price: 9 }, { sku: 'ZZ', price: 1 }] });
  assert.deepEqual([w.ok, w.unmatched], [1, 1]);
  const d = await a.call('/api/dashboard?day=2026-01-01');
  assert.equal(d.products.length, 2);
  assert.equal(d.products.find((p) => p.id === 1).wholesaleUndercut, true);
  const pd = await a.call('/api/products/1?day=2026-01-01');
  assert.equal(pd.own[0].price, 10);
  assert.equal(pd.wholesale.length, 1);
});
