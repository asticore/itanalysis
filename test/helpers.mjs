// A stand-in for D1 (node:sqlite), websites (a fetch stub) and time (sleeps move a fake clock), so nothing is ever sent.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';

export function fakeD1() {
  const db = new DatabaseSync(':memory:');
  let trips = 0;
  const wrap = (sql, args = []) => {
    const exec = () => {
      const st = db.prepare(sql);
      const rows = /^\s*(SELECT|PRAGMA)|RETURNING/i.test(sql) ? st.all(...args) : null;
      const info = rows ? { changes: rows.length, lastInsertRowid: 0 } : st.run(...args);
      return { results: (rows || []).map((r) => ({ ...r })), meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
    };
    return {
      bind: (...a) => wrap(sql, a.map((x) => (x === undefined ? null : typeof x === 'boolean' ? +x : x))),
      all: async () => { trips++; return exec(); },
      run: async () => { trips++; return exec(); },
      first: async () => { trips++; return exec().results[0] ?? null; },
      exec,
    };
  };
  return {
    raw: db, trips: () => trips,
    prepare: (sql) => wrap(sql),
    batch: async (list) => { trips++; return list.map((x) => x.exec()); },
  };
}

export async function makeApp(site) {
  const DB = fakeD1();
  DB.raw.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  for (const c of ['description', 'image', 'specs', 'source_url', 'enriched_at']) DB.raw.exec(`ALTER TABLE products ADD COLUMN ${c} TEXT`);
  const clock = { now: Date.now() };
  const log = [];
  const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, now: Date.now };
  Date.now = () => clock.now;
  globalThis.setTimeout = (fn, ms = 0) => { clock.now += ms; return setImmediate(fn); };
  globalThis.fetch = async (url) => {
    log.push({ url: String(url), at: clock.now });
    const r = site(String(url)) || { status: 404, body: '' };
    const res = new Response(r.body ?? '', { status: r.status ?? 200, headers: r.headers });
    Object.defineProperty(res, 'url', { value: r.url || String(url) });
    return res;
  };
  const env = { DB, APP_PASSWORD: 'x', CONTACT: 'test' };
  const worker = (await import(`../src/index.js?${Math.random()}`)).default;
  let cookie = '';
  const call = async (path, method = 'GET', body) => {
    const res = await worker.fetch(new Request(`https://app.test${path}`, { method, headers: { cookie, 'x-requested-with': 'fetch', 'content-type': 'application/json' }, body: body && JSON.stringify(body) }), env);
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, ...(await res.json()) };
  };
  await call('/api/login', 'POST', { password: 'x' });
  await call('/api/brands');
  const stop = () => { globalThis.fetch = real.fetch; globalThis.setTimeout = real.setTimeout; Date.now = real.now; };
  return { DB, log, clock, call, stop };
}
