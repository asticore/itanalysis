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


// ---------- matching: real wrong matches found in the live data ----------
const own = (a, id, day, price) => a.DB.raw.prepare('INSERT INTO own_prices (product_id, day, price) VALUES (?,?,?)').run(id, day, price);
const product = (a, id, p) => a.DB.raw.prepare('INSERT INTO products (id, brand, sku, mpn, ean, description) VALUES (?,?,?,?,?,?)').run(id, p.brand, p.sku || null, p.mpn || p.sku || null, p.ean || null, p.description || null);
const today = (a, back = 0) => new Date(a.clock.now - back * 86400000).toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
const links = (a) => a.DB.raw.prepare('SELECT product_id AS p, url FROM product_pages ORDER BY 1').all().map((x) => `${x.p} ${x.url.split('/').pop()}`);

test('accessories, neighbouring models, variants and used items are not linked; the product itself is', async (t) => {
  const a = await app(t, () => null);
  addSite(a, 1, 'shop.test');
  product(a, 1, { brand: 'Synology', sku: 'DS725+', description: 'Synology DiskStation DS725+ 2-Bay NAS' });
  product(a, 2, { brand: 'Synology', sku: 'RS1626XS+', description: 'Synology RackStation RS1626xs+ 4-Bay NAS' });
  product(a, 3, { brand: 'Ubiquiti', sku: 'U7-Pro', description: 'Ubiquiti UniFi U7 Pro WiFi 7 Access Point' });
  product(a, 4, { brand: 'Philips', sku: '27B1U7903', description: 'Philips 27 inch monitor' });
  product(a, 5, { brand: 'Logitech', sku: '920-008233', description: 'Logitech K400 keyboard' });
  for (const u of ['ac-adapter-for-synology-ds725', 'synology-rail-kit-for-rs1626xs', 'ubiquiti-u7-pro-xg', 'open-box-philips-27b1u7903', 'logitech-920-003057', 'logitech-920-008233-keyboard', 'synology-ds725-plus-2-bay-nas']) addPage(a, 1, `https://shop.test/product/${u}`);
  const r = await a.call('/api/sites/1/match', 'POST', {});
  assert.deepEqual(links(a), ['1 synology-ds725-plus-2-bay-nas', '5 logitech-920-008233-keyboard']);
  assert.equal(r.matched, 2);
  assert.equal(a.log.length, 0, 'no shop is contacted');
});

test('matching again drops old doubtful links that were never read, not manual ones', async (t) => {
  const a = await app(t, () => null);
  addSite(a, 1, 'shop.test');
  product(a, 1, { brand: 'Ubiquiti', sku: 'U7-Pro', description: 'UniFi U7 Pro' });
  product(a, 2, { brand: 'Ubiquiti', sku: 'U6-Pro', description: 'UniFi U6 Pro' });
  const link = a.DB.raw.prepare("INSERT INTO product_pages (product_id, competitor_id, url, found_via, manual) VALUES (?,1,?,'sitemap',?)");
  link.run(1, 'https://shop.test/product/ubiquiti-u7-pro-xg', 0);
  link.run(2, 'https://shop.test/product/ubiquiti-u6-pro-max', 1);
  addPage(a, 1, 'https://shop.test/product/ubiquiti-u7-pro');
  assert.equal((await a.call('/api/sites/1/match', 'POST', {})).dropped, 1);
  assert.deepEqual(links(a), ['1 ubiquiti-u7-pro', '2 ubiquiti-u6-pro-max']);
});

test('the price of a related product or another variant is never taken', async (t) => {
  const ld = (...x) => `<html><head><title>Acme ABC-1001</title>${x.map((o) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`).join('')}</head><body><h1>Acme ABC-1001</h1></body></html>`;
  const offer = (sku, price) => ({ '@type': 'Product', name: `Acme ${sku}`, sku, mpn: sku, offers: { '@type': 'Offer', price, priceCurrency: 'AUD' } });
  let html = ld({ ...offer('ABC-1001', 500), isRelatedTo: [offer('ABC-9', 20)] });
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { body: html });
  addSite(a, 1, 'shop.test', { indexedAt: 'x' }); addSite(a, 2, 'other.test', { indexedAt: 'x' });
  addProduct(a, 1, 'ABC-1001');
  addPage(a, 1, 'https://shop.test/product/abc-1001'); addPage(a, 2, 'https://other.test/product/abc-1001');
  assert.equal((await check(a, 1)).price, 500);
  html = ld({ '@type': 'ProductGroup', name: 'Acme', hasVariant: [offer('ABC-1000', 90), offer('ABC-1001', 510)] });
  assert.equal((await a.call('/api/check', 'POST', { product_id: 1, competitor_id: 2 })).price, 510);
});

test('refresh reads pages linked by matching, and only the page linked to the product', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { body: page('ABC-1001', 30) });
  addSite(a, 1, 'shop.test'); addProduct(a, 1, 'ABC-1001');
  addPage(a, 1, 'https://shop.test/product/acme-abc-1001');
  assert.equal((await a.call('/api/sites/1/match', 'POST', {})).matched, 1);
  a.DB.raw.prepare("INSERT INTO site_pages (competitor_id, url, mpn) VALUES (1, 'https://shop.test/product/old-1', 'ABC1001')").run();
  assert.equal((await a.call('/api/sites/1/refresh', 'POST', {})).refreshed, 1);
  assert.deepEqual(a.log.filter((x) => x.url.includes('/product/')).map((x) => x.url), ['https://shop.test/product/acme-abc-1001']);
});

// ---------- dashboard numbers and matches to check ----------
const seed = async (t) => {
  const a = await app(t, () => null);
  for (const [i, d] of [[1, 'one.test'], [2, 'two.test'], [3, 'three.test']]) addSite(a, i, d);
  product(a, 1, { brand: 'Synology', sku: 'DS725+', description: 'Synology DiskStation DS725+ 2-Bay NAS' });
  own(a, 1, today(a, 2), 900);
  const web = a.DB.raw.prepare('INSERT INTO web_prices (product_id, competitor_id, day, price, url) VALUES (1,?,?,?,?)');
  web.run(1, today(a, 1), 880, 'https://one.test/product/synology-ds725-plus');
  web.run(1, today(a, 5), 700, 'https://one.test/product/synology-ds725-plus');
  web.run(2, today(a, 0), 60, 'https://two.test/product/ac-adapter-for-synology-ds725');
  web.run(3, today(a, 30), 500, 'https://three.test/product/synology-ds725-plus');
  return a;
};

test('the dashboard shows the newest recent prices and leaves doubtful matches out', async (t) => {
  const a = await seed(t);
  const d = await a.call('/api/dashboard');
  assert.equal(d.priceDay, today(a, 2));
  const p = d.products[0];
  assert.equal(p.own, 900);
  assert.equal(p.web.low, 880, 'not the adapter, not the older price, not the month old price');
  assert.equal(p.webDay, today(a, 1));
  assert.equal(p.doubts, 1);
  const pd = await a.call('/api/products/1');
  assert.ok(pd.web.find((w) => w.competitor_id === 2).doubt);
  assert.equal(pd.web.find((w) => w.competitor_id === 1).doubt, null);
});

test('a wrong match is removed for good; a right one is kept', async (t) => {
  const a = await seed(t);
  const [item, ...rest] = (await a.call('/api/matches/review')).items;
  assert.equal(rest.length, 0);
  assert.equal(item.competitor_id, 2);
  addPage(a, 2, item.url);
  await a.call('/api/matches/review', 'POST', { ...item, right: true });
  assert.equal((await a.call('/api/dashboard')).products[0].web.low, 60);
  assert.equal((await a.call('/api/matches/review')).items.length, 0);
  await a.call('/api/matches/review', 'POST', { ...item, right: false });
  assert.equal((await a.call('/api/dashboard')).products[0].web.low, 880);
  assert.equal(a.DB.raw.prepare('SELECT COUNT(*) AS n FROM product_pages').get().n, 0);
  // even a page that names the product exactly is not linked again once it was called wrong
  const url = 'https://two.test/product/synology-ds725-plus';
  addPage(a, 2, url);
  await a.call('/api/matches/review', 'POST', { product_id: 1, competitor_id: 2, url, right: false });
  assert.equal((await a.call('/api/sites/2/match', 'POST', {})).matched, 0);
  assert.equal((await a.call('/api/matches/review', 'POST', { product_id: 1 })).status, 400);
});

test('our own feed goes by SKU first: products sharing a barcode keep their own prices', async (t) => {
  const a = await app(t, () => null);
  product(a, 1, { brand: 'NEC', sku: 'PF238W9EM', ean: '9310000000017' });
  product(a, 2, { brand: 'NEC', sku: 'PF238W9EM/+Q', ean: '9310000000017' });
  await a.call('/api/upload', 'POST', { kind: 'own', day: '2026-01-01', rows: [{ sku: 'PF238W9EM/+Q', ean: '9310000000017', price: 200 }, { sku: 'pf238w9em', ean: '9310000000017', price: 100 }] });
  assert.deepEqual(a.DB.raw.prepare('SELECT product_id, price FROM own_prices ORDER BY 1').all().map((x) => [x.product_id, x.price]), [[1, 100], [2, 200]]);
});

// ---------- blocks ----------
test('a pause covers every entry of the same site, and clearing it keeps the site slow', async (t) => {
  let status = 403;
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : status === 200 ? { body: page('ABC-1001', 10) } : { status });
  addSite(a, 1, 'shop.test'); addSite(a, 2, 'www.shop.test');
  addProduct(a, 1, 'ABC-1001');
  for (const s of [1, 2]) addPage(a, s, 'https://shop.test/product/abc-1001');
  assert.equal((await check(a, 1)).blocked, true);
  const sent = a.log.length;
  assert.equal((await a.call('/api/check', 'POST', { product_id: 1, competitor_id: 2 })).blocked, true);
  assert.equal(a.log.length, sent, 'the second entry sends nothing while the site is paused');
  status = 200;
  await a.call('/api/sites/1/unblock', 'POST', {});
  assert.equal((await check(a, 1)).price, 10);
  assert.ok(a.DB.raw.prepare("SELECT slow FROM site_throttle WHERE host = 'shop.test'").get().slow > 0);
});

test('a site gets a limited number of requests a day', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { body: page('ABC-1001', 10) });
  addSite(a, 1, 'shop.test', { indexedAt: 'x' });
  addProduct(a, 1, 'ABC-1001'); addPage(a, 1, 'https://shop.test/product/abc-1001');
  a.DB.raw.prepare('INSERT INTO site_throttle (host, on_day, used) VALUES (?,?,600)').run('shop.test', today(a));
  const r = await check(a, 1);
  assert.equal(r.limit, true);
  assert.ok(Date.parse(r.until) > a.clock.now && Date.parse(r.until) <= a.clock.now + 86400000);
  assert.equal(a.log.length, 0);
  // the next day the count starts again
  a.DB.raw.exec("UPDATE site_throttle SET on_day = '2020-01-01'");
  assert.equal((await check(a, 1)).price, 10);
});

test('a site with a full page list whose search never helped is not searched by bulk pulls', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { body: '<html><body>No results</body></html>' });
  addSite(a, 1, 'shop.test', { indexedAt: 'x', searchUrl: 'https://shop.test/search?q={q}' });
  for (let i = 0; i < 500; i++) addPage(a, 1, `https://shop.test/product/thing-${i}`);
  addProduct(a, 1, 'ABC-1001');
  assert.equal((await check(a, 1)).skipped, true);
  assert.equal(a.log.filter((x) => x.url.includes('/search')).length, 0);
});

test('two first requests after an upgrade do not trip over each other adding columns', async (t) => {
  const a = await app(t, () => null);
  const worker = async () => (await import(`../src/index.js?${Math.random()}`)).default;
  // like the real database, every answer takes a moment, so the two requests overlap
  const slow = (st) => ({ ...st, bind: (...x) => slow(st.bind(...x)), ...Object.fromEntries(['all', 'run', 'first'].map((k) => [k, async () => { await new Promise((r) => setTimeout(r)); return st[k](); }])) });
  const env = { DB: { ...a.DB, prepare: (sql) => slow(a.DB.prepare(sql)) }, APP_PASSWORD: 'x', CONTACT: 'test' };
  const login = await (await worker()).fetch(new Request('https://app.test/api/login', { method: 'POST', headers: { 'x-requested-with': 'fetch', 'content-type': 'application/json' }, body: '{"password":"x"}' }), env);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  a.DB.raw.exec("DELETE FROM app_settings; DROP TABLE site_throttle; CREATE TABLE site_throttle (host TEXT PRIMARY KEY, next_at INTEGER NOT NULL DEFAULT 0, gap_ms INTEGER NOT NULL DEFAULT 0, errs INTEGER NOT NULL DEFAULT 0)");
  const workers = [await worker(), await worker()];
  const got = await Promise.all(workers.map((w) => w.fetch(new Request('https://app.test/api/brands', { headers: { cookie, 'x-requested-with': 'fetch' } }), env)));
  assert.deepEqual(got.map((r) => r.status), [200, 200]);
});

// ---------- request delays ----------
test('every request waits: a lead before the first one, then 5 to 10 seconds between requests to a site', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { body: page('ABC-1001', 10) });
  addSite(a, 1, 'shop.test', { indexedAt: 'x' });
  for (const n of [1, 2, 3, 4]) { addProduct(a, n, `ABC-100${n}`); addPage(a, 1, `https://shop.test/product/abc-100${n}`); }
  const start = a.clock.now;
  for (const n of [1, 2, 3, 4]) await check(a, n);
  assert.equal(a.log.length, 5);
  assert.ok(a.log[0].at - start >= 1000);
  for (let i = 1; i < a.log.length; i++) {
    const gap = a.log[i].at - a.log[i - 1].at;
    assert.ok(gap >= 4990 && gap <= 14100, `gap ${gap}`);
  }
});

test('a site that never answers is paused after three tries', async (t) => {
  const a = await app(t, (u) => { if (u.endsWith('/robots.txt')) return { status: 404 }; throw Object.assign(new Error('t'), { name: 'TimeoutError' }); });
  addSite(a, 1, 'shop.test', { indexedAt: 'x' });
  for (const n of [1, 2, 3, 4]) { addProduct(a, n, `ABC-100${n}`); addPage(a, 1, `https://shop.test/product/abc-100${n}`); a.DB.raw.prepare("INSERT INTO product_pages (product_id, competitor_id, url) VALUES (?,1,?)").run(n, `https://shop.test/product/abc-100${n}`); }
  await check(a, 1); await check(a, 2);
  assert.equal((await check(a, 3)).blocked, true);
  const sent = a.log.length;
  assert.equal((await check(a, 4)).blocked, true);
  assert.equal(a.log.length, sent);
});

test('an ordinary page with a Cloudflare script or contact form widget is not taken for a bot wall', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 }
    : { body: '<html><head><title>ABC-1001</title><meta property="og:type" content="product"></head><body><h1>Acme ABC-1001</h1><span class="price">$10.00</span><div class="cf-turnstile"></div><script src="/cdn-cgi/challenge-platform/x.js"></script></body></html>' });
  addSite(a, 1, 'shop.test', { indexedAt: 'x' });
  addProduct(a, 1, 'ABC-1001'); addPage(a, 1, 'https://shop.test/product/abc-1001');
  const r = await check(a, 1);
  assert.equal(r.blocked, undefined);
  assert.equal(r.price, 10);
});

test('a page without a price is not asked again on the next bulk pull', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { body: '<html><head><title>ABC-1001</title><meta property="og:type" content="product"></head><body><h1>Acme ABC-1001</h1></body></html>' });
  addSite(a, 1, 'shop.test', { indexedAt: 'x' });
  addProduct(a, 1, 'ABC-1001');
  a.DB.raw.prepare("INSERT INTO product_pages (product_id, competitor_id, url, found_at) VALUES (1,1,'https://shop.test/product/abc-1001','2026-01-01 00:00:00')").run();
  await check(a, 1);
  const sent = a.log.length;
  assert.equal((await check(a, 1)).skipped, true);
  assert.equal(a.log.length, sent);
});

test('index turned away by the daily limit does not count the site as indexed', async (t) => {
  const a = await app(t, () => ({ status: 404 }));
  addSite(a, 1, 'shop.test', { robots: { fetchedAt: new Date(Date.now()).toISOString(), disallow: [], allow: [], crawlDelay: 0, sitemaps: ['https://shop.test/s.xml'] } });
  a.DB.raw.prepare('INSERT INTO site_throttle (host, on_day, used) VALUES (?,?,600)').run('shop.test', today(a));
  const r = await a.call('/api/sites/1/index', 'POST', {});
  assert.equal(r.limit, true);
  assert.equal(recipeOf(a, 1).indexedAt, undefined);
  assert.equal(a.log.length, 0);
});

// ---------- search engines ----------
const ddgPage = (urls) => `<html>${urls.map((u) => `<div class="result results_links"><a class="result__a" href="${u}">captcha tester</a></div>`).join('')}</html>`;
test('DuckDuckGo: a result about captchas is fine; a real captcha pauses it for an hour, over every button', async (t) => {
  let captcha = false;
  const a = await app(t, (u) => u.includes('duckduckgo') ? { body: captcha ? '<html>anomaly detected</html>' : ddgPage(['https://newshop.test/']) } : null);
  assert.equal((await a.call('/api/discover/search', 'POST', { q: 'captcha tester' })).results.length, 1);
  captcha = true;
  assert.equal((await a.call('/api/discover/search', 'POST', { q: 'x' })).status, 400);
  const sent = a.log.length;
  assert.match((await a.call('/api/discover/search', 'POST', { q: 'x' })).error, /not asked again/);
  assert.equal(a.log.length, sent);
  captcha = false; a.clock.now += 3700000;
  assert.equal((await a.call('/api/discover/search', 'POST', { q: 'x' })).results.length, 1);
});

test('a saved key is used before DuckDuckGo, gets the website as a filter, and stops at the free allowance', async (t) => {
  const a = await app(t, (u) => u.includes('keenable') ? { body: JSON.stringify({ results: [{ url: 'https://shop.test/product/abc-1001', title: 'ABC-1001', snippet: '' }] }) }
    : u.includes('duckduckgo') ? { body: ddgPage(['https://shop.test/product/ddg']) } : u.endsWith('/robots.txt') ? { status: 404 } : { body: page('ABC-1001', 10) });
  const sent = [];
  const inner = globalThis.fetch;
  globalThis.fetch = (u, i) => { if (String(u).includes('keenable')) sent.push(JSON.parse(i.body)); return inner(u, i); };
  addSite(a, 1, 'shop.test'); addProduct(a, 1, 'ABC-1001');
  assert.equal((await a.call('/api/search-apis/keenable', 'PUT', { key: 'k1' })).ok, true);
  const r = await a.call('/api/lookup/search', 'POST', { productId: 1, target: 'web', siteId: 1 });
  assert.equal(r.provider, 'keenable');
  assert.equal(r.results[0].page.price, 10);
  assert.deepEqual(sent[0], { query: '"ABC-1001"', max_results: 10, site: 'shop.test' });
  assert.equal((await a.call('/api/search-apis')).apis[0].used, 1);
  a.DB.raw.exec('UPDATE search_use SET used = 100000');
  const r2 = await a.call('/api/lookup/search', 'POST', { productId: 1, target: 'web', siteId: 1 });
  assert.equal(r2.provider, 'duckduckgo');
  assert.equal(sent.length, 1);
});

// ---------- audit 2026-12-24 ----------
test('a product can be added by hand; adding it again only fills blanks', async (t) => {
  const a = await app(t, () => null);
  const r = await a.call('/api/products', 'POST', { sku: 'NEW-1', price: 5 });
  assert.equal(r.status, 200);
  assert.equal((await a.call('/api/products', 'POST', { sku: 'new-1', name: 'Thing' })).id, r.id);
  assert.deepEqual({ ...a.DB.raw.prepare('SELECT sku, name FROM products').get() }, { sku: 'NEW-1', name: 'Thing' });
  assert.equal(a.log.length, 0);
});

test('a new SKU in our feed that shares a barcode becomes its own product', async (t) => {
  const a = await app(t, () => null);
  addProduct(a, 1, 'M1'); a.DB.raw.exec("UPDATE products SET sku = 'A', ean = '9310000000017'");
  await a.call('/api/upload', 'POST', { kind: 'own', day: '2026-01-01', rows: [{ sku: 'B', ean: '9310000000017', price: 50 }, { sku: 'A', price: 10 }] });
  assert.deepEqual(a.DB.raw.prepare('SELECT p.sku, o.price FROM own_prices o JOIN products p ON p.id = o.product_id ORDER BY 1').all().map((x) => [x.sku, x.price]), [['A', 10], ['B', 50]]);
});

test('values typed by hand are marked and survive a price check and an address change', async (t) => {
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { body: page('ABC-1001', 10) });
  addSite(a, 1, 'shop.test', { indexedAt: 'x', searchUrl: 'https://shop.test/a?q={q}', auto: ['searchUrl'] });
  addProduct(a, 1, 'ABC-1001'); addPage(a, 1, 'https://shop.test/product/abc-1001');
  const spot = { type: 'css', tag: 'span', cls: 'price' };
  await a.call('/api/competitors/1', 'PUT', { recipe: { ...recipeOf(a, 1), searchUrl: 'https://shop.test/b?q={q}', priceSpot: spot } });
  assert.deepEqual([recipeOf(a, 1).manual.sort(), recipeOf(a, 1).auto], [['priceSpot', 'searchUrl'], []]);
  assert.equal((await check(a, 1)).price, 10);
  assert.deepEqual(recipeOf(a, 1).priceSpot, spot);
  await a.call('/api/competitors/1', 'PUT', { domain: 'other.test' });
  assert.deepEqual(recipeOf(a, 1), { priceSpot: spot, manual: ['priceSpot'] });
  assert.equal(a.DB.raw.prepare('SELECT COUNT(*) AS n FROM site_pages').get().n, 0);
});

test('long search text works, and variants inside an AggregateOffer keep their own price', async (t) => {
  const offers = { '@type': 'AggregateOffer', lowPrice: 10, offers: [{ sku: 'ABC-1001', price: 10 }, { sku: 'ABC-1002', price: 25 }] };
  const a = await app(t, (u) => u.endsWith('/robots.txt') ? { status: 404 } : { body: `<title>ABC-1002</title><script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name: 'Acme ABC-1002', offers })}</script>` });
  addSite(a, 1, 'shop.test', { indexedAt: 'x' });
  addProduct(a, 2, 'ABC-1002'); addPage(a, 1, 'https://shop.test/product/abc-1002');
  assert.equal((await check(a, 2)).price, 25);
  const long = 'Acme ABC-1002 '.repeat(5).trim();
  a.DB.raw.prepare('UPDATE products SET name = ? WHERE id = 2').run(long);
  assert.equal((await a.call(`/api/dashboard?all=1&q=${encodeURIComponent(long.toUpperCase())}`)).products.length, 1);
});

test('login locks after five wrong passwords, also when they arrive together', async (t) => {
  const a = await app(t, () => null);
  const got = await Promise.all(Array.from({ length: 12 }, () => a.call('/api/login', 'POST', { password: 'no' })));
  assert.equal(got.filter((r) => r.status === 401).length, 4);
  assert.equal((await a.call('/api/login', 'POST', { password: 'x' })).status, 429);
  a.clock.now += 16 * 60000;
  assert.equal((await a.call('/api/login', 'POST', { password: 'x' })).status, 200);
});

test('xml feed: the product element wins over a repeated attribute list', async (t) => {
  const item = (n) => `<product><sku>S${n}</sku><price>${n}</price><attrs>${'<attribute><name>a</name><value>b</value></attribute>'.repeat(4)}</attrs></product>`;
  const a = await app(t, () => ({ body: `<?xml version="1.0"?><feed>${item(1)}${item(2)}</feed>`, headers: { 'content-type': 'text/xml' } }));
  const f = await a.call('/api/feeds', 'POST', { name: 'Ours', kind: 'own', url: 'https://feed.test/a.xml' });
  const r = await a.call(`/api/feeds/${f.id}/pull`, 'POST');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(a.DB.raw.prepare('SELECT COUNT(*) AS n FROM own_prices').get().n, 2);
});
