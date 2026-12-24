'use strict';

/* ==========================================================================
   Helpers
   ========================================================================== */

// Build DOM nodes. Strings become text nodes, so nothing is parsed as HTML.
function el(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined) continue;
      if (v === false && !k.startsWith('aria-')) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = String(v);
      else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v);
      else if (k.startsWith('aria-') || k.startsWith('data-')) node.setAttribute(k, String(v));
      else if (typeof v === 'boolean' || (k in node && typeof v !== 'string')) node[k] = v;
      else node.setAttribute(k, String(v));
    }
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    node.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return node;
}

const $ = (sel, root = document) => root.querySelector(sel);

const money = v =>
  v === null || v === undefined || v === '' || Number.isNaN(Number(v)) ? '—' : Number(v).toFixed(2);

// Percentage difference of value vs reference, e.g. (own - low) / low * 100.
const diffPct = (value, ref) =>
  value == null || ref == null || Number(ref) === 0 ? null : ((Number(value) - Number(ref)) / Number(ref)) * 100;

const pctText = d => `${d > 0 ? '+' : ''}${d.toFixed(1)}%`;

const todayStr = () => {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 10);
};

const fmtWhen = v => {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? String(v) : d.toLocaleString();
};

const hostOf = url => {
  try { return new URL(url).hostname; } catch { return url; }
};

// Only http(s) links are rendered as anchors.
const safeUrl = u => (typeof u === 'string' && /^https?:\/\//i.test(u) ? u : null);

const qs = obj =>
  Object.entries(obj)
    .filter(([, v]) => v !== '' && v !== null && v !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

// many products came from the feed with a description and no name
const nameOfProduct = p => p.name || p.description || '';

const dayText = d => new Date(`${String(d).slice(0, 10)}T00:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });

const numOrStr = v => (/^\d+$/.test(String(v)) ? Number(v) : v);

const debounce = (fn, ms) => {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
};

const spinner = () => el('span', { class: 'spinner', 'aria-hidden': 'true' });

const sameDay = (value, day) => String(value ?? '').slice(0, 10) === day;

class ApiError extends Error {
  constructor(message, details, status) {
    super(message);
    this.name = 'ApiError';
    this.details = details || null;
    this.status = status;
  }
}

async function api(path, { method = 'GET', body } = {}) {
  const init = { method, headers: { 'x-requested-with': 'fetch' } };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch (e) {
    throw new ApiError(`Network error: ${e.message}`);
  }
  const text = await res.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = text; }
  }
  if (!res.ok) {
    // Session expired: go back to the login screen. Login itself reports its error inline.
    if (res.status === 401 && state.authed === true && path !== '/api/login') onLoggedOut();
    let msg = '';
    if (data && typeof data === 'object' && data.error) msg = String(data.error);
    else if (typeof data === 'string' && data.trim()) msg = data.trim().slice(0, 300);
    else msg = `${res.status} ${res.statusText}`.trim();
    throw new ApiError(msg, data && typeof data === 'object' ? data.tried : null, res.status);
  }
  return data;
}

const detailText = d => (typeof d === 'string' ? d : JSON.stringify(d));

/* ==========================================================================
   Alerts (errors and results shown above the page)
   ========================================================================== */

const alertsEl = $('#alerts');
const appEl = $('#app');
const alerts = [];

function paintAlerts() {
  alertsEl.replaceChildren(
    ...alerts.map(a =>
      el('div', { class: `alert ${a.kind}`, role: a.kind === 'error' ? 'alert' : 'status' },
        el('div', { class: 'alert-body' },
          a.kind === 'error' ? el('strong', { text: 'Error: ' }) : null,
          a.text,
          a.details && a.details.length
            ? el('ul', {}, a.details.map(d => el('li', { text: detailText(d) })))
            : null
        ),
        el('button', {
          class: 'icon',
          type: 'button',
          'aria-label': 'Dismiss',
          onclick: () => {
            const i = alerts.indexOf(a);
            if (i >= 0) alerts.splice(i, 1);
            paintAlerts();
          },
        }, '×')
      )
    )
  );
}

function notify(kind, text, details) {
  if (state.authed === false) return; // nothing to show behind the login screen
  alerts.push({ kind, text, details: details || null });
  if (alerts.length > 5) alerts.shift();
  paintAlerts();
}

/* ==========================================================================
   State
   ========================================================================== */

// dashboard filters applied in the browser to the loaded products ('' = any)
const LIFECYCLES = [
  ['made_to_order', 'Made to order'],
  ['special_order', 'Special order'],
  ['end_of_life', 'End of life'],
  ['discontinued', 'Discontinued'],
  ['coming_soon', 'Coming soon'],
];
const lifecycleLabel = v => (LIFECYCLES.find(l => l[0] === v) || [])[1] || '';
const lifecycleChip = p => p.lifecycle && lifecycleLabel(p.lifecycle)
  ? el('span', { class: 'chip small', title: 'Product status (set by hand)', text: lifecycleLabel(p.lifecycle) }) : null;

const EMPTY_FILTERS = {
  status: '',     // '' | none | <lifecycle>   product status set by hand
  undercut: '',   // '' | either | web | wholesale | none
  type: '',       // product type word from the description, or '(none)'
  web: '',        // '' | yes | no   website price today
  wholesale: '',  // '' | yes | no   wholesale price today
  own: '',        // '' | yes | no   our price today
  equiv: '',      // '' | yes | no   has equivalent products
  pages: '',      // '' | none | some | all   indexed product pages on retail websites
  mfr: '',        // '' | page | nopage | nosite
  sitepage: '',   // '' | any | <competitor id>   product has NO indexed page on that retail site(s)
  added: '',      // '' | yes | no   product was added to the list by a feed or retail site
  min: '',        // our price from
  max: '',        // our price to
};

const state = {
  authed: null,      // null until /api/session answers
  configured: true,
  dash: {
    day: todayStr(),
    q: '',
    brand: '',
    brands: null,
    noBrandValue: '(none)',
    includeNoPrice: false,
    filters: { ...EMPTY_FILTERS },
    attrFilters: [],   // dynamic filters built from product data: [{ key, value }]
    sort: { key: 'name', dir: 1 },
    page: 1,
    pageSize: 100,     // table rows drawn at once; filters, sorting and bulk pulls still use every product
    pageSig: '',
    products: [],
    columns: [],       // custom columns: [{ id, label }]
    visible: null,     // visible column keys (saved on the server); null = defaults
    visibleLoaded: false,
    req: 0,
  },
  upload: {
    type: 'own',
    competitorId: '',
    day: todayStr(),
    fileName: '',
    format: '',
    columns: [],
    records: [],
    mapping: {},
    competitors: [],
    busy: false,
    progress: '',
    root: null,
  },
};

let dashUI = null;

// bulk website price pull; lives outside the dashboard view so it keeps running while you browse.
// Each click pulls one batch (PULL_BATCH products); nothing continues on its own. The next click picks up
// where the last batch stopped, as long as the table still shows the same products.
const PULL_BATCH = 20;
// Lanes (one per site) start staggered and walk products in a random order, so no site sees a fixed rhythm
// and all sites are not hit in the same instant. Consecutive misses slow a lane down.
const LANE_STAGGER_MS = 300;
const MISS_SLOW_AFTER = 3;
const MISS_SLOW_STEP_MS = 3000;
const MISS_SLOW_MAX_MS = 20000;
const idleMs = (ms) => new Promise(res => setTimeout(res, ms));
const laneStart = (i) => idleMs(i * LANE_STAGGER_MS + Math.random() * 3000);
const shuffled = (n) => {
  const a = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
};
const missPause = (misses) => misses >= MISS_SLOW_AFTER ? idleMs(Math.min(MISS_SLOW_MAX_MS, MISS_SLOW_STEP_MS * (misses - MISS_SLOW_AFTER + 1))) : null;
const pull = {
  running: false,
  pulled: new Set(), // product ids every site has been asked about in this round; the table's filter may change meanwhile
  day: '',           // the day the round belongs to; a new day starts a new round
  stop: false,
  total: 0,
  done: 0,
  priced: 0,
  indexed: 0,
  failed: 0,
  label: '',
  lanes: [],      // per competitor: { name, done, total, priced, indexed, failed, blocked }
  errors: [],
};

/* ==========================================================================
   Routing
   ========================================================================== */

// old page links (bookmarks) land on the matching References tab, or the dashboard with Add product open
const moveTo = (hash, then) => () => {
  if (then) then();
  location.replace(hash);
  return el('p', { class: 'muted', text: 'Loading…' });
};

const ROUTES = [
  { test: /^\/?$/, nav: 'dashboard', view: viewDashboard },
  { test: /^\/product\/([^/]+)$/, nav: 'dashboard', view: viewProduct },
  { test: /^\/retailers$/, nav: 'retailers', view: viewRetailers },
  { test: /^\/references$/, nav: 'references', view: viewReferences },
  { test: /^\/upload$/, nav: 'references', view: moveTo('#/references?tab=feeds') },
  { test: /^\/feeds$/, nav: 'references', view: moveTo('#/references?tab=feeds') },
  { test: /^\/competitors$/, nav: 'references', view: moveTo('#/references?tab=retail') },
  { test: /^\/add$/, nav: 'dashboard', view: moveTo('#/', () => { openAddOnDashboard = true; }) },
];

let renderSeq = 0;
// Message to show on the next page after a hash change (e.g. after adding a product).
let flash = null;
// set by the old #/add link: the dashboard opens the Add product popup once
let openAddOnDashboard = false;

function parseHash() {
  const raw = location.hash.replace(/^#/, '');
  const i = raw.indexOf('?');
  const path = i >= 0 ? raw.slice(0, i) : raw;
  return {
    path: path || '/',
    params: new URLSearchParams(i >= 0 ? raw.slice(i + 1) : ''),
  };
}

async function render() {
  if (state.authed !== true) { showLogin(); return; }
  const seq = ++renderSeq;
  closeRefModal();
  const { path, params } = parseHash();
  let route = null;
  let match = null;
  for (const r of ROUTES) {
    const m = path.match(r.test);
    if (m) { route = r; match = m; break; }
  }
  if (!route) {
    location.hash = '#/';
    return;
  }
  document.querySelectorAll('[data-nav]').forEach(a => {
    const active = a.dataset.nav === route.nav;
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });
  appEl.replaceChildren(el('p', { class: 'muted', text: 'Loading…' }));
  try {
    const node = await route.view(match, params);
    if (seq === renderSeq && state.authed === true) appEl.replaceChildren(node);
  } catch (e) {
    if (seq !== renderSeq || state.authed !== true) return;
    notify('error', e.message || String(e), e.details);
    appEl.replaceChildren(el('p', { class: 'empty', text: 'This page could not be loaded.' }));
  }
}

window.addEventListener('hashchange', () => {
  closeAddProduct();
  alerts.length = 0;
  if (flash) {
    const f = flash;
    flash = null;
    notify(f.kind, f.text);
  } else {
    paintAlerts();
  }
  render();
});

/* ==========================================================================
   Dashboard
   ========================================================================== */

// prices are the newest we have; one that is not from the day shown says which day it is from
const ageNote = (price, from, day) => (price === null || price === undefined || !from || sameDay(from, day) ? null
  : el('div', { class: 'muted small', text: dayText(from) }));

const DASH_COLS = [
  {
    key: 'image', label: 'Image', num: false,
    get: p => safeUrl(p.image) || '',
    cell: p => {
      const src = safeUrl(p.image);
      return el('td', { class: 'thumb-cell' },
        src ? el('img', { class: 'thumb', src, alt: nameOfProduct(p), loading: 'lazy', width: 40, height: 40 }) : null);
    },
  },
  {
    key: 'name', label: 'SKU / Description', num: false,
    get: p => `${p.sku || '\uffff'} ${nameOfProduct(p)}`.toLowerCase(),
    cell: p => el('td', {},
      el('a', { class: 'sku-line', href: `#/product/${encodeURIComponent(p.id)}?day=${state.dash.day}` },
        el('span', { class: 'sku', text: p.sku || p.mpn || p.ean || `#${p.id}` }),
        el('span', { class: 'sku-desc', text: nameOfProduct(p) })),
      p.added_via ? el('span', { class: 'chip small', title: 'Added to the list by ' + p.added_via, text: 'new · ' + p.added_via }) : null,
      lifecycleChip(p),
      p.brand ? el('button', {
        type: 'button',
        class: 'linkish muted small',
        title: `Show only ${p.brand}`,
        onclick: e => { e.stopPropagation(); setBrand(p.brand.trim()); },
      }, p.brand) : null),
  },
  {
    key: 'brand', label: 'Brand', num: false, def: false,
    get: p => (p.brand || '').toLowerCase(),
    cell: p => el('td', { text: p.brand || '—' }),
  },
  {
    key: 'ean', label: 'EAN', num: false, def: false,
    get: p => p.ean || '',
    cell: p => el('td', { class: 'mono', text: p.ean || '—' }),
  },
  {
    key: 'mpn', label: 'MPN', num: false, def: false,
    get: p => (p.mpn || '').toLowerCase(),
    cell: p => el('td', { class: 'mono', text: p.mpn || '—' }),
  },
  {
    key: 'own', label: 'Our price', num: true,
    get: p => p.own,
    cell: p => el('td', { class: 'num' }, money(p.own), ageNote(p.own, p.ownDay, state.dash.day)),
  },
  {
    key: 'webLow', label: 'Web lowest', num: true,
    get: p => p.web?.low,
    cell: p => {
      const td = priceCell(p.web, p.web?.median, p.webUndercut, 'Lowest website price vs median of all website prices', true);
      const age = ageNote(p.web?.low, p.webDay, state.dash.day);
      if (age) td.append(age);
      if (p.doubts) td.append(el('button', { type: 'button', class: 'linkish small check-link', title: 'Prices left out because the page may be a different product', onclick: () => openReview(p.id) }, `${p.doubts} to check`));
      return td;
    },
  },
  {
    key: 'webMed', label: 'Web median (rest)', num: true,
    get: p => p.web?.medianRest,
    cell: p => medianCell(p.web),
  },
  {
    key: 'wlLow', label: 'Wholesale lowest', num: true,
    get: p => p.wholesale?.low,
    cell: p => priceCell(p.wholesale, p.own, p.wholesaleUndercut, 'Our price vs lowest'),
  },
  {
    key: 'wlMed', label: 'Wholesale median (rest)', num: true,
    get: p => p.wholesale?.medianRest,
    cell: p => medianCell(p.wholesale),
  },
  {
    key: 'equiv', label: 'Equivalents', num: true,
    get: p => p.equiv?.count || null,
    cell: p => {
      const e = p.equiv;
      if (!e) return el('td', { class: 'num muted', text: '—' });
      const best = [e.ownLow, e.webLow, e.wholesaleLow].filter(v => v !== null && v !== undefined);
      const low = best.length ? Math.min(...best) : null;
      const cheaper = low !== null && p.own !== null && p.own !== undefined && low < p.own;
      return el('td', { class: 'num', title: 'Lowest recent price on any linked equivalent (ours, web or wholesale)' },
        el('span', { class: 'small', text: `${e.count} linked` }),
        low !== null ? el('div', { class: `price ${cheaper ? 'bad' : ''}`, text: `from ${money(low)}` }) : null);
    },
  },
  {
    key: 'eqOwn', label: 'Equiv. our price', num: true, def: false,
    get: p => p.equiv?.ownLow,
    cell: p => el('td', { class: 'num', text: money(p.equiv?.ownLow) }),
  },
  {
    key: 'eqWeb', label: 'Equiv. web lowest', num: true, def: false,
    get: p => p.equiv?.webLow,
    cell: p => el('td', { class: 'num', text: money(p.equiv?.webLow) }),
  },
  {
    key: 'eqWl', label: 'Equiv. wholesale lowest', num: true, def: false,
    get: p => p.equiv?.wholesaleLow,
    cell: p => el('td', { class: 'num', text: money(p.equiv?.wholesaleLow) }),
  },
];

// ---- product attributes (spec values): shown as columns, sorted numerically when cleaned numbers exist ----
// Cleaned values come from the "Clean up data" button: { t: tidy text, n: number in the base unit, u: unit }.
const fmtNum = n => (n === null || n === undefined ? '' : Number(n).toLocaleString(undefined, { maximumSignificantDigits: 7 }));
let attrCache = { src: null, list: [], byKey: new Map(), cols: [] };

// every spec attribute in the loaded products: counts, and for numeric ones the unit and range
function attrInfo() {
  const src = state.dash.products;
  if (attrCache.src === src) return attrCache;
  const byKey = new Map();
  for (const p of src) {
    for (const k of Object.keys(p.specs || {})) {
      if (!factText(p.specs[k])) continue;
      const a = byKey.get(k) || byKey.set(k, { key: `s:${k}`, name: k, n: 0, nums: 0, unit: '', min: Infinity, max: -Infinity, ints: true, distinct: new Set() }).get(k);
      a.n++;
      const c = p.clean?.[k];
      if (c && c.n !== null && c.n !== undefined) {
        a.nums++;
        a.unit = c.u || a.unit;
        a.min = Math.min(a.min, c.n);
        a.max = Math.max(a.max, c.n);
        if (!Number.isInteger(c.n)) a.ints = false;
        a.distinct.add(c.n);
      }
    }
  }
  const list = [...byKey.values()].map(a => ({ ...a, numeric: a.nums >= 2 && a.nums >= a.n * 0.6 }))
    .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  const cols = list.map(a => ({
    key: a.key, def: false, label: a.unit && a.numeric ? `${a.name} (${a.unit})` : a.name, num: a.numeric, attr: a,
    get: a.numeric
      ? p => p.clean?.[a.name]?.n ?? null
      : p => (p.clean?.[a.name]?.t ?? factText(p.specs?.[a.name])).toLowerCase(),
    cell: a.numeric
      ? p => { const c = p.clean?.[a.name]; return el('td', { class: 'num', text: c && c.n !== null ? fmtNum(c.n) : (factText(p.specs?.[a.name]) || '—'), title: factText(p.specs?.[a.name]) }); }
      : p => el('td', { text: p.clean?.[a.name]?.t || factText(p.specs?.[a.name]) || '—' }),
  }));
  attrCache = { src, list, byKey: new Map(list.map(a => [a.key, a])), cols };
  return attrCache;
}

// one column per retail website: link to the product's indexed page there, or "missing"
const siteCols = () => (state.dash.sites || []).map(x => ({
  key: `site:${x.id}`, label: `${x.name} page`, num: false, def: false,
  get: p => (p.sitePages?.[x.id] ? 1 : 0),
  cell: p => {
    const u = safeUrl(p.sitePages?.[x.id]);
    return el('td', { class: 'small' }, u
      ? el('a', { href: u, target: '_blank', rel: 'noopener noreferrer', text: 'page', title: u })
      : el('a', { class: 'bad', href: `#/product/${encodeURIComponent(p.id)}?day=${state.dash.day}`, text: 'missing', title: `No page indexed on ${x.name}. Open the product to set one.` }));
  },
}));
const MFR_PAGE_COL = {
  key: 'mfrpg', label: 'Manufacturer page', num: false,
  get: p => (p.mfrUrl ? 1 : 0),
  cell: p => {
    const u = safeUrl(p.mfrUrl);
    return el('td', { class: 'small' }, u
      ? el('a', { href: u, target: '_blank', rel: 'noopener noreferrer', text: 'page', title: u })
      : el('a', { class: 'bad', href: `#/product/${encodeURIComponent(p.id)}?day=${state.dash.day}`, text: p.brand ? 'missing' : 'no brand', title: 'Open the product to set the manufacturer page' }));
  },
};

// a saved column choice: show the manufacturer page column once and drop the per-site page columns (still in the Columns menu)
function ensurePageCols() {
  const s = state.dash;
  if (!s.visible || s.visible.includes('pgcols2')) return;
  if (!s.visibleLoaded) return;
  const keep = s.visible.filter(k => !String(k).startsWith('site:'));
  if (!keep.includes('mfrpg')) keep.push('mfrpg');
  saveVisible([...keep, 'pgcols', 'pgcols2']);
}

// built-in columns, the user's custom columns (key c:<id>) and product attributes (key s:<name>)
function allCols() {
  return DASH_COLS.concat([MFR_PAGE_COL], siteCols(), state.dash.columns.map(c => ({
    key: `c:${c.id}`, label: c.label, num: false, custom: c,
    get: p => (p.custom?.[c.id] || '').toLowerCase(),
    cell: p => customCell(p, c),
  })), attrInfo().cols);
}

function visibleCols() {
  const s = state.dash;
  const cols = allCols();
  const shown = s.visible
    ? cols.filter(c => s.visible.includes(c.key))
    : cols.filter(c => c.def !== false);
  return shown.length ? shown : cols.filter(c => c.key === 'name');
}

async function loadColumnSetting() {
  const s = state.dash;
  if (s.visibleLoaded) return;
  try {
    const r = await api('/api/settings/dash_columns');
    if (Array.isArray(r.value)) s.visible = r.value;
    s.visibleLoaded = true;
    ensurePageCols();
    if (dashUI) renderDashTable();
  } catch (e) {
    notify('error', `Column settings: ${e.message}`);
  }
}

async function saveVisible(keys) {
  state.dash.visible = keys;
  renderDashTable();
  try {
    await api('/api/settings/dash_columns', { method: 'PUT', body: { value: keys } });
  } catch (e) {
    notify('error', `Could not save columns: ${e.message}`);
  }
}

const currentVisibleKeys = () => visibleCols().map(c => c.key);

// a custom column cell: click to type a value, Enter or leaving the box saves
function customCell(p, col) {
  const td = el('td', { class: 'custom-cell' });
  const show = () => {
    const v = p.custom?.[col.id] || '';
    td.replaceChildren(el('button', {
      type: 'button',
      class: `cell-edit ${v ? '' : 'muted'}`,
      title: `Edit ${col.label}`,
      onclick: e => { e.stopPropagation(); edit(); },
    }, v || '+'));
  };
  const edit = () => {
    const input = el('input', { type: 'text', value: p.custom?.[col.id] || '', 'aria-label': `${col.label} for ${p.sku || p.name || p.id}` });
    let done = false;
    const save = async () => {
      if (done) return;
      done = true;
      const value = input.value.trim();
      if (value === (p.custom?.[col.id] || '')) { show(); return; }
      input.disabled = true;
      try {
        const r = await api(`/api/products/${encodeURIComponent(p.id)}/custom/${encodeURIComponent(col.id)}`, {
          method: 'PUT', body: { value },
        });
        p.custom = { ...(p.custom || {}) };
        if (r.value === null || r.value === undefined) delete p.custom[col.id];
        else p.custom[col.id] = r.value;
      } catch (ex) {
        notify('error', ex.message);
      }
      show();
    };
    input.addEventListener('click', e => e.stopPropagation());
    input.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); save(); }
      if (e.key === 'Escape') { done = true; show(); }
    });
    input.addEventListener('blur', save);
    td.replaceChildren(input);
    input.focus();
    input.select();
  };
  show();
  return td;
}

// "Columns" menu: show/hide any column, add or remove custom columns
function columnPicker() {
  const s = state.dash;
  const shown = new Set(currentVisibleKeys());
  const toggle = (key, on) => {
    const next = new Set(currentVisibleKeys());
    if (on) next.add(key); else next.delete(key);
    saveVisible(allCols().map(c => c.key).filter(k => next.has(k)));
  };
  const nameIn = el('input', { type: 'text', placeholder: 'New column name', maxlength: 60, 'aria-label': 'New column name' });
  const addForm = el('form', {
    class: 'inline-form',
    onsubmit: async e => {
      e.preventDefault();
      const label = nameIn.value.trim();
      if (!label) return;
      try {
        const r = await api('/api/columns', { method: 'POST', body: { label } });
        s.columns = s.columns.concat([{ id: r.id, label: r.label }]);
        await saveVisible(currentVisibleKeys().concat([`c:${r.id}`]));
        notify('ok', `Added column “${r.label}”. Click a cell in it to fill it in.`);
      } catch (ex) {
        notify('error', ex.message);
      }
    },
  }, nameIn, el('button', { type: 'submit', class: 'btn small' }, 'Add column'));

  const removeCustom = async col => {
    if (!confirm(`Delete the column “${col.label}” and everything typed in it?`)) return;
    try {
      await api(`/api/columns/${encodeURIComponent(col.id)}`, { method: 'DELETE' });
      s.columns = s.columns.filter(c => c.id !== col.id);
      await saveVisible(currentVisibleKeys().filter(k => k !== `c:${col.id}`));
    } catch (ex) {
      notify('error', ex.message);
    }
  };

  return el('details', { class: 'col-picker', open: !!dashUI?.pickerOpen, ontoggle: e => { if (dashUI) dashUI.pickerOpen = e.currentTarget.open; } },
    el('summary', { class: 'btn ghost small', text: 'Columns' }),
    el('div', { class: 'col-panel' },
      el('ul', { class: 'col-list' }, allCols().filter(c => !c.attr).map(c => el('li', {},
        el('label', { class: 'check' },
          el('input', { type: 'checkbox', checked: shown.has(c.key), onchange: e => toggle(c.key, e.target.checked) }),
          ' ', c.label),
        c.custom ? el('button', {
          type: 'button', class: 'icon', 'aria-label': `Delete column ${c.label}`, title: 'Delete column',
          onclick: () => removeCustom(c.custom),
        }, '×') : null))),
      addForm,
      attrPicker(shown, toggle),
      el('button', { type: 'button', class: 'linkish muted small', onclick: () => saveVisible(allCols().filter(c => c.def !== false).map(c => c.key)) }, 'Reset to default')));
}

// ---- Clean up data: preview first, then apply; the original spec values are never changed ----
async function openCleanup() {
  const modal = openRefModal('Clean up data', el('p', { class: 'muted', text: 'Checking saved product specs…' }), { wide: true });
  const show = async () => {
    let r;
    try {
      r = await api('/api/clean/preview');
    } catch (e) {
      modal.setBody(el('p', { class: 'recipe-msg bad', text: e.message }));
      return;
    }
    const unitTxt = a => (a.numeric ? (a.unit ? `number in ${a.unit}` : 'plain number') : '—');
    const ex = a => a.samples.slice(0, 2).map(x => `${x.raw} → ${x.n !== null ? `${fmtNum(x.n)}${x.u ? ` ${x.u}` : ''}` : x.text}`).join('; ');
    const busy = async (btn, fn) => {
      btn.disabled = true;
      try { await fn(); } catch (e) { notify('error', e.message); btn.disabled = false; }
    };
    const apply = el('button', { type: 'button', class: 'btn', disabled: !r.rows }, r.saved ? 'Apply again' : 'Apply cleanup');
    apply.addEventListener('click', () => busy(apply, async () => {
      const x = await api('/api/clean/apply', { method: 'POST', body: {} });
      notify('ok', `Cleaned ${x.saved} values: ${x.numeric} read as numbers, ${x.textCleaned} tidied.`);
      closeRefModal();
      loadDashboard();
    }));
    const undo = r.saved ? el('button', { type: 'button', class: 'btn danger' }, 'Undo cleanup') : null;
    if (undo) undo.addEventListener('click', () => busy(undo, async () => {
      if (!confirm('Remove all cleaned values? The original values are untouched.')) { undo.disabled = false; return; }
      const x = await api('/api/clean/revert', { method: 'POST', body: {} });
      notify('ok', `Removed ${x.removed} cleaned values. Original specs are unchanged.`);
      closeRefModal();
      loadDashboard();
    }));
    modal.setBody(el('div', { class: 'stack-form' },
      el('p', { text: `Scanned ${r.values} values on ${r.products} products.` }),
      el('ul', { class: 'small' },
        el('li', { text: `${r.numeric} values will be read as a number and unit (MHz → GHz, MB → GB, inches → mm…), so they sort and filter by value.` }),
        el('li', { text: `${r.textCleaned} values will be tidied (HTML entities such as &nbsp;, stray spaces).` }),
        r.skipped ? el('li', { text: `${r.skipped} values stay as text because their unit does not match the rest of that attribute.` }) : null),
      el('p', { class: 'muted small', text: 'Nothing is overwritten: the original value is kept, and Undo removes the cleaned values. Pulling new specs later needs another Apply for those values. Nothing is fetched.' }),
      r.saved ? el('p', { class: 'small', text: `Currently saved: ${r.saved} cleaned values.` }) : null,
      r.attributes.length
        ? el('div', { class: 'table-wrap' }, el('table', { class: 'data compact' },
          el('thead', {}, el('tr', {}, ['Attribute', 'Becomes', 'Numbers', 'Tidied', 'Skipped', 'Example'].map((h, i) => el('th', { class: i > 0 && i < 5 && i > 1 ? 'num' : '', text: h })))),
          el('tbody', {}, r.attributes.map(a => el('tr', {},
            el('td', {}, el('strong', { text: a.key })), el('td', { text: unitTxt(a) }),
            el('td', { class: 'num', text: a.numeric }), el('td', { class: 'num', text: a.textCleaned }), el('td', { class: 'num', text: a.skipped }),
            el('td', { class: 'small muted', text: ex(a) }))))))
        : el('p', { class: 'muted', text: 'No spec values to clean yet.' }),
      r.attributeCount > r.attributes.length ? el('p', { class: 'muted small', text: `Showing ${r.attributes.length} of ${r.attributeCount} attributes.` }) : null,
      el('div', { class: 'actions' }, apply, undo, el('button', { type: 'button', class: 'btn ghost', onclick: () => closeRefModal() }, 'Close'))));
  };
  show();
}

// product attributes as optional columns: type to find one, tick to show it, click its header to sort
function attrPicker(shown, toggle) {
  const cols = attrInfo().cols;
  if (!cols.length) return el('p', { class: 'muted small', text: 'No product attributes yet. Pull manufacturer data first, then they can be added as columns here.' });
  const search = el('input', { type: 'search', class: 'table-filter', placeholder: `Find an attribute (${cols.length})`, 'aria-label': 'Find an attribute' });
  const list = el('ul', { class: 'col-list attr-list' }, cols.map(c => el('li', {},
    el('label', { class: 'check', title: c.attr.numeric ? 'Numeric: sorts and filters by number' : 'Text' },
      el('input', { type: 'checkbox', checked: shown.has(c.key), onchange: e => toggle(c.key, e.target.checked) }),
      ' ', c.attr.name, ' ',
      el('span', { class: 'muted small', text: `${c.attr.n}${c.attr.numeric ? ` · number${c.attr.unit ? `, ${c.attr.unit}` : ''}` : ''}` })))));
  search.addEventListener('input', () => {
    const q = search.value.trim().toLowerCase();
    for (const li of list.children) li.hidden = !!q && !li.textContent.toLowerCase().includes(q);
  });
  return el('div', { class: 'attr-picker' },
    el('h3', { class: 'small', text: 'Product attributes' }),
    el('p', { class: 'muted small', text: 'Spec values pulled from manufacturer pages. Run “Clean up data” so numbers (GHz, GB, mm…) sort and filter by value.' }),
    search, list);
}

// ref: the price the lowest is compared with (our price for wholesale, the web median for websites).
// lowVsRef: badge shows the lowest vs ref (websites); otherwise ref vs the lowest (our price vs lowest).
function priceCell(group, ref, undercut, title, lowVsRef = false) {
  const low = group?.low;
  if (low === null || low === undefined) return el('td', { class: 'num muted', text: '—' });
  const hasRef = ref !== null && ref !== undefined;
  const d = lowVsRef ? diffPct(low, ref) : diffPct(ref, low);
  const tone = undercut ? 'bad' : (hasRef && ref <= low ? 'good' : '');
  return el('td', { class: 'num' },
    el('span', { class: `price ${tone}`, text: money(low) }),
    d === null ? null : el('span', { class: `badge ${tone}`, title, text: pctText(d) }));
}

function medianCell(group) {
  return el('td', { class: 'num' },
    money(group?.medianRest),
    group?.count !== undefined && group?.count !== null
      ? el('span', { class: 'muted small', text: ` (${group.count})` })
      : null);
}

function viewDashboard() {
  const s = state.dash;
  const dayInput = el('input', {
    type: 'date',
    id: 'dash-day',
    value: s.day,
    onchange: e => {
      s.day = e.target.value || todayStr();
      loadDashboard();
    },
  });
  const searchInput = el('input', {
    type: 'search',
    placeholder: 'Search name, EAN, MPN, SKU, brand…',
    value: s.q,
    'aria-label': 'Search products',
    oninput: debounce(e => {
      s.q = e.target.value.trim();
      loadDashboard();
    }, 300),
  });

  const brandSelect = el('select', {
    'aria-label': 'Brand',
    onchange: e => setBrand(e.target.value),
  });

  const cards = el('section', { class: 'cards', 'aria-label': 'Summary' });
  const table = el('div', { class: 'table-wrap' });
  const bulk = el('section', { class: 'card-block bulk', 'aria-label': 'Bulk website price pull' });
  const picker = el('div', { class: 'col-picker-wrap' });
  const filters = el('div', { class: 'filters', role: 'group', 'aria-label': 'Filters' });
  const note = el('p', { class: 'muted small', role: 'status' });
  dashUI = { note, cards, table, brandSelect, bulk, picker, filters, pickerOpen: false };
  paintBrandSelect();
  loadBrands();
  loadColumnSetting();

  const root = el('div', {},
    el('div', { class: 'header-row' },
      el('h1', { text: 'Dashboard' }),
      el('div', { class: 'actions' },
        el('button', { type: 'button', class: 'btn ghost', onclick: () => openRetagModal() }, 'Retag shown products'),
        el('button', { type: 'button', class: 'btn ghost', onclick: () => openStatusModal() }, 'Set status on shown products'),
        el('button', { type: 'button', class: 'btn', onclick: () => openAddProduct() }, '+ Add product'))),
    el('div', { class: 'toolbar' },
      el('label', { class: 'field' }, el('span', { text: 'Day' }), dayInput),
      el('label', { class: 'field' }, el('span', { text: 'Brand' }), brandSelect),
      el('label', { class: 'field grow' }, el('span', { text: 'Search' }), searchInput),
      el('label', { class: 'check' },
        el('input', {
          type: 'checkbox',
          checked: s.includeNoPrice,
          onchange: e => {
            s.includeNoPrice = e.target.checked;
            loadDashboard();
          },
        }),
        ' Include products without our price')),
    note,
    filters,
    cards,
    bulk,
    picker,
    table);

  paintFilters();
  loadDashboard();
  if (openAddOnDashboard) {
    openAddOnDashboard = false;
    setTimeout(() => openAddProduct(), 0);
  }
  return root;
}

const FILTER_LABELS = {
  undercut: { either: 'undercut (web or wholesale)', web: 'web lowest below median', wholesale: 'wholesale cheaper than us', none: 'not undercut' },
  web: { yes: 'has website price', no: 'no website price' },
  wholesale: { yes: 'has wholesale price', no: 'no wholesale price' },
  own: { yes: 'has our price', no: 'no our price' },
  equiv: { yes: 'has equivalents', no: 'no equivalents' },
  pages: { none: 'no pages indexed', some: 'some pages indexed', all: 'indexed on every site' },
  sitepage: {},
  added: { yes: 'added from a feed or site', no: 'not added from a feed or site' },
  mfr: { page: 'manufacturer page found', nopage: 'manufacturer page missing', nosite: 'no manufacturer website' },
};
const NO_TYPE = '(none)';

const activeFilterCount = () => Object.entries(state.dash.filters).filter(([, v]) => v !== '' && v !== null).length +
  state.dash.attrFilters.filter(attrActive).length;
// a select filter is active once a value is picked; a range filter once either end moves off the data's limit
const attrActive = a => (a.range ? (a.lo !== null && a.lo !== undefined) || (a.hi !== null && a.hi !== undefined) : a.value !== '');

// ---- dynamic filters: built from what the loaded products actually carry (spec attributes and custom columns) ----
const FACET_MAX_VALUES = 60;
const factText = v => {
  if (v === null || v === undefined || typeof v === 'object') return '';
  const t = String(v).trim();
  return t.length > 80 ? '' : t;
};
// value of one product for a facet key ('s:<spec name>' or 'c:<column id>'); '' when it has none
function facetValue(p, key) {
  if (key.startsWith('c:')) return factText(p.custom?.[key.slice(2)]);
  return factText(p.specs?.[key.slice(2)]);
}
// every attribute worth filtering on: 2 to 60 distinct values, set on at least 2 products
function buildFacets(products) {
  const facets = new Map();
  const add = (key, label, p) => {
    const v = facetValue(p, key);
    if (!v) return;
    const f = facets.get(key) || facets.set(key, { key, label, n: 0, values: new Map() }).get(key);
    f.n++;
    f.values.set(v, (f.values.get(v) || 0) + 1);
  };
  const colLabel = new Map((state.dash.columns || []).map(c => [`c:${c.id}`, c.label]));
  for (const p of products) {
    for (const k of Object.keys(p.specs || {})) add(`s:${k}`, k, p);
    for (const k of Object.keys(p.custom || {})) add(`c:${k}`, colLabel.get(`c:${k}`) || `Column ${k}`, p);
  }
  const info = attrInfo().byKey;
  const selects = [...facets.values()]
    .filter(f => !info.get(f.key)?.numeric)
    .filter(f => f.n >= 2 && f.values.size >= 2 && f.values.size <= FACET_MAX_VALUES);
  // numeric attributes (cleaned numbers) get a min/max slider instead of a list of values
  const ranges = attrInfo().list.filter(a => a.numeric && a.max > a.min)
    .map(a => ({ key: a.key, label: a.name, n: a.nums, values: a.distinct, range: { min: a.min, max: a.max, unit: a.unit, ints: a.ints } }));
  return [...selects, ...ranges].sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
}
const facetOptions = f => [...f.values].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], undefined, { numeric: true }));


// one product against the dashboard filters
function passesFilters(p) {
  const f = state.dash.filters;
  const yn = (want, has) => !want || (want === 'yes') === !!has;
  const hasWeb = p.web && p.web.low !== null && p.web.low !== undefined;
  const hasWl = p.wholesale && p.wholesale.low !== null && p.wholesale.low !== undefined;
  const hasOwn = p.own !== null && p.own !== undefined;
  if (f.undercut === 'either' && !(p.webUndercut || p.wholesaleUndercut)) return false;
  if (f.undercut === 'web' && !p.webUndercut) return false;
  if (f.undercut === 'wholesale' && !p.wholesaleUndercut) return false;
  if (f.undercut === 'none' && (p.webUndercut || p.wholesaleUndercut)) return false;
  if (f.type && (f.type === NO_TYPE ? !!p.type : p.type !== f.type)) return false;
  if (!yn(f.web, hasWeb) || !yn(f.wholesale, hasWl) || !yn(f.own, hasOwn)) return false;
  if (!yn(f.equiv, p.equiv && p.equiv.count > 0)) return false;
  const sites = state.dash.webSites || 0;
  const pages = p.pages || 0;
  if (f.pages === 'none' && pages > 0) return false;
  if (f.pages === 'some' && !(pages > 0 && pages < sites)) return false;
  if (f.pages === 'all' && !(sites > 0 && pages >= sites)) return false;
  if (f.mfr === 'page' && !p.mfrPage) return false;
  if (f.mfr === 'nopage' && !(p.mfrSite && !p.mfrPage)) return false;
  if (f.mfr === 'nosite' && p.mfrSite) return false;
  if (!yn(f.added, !!p.added_via)) return false;
  if (f.status === 'none' ? !!p.lifecycle : f.status && p.lifecycle !== f.status) return false;
  if (f.sitepage === 'any') { if ((state.dash.sites || []).every(x => p.sitePages?.[x.id])) return false; }
  else if (f.sitepage && p.sitePages?.[f.sitepage]) return false;
  for (const a of state.dash.attrFilters) {
    if (!attrActive(a)) continue;
    if (a.range) {
      const v = p.clean?.[a.key.slice(2)]?.n;
      if (v === null || v === undefined) return false;
      if (a.lo !== null && a.lo !== undefined && v < a.lo - 1e-9) return false;
      if (a.hi !== null && a.hi !== undefined && v > a.hi + 1e-9) return false;
    } else if (facetValue(p, a.key).toLowerCase() !== a.value.toLowerCase()) return false;
  }
  const min = f.min === '' ? null : Number(f.min);
  const max = f.max === '' ? null : Number(f.max);
  if (min !== null && Number.isFinite(min) && !(hasOwn && p.own >= min)) return false;
  if (max !== null && Number.isFinite(max) && !(hasOwn && p.own <= max)) return false;
  return true;
}

function setFilter(key, value) {
  state.dash.filters[key] = value;
  if (key === 'added') loadDashboard();
  paintFilters();
  renderDashSummary();
  renderDashTable();
}

function paintFilters() {
  if (!dashUI) return;
  const s = state.dash;
  const f = s.filters;
  const select = (key, label, options) => el('label', { class: 'field' },
    el('span', { text: label }),
    el('select', { 'aria-label': label, onchange: e => setFilter(key, e.target.value) },
      options.map(([value, text]) => el('option', { value, text, selected: f[key] === value }))));

  // product types found in the loaded products, most common first
  const counts = new Map();
  let untyped = 0;
  for (const p of s.products) {
    if (p.type) counts.set(p.type, (counts.get(p.type) || 0) + 1);
    else untyped++;
  }
  const types = [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const typeOpts = [['', 'All types'], ...types.map(([t, n]) => [t, `${t[0].toUpperCase()}${t.slice(1)} (${n})`])];
  if (untyped) typeOpts.push([NO_TYPE, `No type found (${untyped})`]);
  if (f.type && !typeOpts.some(o => o[0] === f.type)) typeOpts.push([f.type, f.type]);

  const priceIn = (key, label) => el('input', {
    type: 'number', min: '0', step: '0.01', inputmode: 'decimal', value: f[key], placeholder: label,
    'aria-label': `Our price ${label}`,
    oninput: debounce(e => setFilter(key, e.target.value.trim()), 300),
  });
  const n = activeFilterCount();
  const any = [['', 'Any'], ['yes', 'Yes'], ['no', 'No']];
  const sites = s.webSites || 0;
  const facets = buildFacets(s.products);

  // everyday filters are always shown; the rest open on request, and stay open while one of them is in use
  const rare = ['wholesale', 'own', 'min', 'max', 'equiv', 'pages', 'mfr', 'added', 'status', 'sitepage'].filter(k => f[k] !== '' && f[k] !== null).length + s.attrFilters.length;
  dashUI.filters.replaceChildren(
    el('div', { class: 'toolbar filter-bar' },
      select('undercut', 'Undercut', [['', 'Any'], ['either', 'Undercut (web or wholesale)'], ['web', 'Web lowest below median'], ['wholesale', 'Wholesale cheaper than us'], ['none', 'Not undercut']]),
      select('type', 'Product type', typeOpts),
      select('web', 'Website price', any),
      n ? el('button', {
        type: 'button', class: 'btn ghost small clear-filters',
        onclick: () => { s.filters = { ...EMPTY_FILTERS }; s.attrFilters = []; paintFilters(); renderDashSummary(); renderDashTable(); },
      }, `Clear ${n} filter${n === 1 ? '' : 's'}`) : null),
    el('details', { class: 'more-filters', open: dashUI.moreOpen || rare > 0, ontoggle: e => { if (dashUI) dashUI.moreOpen = e.currentTarget.open; } },
      el('summary', { text: `More filters${rare ? ` (${rare} on)` : ''}` }),
      el('div', { class: 'toolbar filter-bar' },
      select('wholesale', 'Wholesale price', any),
      select('own', 'Our price', any),
      el('div', { class: 'field' },
        el('span', { text: 'Our price range' }),
        el('div', { class: 'range' }, priceIn('min', 'from'), el('span', { class: 'muted', text: '–' }), priceIn('max', 'to'))),
      select('equiv', 'Equivalents', any),
      select('pages', `Pages indexed (${sites} site${sites === 1 ? '' : 's'})`, [['', 'Any'], ['none', 'None'], ['some', 'Some sites'], ['all', 'Every site']]),
      select('mfr', 'Manufacturer page', [['', 'Any'], ['page', 'Found'], ['nopage', 'Missing (site saved)'], ['nosite', 'No manufacturer website']]),
      select('added', 'Added from a feed or site', any),
      select('status', 'Product status', [['', 'Any'], ['none', 'Normal (no status)'], ...LIFECYCLES]),
      select('sitepage', 'Missing website page', [['', 'Any'], ['any', 'Missing on any site'], ...(s.sites || []).map(x => [String(x.id), `Missing on ${x.name}`])])),
      attrFilterBar(facets)));
}

// filters made from the products' own attributes: pick an attribute, then one of the values the products have
function attrFilterBar(facets) {
  const s = state.dash;
  const byKey = new Map(facets.map(f => [f.key, f]));
  const used = new Set(s.attrFilters.map(a => a.key));
  const rows = s.attrFilters.map((a, i) => {
    const f = byKey.get(a.key);
    const label = f ? f.label : a.key.slice(2);
    if (a.range) return f && f.range ? rangeFilter(a, f, i) : null;
    const opts = f ? facetOptions(f) : [];
    if (a.value && !opts.some(o => o[0] === a.value)) opts.push([a.value, 0]);
    return el('div', { class: 'field attr-filter' },
      el('span', { text: label }),
      el('div', { class: 'range' },
        el('select', {
          'aria-label': label,
          onchange: e => { a.value = e.target.value; paintFilters(); renderDashSummary(); renderDashTable(); },
        }, [el('option', { value: '', text: `Any ${label.toLowerCase()}`, selected: a.value === '' }),
          ...opts.map(([v, c]) => el('option', { value: v, text: c ? `${v} (${c})` : v, selected: a.value === v }))]),
        el('button', {
          type: 'button', class: 'btn ghost small', 'aria-label': `Remove ${label} filter`,
          onclick: () => { s.attrFilters.splice(i, 1); paintFilters(); renderDashSummary(); renderDashTable(); },
        }, '×')));
  });
  const free = facets.filter(f => !used.has(f.key));
  const add = free.length
    ? el('label', { class: 'field' },
      el('span', { text: 'Filter by product attribute' }),
      el('select', {
        'aria-label': 'Add an attribute filter',
        onchange: e => {
          if (!e.target.value) return;
          const f = byKey.get(e.target.value);
          s.attrFilters.push(f && f.range ? { key: f.key, range: true, lo: null, hi: null } : { key: e.target.value, value: '' });
          paintFilters();
        },
      }, [el('option', { value: '', text: '+ Add attribute filter…' }),
        ...free.map(f => el('option', { value: f.key, text: f.range
          ? `${f.label}${f.range.unit ? ` (${f.range.unit})` : ''}: slider, ${f.n} products`
          : `${f.label} (${f.n} products, ${f.values.size} values)` }))]))
    : null;
  if (!rows.length && !add) return el('p', { class: 'muted small', text: 'No product attributes to filter on yet: specs and custom columns appear here once products have them.' });
  return el('div', { class: 'toolbar filter-bar attr-filters' }, ...rows.filter(Boolean), add);
}

// nice slider step for a numeric attribute: 1 for whole numbers, otherwise about 1/200 of the range
function sliderStep(r) {
  if (r.ints) return 1;
  const span = r.max - r.min;
  return Math.max(Number('1e' + Math.floor(Math.log10(span / 200))), 1e-6);
}

// min/max slider (plus exact boxes) for a numeric attribute; the unit comes from the cleaned data
function rangeFilter(a, f, i) {
  const s = state.dash;
  const { min, max, unit } = f.range;
  const step = sliderStep(f.range);
  const dec = Math.max(0, Math.ceil(-Math.log10(step)));
  const snap = v => Math.min(max, Math.max(min, Number(Number(v).toFixed(dec))));
  const u = unit ? ` ${unit}` : '';
  const out = el('div', { class: 'muted small range-out' });
  const refresh = () => {
    const lo = a.lo ?? min, hi = a.hi ?? max;
    out.textContent = `${fmtNum(lo)}${u} – ${fmtNum(hi)}${u}`;
  };
  const apply = debounce(() => { renderDashSummary(); renderDashTable(); }, 150);
  const mk = (type, key) => {
    const input = el('input', { type, min, max, step, 'aria-label': `${f.label} ${key === 'lo' ? 'minimum' : 'maximum'}${u}`, value: a[key] ?? (key === 'lo' ? min : max) });
    input.addEventListener('input', () => {
      if (input.value === '' && type === 'number') { a[key] = null; refresh(); apply(); return; }
      let v = snap(input.value);
      if (key === 'lo') v = Math.min(v, a.hi ?? max); else v = Math.max(v, a.lo ?? min);
      a[key] = (key === 'lo' ? v <= min : v >= max) ? null : v;
      if (type === 'range') { /* the number boxes follow the sliders */ for (const o of box.querySelectorAll('input[type=number]')) if (o.dataset.k === key) o.value = a[key] ?? (key === 'lo' ? min : max); }
      else for (const o of box.querySelectorAll('input[type=range]')) if (o.dataset.k === key) o.value = a[key] ?? (key === 'lo' ? min : max);
      refresh(); apply();
    });
    input.dataset.k = key;
    return input;
  };
  const box = el('div', { class: 'field attr-filter range-filter' },
    el('span', { text: `${f.label}${unit ? ` (${unit})` : ''}` }),
    el('div', { class: 'range' },
      mk('number', 'lo'), el('span', { class: 'muted', text: '–' }), mk('number', 'hi'),
      el('button', {
        type: 'button', class: 'btn ghost small', 'aria-label': `Remove ${f.label} filter`,
        onclick: () => { s.attrFilters.splice(i, 1); paintFilters(); renderDashSummary(); renderDashTable(); },
      }, '×')),
    el('div', { class: 'dual-range' }, mk('range', 'lo'), mk('range', 'hi')),
    out);
  refresh();
  return box;
}

async function loadDashboard() {
  const s = state.dash;
  const seq = ++s.req;
  try {
    const data = await api('/api/dashboard?' + qs({
      day: s.day, q: s.q, brand: s.brand, all: s.includeNoPrice ? '1' : '', added: s.filters.added === 'yes' ? '1' : '',
    }));
    if (seq !== s.req || !dashUI) return;
    s.products = data.products || [];
    s.columns = data.columns || [];
    s.webSites = data.webSites || 0;
    s.sites = data.sites || [];
    s.truncated = !!data.truncated;
    s.priceDay = data.priceDay || null;
    FILTER_LABELS.sitepage = Object.fromEntries([['any', 'missing a page on some site'], ...s.sites.map(x => [String(x.id), `no page on ${x.name}`])]);
    ensurePageCols();
    paintFilters();
    renderDashSummary();
    renderDashTable();
  } catch (e) {
    if (seq === s.req) notify('error', e.message, e.details);
  }
}


// search the saved manufacturers and pick one; the manufacturer's website comes with it, so no address is typed.
// returns { node, get() } where get() is the picked manufacturer (or null)
function manufacturerPicker(initialBrand, onChange0) {
  let all = [], picked = null;
  const api0 = {};
  const onChange = m => { if (onChange0) onChange0(m); if (api0.onChange) api0.onChange(m); };
  const input = el('input', { type: 'search', placeholder: 'Search manufacturers…', 'aria-label': 'Search manufacturers', autocomplete: 'off' });
  const status = el('p', { class: 'small muted', role: 'status', text: 'Loading manufacturers…' });
  const results = el('div', { class: 'stack-form', role: 'listbox', 'aria-label': 'Manufacturers', style: 'max-height:14rem;overflow:auto;gap:.25rem' });
  const choose = m => {
    picked = m;
    input.value = m.brand;
    status.textContent = m.isNew ? `Selected ${m.brand} (new manufacturer, no website needed).` : m.domain ? `Selected ${m.brand} (${m.domain}).` : `Selected ${m.brand}. It has no website saved yet; add one on the References tab.`;
    draw();
    if (onChange) onChange(m);
  };
  function draw() {
    const q = input.value.trim().toLowerCase();
    const hits = all.filter(m => !q || m.brand.toLowerCase().includes(q) || (m.domain || '').toLowerCase().includes(q)).slice(0, 50);
    const typed = input.value.trim();
    if (typed && !all.some(m => m.brand.toLowerCase() === typed.toLowerCase())) hits.push({ id: 'new:' + typed, brand: typed, domain: '', isNew: true });
    results.replaceChildren(...(hits.length ? hits.map(m => el('button', {
      type: 'button', role: 'option', class: 'btn ghost', 'aria-selected': picked && picked.id === m.id ? 'true' : 'false',
      style: 'text-align:left;justify-content:flex-start',
      onclick: () => choose(m),
    }, picked && picked.id === m.id ? '✓ ' : '', m.isNew ? `Add “${m.brand}” as a new manufacturer` : m.brand, m.isNew ? '' : m.domain ? ` · ${m.domain}` : ' · no website saved')) : [el('p', { class: 'small muted', text: all.length ? 'Type a name to add a new manufacturer.' : 'Type a name to add a new manufacturer.' })]));
  }
  input.addEventListener('input', () => { if (picked && input.value.trim() !== picked.brand) { picked = null; if (onChange) onChange(null); status.textContent = 'Pick a manufacturer from the list.'; } draw(); });
  api('/api/manufacturers').then(r => {
    all = (r.manufacturers || []).slice();
    // brands already on products but without a saved manufacturer (e.g. ASUS, Gigabyte) are offered too
    const have = new Set(all.map(m => m.brand.toLowerCase()));
    for (const b of (state.dash.brands?.brands || [])) {
      const n = (b.brand || '').trim();
      if (n && !have.has(n.toLowerCase())) { have.add(n.toLowerCase()); all.push({ id: 'brand:' + n, brand: n, domain: '' }); }
    }
    all.sort((a, b) => a.brand.localeCompare(b.brand));
    const cur = initialBrand && all.find(m => m.brand.toLowerCase() === initialBrand.trim().toLowerCase());
    if (cur) choose(cur); else { status.textContent = 'Pick a manufacturer from the list.'; draw(); }
  }).catch(e => { status.textContent = `Could not load manufacturers: ${e.message}`; });
  return Object.assign(api0, { node: el('div', { class: 'stack-form' }, input, status, results), input, get: () => picked });
}

// the server takes 5,000 products at a time; adds up the counts of the answers
async function inChunks(ids, size, send) {
  let last = {}, n = 0;
  for (let i = 0; i < ids.length; i += size) { last = await send(ids.slice(i, i + size)); n += last.retagged ?? last.updated ?? 0; }
  return { ...last, n };
}

// set the brand (manufacturer) on every product the table currently shows, picked from the saved manufacturers
async function openRetagModal() {
  const rows = visibleProducts();
  if (!rows.length) { notify('error', 'No products shown to retag.'); return; }
  const btn = el('button', { type: 'submit', class: 'btn', disabled: true }, `Retag ${rows.length} product${rows.length === 1 ? '' : 's'}`);
  const picker = manufacturerPicker('', m => { btn.disabled = !m; });
  const form = el('form', {
    class: 'stack-form',
    onsubmit: async e => {
      e.preventDefault();
      const m = picker.get();
      if (!m) return;
      btn.disabled = true;
      try {
        const r = await inChunks(rows.map(p => p.id), 5000, ids => api('/api/products/retag', { method: 'POST', body: { ids, brand: m.brand } }));
        closeRefModal();
        notify('ok', `${r.n} product${r.n === 1 ? '' : 's'} now tagged ${r.brand}.`);
        loadBrands();
        loadDashboard();
      } catch (ex) { notify('error', ex.message, ex.details); btn.disabled = false; }
    },
  },
  el('p', { class: 'small', text: `Sets the manufacturer on the ${rows.length} product${rows.length === 1 ? '' : 's'} the table shows now (${filterLabel() || 'no filters'}). Search and pick one, or type a new name to add it; no website address is needed. Pages found automatically on the old brand’s site are cleared; pages you set by hand are kept.` }),
  picker.node,
  el('div', { class: 'actions' }, btn));
  openRefModal('Retag products', form);
  picker.input.focus();
}

// set (or clear) the product status on every product the table shows
function openStatusModal() {
  const rows = visibleProducts();
  if (!rows.length) { notify('error', 'No products shown.'); return; }
  const sel = el('select', { 'aria-label': 'Product status' },
    el('option', { value: '', text: 'Normal (clear status)' }),
    LIFECYCLES.map(([v, t]) => el('option', { value: v, text: t })));
  const btn = el('button', { type: 'submit', class: 'btn' }, `Set on ${rows.length} product${rows.length === 1 ? '' : 's'}`);
  const form = el('form', {
    class: 'stack-form',
    onsubmit: async e => {
      e.preventDefault();
      btn.disabled = true;
      try {
        const r = await inChunks(rows.map(p => p.id), 5000, ids => api('/api/products/lifecycle', { method: 'POST', body: { ids, status: sel.value } }));
        closeRefModal();
        notify('ok', `${r.n} product${r.n === 1 ? '' : 's'} set to ${sel.value ? lifecycleLabel(sel.value) : 'normal'}.`);
        loadDashboard();
      } catch (ex) { notify('error', ex.message, ex.details); btn.disabled = false; }
    },
  },
  el('p', { class: 'small', text: `Sets the status on the ${rows.length} product${rows.length === 1 ? '' : 's'} the table shows now (${filterLabel() || 'no filters'}). Status is only ever changed by you; feeds and sites never touch it.` }),
  el('label', { class: 'field' }, el('span', { text: 'Status' }), sel),
  el('div', { class: 'actions' }, btn));
  openRefModal('Set product status', form);
}

async function loadBrands() {
  try {
    const r = await api('/api/brands');
    state.dash.brands = r;
    if (r.noBrandValue) state.dash.noBrandValue = r.noBrandValue;
    paintBrandSelect();
  } catch (e) {
    notify('error', `Brands: ${e.message}`);
  }
}

function paintBrandSelect() {
  if (!dashUI) return;
  const s = state.dash;
  const r = s.brands;
  const opts = [el('option', { value: '', text: r ? 'All brands' : 'All brands (loading…)' })];
  for (const b of r?.brands || []) opts.push(el('option', { value: b.brand, text: `${b.brand} (${b.n})` }));
  if (r?.noBrand) opts.push(el('option', { value: s.noBrandValue, text: `No brand (${r.noBrand})` }));
  // keep a chosen brand selectable even before the list arrives
  if (s.brand && !opts.some(o => o.value.toLowerCase() === s.brand.toLowerCase())) {
    opts.push(el('option', { value: s.brand, text: s.brand }));
  }
  dashUI.brandSelect.replaceChildren(...opts);
  const match = opts.find(o => o.value.toLowerCase() === s.brand.toLowerCase());
  dashUI.brandSelect.value = match ? match.value : '';
}

function setBrand(brand) {
  state.dash.brand = brand || '';
  paintBrandSelect();
  loadDashboard();
}

// products the bulk pull will cover: exactly the rows the table shows
function visibleProducts() {
  return state.dash.products.filter(passesFilters);
}

function filterLabel() {
  const s = state.dash;
  const parts = [];
  if (s.brand) parts.push(s.brand === s.noBrandValue ? 'no brand' : s.brand);
  if (s.q) parts.push(`“${s.q}”`);
  const f = s.filters;
  for (const [k, v] of Object.entries(f)) {
    if (v === '' || k === 'min' || k === 'max') continue;
    parts.push(k === 'type' ? (v === NO_TYPE ? 'no type' : v) : (FILTER_LABELS[k]?.[v] || v));
  }
  for (const a of s.attrFilters) {
    if (!attrActive(a)) continue;
    parts.push(a.range ? `${a.key.slice(2)}: ${a.lo ?? 'min'}–${a.hi ?? 'max'}` : `${a.key.slice(2)}: ${a.value}`);
  }
  if (f.min !== '' || f.max !== '') parts.push(`our price ${f.min || '0'}–${f.max || '∞'}`);
  return parts.length ? parts.join(', ') : 'all shown products';
}

// products in the table still to pull in this round
function pullQueue() {
  if (pull.day !== todayStr()) { pull.day = todayStr(); pull.pulled.clear(); }
  const list = visibleProducts();
  return { list, ids: list.map(p => p.id).filter(id => !pull.pulled.has(id)) };
}

function paintBulk() {
  if (!dashUI) return;
  const q = pullQueue();
  const n = q.list.length;
  const left = q.ids.length;
  const next = Math.min(PULL_BATCH, left);
  const head = el('div', { class: 'section-head' },
    el('div', {},
      el('h2', { text: 'Website prices' }),
      el('p', { class: 'muted small', text:
        `Checks every competitor website for the products in the table, ${PULL_BATCH} products per press.` }),
      el('details', { class: 'how small muted' },
        el('summary', { text: 'How it avoids blocks' }),
        el('ul', {},
          el('li', { text: 'One request at a time per site, with a random 5 to 10 second wait before each one (longer when the site asks for it, or after it has pushed back).' }),
          el('li', { text: 'A site gets a limited number of requests a day, and fewer after it has pushed back.' }),
          el('li', { text: 'A price from the last 3 days is reused, and a product not found recently is not looked for again.' }),
          el('li', { text: 'A site that says stop is left alone until its pause ends.' })))),
    pull.running
      ? el('button', { type: 'button', class: 'btn danger', disabled: pull.stop, onclick: () => { pull.stop = true; paintBulk(); } },
        pull.stop ? 'Stopping…' : 'Stop')
      : el('div', { class: 'actions' },
        left < n
          ? el('button', { type: 'button', class: 'btn ghost', onclick: () => { pull.pulled.clear(); paintBulk(); } }, 'Start over')
          : null,
        el('button', { type: 'button', class: 'btn', disabled: !left, onclick: startBulkPull },
          !n ? 'No products shown'
            : !left ? `All ${n} products pulled`
            : `Pull next ${next} product${next === 1 ? '' : 's'} (${left} of ${n} left)`)));

  const body = [];
  if (pull.total) {
    const pct = Math.round((pull.done / pull.total) * 100);
    body.push(
      el('div', { class: 'muted small', text: `${pull.running ? 'Pulling' : 'Last pull'}: ${pull.label}` }),
      el('progress', { class: 'pull-progress', max: pull.total, value: pull.done, 'aria-label': 'Pull progress' }),
      el('div', { class: 'small', text:
        `${pull.done} of ${pull.total} checks (${pct}%) · ${pull.priced} priced (${pull.reused || 0} from the last 3 days) · ${pull.failed} not found · ${pull.skipped || 0} skipped without asking the site` }),
      el('ul', { class: 'lanes small' }, pull.lanes.map(l => el('li', {},
        el('strong', { text: l.name }), ' ',
        l.blocked
          ? el('span', { class: 'bad', text: `${stopText(l)}; skipped the rest` })
          : el('span', { class: 'muted', text: `${l.done}/${l.total} · ${l.priced} priced · ${l.indexed} new pages` })))));
    if (pull.running) body.push(el('p', { class: 'muted small', text: 'Keep this tab open while it runs. Every site waits 5 to 10 seconds between requests, so 20 products take a few minutes.' }));
  }
  dashUI.bulk.replaceChildren(head, ...body);
}

const stopText = l => (l.limit ? 'today’s limit for this site is reached, carry on tomorrow'
  : `paused by the site${l.blocked === true ? '' : ` until ${fmtWhen(l.blocked)}`}`);

async function startBulkPull() {
  if (pull.running) return;
  const q = pullQueue();
  const byId = new Map(q.list.map(p => [p.id, p]));
  const batchIds = q.ids.slice(0, PULL_BATCH);
  const products = batchIds.map(id => byId.get(id)).filter(Boolean);
  if (!products.length) return;
  pull.running = true; // set before the first wait, so a double press cannot start two runs
  let comps;
  try {
    comps = (await api('/api/competitors')).filter(c => c.kind === 'web' && String(c.domain || '').trim());
  } catch (e) {
    pull.running = false;
    notify('error', e.message);
    return;
  }
  if (!comps.length) {
    pull.running = false;
    notify('warn', 'No website competitors with a domain yet. Add them on the References page (Retail website feeds tab).');
    return;
  }
  Object.assign(pull, {
    running: true, stop: false, done: 0, priced: 0, indexed: 0, failed: 0, skipped: 0, reused: 0, errors: [],
    total: products.length * comps.length,
    label: `${products.length} of ${q.list.length} products (${filterLabel()}) × ${comps.length} sites`,
    lanes: comps.map(c => ({ id: c.id, name: c.name, done: 0, total: products.length, priced: 0, indexed: 0, failed: 0, blocked: null })),
  });
  paintBulk();

  // one lane per site, run side by side; each lane checks one product at a time so a site sees one request at a time
  const finished = products.map(() => new Set());   // sites that gave an answer per product; it leaves the queue once every site has
  await Promise.all(pull.lanes.map(async (lane, li) => {
    await laneStart(li);
    let misses = 0;
    for (const i of shuffled(products.length)) {
      const p = products[i];
      if (pull.stop || lane.blocked) break;
      await missPause(misses);
      if (pull.stop) break;
      let r;
      try {
        r = await api('/api/check', { method: 'POST', body: { product_id: p.id, competitor_id: lane.id, bulk: true } });
      } catch (e) {
        r = { error: e.message, later: !e.status }; // no answer from the app itself: asked again next time
        if (e.status === 401) pull.stop = true;
      }
      lane.done++;
      pull.done++;
      if (r && r.blocked) {
        lane.blocked = r.until || true;
        lane.limit = !!r.limit;
        pull.done += lane.total - lane.done; // the rest of this site is skipped
      } else if (r && r.skipped) {
        // nothing was asked of the site: not a failure, and no reason to slow down
        pull.skipped = (pull.skipped || 0) + 1;
      } else if (r && r.price !== null && r.price !== undefined) {
        lane.priced++; pull.priced++;
        if (r.indexed) { lane.indexed++; pull.indexed++; }
        if (r.method === 'already-today' || r.method === 'recent') pull.reused = (pull.reused || 0) + 1;
      } else {
        lane.failed++; pull.failed++;
        pull.errors.push(`${lane.name} · ${p.sku || nameOfProduct(p) || p.id}: ${r?.error || 'no price found'}`);
      }
      if (!(r && (r.skipped || r.method === 'already-today' || r.method === 'recent'))) misses = r && r.price !== null && r.price !== undefined ? 0 : misses + 1;
      if (!r?.blocked && !r?.later) finished[i].add(lane.id);
      paintBulk();
    }
  }));

  // a product counts as pulled once every site that was not paused has checked it
  const open = pull.lanes.filter(l => !l.blocked);
  products.forEach((p, i) => { if (open.length && open.every(l => finished[i].has(l.id))) pull.pulled.add(p.id); });
  const left = pullQueue().ids.length;
  const stopped = pull.stop;
  pull.running = false;
  pull.stop = false;
  paintBulk();
  notify(pull.failed ? 'warn' : 'ok',
    `${stopped ? 'Stopped' : 'Batch done'}: ${pull.priced} prices, ${pull.indexed} new product pages, ${pull.failed} not found.` +
      (left ? ` ${left} products left: press the button again for the next batch.` : ''),
    pull.errors.slice(0, 50));
  if (dashUI) loadDashboard();
}

function summaryCard(label, value, tone, onclick) {
  return el(onclick ? 'button' : 'div', { class: `card ${tone || ''}`, ...(onclick ? { type: 'button', onclick } : {}) },
    el('div', { class: 'card-label', text: label }),
    el('div', { class: 'card-value', text: String(value) }));
}

function renderDashSummary() {
  if (!dashUI) return;
  const list = visibleProducts();
  const webU = list.filter(p => p.webUndercut).length;
  const wlU = list.filter(p => p.wholesaleUndercut).length;
  const doubts = list.reduce((n, p) => n + (p.doubts || 0), 0);
  const from = state.dash.priceDay;
  dashUI.note.textContent = from && !sameDay(from, state.dash.day)
    ? `Our feed has no prices for ${dayText(state.dash.day)}. Showing the newest: ${dayText(from)}.` : '';
  dashUI.cards.replaceChildren(
    summaryCard('Products', (list.length === state.dash.products.length ? list.length : `${list.length} of ${state.dash.products.length}`) + (state.dash.truncated ? ' (list capped: narrow with brand or search)' : '')),
    summaryCard('Web lowest below median', webU, webU ? 'bad' : ''),
    summaryCard('Undercut on wholesale', wlU, wlU ? 'bad' : ''),
    summaryCard('Matches to check', doubts, doubts ? 'warn' : '', () => openReview()));
}

function sortRows(rows) {
  const { key, dir } = state.dash.sort;
  const col = allCols().find(c => c.key === key) || DASH_COLS.find(c => c.key === 'name');
  return rows.slice().sort((a, b) => {
    const va = col.get(a);
    const vb = col.get(b);
    const na = va === null || va === undefined || va === '';
    const nb = vb === null || vb === undefined || vb === '';
    if (na && nb) return 0;
    if (na) return 1;       // blanks always last
    if (nb) return -1;
    if (typeof va === 'string') return va.localeCompare(vb) * dir;
    return (va - vb) * dir;
  });
}

function goProduct(p) {
  location.hash = `#/product/${encodeURIComponent(p.id)}?day=${state.dash.day}`;
}

function renderDashTable() {
  const s = state.dash;
  if (!dashUI) return;
  const allRows = sortRows(visibleProducts());
  const cols = visibleCols();
  // a different filter, sort or product count starts again on page 1
  const sig = `${filterLabel()}|${s.sort.key}|${s.sort.dir}|${allRows.length}`;
  if (sig !== s.pageSig) { s.pageSig = sig; s.page = 1; }
  const pages = Math.max(1, Math.ceil(allRows.length / s.pageSize));
  s.page = Math.min(Math.max(1, s.page), pages);
  const rows = allRows.slice((s.page - 1) * s.pageSize, s.page * s.pageSize);
  const pager = () => {
    if (allRows.length <= 25) return null;
    const go = n => { s.page = n; renderDashTable(); };
    const size = el('select', { 'aria-label': 'Rows per page', onchange: e => { s.pageSize = +e.target.value; s.page = 1; renderDashTable(); } },
      [50, 100, 250, 500].map(n => el('option', { value: String(n), text: `${n} per page`, selected: n === s.pageSize })));
    return el('div', { class: 'picker-row pager' },
      el('button', { type: 'button', class: 'btn ghost small', disabled: s.page <= 1, onclick: () => go(s.page - 1) }, '‹ Prev'),
      el('span', { class: 'muted small', text: ` Page ${s.page} of ${pages} · ${(s.page - 1) * s.pageSize + 1}–${Math.min(s.page * s.pageSize, allRows.length)} of ${allRows.length} ` }),
      el('button', { type: 'button', class: 'btn ghost small', disabled: s.page >= pages, onclick: () => go(s.page + 1) }, 'Next ›'),
      size);
  };

  const head = el('tr', {}, cols.map(c => {
    const active = s.sort.key === c.key;
    return el('th', {
      class: c.num ? 'num' : '',
      'aria-sort': active ? (s.sort.dir > 0 ? 'ascending' : 'descending') : 'none',
    },
      el('button', {
        type: 'button',
        class: 'sort',
        onclick: () => {
          if (s.sort.key === c.key) s.sort.dir *= -1;
          else s.sort = { key: c.key, dir: c.attr && c.num ? -1 : 1 };
          renderDashTable();
        },
      }, c.label, active ? el('span', { 'aria-hidden': 'true', text: s.sort.dir > 0 ? ' ▲' : ' ▼' }) : null));
  }));

  const body = rows.length
    ? rows.map(p => el('tr', {
      class: 'clickable',
      tabindex: '0',
      onclick: e => { if (!e.target.closest('a, button, input')) goProduct(p); },
      onkeydown: e => { if (e.key === 'Enter' && e.target === e.currentTarget) goProduct(p); },
    }, cols.map(c => c.cell(p))))
    : [el('tr', {}, el('td', { colspan: cols.length, class: 'empty', text: 'No products match.' }))];

  dashUI.picker.replaceChildren(el('div', { class: 'picker-row' }, columnPicker(),
    el('button', { type: 'button', class: 'btn ghost small', title: 'Tidy spec values and read numbers with units', onclick: openCleanup }, 'Clean up data')));

  dashUI.table.replaceChildren(...[pager(),
    el('table', { class: 'data' }, el('thead', {}, head), el('tbody', {}, body)), pager()].filter(Boolean));
  paintBulk();
}

// ---------- matches to check: pages that may be a different product ----------
async function answerMatch(item, right) {
  await api('/api/matches/review', { method: 'POST', body: { product_id: numOrStr(item.product_id), competitor_id: numOrStr(item.competitor_id), url: item.url, right } });
}

// one match at a time is quick to judge from its reason, price and link; nothing is requested from any shop
async function openReview(productId = null) {
  let changed = false;
  const body = el('div', {}, el('p', { class: 'muted', text: 'Loading…' }));
  openRefModal('Matches to check', body, { wide: true, onClose: () => { if (changed) { if (dashUI && parseHash().path === '/') loadDashboard(); else render(); } } });
  let items;
  try {
    items = (await api('/api/matches/review')).items.filter(i => productId === null || String(i.product_id) === String(productId));
  } catch (e) {
    body.replaceChildren(el('p', { class: 'recipe-msg bad', text: e.message }));
    return;
  }
  const count = el('p', { class: 'small', role: 'status' });
  const paint = () => { count.textContent = items.length ? `${items.length} to check. Their prices are left out of the dashboard until you answer.` : 'Nothing to check.'; };
  paint();
  const rows = items.map(i => {
    const buttons = [true, false].map(right => el('button', {
      type: 'button', class: `btn small ${right ? 'ghost' : 'danger'}`,
      onclick: async () => {
        buttons.forEach(b => { b.disabled = true; });
        try {
          await answerMatch(i, right);
          changed = true;
          items = items.filter(x => x !== i);
          tr.remove();
          paint();
        } catch (e) {
          count.textContent = e.message;
          buttons.forEach(b => { b.disabled = false; });
        }
      },
    }, right ? 'Same product' : 'Wrong'));
    let path = i.url;
    try { path = decodeURIComponent(new URL(i.url).pathname); } catch {}
    const link = safeUrl(i.url);
    const tr = el('tr', {},
      el('td', {}, el('strong', { text: i.sku || '' }), el('div', { class: 'small muted', text: i.label || '' })),
      el('td', {}, el('div', { text: i.site }), link ? el('a', { class: 'small', href: link, target: '_blank', rel: 'noopener noreferrer', text: path }) : null),
      el('td', { class: 'num', text: money(i.own) }),
      el('td', { class: 'num', text: money(i.price) }),
      el('td', { class: 'small', text: i.reason }),
      el('td', {}, el('div', { class: 'actions nowrap' }, buttons)));
    return tr;
  });
  body.replaceChildren(...[
    el('p', { class: 'muted small', text: 'These pages were matched automatically but may be an accessory, another model or a used item. Open the link if you are not sure. “Same product” keeps the page for good. “Wrong” removes it with its price and never uses it for this product again.' }),
    count,
    rows.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'data compact' },
      el('thead', {}, el('tr', {}, ['Our product', 'Page', 'Our price', 'Their price', 'Why', ''].map((h, k) => el('th', { class: k === 2 || k === 3 ? 'num' : '', text: h })))),
      el('tbody', {}, rows))) : null].filter(Boolean));
}

/* ==========================================================================
   Product page
   ========================================================================== */

function dataTable(headers, rows) {
  return el('div', { class: 'table-wrap' },
    el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, headers.map((h, i) =>
        el('th', { class: i > 0 && h !== 'Competitor' && h !== 'Link' && h !== 'Page' && h !== 'Checked' ? 'num' : '', text: h })))),
      el('tbody', {}, rows)));
}

function competitorRows(comps, kind, todayMap) {
  const out = new Map();
  for (const c of comps) {
    if (c.kind !== kind) continue;
    out.set(String(c.id), { id: c.id, name: c.name, domain: c.domain || null, entry: null });
  }
  for (const [cid, e] of todayMap) {
    const row = out.get(cid) || { id: e.competitor_id, name: e.name, domain: e.domain || null, entry: null };
    row.entry = e;
    out.set(cid, row);
  }
  return [...out.values()];
}

const medianOf = arr => {
  const s = arr.slice().sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// The page for this product on one website: shown with how it was found, and settable by hand.
// A manually set page is used directly by every pull and is never replaced automatically.
function pageCell(productId, comp, url, indexed) {
  const td = el('td', {});
  const show = () => {
    const edit = el('button', { type: 'button', class: 'linkish small' }, indexed ? 'Edit page' : 'Set page');
    edit.addEventListener('click', editor);
    const find = el('button', { type: 'button', class: 'linkish small' }, 'Find via search');
    find.addEventListener('click', () => openPageSearch(productId, comp, indexed, () => render()));
    td.replaceChildren(...[
      url ? el('a', { href: url, target: '_blank', rel: 'noopener noreferrer', title: url, text: hostOf(url) }) : null,
      indexed
        ? el('div', { class: 'muted small', title: indexed.url, text: indexed.manual ? 'set manually' : 'page indexed' })
        : null,
      el('div', {}, edit, ' ', find)].filter(Boolean));
  };
  const save = async (value, btn) => {
    btn.disabled = true;
    try {
      const path = `/api/products/${encodeURIComponent(productId)}/pages/${encodeURIComponent(comp.id)}`;
      const r = value
        ? await api(path, { method: 'PUT', body: { url: value } })
        : await api(path, { method: 'DELETE' });
      notify('ok', value
        ? `${comp.name}: page set. Pulls now read ${r.url}`
        : `${comp.name}: page cleared. The next pull searches the site again.`);
      render();
    } catch (err) {
      notify('error', `${comp.name}: ${err.message}`);
      btn.disabled = false;
    }
  };
  const editor = () => {
    const input = el('input', {
      type: 'url',
      value: indexed?.url || '',
      placeholder: `https://${(comp.domain || '').replace(/^https?:\/\//, '').replace(/\/+$/, '')}/…`,
      'aria-label': `Page URL on ${comp.name}`,
    });
    const saveBtn = el('button', { type: 'button', class: 'btn small' }, 'Save');
    const clearBtn = el('button', { type: 'button', class: 'btn ghost small' }, 'Clear');
    const cancelBtn = el('button', { type: 'button', class: 'linkish small' }, 'Cancel');
    saveBtn.addEventListener('click', () => {
      const v = input.value.trim();
      if (v) save(v, saveBtn);
      else input.focus();
    });
    clearBtn.addEventListener('click', () => save('', clearBtn));
    cancelBtn.addEventListener('click', show);
    input.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') saveBtn.click();
      if (ev.key === 'Escape') show();
    });
    td.replaceChildren(input, el('div', { class: 'page-edit-actions' }, ...[saveBtn, indexed ? clearBtn : null, cancelBtn].filter(Boolean)));
    input.focus();
  };
  show();
  return td;
}

async function viewProduct(match, params) {
  const id = decodeURIComponent(match[1]);
  const day = params.get('day') || todayStr();
  const data = await api(`/api/products/${encodeURIComponent(id)}?` + qs({ day }));
  const product = data.product || {};
  const comps = data.competitors || [];

  // the newest row per competitor up to the day shown, if it is not too old (the dashboard uses the same limits)
  const fresh = (r, maxDays) => {
    const age = (Date.parse(day) - Date.parse(String(r.day).slice(0, 10))) / 86400000;
    return age >= 0 && age <= maxDays;
  };
  const latestBy = (rows, maxDays) => {
    const m = new Map();
    for (const r of rows || []) {
      if (!fresh(r, maxDays)) continue;
      const cur = m.get(String(r.competitor_id));
      if (!cur || String(r.day) >= String(cur.day)) m.set(String(r.competitor_id), r);
    }
    return m;
  };
  const ownRow = (data.own || []).filter(r => fresh(r, 30)).sort((a, b) => String(b.day).localeCompare(String(a.day)))[0];
  const ownPrice = ownRow ? ownRow.price : null;
  const hasOwn = ownPrice !== null && ownPrice !== undefined;

  const indexedBy = new Map((data.pages || []).map(pg => [String(pg.competitor_id), pg]));
  const rank = r => (r.entry?.price == null ? 2e12 : r.entry.doubt ? 1e12 : Number(r.entry.price));
  const webRows = competitorRows(comps, 'web', latestBy(data.web, 14))
    .filter(r => r.entry || r.domain)
    // cheapest first, then matches to check, then the sites without a price
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  const wlRows = competitorRows(comps, 'wholesale', latestBy(data.wholesale, 30));

  // ref: our price for wholesale, the median of today's website prices for websites
  const diffCell = (price, ref, title) => {
    const d = diffPct(price, ref);
    if (d === null) return el('td', { class: 'num muted', text: '—' });
    const tone = price < ref ? 'bad' : 'good';
    return el('td', { class: 'num' },
      el('span', { class: `badge ${tone}`, title, text: pctText(d) }));
  };

  // websites are compared with the median of the recent website prices (needs two or more), leaving out matches to check
  const webPrices = webRows.filter(r => !r.entry?.doubt).map(r => r.entry?.price).filter(v => v !== null && v !== undefined).map(Number);
  const webMedian = webPrices.length > 1 ? medianOf(webPrices) : null;

  // a page that may be another product: say why, and let one press settle it
  const withDoubt = (td, e, comp) => {
    if (!e?.doubt) return td;
    const box = el('div', { class: 'doubt small' }, el('div', { text: `Check this match: ${e.doubt}` }));
    const buttons = [true, false].map(right => el('button', {
      type: 'button', class: 'btn ghost small',
      onclick: async () => {
        buttons.forEach(b => { b.disabled = true; });
        try {
          await answerMatch({ product_id: id, competitor_id: comp.id, url: e.url }, right);
          notify('ok', `${comp.name}: ${right ? 'match kept' : 'page and price removed'}.`);
          render();
        } catch (ex) { notify('error', ex.message); buttons.forEach(b => { b.disabled = false; }); }
      },
    }, right ? 'Same product' : 'Wrong'));
    box.append(el('div', { class: 'page-edit-actions' }, buttons));
    return el('td', {}, ...td.childNodes, box);
  };

  const webTr = r => {
    const e = r.entry;
    const price = e?.price;
    const indexed = indexedBy.get(String(r.id));
    const url = safeUrl(e?.url) || safeUrl(indexed?.url);
    const btn = el('button', { type: 'button', class: 'btn ghost small' }, 'Check');
    btn.addEventListener('click', () => checkOne(id, r, btn));
    return el('tr', {},
      el('td', {}, el('div', { text: r.name }), r.domain ? el('div', { class: 'muted small', text: r.domain }) : null),
      el('td', { class: 'num' }, el('span', { class: 'price', text: money(price) })),
      e && price !== null && price !== undefined && !e.doubt
        ? diffCell(price, webMedian, 'Website price vs median of website prices')
        : el('td', { class: 'num muted', text: '—' }),
      withDoubt(pageCell(id, r, url, indexed), e, r),
      el('td', {}, el('span', { class: 'muted small', text: e?.checked_at ? fmtWhen(e.checked_at) : 'never' })),
      el('td', { class: 'num' }, btn));
  };

  const wlTr = r => {
    const price = r.entry?.price;
    return el('tr', {},
      el('td', {}, r.name),
      el('td', { class: 'num' }, el('span', { class: 'price', text: money(price) })),
      price !== null && price !== undefined ? diffCell(price, ownPrice, 'Competitor price vs ours') : el('td', { class: 'num muted', text: '—' }));
  };

  const checkAllBtn = el('button', { type: 'button', class: 'btn' }, 'Check all websites');
  checkAllBtn.addEventListener('click', () => checkAll(id, checkAllBtn));

  // Price history for our own feed.
  const hist = (data.own || [])
    .slice()
    .sort((a, b) => String(a.day).localeCompare(String(b.day)));
  let prev = null;
  const histRows = hist.map(r => {
    const ch = prev === null || r.price === null || r.price === undefined ? null : r.price - prev;
    prev = r.price;
    return { day: String(r.day).slice(0, 10), price: r.price, ch };
  }).reverse();

  const dayInput = el('input', {
    type: 'date',
    value: day,
    'aria-label': 'Day',
    onchange: e => {
      if (e.target.value) location.hash = `#/product/${encodeURIComponent(id)}?day=${e.target.value}`;
    },
  });

  const meta = (label, value) => el('div', {},
    el('dt', { text: label }),
    el('dd', { text: value || '—' }));

  return el('div', {},
    el('a', { class: 'back', href: '#/', text: '← Dashboard' }),
    el('section', { class: 'card-block' },
      el('div', { class: 'header-row' },
        el('div', {},
          el('h1', { text: nameOfProduct(product) || product.sku || `Product #${id}` }),
          el('dl', { class: 'meta' },
            meta('Brand', product.brand),
            meta('EAN', product.ean),
            meta('MPN', product.mpn),
            meta('SKU', product.sku))),
        el('div', {},
          el('label', { class: 'field' }, el('span', { text: 'Day' }), dayInput))),
      el('div', { class: 'ours' },
        el('div', { class: 'muted small', text: ownRow && !sameDay(ownRow.day, day) ? `Our price (newest, ${dayText(ownRow.day)})` : `Our price on ${day}` }),
        el('div', { class: 'big', text: hasOwn ? money(ownPrice) : 'No price' }))),

    el('section', { class: 'card-block' },
      el('div', { class: 'section-head' },
        el('h2', { text: 'Websites' }),
        checkAllBtn),
      el('p', { class: 'muted small', text: '“Check all” is gentle: it reuses recent prices and skips sites that never find our products. “Check” on one row always asks that site.' }),
      webRows.length
        ? el('div', {},
          el('p', { class: 'muted small', text: webMedian !== null
            ? `Median of ${webPrices.length} website prices: ${money(webMedian)}. Each website is compared with this median.`
            : 'Website prices are compared with their median once two or more websites have a price.' }),
          dataTable(['Competitor', 'Price', 'vs median', 'Page', 'Checked', ''], webRows.map(webTr)))
        : el('p', { class: 'muted', text: 'No web competitors with a domain yet. Add them on the References page (Retail website feeds tab).' })),

    el('section', { class: 'card-block' },
      el('h2', { text: 'Wholesale competitors' }),
      wlRows.length
        ? dataTable(['Competitor', 'Price', 'vs ours'], wlRows.map(wlTr))
        : el('p', { class: 'muted', text: 'No wholesale competitors yet.' })),

    productDetails(id, product, data),

    equivalentsSection(id, product, data, {
      own: hasOwn ? ownPrice : null,
      webLow: lowestOf(webRows.filter(r => !r.entry?.doubt).map(r => r.entry?.price)),
      wholesaleLow: lowestOf(wlRows.map(r => r.entry?.price)),
    }),

    customFieldsSection(id, data),

    el('section', { class: 'card-block' },
      el('h2', { text: 'Our price history' }),
      histRows.length
        ? dataTable(['Day', 'Price', 'Change'], histRows.map(h => el('tr', {},
          el('td', { text: h.day }),
          el('td', { class: 'num', text: money(h.price) }),
          el('td', { class: 'num', text: h.ch === null ? '—' : `${h.ch > 0 ? '+' : ''}${money(h.ch)}` }))))
        : el('p', { class: 'muted', text: 'No price history yet.' })));
}

async function checkOne(productId, comp, btn) {
  btn.disabled = true;
  btn.replaceChildren(spinner(), ' Checking…');
  try {
    const r = await api('/api/check', {
      method: 'POST',
      body: { product_id: numOrStr(productId), competitor_id: numOrStr(comp.id) },
    });
    if (r && r.blocked) throw new ApiError(stopText({ blocked: r.until || true, limit: r.limit }));
    if (r && r.error) throw new ApiError(String(r.error), r.tried);
    notify('ok', `${comp.name}: ${money(r.price)}` +
      (r.method === 'sitemap' ? ' (via sitemap)' : r.method === 'indexed' ? ' (indexed page)' : r.method === 'manual' ? ' (manually set page)' : r.method ? ` (via ${r.method})` : '') +
      (r.indexed ? ' · page indexed' : '') +
      (r.learned ? ' · recipe learned' : ''));
  } catch (e) {
    notify('error', `${comp.name}: ${e.message}`, e.details);
  }
  render();
}

const CHECK_ALL_LANES = 10;
async function checkAll(productId, btn) {
  btn.disabled = true;
  btn.replaceChildren(spinner(), ' Checking…');
  try {
    // one request per site, a few sites at a time: a single slow or failing site no longer holds up or breaks the rest
    const sites = (await api('/api/competitors')).filter(c => c.kind === 'web' && String(c.domain || '').trim());
    const results = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(CHECK_ALL_LANES, sites.length) }, async () => {
      while (next < sites.length) {
        const c = sites[next++];
        let r;
        try {
          r = await api('/api/check', { method: 'POST', body: { product_id: numOrStr(productId), competitor_id: c.id, bulk: true } });
        } catch (e) {
          if (e.status === 401) throw e;
          r = { error: e.message };
        }
        results.push({ name: c.name, ...r, error: r.blocked ? stopText({ blocked: r.until || true, limit: r.limit }) : r.error });
        btn.replaceChildren(spinner(), ` Checking ${results.length}/${sites.length}…`);
      }
    }));
    results.sort((a, b) => a.name.localeCompare(b.name));
    const priced = results.filter(x => !x.error && x.price !== null && x.price !== undefined).length;
    const left = results.filter(x => x.skipped).length;
    const failed = results.length - priced - left;
    notify(failed ? 'warn' : 'ok',
      `Checked ${results.length} websites: ${priced} priced, ${failed} without a price${left ? `, ${left} skipped without asking the site` : ''}.`,
      results.map(x => `${x.name}: ${x.price !== null && x.price !== undefined
        ? money(x.price)
        : [x.error || 'no price found', ...(x.tried || [])].join(' | ')}`));
  } catch (e) {
    notify('error', e.message, e.details);
  }
  render();
}

/* ==========================================================================
   Upload
   ========================================================================== */

const FIELDS = [
  ['ean', 'EAN / GTIN'],
  ['mpn', 'MPN'],
  ['sku', 'SKU'],
  ['name', 'Name'],
  ['brand', 'Brand'],
  ['price', 'Price'],
];

// Guess rules, tried in priority order. Each column is used at most once.
const RULES = {
  ean: { tests: [/gtin|barcode|ean|\bupc/i], exclude: null },
  mpn: { tests: [/\bmpn\b|manufacturer.?part|part.?(no|nr|number)|producer.?(code|part)|\bmodel\b/i], exclude: null },
  sku: { tests: [/\bsku\b|article|artikel|\bart\.?\s*(nr|no)|item.?(no|nr|number)|product.?code|^id$|code/i], exclude: null },
  name: { tests: [/title/i, /name|nazwa/i], exclude: /brand/i },
  brand: { tests: [/brand|manufacturer|vendor|marka|producer/i], exclude: null },
  price: { tests: [/^price$/i, /price|cena|pris|preis/i], exclude: /old|compare|rrp|msrp|list|regular|was/i },
};

function guessMapping(columns) {
  const used = new Set();
  const mapping = {};
  for (const key of ['ean', 'mpn', 'sku', 'name', 'brand', 'price']) {
    const rule = RULES[key];
    mapping[key] = '';
    for (const re of rule.tests) {
      const col = columns.find(c => !used.has(c) && re.test(c) && !(rule.exclude && rule.exclude.test(c)));
      if (col) {
        mapping[key] = col;
        used.add(col);
        break;
      }
    }
  }
  return mapping;
}

const MAPPING_KEY = type => `itanalysis.mapping.${type}`;

function loadSavedMapping(type) {
  try {
    const raw = localStorage.getItem(MAPPING_KEY(type));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveMapping(type, mapping) {
  try {
    localStorage.setItem(MAPPING_KEY(type), JSON.stringify(mapping));
  } catch {
    // Storage may be unavailable (private mode); mapping still works for this session.
  }
}

// Saved mapping wins where its column exists in this file; the rest is guessed.
function applyMapping() {
  const u = state.upload;
  const mapping = guessMapping(u.columns);
  const saved = loadSavedMapping(u.type) || {};
  for (const [key] of FIELDS) {
    if (saved[key] && u.columns.includes(saved[key])) mapping[key] = saved[key];
  }
  u.mapping = mapping;
}

function countOutside(line, ch) {
  let q = false;
  let n = 0;
  for (const c of line) {
    if (c === '"') q = !q;
    else if (!q && c === ch) n++;
  }
  return n;
}

function detectDelimiter(line) {
  let best = ',';
  let bestN = 0;
  for (const d of [';', '\t', ',']) {
    const n = countOutside(line, d);
    if (n > bestN) { best = d; bestN = n; }
  }
  return best;
}

// Quote-aware splitter; handles "" escapes and newlines inside quoted fields.
function parseDelimited(text, delim) {
  const rows = [];
  let row = [];
  let field = '';
  let inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQ = false;
      } else field += c;
    } else if (c === '"' && field === '') {
      inQ = true;
    } else if (c === delim) {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += c;
    }
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function uniqueHeaders(raw) {
  const seen = new Map();
  return raw.map((h, i) => {
    const name = h.trim() || `column${i + 1}`;
    const n = seen.get(name) || 0;
    seen.set(name, n + 1);
    return n ? `${name} (${n + 1})` : name;
  });
}

function parseCsv(text) {
  const firstLine = text.split(/\r?\n/).find(l => l.trim()) || '';
  const delim = detectDelimiter(firstLine);
  const rows = parseDelimited(text, delim).filter(r => r.some(c => c.trim() !== ''));
  if (!rows.length) throw new Error('The file is empty.');
  const columns = uniqueHeaders(rows[0]);
  const records = rows.slice(1).map(r => {
    const rec = {};
    columns.forEach((h, i) => { rec[h] = (r[i] ?? '').trim(); });
    return rec;
  });
  const label = delim === '\t' ? 'tab' : delim;
  return { format: `CSV (${label} delimiter)`, columns, records };
}

function flatten(value, key, out) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const [k, x] of Object.entries(value)) flatten(x, key ? `${key}.${k}` : k, out);
  } else {
    out[key || 'value'] = Array.isArray(value)
      ? JSON.stringify(value)
      : (value === null || value === undefined ? '' : String(value));
  }
  return out;
}

function findArray(obj, depth) {
  if (depth > 3 || !obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj)) return obj;
  const values = Object.values(obj);
  const objArr = values.find(v => Array.isArray(v) && v.length && typeof v[0] === 'object');
  if (objArr) return objArr;
  for (const v of values) {
    const found = findArray(v, depth + 1);
    if (found) return found;
  }
  return null;
}

function unionColumns(records) {
  const columns = [];
  const seen = new Set();
  for (const rec of records) {
    for (const k of Object.keys(rec)) {
      if (!seen.has(k)) { seen.add(k); columns.push(k); }
    }
  }
  return columns;
}

function parseJson(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new Error(`Invalid JSON: ${e.message}`);
  }
  const arr = Array.isArray(data) ? data : findArray(data, 0);
  if (!arr) throw new Error('No array of records found in the JSON.');
  const records = arr.map(item => flatten(item, '', {}));
  return { format: 'JSON', columns: unionColumns(records), records };
}

function parseXml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('Invalid XML.');

  // Count repeated child elements that have structure of their own; the most frequent wins.
  const all = Array.from(doc.getElementsByTagName('*'));
  const counts = new Map();
  for (const e of all) {
    const kids = Array.from(e.children);
    if (kids.length < 2) continue;
    for (const c of kids) {
      if (c.children.length || c.attributes.length) {
        counts.set(c.localName, (counts.get(c.localName) || 0) + 1);
      }
    }
  }
  const preferred = /item|product|entry|offer|row|record|artikel|produkt|good/i;
  let best = null;
  let bestScore = -1;
  for (const [name, n] of counts) {
    const score = n + (preferred.test(name) ? 1e6 : 0);
    if (score > bestScore) { best = name; bestScore = score; }
  }
  if (!best) throw new Error('No repeated record elements found in the XML.');

  const records = all.filter(e => e.localName === best).map(e => {
    const rec = {};
    for (const a of Array.from(e.attributes)) rec[a.localName] = a.value;
    for (const c of Array.from(e.children)) {
      if (c.children.length) {
        for (const g of Array.from(c.children)) rec[`${c.localName}.${g.localName}`] = g.textContent.trim();
      } else {
        rec[c.localName] = c.textContent.trim();
      }
    }
    return rec;
  });
  return { format: `XML (<${best}> records)`, columns: unionColumns(records), records };
}

function parseFeed(text, filename) {
  const clean = text.replace(/^﻿/, '');
  const ext = (filename.split('.').pop() || '').toLowerCase();
  const head = clean.trimStart();
  if (ext === 'json' || (ext !== 'csv' && ext !== 'xml' && (head[0] === '[' || head[0] === '{'))) {
    return parseJson(clean);
  }
  if (ext === 'xml' || (ext !== 'csv' && head[0] === '<')) return parseXml(clean);
  return parseCsv(clean);
}

function parsePrice(s) {
  if (s === null || s === undefined) return null;
  let t = String(s).replace(/[\s ]/g, '').replace(/[^\d.,-]/g, '');
  if (!t) return null;
  if (/,\d{1,2}$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
  else t = t.replace(/,/g, '');
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function mapRows() {
  const u = state.upload;
  const get = (rec, key) => {
    const col = u.mapping[key];
    if (!col) return null;
    const v = rec[col];
    return v === null || v === undefined || String(v).trim() === '' ? null : String(v).trim();
  };
  return u.records.map(rec => ({
    ean: get(rec, 'ean'),
    mpn: get(rec, 'mpn'),
    sku: get(rec, 'sku'),
    name: get(rec, 'name'),
    brand: get(rec, 'brand'),
    price: parsePrice(get(rec, 'price')),
  }));
}

async function viewUpload() {
  const u = state.upload;
  const root = el('div', {});
  u.root = root;
  try {
    const list = await api('/api/competitors');
    u.competitors = list.filter(c => c.kind === 'wholesale');
  } catch (e) {
    notify('error', `Could not load competitors: ${e.message}`, e.details);
    u.competitors = [];
  }
  paintUpload();
  return root;
}

function paintUpload() {
  const u = state.upload;
  const root = u.root;
  if (!root) return;

  const typeRadio = (value, label) => el('label', { class: 'radio' },
    el('input', {
      type: 'radio',
      name: 'feed-type',
      value,
      checked: u.type === value,
      onchange: () => {
        u.type = value;
        if (u.columns.length) applyMapping();
        paintUpload();
      },
    }),
    el('span', { text: label }));

  const compSelect = u.type === 'wholesale'
    ? el('div', { class: 'form-row' },
      el('label', { class: 'field' },
        el('span', { text: 'Competitor' }),
        el('select', {
          'aria-label': 'Wholesale competitor',
          onchange: e => { u.competitorId = e.target.value; paintUpload(); },
        },
          el('option', { value: '', text: '— choose —' }),
          u.competitors.map(c => el('option', {
            value: String(c.id),
            selected: String(c.id) === String(u.competitorId),
            text: c.name,
          })))),
      el('form', {
        class: 'inline-form',
        onsubmit: e => { e.preventDefault(); addWholesaleQuick(e.currentTarget); },
      },
        el('input', { type: 'text', name: 'newName', placeholder: 'New competitor name', 'aria-label': 'New competitor name' }),
        el('button', { type: 'submit', class: 'btn ghost' }, 'Add competitor')))
    : null;

  const fileInput = el('input', {
    type: 'file',
    accept: '.csv,.xml,.json',
    onchange: e => onFile(e.target.files[0]),
  });

  const info = u.fileName
    ? el('p', { class: 'muted', text: `${u.fileName}: ${u.records.length} records, ${u.columns.length} columns · ${u.format}` })
    : el('p', { class: 'muted', text: 'Choose a .csv, .xml or .json file.' });

  const feedBlock = el('section', { class: 'card-block' },
    el('h2', { text: '1. Feed' }),
    el('fieldset', { class: 'radios' },
      el('legend', { text: 'Type' }),
      typeRadio('own', 'Our feed'),
      typeRadio('wholesale', 'Wholesale competitor')),
    compSelect,
    el('div', { class: 'form-row' },
      el('label', { class: 'field' },
        el('span', { text: 'Date' }),
        el('input', {
          type: 'date',
          value: u.day,
          onchange: e => { u.day = e.target.value || todayStr(); },
        })),
      el('label', { class: 'field grow' },
        el('span', { text: 'File' }),
        fileInput)),
    info);

  const blocks = [feedBlock];

  if (u.records.length) {
    const mapping = el('div', { class: 'mapping' }, FIELDS.map(([key, label]) =>
      el('label', { class: 'field' },
        el('span', { text: label }),
        el('select', {
          'aria-label': `${label} column`,
          onchange: e => {
            u.mapping[key] = e.target.value;
            saveMapping(u.type, u.mapping);
            paintUpload();
          },
        },
          el('option', { value: '', text: '— none —' }),
          u.columns.map(c => el('option', {
            value: c,
            selected: u.mapping[key] === c,
            text: c,
          }))))));

    const mapped = mapRows();
    const problems = [];
    if (!u.mapping.price) problems.push('Choose a price column.');
    if (!(u.mapping.ean || u.mapping.mpn || u.mapping.sku)) problems.push('Map at least one identifier (EAN, MPN or SKU).');
    if (u.type === 'wholesale' && !u.competitorId) problems.push('Choose a wholesale competitor.');
    const badPrices = mapped.filter(r => r.price === null).length;
    if (u.mapping.price && badPrices) problems.push(`${badPrices} rows have no readable price and will be skipped by the server.`);

    const preview = mapped.slice(0, 5);
    const previewTable = dataTable(['EAN', 'MPN', 'SKU', 'Name', 'Brand', 'Price'], preview.map(r => el('tr', {},
      el('td', { text: r.ean || '—' }),
      el('td', { text: r.mpn || '—' }),
      el('td', { text: r.sku || '—' }),
      el('td', { text: r.name || '—' }),
      el('td', { text: r.brand || '—' }),
      el('td', { class: 'num', text: money(r.price) }))));

    const uploadBtn = el('button', {
      type: 'button',
      class: 'btn',
      disabled: u.busy || problems.length > 0,
      onclick: () => doUpload(),
    }, `Upload ${mapped.length} rows`);

    blocks.push(
      el('section', { class: 'card-block' },
        el('h2', { text: '2. Map columns' }),
        mapping,
        problems.length ? el('div', { class: 'problems' }, el('ul', {}, problems.map(p => el('li', { text: p })))) : null),
      el('section', { class: 'card-block' },
        el('h2', { text: '3. Preview' }),
        el('p', { class: 'muted small', text: 'First 5 rows as they will be uploaded.' }),
        el('div', { class: 'preview-wrap' }, previewTable)),
      el('section', { class: 'card-block' },
        el('h2', { text: '4. Upload' }),
        el('div', { class: 'actions' }, uploadBtn, u.progress ? el('span', { class: 'muted', role: 'status', text: u.progress }) : null)));
  }

  root.replaceChildren(el('h2', { text: 'Upload a file' }), ...blocks);
}

async function addWholesaleQuick(form) {
  const u = state.upload;
  const input = form.elements.newName;
  const name = input.value.trim();
  if (!name) {
    notify('error', 'Enter a competitor name.');
    return;
  }
  const btn = form.querySelector('button');
  btn.disabled = true;
  try {
    await api('/api/competitors', { method: 'POST', body: { name, kind: 'wholesale' } });
    const list = await api('/api/competitors');
    u.competitors = list.filter(c => c.kind === 'wholesale');
    const added = u.competitors.find(c => c.name === name);
    if (added) u.competitorId = String(added.id);
    notify('ok', `Added competitor “${name}”.`);
  } catch (e) {
    notify('error', e.message, e.details);
  }
  btn.disabled = false;
  paintUpload();
}

async function onFile(file) {
  const u = state.upload;
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = parseFeed(text, file.name);
    u.fileName = file.name;
    u.format = parsed.format;
    u.columns = parsed.columns;
    u.records = parsed.records;
    u.progress = '';
    applyMapping();
  } catch (e) {
    u.fileName = '';
    u.format = '';
    u.columns = [];
    u.records = [];
    notify('error', `Could not read ${file.name}: ${e.message}`);
  }
  paintUpload();
}

async function doUpload() {
  const u = state.upload;
  const rows = mapRows();
  const totals = { ok: 0, skipped: 0, unmatched: 0 };
  // fixed for the whole upload: the form can still be changed while it runs
  const type = u.type, day = u.day, competitorId = u.competitorId;
  u.busy = true;
  paintUpload();
  try {
    for (let i = 0; i < rows.length; i += 500) {
      u.progress = `Uploading ${Math.min(i + 500, rows.length)} of ${rows.length}…`;
      paintUpload();
      const body = { kind: type, day, rows: rows.slice(i, i + 500) };
      if (type === 'wholesale') body.competitor_id = numOrStr(competitorId);
      const r = await api('/api/upload', { method: 'POST', body });
      totals.ok += Number(r.ok) || 0;
      totals.skipped += Number(r.skipped) || 0;
      totals.unmatched += Number(r.unmatched) || 0;
    }
    u.progress = `Done: ${totals.ok} ok, ${totals.skipped} skipped, ${totals.unmatched} unmatched.`;
    notify('ok', `Upload for ${day} finished.`, [u.progress]);
  } catch (e) {
    u.progress = `Stopped. ${totals.ok} ok, ${totals.skipped} skipped, ${totals.unmatched} unmatched so far.`;
    notify('error', e.message, e.details);
  } finally {
    u.busy = false;
    paintUpload();
  }
}

/* ==========================================================================
   Competitors
   ========================================================================== */

function prettyRecipe(recipe) {
  if (!recipe) return '';
  if (typeof recipe === 'string') {
    try { return JSON.stringify(JSON.parse(recipe), null, 2); } catch { return recipe; }
  }
  return JSON.stringify(recipe, null, 2);
}

/* ==========================================================================
   References: manufacturers' websites, competitors / our feed, retail website feeds
   ========================================================================== */

const REF_TABS = [
  { id: 'manufacturers', label: 'Manufacturers’ websites' },
  { id: 'categories', label: 'Categories' },
  { id: 'feeds', label: 'Competitors / our feed' },
  { id: 'retail', label: 'Retail website feeds' },
  { id: 'discover', label: 'Find new websites' },
  { id: 'searchapis', label: 'Search APIs' },
];

async function viewRetailers() {
  const sel = el('select', { 'aria-label': 'Period' },
    el('option', { value: '0', text: 'All time' }), el('option', { value: '30', text: 'Last 30 days' }),
    el('option', { value: '90', text: 'Last 90 days' }));
  const box = el('div', { class: 'table-wrap' });
  const note = el('p', { class: 'muted' });
  let sortKey = 'belowPct', data = null;
  const pct = v => v == null ? '—' : (v * 100).toFixed(1) + '%';
  const draw = () => {
    if (!data) return;
    const rs = [...data.retailers].sort((a, b) => (b[sortKey] ?? -1) - (a[sortKey] ?? -1) || a.name.localeCompare(b.name));
    const th = (label, key) => el('th', { class: 'num' }, el('button', { type: 'button', class: 'linkish', onclick: () => { sortKey = key; draw(); } }, label + (sortKey === key ? ' ▼' : '')));
    box.replaceChildren(el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, el('th', { text: 'Retailer' }), th('Likely below market', 'belowPct'), th('Likely lowest in market', 'lowestPct'), th('Compared', 'compared'))),
      el('tbody', {}, rs.map(r => el('tr', {}, el('td', { text: r.name }), el('td', { class: 'num', text: pct(r.belowPct) }),
        el('td', { class: 'num', text: pct(r.lowestPct) }), el('td', { class: 'num', text: r.compared })))))); 
    note.textContent = `Market = median of all website prices for a product on a day. Only product-days with 2+ website prices count (${data.marketPoints} so far). Compared = how many of the retailer's prices were checked against a market.`;
  };
  const load = async () => {
    box.replaceChildren(el('p', { class: 'muted', text: 'Loading…' }));
    data = await api('/api/retailer-odds?days=' + sel.value);
    draw();
  };
  sel.addEventListener('change', load);
  await load();
  return el('section', {}, el('h1', { text: 'Retailers' }), el('p', {}, 'Period ', sel), box, note);
}

async function viewReferences(match, params) {
  const tab = REF_TABS.some(t => t.id === params.get('tab')) ? params.get('tab') : 'manufacturers';
  const bar = el('div', { class: 'tabs', role: 'tablist', 'aria-label': 'References' },
    REF_TABS.map(t => el('a', {
      class: `tab${t.id === tab ? ' active' : ''}`,
      role: 'tab',
      href: `#/references?tab=${t.id}`,
      'aria-selected': String(t.id === tab),
    }, t.label)));
  let body;
  if (tab === 'manufacturers') {
    const mfrs = await api('/api/manufacturers');
    body = [
      el('p', { class: 'muted small', text: 'One website per brand. Used to find each product’s page on its manufacturer’s site and fill in its details.' }),
      mfrFindSection(),
      manufacturersSection(mfrs.manufacturers || []),
      commonPatternSection(),
      mfrIndexSection(),
      domainImportSection('manufacturers'),
    ];
  } else if (tab === 'discover') {
    body = discoverView(await api('/api/competitors'));
  } else if (tab === 'searchapis') {
    body = [searchApisSection(await api('/api/search-apis'))];
  } else if (tab === 'categories') {
    body = [categoriesSection(await api('/api/categories'))];
  } else if (tab === 'feeds') {
    const list = await api('/api/competitors');
    body = [
      el('p', { class: 'muted small', text: 'Our own feed and wholesale competitor feeds: saved feed URLs (pulled only when you press a button), file uploads, and the wholesale competitor list.' }),
      await viewFeeds(),
      el('section', { class: 'ref-block' }, await viewUpload()),
      wholesaleSection(list.filter(c => c.kind === 'wholesale')),
    ];
  } else {
    const list = await api('/api/competitors');
    body = [
      el('p', { class: 'muted small', text: 'Competitor retail websites whose prices are pulled from the dashboard. Nothing is fetched until you press a button.' }),
      addFoundProductsSection(),
      domainImportSection('web'),
      commonPatternSection(),
      websiteSection(list.filter(c => c.kind === 'web')),
    ];
  }
  return el('div', {}, el('h1', { text: 'References' }), bar, ...body);
}

// lists products already seen on retail sites (indexed sitemap pages) that are not in our list; no fetching
function addFoundProductsSection() {
  const out = el('span', { class: 'muted small', role: 'status' });
  const btn = el('button', { type: 'button', class: 'btn ghost small' }, 'Add products found on retail sites');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const r = await api('/api/products/add-from-sites', { method: 'POST', body: {} });
      out.textContent = `${r.added} added to the list (marked “new”)${r.remaining ? `, ${r.remaining} more: press again` : ''}. Use the dashboard filter “Added from a feed or site”.`;
    } catch (e) { out.textContent = e.message; }
    btn.disabled = false;
  });
  return el('section', { class: 'ref-block' },
    el('p', { class: 'muted small', text: 'Products that indexed retail pages carry (SKU/MPN/EAN and name from their sitemaps) but that are not in our list can be added in one press. Uses stored data only, nothing is fetched.' }),
    el('div', { class: 'actions' }, btn, out));
}

// paste or upload a list of website addresses; preview what happens, then import
function domainImportSection(target) {
  const isMfr = target === 'manufacturers';
  const ta = el('textarea', {
    rows: 6, spellcheck: 'false', 'aria-label': 'Website addresses, one per line',
    placeholder: isMfr
      ? 'One per line, e.g.\nlogitech.com\nhttps://www.hp.com/au-en\nDell, dell.com'
      : 'One per line, e.g.\numart.com.au\nhttps://www.scorptec.com.au\nPLE Computers, ple.com.au',
  });
  const file = el('input', { type: 'file', accept: '.txt,.csv,.tsv,text/plain,text/csv', 'aria-label': 'Upload a list' });
  const replace = el('input', { type: 'checkbox' });
  const checkBox = el('input', { type: 'checkbox' });
  const stopCheck = el('button', { type: 'button', class: 'btn small danger', hidden: true }, 'Stop checking');
  let stopChecking = false;
  stopCheck.addEventListener('click', () => { stopChecking = true; });
  let current = null;   // rows from the last preview, with sitemap check results
  const previewBtn = el('button', { type: 'button', class: 'btn ghost' }, 'Preview');
  const importBtn = el('button', { type: 'button', class: 'btn', hidden: true }, 'Import');
  const out = el('div', { role: 'status' });

  file.addEventListener('change', async () => {
    const f = file.files && file.files[0];
    if (!f) return;
    try {
      const text = await f.text();
      ta.value = (ta.value.trim() ? ta.value.trim() + '\n' : '') + text.trim();
      importBtn.hidden = true;
      current = null;
      out.replaceChildren();
    } catch (e) {
      notify('error', `Could not read ${f.name}: ${e.message}`);
    }
    file.value = '';
  });
  ta.addEventListener('input', () => { importBtn.hidden = true; current = null; });

  const acts = { add: 'Add', update: 'Update', skip: 'Skip' };
  const willImport = x => (x.action === 'add' || x.action === 'update') && (!x.check || x.check.lists || x.override);
  const paintRows = () => {
    const r = current;
    const rows = r.rows;
    const n = rows.filter(willImport).length;
    const held = rows.filter(x => (x.action === 'add' || x.action === 'update') && x.check && !x.check.lists && !x.override).length;
    out.replaceChildren(
      el('p', { class: 'small', text: `${n} to add or update, ${rows.filter(x => x.action === 'skip').length} already saved or unusable${held ? `, ${held} held back because their sitemap shows no products (tick “Add anyway” to override)` : ''}. Addresses are saved as the site’s host name (paths are dropped).` }),
      el('div', { class: 'table-wrap' },
        el('table', { class: 'data' },
          el('thead', {}, el('tr', {}, ['Line', isMfr ? 'Brand' : 'Name', 'Website', 'Action', 'Sitemap check', 'Note', ''].map(h => el('th', { text: h })))),
          el('tbody', {}, rows.map(x => {
            const hold = (x.action === 'add' || x.action === 'update') && x.check && !x.check.lists;
            const over = hold ? el('input', { type: 'checkbox', checked: !!x.override, 'aria-label': `Add ${x.domain} anyway` }) : null;
            if (over) over.addEventListener('change', () => { x.override = over.checked; paintRows(); });
            return el('tr', {},
              el('td', { class: 'small', text: x.line }),
              el('td', { text: x.name || '—' }),
              el('td', { text: x.domain || '—' }),
              el('td', {}, el('span', { class: willImport(x) ? 'ok' : 'muted', text: hold && !x.override ? 'Skip (no products)' : acts[x.action] || x.action })),
              el('td', { class: x.check ? (x.check.lists ? 'small ok' : 'small bad') : 'small muted', text: x.check ? (x.check.lists ? 'Lists products' : 'No products') + ` — ${x.check.note}` : (x.checking ? 'Checking…' : '') }),
              el('td', { class: 'small muted', text: x.note || (isMfr && x.products ? `${x.products} product${x.products === 1 ? '' : 's'}` : '') }),
              el('td', {}, over, over ? ' Add anyway' : null));
          })))));
    importBtn.hidden = !n;
    importBtn.textContent = `Import ${n}`;
  };

  // one request per domain, one at a time with a pause, from this tab; Stop ends it after the current site
  const checkSites = async () => {
    const todo = current.rows.filter(x => (x.action === 'add' || x.action === 'update') && x.domain);
    stopChecking = false;
    stopCheck.hidden = false;
    let i = 0;
    for (const x of todo) {
      if (stopChecking || !ta.isConnected) break; // stopped, or the page was left
      i++;
      x.checking = true;
      previewBtn.replaceChildren(spinner(), ` Checking ${i} of ${todo.length}…`);
      paintRows();
      try {
        x.check = await api('/api/import/check', { method: 'POST', body: { domain: x.domain } });
      } catch (e) {
        x.check = { lists: false, note: `could not check: ${e.message}` };
      }
      x.checking = false;
      paintRows();
      if (i < todo.length && !stopChecking) await new Promise(res => setTimeout(res, 1500));
    }
    stopCheck.hidden = true;
    const left = todo.filter(x => !x.check).length;
    if (left && ta.isConnected) notify('error', `Stopped: ${left} site${left === 1 ? '' : 's'} not checked yet. Unchecked sites are still imported; press Preview again to start over.`);
  };

  const run = async dryRun => {
    if (!ta.value.trim()) { notify('error', 'Paste or upload at least one website address.'); return; }
    previewBtn.disabled = true;
    importBtn.disabled = true;
    try {
      if (!dryRun) {
        // only the lines that passed (or were overridden) are sent
        const lines = current ? current.rows.filter(willImport).map(x => x.line) : ta.value.split(/\r?\n/);
        const r = await api('/api/import/domains', { method: 'POST', body: { target, text: lines.join('\n'), dryRun: false, replace: replace.checked } });
        notify('ok', `Imported: ${r.added} added, ${r.updated} updated, ${r.skipped} skipped${current && current.rows.some(x => x.check && !x.check.lists && !x.override) ? `; ${current.rows.filter(x => x.check && !x.check.lists && !x.override).length} held back (no products in sitemap)` : ''}.`);
        render();
        return;
      }
      const r = await api('/api/import/domains', { method: 'POST', body: { target, text: ta.value, dryRun: true, replace: replace.checked } });
      current = r;
      paintRows();
      if (checkBox.checked) {
        ta.disabled = file.disabled = true; // changing the list now would drop the rows being checked
        await checkSites();
      }
    } catch (e) {
      notify('error', e.message, e.details);
    } finally {
      ta.disabled = file.disabled = false;
      previewBtn.disabled = false;
      previewBtn.textContent = 'Preview';
      importBtn.disabled = false;
    }
  };
  previewBtn.addEventListener('click', () => run(true));
  importBtn.addEventListener('click', () => run(false));

  return el('section', { class: 'card-block' },
    el('h2', { text: isMfr ? 'Import manufacturer websites' : 'Import retail websites' }),
    el('p', { class: 'muted small', text: isMfr
      ? 'Paste a list of website addresses or upload a .txt / .csv file. The brand is matched from the address (hp.com → HP); write "Brand, address" on a line to set it yourself. Duplicates and sites already saved are skipped.'
      : 'Paste a list of website addresses or upload a .txt / .csv file. The shop name comes from the address (umart.com.au → Umart); write "Name, address" on a line to set it yourself. Duplicates and sites already saved are skipped.' }),
    el('div', { class: 'form-row' }, ta),
    el('div', { class: 'actions' },
      el('label', { class: 'field' }, el('span', { text: 'Or upload a list' }), file),
      isMfr ? el('label', { class: 'check' }, replace, ' Replace the website of a brand that already has one') : null),
    el('label', { class: 'check' }, checkBox, ' Check for products first: read each site’s sitemap when you press Preview (one site at a time, paced) and only add sites whose sitemap lists products. Skipped sites show why, and you can override.'),
    el('div', { class: 'actions' }, previewBtn, stopCheck, importBtn),
    out);
}

// bulk index: find products' pages on their manufacturer's website. Runs in this tab, one lane per site,
// one product at a time per site, paced and robots.txt-aware on the server. Each click runs one batch
// (at most MFR_BATCH_PER_SITE products per site, MFR_BATCH_TOTAL in all) and then stops.
const MFR_BATCH_PER_SITE = 10;
const MFR_BATCH_TOTAL = 40;
const mfrIndex = {
  running: false, stop: false, retry: false,
  total: 0, done: 0, found: 0, missed: 0,
  lanes: [], errors: [], host: null, info: null,
};

function mfrIndexSection() {
  mfrIndex.host = el('section', { class: 'card-block bulk', 'aria-label': 'Index manufacturer websites' });
  if (!mfrIndex.running) loadMfrPending();
  paintMfrIndex();
  return mfrIndex.host;
}

async function loadMfrPending() {
  try {
    mfrIndex.info = await api('/api/manufacturers/pending' + (mfrIndex.retry ? '?retry=1' : ''));
  } catch (e) {
    mfrIndex.info = null;
    notify('error', `Manufacturer index: ${e.message}`);
  }
  paintMfrIndex();
}

function paintMfrIndex() {
  const host = mfrIndex.host;
  if (!host) return;
  const info = mfrIndex.info;
  const sites = info ? info.manufacturers.filter(m => !m.blockedUntil) : [];
  const pending = sites.reduce((n, m) => n + m.pending.length, 0);
  const indexed = info ? info.manufacturers.reduce((n, m) => n + m.indexed, 0) : 0;
  const misses = info ? info.manufacturers.reduce((n, m) => n + m.recentMisses, 0) : 0;
  const paused = info ? info.manufacturers.filter(m => m.blockedUntil) : [];
  const retryBox = el('input', {
    type: 'checkbox', checked: mfrIndex.retry, disabled: mfrIndex.running,
    onchange: e => { mfrIndex.retry = e.target.checked; loadMfrPending(); },
  });
  const head = el('div', { class: 'section-head' },
    el('div', {},
      el('h2', { text: 'Index manufacturer websites' }),
      el('p', { class: 'muted small', text:
        'Finds each product’s own page on its brand’s website and fills in blank details (name, description, image, specs). ' +
        'Only real product pages are kept: search results, categories and “featured” listings are skipped. ' +
        'Each site gets one request at a time, 5 to 10 seconds apart (longer if its robots.txt asks), and the run stops for a site that asks us to back off. ' +
        `Each press indexes up to ${MFR_BATCH_TOTAL} products (${MFR_BATCH_PER_SITE} per site) and then stops; press again for more.` })),
    mfrIndex.running
      ? el('button', { type: 'button', class: 'btn danger', disabled: mfrIndex.stop, onclick: () => { mfrIndex.stop = true; paintMfrIndex(); } },
        mfrIndex.stop ? 'Stopping…' : 'Stop')
      : el('button', { type: 'button', class: 'btn', disabled: !pending, onclick: startMfrIndex },
        info ? (pending ? `Index next ${mfrBatch(sites).reduce((n, l) => n + l.ids.length, 0)} (${pending} pending on ${sites.filter(m => m.pending.length).length} site${sites.filter(m => m.pending.length).length === 1 ? '' : 's'})` : 'Nothing to index') : 'Loading…'));
  const body = [];
  if (info && !mfrIndex.running) {
    body.push(el('p', { class: 'small', text:
      `${indexed} product page${indexed === 1 ? '' : 's'} already indexed. ` +
      (misses && !mfrIndex.retry ? `${misses} not found in the last ${info.retryDays} days are left out. ` : '') }),
    el('label', { class: 'check small' }, retryBox, ` Also retry products not found in the last ${info.retryDays} days`));
    if (paused.length) body.push(el('p', { class: 'recipe-msg bad', text: `Paused (the site asked us to back off): ${paused.map(m => `${m.brand} until ${fmtWhen(m.blockedUntil)}`).join(', ')}` }));
    if (!info.manufacturers.length) body.push(el('p', { class: 'muted', text: 'No manufacturer websites yet. Import or add them below.' }));
  }
  if (mfrIndex.total) {
    body.push(
      el('progress', { class: 'pull-progress', max: mfrIndex.total, value: mfrIndex.done, 'aria-label': 'Index progress' }),
      el('div', { class: 'small', text: `${mfrIndex.done} of ${mfrIndex.total} · ${mfrIndex.found} pages found · ${mfrIndex.missed} not found` }),
      el('ul', { class: 'lanes small' }, mfrIndex.lanes.map(l => el('li', {},
        el('strong', { text: l.brand }), ' ',
        l.blocked
          ? el('span', { class: 'bad', text: `paused by the site${l.blocked === true ? '' : ` until ${fmtWhen(l.blocked)}`}; skipped the rest` })
          : el('span', { class: 'muted', text: `${l.done}/${l.total} · ${l.found} found` })))));
    if (mfrIndex.running) body.push(el('p', { class: 'muted small', text: 'Keep this tab open while it runs.' }));
  }
  host.replaceChildren(head, ...body);
}

// this click's batch: up to MFR_BATCH_PER_SITE products per site, MFR_BATCH_TOTAL in all
function mfrBatch(sites) {
  let room = MFR_BATCH_TOTAL;
  const lanes = [];
  for (const m of sites.filter(x => !x.blockedUntil && x.pending.length)) {
    if (room <= 0) break;
    const ids = m.pending.slice(0, Math.min(MFR_BATCH_PER_SITE, room));
    room -= ids.length;
    lanes.push({ id: m.id, brand: m.brand, ids, done: 0, total: ids.length, found: 0, blocked: null });
  }
  return lanes;
}

async function startMfrIndex() {
  if (mfrIndex.running || !mfrIndex.info) return;
  const lanes = mfrBatch(mfrIndex.info.manufacturers);
  if (!lanes.length) return;
  Object.assign(mfrIndex, {
    running: true, stop: false, done: 0, found: 0, missed: 0, errors: [], lanes,
    total: lanes.reduce((n, l) => n + l.total, 0),
  });
  paintMfrIndex();
  await Promise.all(lanes.map(async (lane, li) => {
    await laneStart(li);
    let misses = 0;
    for (const k of shuffled(lane.ids.length)) {
      const id = lane.ids[k];
      if (mfrIndex.stop || lane.blocked) break;
      await missPause(misses);
      if (mfrIndex.stop) break;
      try {
        await api(`/api/products/${encodeURIComponent(id)}/manufacturer`, { method: 'POST', body: { bulk: true } });
        lane.found++; mfrIndex.found++; misses = 0;
      } catch (e) {
        misses++;
        if (e.status === 401) mfrIndex.stop = true;
        if (e.status === 409) lane.blocked = true;
        else { mfrIndex.missed++; mfrIndex.errors.push(`${lane.brand} · product ${id}: ${e.message}`); }
      }
      lane.done++;
      mfrIndex.done++;
      if (lane.blocked) mfrIndex.done += lane.total - lane.done;
      paintMfrIndex();
    }
  }));
  const stopped = mfrIndex.stop;
  mfrIndex.running = false;
  mfrIndex.stop = false;
  notify(mfrIndex.missed ? 'warn' : 'ok',
    `${stopped ? 'Stopped' : 'Batch done'}: ${mfrIndex.found} manufacturer pages found, ${mfrIndex.missed} not found. Press Index again for the next batch.`,
    mfrIndex.errors.slice(0, 50));
  await loadMfrPending();
}

// ---------- popups and condensed tables used on the References page ----------
const refModal = { dialog: null, onClose: null };

function closeRefModal() {
  const dialog = refModal.dialog;
  if (!dialog) return;
  const cb = refModal.onClose;
  refModal.dialog = null;
  refModal.onClose = null;
  if (dialog.open) dialog.close();
  dialog.remove();
  if (cb) cb();
}

// one popup at a time; returns { setBody, setTitle }
function openRefModal(title, body, opts = {}) {
  closeRefModal();
  const titleEl = el('h2', { id: 'ref-modal-title', text: title });
  const bodyHost = el('div', { class: 'modal-body' }, body);
  const dialog = el('dialog', { class: `modal${opts.wide ? ' wide' : ''}`, 'aria-labelledby': 'ref-modal-title' },
    el('div', { class: 'section-head' },
      titleEl,
      el('button', { type: 'button', class: 'icon', 'aria-label': 'Close', onclick: () => closeRefModal() }, '×')),
    bodyHost);
  dialog.addEventListener('click', e => { if (e.target === dialog) closeRefModal(); });
  dialog.addEventListener('close', () => { if (refModal.dialog === dialog) closeRefModal(); });
  refModal.dialog = dialog;
  refModal.onClose = opts.onClose || null;
  document.body.append(dialog);
  dialog.showModal();
  return {
    setBody: node => bodyHost.replaceChildren(node),
    setTitle: t => { titleEl.textContent = t; },
  };
}

// a table row that opens a popup on click or Enter; buttons and links inside it keep their own action
function openRow(onOpen, cells, label) {
  const tr = el('tr', { class: 'clickable', tabindex: '0', 'aria-label': label || null }, cells);
  tr.addEventListener('click', e => { if (!e.target.closest('button, a, input, select, label, textarea')) onOpen(); });
  tr.addEventListener('keydown', e => { if (e.key === 'Enter' && e.target === tr) { e.preventDefault(); onOpen(); } });
  return tr;
}

const editBtn = onOpen => el('button', { type: 'button', class: 'btn ghost small', onclick: onOpen }, 'Edit');

// filter box for a condensed table: hides rows whose text does not contain what is typed
function tableFilter(tbody, placeholder) {
  const input = el('input', { type: 'search', class: 'table-filter', placeholder, 'aria-label': placeholder });
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    for (const tr of tbody.rows) tr.hidden = !!q && !tr.textContent.toLowerCase().includes(q);
    tbody.dispatchEvent(new Event('filterchange'));
  });
  return input;
}

const parseRecipe = r => {
  if (!r) return {};
  if (typeof r === 'object') return r;
  try { return JSON.parse(r) || {}; } catch { return {}; }
};

const CONF_TEXT = { high: 'High confidence', medium: 'Medium confidence', low: 'Low confidence, check it' };
const confBadge = c => el('span', { class: `conf conf-${c}`, text: CONF_TEXT[c] || c });

// ---------- find brand websites (runs in this tab when pressed; nothing is saved until reviewed) ----------
// Each click looks up one batch of FIND_BATCH brands and then stops.
const FIND_BATCH = 10;
const mfrFind = {
  running: false, stop: false, retry: false,
  info: null, host: null,
  total: 0, done: 0,
  results: [],   // { brand, products, found, tried, domain, use, error }
};

function mfrFindSection() {
  mfrFind.host = el('section', { class: 'card-block bulk', 'aria-label': 'Find brand websites' });
  if (!mfrFind.running) loadMfrFind();
  paintMfrFind();
  return mfrFind.host;
}

async function loadMfrFind() {
  try {
    mfrFind.info = await api('/api/manufacturers/discover' + (mfrFind.retry ? '?retry=1' : ''));
  } catch (e) {
    mfrFind.info = null;
    notify('error', `Find brand websites: ${e.message}`);
  }
  paintMfrFind();
}

function paintMfrFind() {
  const host = mfrFind.host;
  if (!host) return;
  const info = mfrFind.info;
  const todo = info ? info.brands.filter(b => !mfrFind.results.some(r => r.brand.toLowerCase() === b.brand.toLowerCase())) : [];
  const head = el('div', { class: 'section-head' },
    el('div', {},
      el('h2', { text: 'Find brand websites' }),
      el('p', { class: 'muted small', text:
        'Looks for the official website of each brand on your products that has no website yet. ' +
        'It tries likely addresses (brand.com, brand.com.au) and only offers a site when its address or its page title names the brand. ' +
        'No search engine is used, so some brands will not be found and some guesses can be wrong: check them below before saving. ' +
        'Each candidate site gets its robots.txt read first and one home-page request. ' +
        `Each press looks up the next ${FIND_BATCH} brands and then stops.` })),
    mfrFind.running
      ? el('button', { type: 'button', class: 'btn danger', disabled: mfrFind.stop, onclick: () => { mfrFind.stop = true; paintMfrFind(); } },
        mfrFind.stop ? 'Stopping…' : 'Stop')
      : el('button', { type: 'button', class: 'btn', disabled: !todo.length, onclick: () => startMfrFind(todo.slice(0, FIND_BATCH)) },
        info ? (todo.length ? `Find websites for next ${Math.min(FIND_BATCH, todo.length)} brand${Math.min(FIND_BATCH, todo.length) === 1 ? '' : 's'} (${todo.length} left)` : 'No brands to look up') : 'Loading…'));
  const body = [];
  if (info && !mfrFind.running) {
    const parts = [`${info.withSite} brand${info.withSite === 1 ? ' has' : 's have'} a website already and ${info.withSite === 1 ? 'is' : 'are'} skipped.`];
    if (info.generic) parts.push(`${info.generic} generic brand name${info.generic === 1 ? '' : 's'} (Generic, OEM, …) left out.`);
    if (info.recentMisses.length && !mfrFind.retry) parts.push(`${info.recentMisses.length} not found in the last ${info.retryDays} days left out.`);
    body.push(el('p', { class: 'small', text: parts.join(' ') }));
    if (info.recentMisses.length || mfrFind.retry) {
      body.push(el('label', { class: 'check small' },
        el('input', { type: 'checkbox', checked: mfrFind.retry, onchange: e => { mfrFind.retry = e.target.checked; loadMfrFind(); } }),
        ` Also retry brands not found in the last ${info.retryDays} days`));
    }
  }
  if (mfrFind.total) {
    body.push(
      el('progress', { class: 'pull-progress', max: mfrFind.total, value: mfrFind.done, 'aria-label': 'Lookup progress' }),
      el('div', { class: 'small', text: `${mfrFind.done} of ${mfrFind.total} brands looked up · ${mfrFind.results.filter(r => r.found).length} websites found` }));
    if (mfrFind.running) body.push(el('p', { class: 'muted small', text: 'Keep this tab open while it runs. You can review what has been found so far below.' }));
  }
  if (mfrFind.results.length) body.push(mfrFindReview());
  host.replaceChildren(head, ...body);
}

async function startMfrFind(todo) {
  if (mfrFind.running || !todo.length) return;
  Object.assign(mfrFind, { running: true, stop: false, total: todo.length, done: 0 });
  const queue = todo.slice();
  paintMfrFind();
  // three brands at a time: each brand's candidates are different sites, so no site gets more than one visitor
  const worker = async () => {
    while (queue.length && !mfrFind.stop) {
      const b = queue.shift();
      const row = { brand: b.brand, products: b.products, found: null, tried: [], domain: '', use: false, error: null };
      try {
        const r = await api('/api/manufacturers/discover', { method: 'POST', body: { brand: b.brand } });
        row.found = r.found;
        row.tried = r.tried || [];
        if (r.found) {
          row.domain = r.found.domain;
          row.use = r.found.confidence !== 'low';
        }
      } catch (e) {
        if (e.status === 401) mfrFind.stop = true;
        row.error = e.message;
      }
      mfrFind.results.push(row);
      mfrFind.done++;
      paintMfrFind();
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const stopped = mfrFind.stop;
  Object.assign(mfrFind, { running: false, stop: false });
  const found = mfrFind.results.filter(r => r.found).length;
  notify('ok', `${stopped ? 'Stopped' : 'Batch done'}: ${found} of ${mfrFind.results.length} brand websites found. Review them and press Save.`);
  paintMfrFind();
}

// review table: tick what is right, correct an address, or type one for a brand that was not found
function mfrFindReview() {
  const order = { high: 0, medium: 1, low: 2 };
  const rows = mfrFind.results.slice().sort((a, b) =>
    (a.found ? order[a.found.confidence] : 3) - (b.found ? order[b.found.confidence] : 3) || b.products - a.products);
  const selected = () => mfrFind.results.filter(r => r.use && r.domain.trim());
  const saveBtn = el('button', { type: 'button', class: 'btn' });
  const paintSave = () => {
    const n = selected().length;
    saveBtn.textContent = `Save ${n} website${n === 1 ? '' : 's'}`;
    saveBtn.disabled = !n || mfrFind.running;
  };
  paintSave();
  const tbody = el('tbody', {}, rows.map(r => {
    const box = el('input', { type: 'checkbox', checked: r.use, 'aria-label': `Save a website for ${r.brand}` });
    const input = el('input', { type: 'text', value: r.domain, placeholder: r.found ? '' : 'Not found: type it', 'aria-label': `Website for ${r.brand}` });
    box.addEventListener('change', () => { r.use = box.checked; paintSave(); });
    input.addEventListener('input', () => {
      r.domain = input.value;
      if (input.value.trim() && !r.use) { r.use = true; box.checked = true; }
      paintSave();
    });
    const link = r.found && safeUrl(r.found.url);
    return el('tr', {},
      el('td', {}, box),
      el('td', {}, el('strong', { text: r.brand }), el('div', { class: 'muted small', text: `${r.products} product${r.products === 1 ? '' : 's'}` })),
      el('td', {}, input),
      el('td', { class: 'small' },
        r.found ? [confBadge(r.found.confidence), el('div', { class: 'muted', text: r.found.reason })]
          : el('span', { class: 'muted', text: r.error ? `Lookup failed: ${r.error}` : 'Not found' })),
      el('td', { class: 'small' },
        link ? el('a', { href: link, target: '_blank', rel: 'noopener noreferrer', text: r.found.title || hostOf(link) }) : null),
      el('td', {}, el('button', { type: 'button', class: 'btn ghost small', onclick: () => mfrTriedModal(r) }, 'Details')));
  }));
  saveBtn.addEventListener('click', async () => {
    const items = selected().map(r => ({
      brand: r.brand,
      domain: r.domain.trim(),
      // a typed or corrected address is the user's own, not a guess
      confidence: r.found && r.found.domain === r.domain.trim() ? r.found.confidence : null,
    }));
    saveBtn.disabled = true;
    try {
      const res = await api('/api/manufacturers/discovered', { method: 'POST', body: { items } });
      const done = new Set(items.map(i => i.brand.toLowerCase()));
      const skipped = new Set((res.skipped || []).map(s => s.split(':')[0].toLowerCase()));
      mfrFind.results = mfrFind.results.filter(r => !done.has(r.brand.toLowerCase()) || skipped.has(r.brand.toLowerCase()));
      notify(res.skipped && res.skipped.length ? 'warn' : 'ok', `Saved ${res.saved} manufacturer website${res.saved === 1 ? '' : 's'}.`, res.skipped);
    } catch (e) {
      notify('error', e.message, e.details);
    }
    render();
  });
  return el('div', { class: 'find-review' },
    el('h3', { text: 'Review what was found' }),
    el('p', { class: 'muted small', text: 'High and medium matches are ticked. Low-confidence guesses are not: open the link to check before ticking. Correct any address, or type one for a brand that was not found.' }),
    el('div', { class: 'table-wrap' },
      el('table', { class: 'data compact' },
        el('thead', {}, el('tr', {}, ['Save', 'Brand', 'Website', 'Match', 'Page', ''].map(h => el('th', { text: h })))),
        tbody)),
    el('div', { class: 'actions' },
      saveBtn,
      el('button', {
        type: 'button', class: 'btn ghost', disabled: mfrFind.running,
        onclick: () => { mfrFind.results = []; mfrFind.total = 0; mfrFind.done = 0; paintMfrFind(); },
      }, 'Clear results')));
}

function mfrTriedModal(r) {
  openRefModal(`${r.brand}: addresses tried`, el('div', {},
    r.found
      ? el('p', {}, 'Best match: ', el('strong', { text: r.found.domain }), ' ', confBadge(r.found.confidence))
      : el('p', { class: 'muted', text: r.error ? `Lookup failed: ${r.error}` : 'No website matched this brand.' }),
    r.tried.length
      ? el('div', { class: 'table-wrap' },
        el('table', { class: 'data compact' },
          el('thead', {}, el('tr', {}, ['Address', 'Ended up at', 'Page title', 'Result'].map(h => el('th', { text: h })))),
          el('tbody', {}, r.tried.map(t => el('tr', {},
            el('td', { text: t.host }),
            el('td', { class: 'small', text: t.finalHost && t.finalHost !== t.host ? t.finalHost : '' }),
            el('td', { class: 'small', text: t.title || '' }),
            el('td', { class: 'small' }, t.confidence ? confBadge(t.confidence) : null, ' ', el('span', { class: 'muted', text: t.reason || '' })))))))
      : null));
}

// manufacturer websites, one per brand: condensed table, details and edits in a popup
function manufacturersSection(list) {
  const brandIn = el('input', { type: 'text', placeholder: 'Brand (as on your products)', 'aria-label': 'Brand' });
  const domainIn = el('input', { type: 'text', placeholder: 'manufacturer.com (optional)', 'aria-label': 'Manufacturer website' });
  const tbody = el('tbody', {});
  const bulk = bulkSiteTools('manufacturer', tbody);
  tbody.replaceChildren(...list.map(m => {
    const open = () => openMfrModal(m);
    const link = m.domain ? safeUrl(/^https?:\/\//i.test(m.domain) ? m.domain : `https://${m.domain}`) : null;
    const ex = bulk.add(m, null);
    const tr = openRow(open, [
      ex.checkTd,
      el('td', {}, el('strong', { text: m.brand })),
      el('td', {}, link ? el('a', { href: link, target: '_blank', rel: 'noopener noreferrer', text: m.domain }) : el('span', { class: 'muted', text: 'No website' })),
      el('td', { class: 'num', text: m.products || 0 }),
      ex.statusTd,
      el('td', { class: 'small' },
        m.blockedUntil ? el('span', { class: 'bad', text: `Paused until ${fmtWhen(m.blockedUntil)}` })
          : m.discovered ? [el('span', { class: 'muted', text: 'Found automatically · ' }), confBadge(m.discovered.confidence)]
            : el('span', { class: 'muted', text: 'Entered' })),
      el('td', { class: 'num nowrap' }, brandActions(m), ' ', editBtn(open)),
    ], `${m.brand}: open details`);
    bulk.rows.get(m.id).tr = tr;
    return tr;
  }));
  return el('section', { class: 'card-block' },
    el('div', { class: 'section-head' },
      el('h2', { text: `Manufacturer websites (${list.length})` }),
      list.length > 8 ? tableFilter(tbody, 'Filter brands') : null),
    el('p', { class: 'muted small', text: 'One website per brand. Click a row to see its details, work out its recipe, index its sitemap, correct the website, or delete it.' }),
    list.length ? bulk.bar() : null,
    list.length
      ? el('div', { class: 'table-wrap' },
        el('table', { class: 'data compact' },
          el('thead', {}, el('tr', {},
            el('th', {}, bulk.headCheck), el('th', { text: 'Brand' }), el('th', { text: 'Website' }), el('th', { class: 'num', text: 'Products' }), el('th', { text: 'Structure / sitemap' }), el('th', { text: 'Source' }), el('th', {}))),
          tbody))
      : el('p', { class: 'muted', text: 'None yet. Use Find brand websites above, import a list, or add one below.' }),
    el('form', {
      class: 'inline-form',
      onsubmit: async e => {
        e.preventDefault();
        const brand = brandIn.value.trim(), domain = domainIn.value.trim();
        if (!brand) { notify('error', 'Enter a brand.'); return; }
        try {
          await api('/api/manufacturers', { method: 'POST', body: { brand, domain: domain || undefined } });
          notify('ok', `Added ${brand}.`);
        } catch (ex) {
          notify('error', ex.message);
        }
        render();
      },
    }, brandIn, domainIn, el('button', { type: 'submit', class: 'btn' }, 'Add manufacturer')));
}

// ---------- match a brand's products to manufacturer pages, review, then pull data ----------
// Step 1 reads only the pages already stored from the sitemap (no fetching). Step 2 runs only on the button:
// one product at a time per brand, paced by the server, with Stop. Hand-set pages are never replaced by a suggestion.
const MATCH_PULL_PER_SITE = 40;

function openMatchModal(mfrs) {
  const list = mfrs.filter(m => m.domain && String(m.domain).trim());
  if (!list.length) { notify('error', 'These brands have no manufacturer website yet.'); return; }
  const title = list.length === 1 ? `Match products: ${list[0].brand}` : `Match products: ${list.length} brands`;
  const host = el('div', {});
  const modal = openRefModal(title, host, { wide: true, onClose: () => { S.stop = true; } }); // closing the popup ends the run
  const S = { loading: true, brands: [], rows: [], running: false, stop: false, only: 'todo', done: 0, total: 0, found: 0, missed: 0, errors: [], note: '' };

  async function load() {
    S.loading = true; S.note = ''; paint();
    S.brands = []; S.rows = [];
    for (const m of list) {
      try {
        const r = await api(`/api/manufacturers/${encodeURIComponent(m.id)}/match`, { method: 'POST' });
        S.brands.push(r);
        for (const p of r.products) {
          const best = p.candidates[0];
          const row = { m, p, status: '', sel: p.current ? 'current' : best ? '0' : 'none', link: '', tick: false };
          row.tick = p.current ? !p.pulled : !!best && best.confidence !== 'low';
          S.rows.push(row);
        }
      } catch (e) {
        S.brands.push({ id: m.id, brand: m.brand, error: e.message, products: [] });
      }
    }
    S.loading = false; paint();
  }

  const chosenUrl = r => {
    if (r.sel === 'none') return { url: '', manual: false };
    if (r.sel === 'link') return { url: r.link.trim(), manual: true };
    if (r.sel === 'current') return { url: r.p.current.url, manual: r.p.current.manual };
    const c = r.p.candidates[+r.sel];
    return { url: c ? c.url : '', manual: false };
  };

  async function indexBrand(b) {
    S.note = `Reading the ${b.brand} sitemap… (one site, paced)`; S.indexing = b.id; paint();
    try {
      const res = await api(`/api/manufacturers/${encodeURIComponent(b.id)}/index`, { method: 'POST' });
      S.note = res.blocked ? `${b.brand} asked us to back off. Try again later.` : res.error ? res.error
        : `Sitemap read: ${Number(res.pages || 0).toLocaleString()} pages stored${res.done ? '' : '. More sitemaps remain: press Index sitemap again.'}`;
    } catch (e) { S.note = e.message; }
    S.indexing = null;
    const keep = S.note;
    await load();
    S.note = keep; paint();
  }

  // save the ticked choices, grouped per brand
  async function save(rows) {
    const out = { saved: 0, keptManual: 0, rejected: [] };
    for (const m of list) {
      const items = rows.filter(r => r.m.id === m.id).map(r => { const c = chosenUrl(r); return { product_id: r.p.id, url: c.url, manual: c.manual && (r.sel === 'link' || (r.sel === 'current' && r.p.current.manual)) }; })
        .filter(i => i.url);
      if (!items.length) continue;
      const res = await api(`/api/manufacturers/${encodeURIComponent(m.id)}/matches`, { method: 'POST', body: { items } });
      out.saved += res.saved; out.keptManual += res.keptManual; out.rejected.push(...res.rejected);
    }
    return out;
  }

  async function saveOnly() {
    const rows = S.rows.filter(r => r.tick && chosenUrl(r).url);
    if (!rows.length) { notify('error', 'Tick at least one product with a page.'); return; }
    try {
      const res = await save(rows);
      notify(res.rejected.length ? 'warn' : 'ok', `Saved ${res.saved} page${res.saved === 1 ? '' : 's'}${res.keptManual ? `, kept ${res.keptManual} set by hand` : ''}.`, res.rejected.map(x => `Product ${x.product_id}: ${x.reason}`));
    } catch (e) { notify('error', e.message); return; }
    await load();
  }

  async function saveAndPull() {
    if (S.running) return;
    const rows = S.rows.filter(r => r.tick && chosenUrl(r).url);
    if (!rows.length) { notify('error', 'Tick at least one product with a page.'); return; }
    S.running = true; S.stop = false; paint();
    try {
      const res = await save(rows);
      if (res.rejected.length) notify('warn', `${res.rejected.length} link${res.rejected.length === 1 ? '' : 's'} not saved.`, res.rejected.map(x => `Product ${x.product_id}: ${x.reason}`));
    } catch (e) { S.running = false; paint(); notify('error', e.message); return; }
    // one lane per brand: its products one after another, MATCH_PULL_PER_SITE at most per press
    const lanes = list.map(m => ({ m, rows: rows.filter(r => r.m.id === m.id).slice(0, MATCH_PULL_PER_SITE), done: 0, found: 0, blocked: false }))
      .filter(l => l.rows.length);
    Object.assign(S, { done: 0, found: 0, missed: 0, errors: [], lanes, total: lanes.reduce((n, l) => n + l.rows.length, 0) });
    paint();
    await Promise.all(lanes.map(async (lane, li) => {
      await laneStart(li);
      let misses = 0;
      for (const k of shuffled(lane.rows.length)) {
        const r = lane.rows[k];
        if (S.stop || lane.blocked) break;
        await missPause(misses);
        if (S.stop) break;
        r.status = 'Reading page…'; paint();
        try {
          const res = await api(`/api/products/${encodeURIComponent(r.p.id)}/manufacturer`, { method: 'POST', body: { bulk: true, storedOnly: true } });
          r.status = res.filled && res.filled.length ? `Filled: ${res.filled.join(', ')}` : 'Read; nothing new to fill';
          r.p.pulled = true; r.tick = false; r.p.current = { url: res.url, manual: r.sel === 'link' || !!r.p.current?.manual };
          r.sel = 'current'; lane.found++; S.found++; misses = 0;
        } catch (e) {
          misses++;
          if (e.status === 401) S.stop = true;
          if (e.status === 409) { lane.blocked = true; r.status = e.message; }
          else { r.status = `Failed: ${e.message}`; S.missed++; S.errors.push(`${lane.m.brand} · ${r.p.sku || r.p.id}: ${e.message}`); }
        }
        lane.done++; S.done++;
        if (lane.blocked) S.done += lane.rows.length - lane.done;
        paint();
      }
    }));
    const stopped = S.stop;
    S.running = false; S.stop = false; paint();
    notify(S.missed ? 'warn' : 'ok', `${stopped ? 'Stopped' : 'Batch done'}: data pulled for ${S.found} product${S.found === 1 ? '' : 's'}, ${S.missed} failed. Press the button again for the next batch.`, S.errors.slice(0, 50));
  }

  function paint() {
    if (S.loading) { host.replaceChildren(el('p', { class: 'muted', role: 'status' }, spinner(), ' Matching products to stored manufacturer pages (nothing is fetched)…')); return; }
    const parts = [];
    for (const b of S.brands) {
      if (b.error) parts.push(el('p', { class: 'recipe-msg bad', text: `${b.brand}: ${b.error}` }));
      else if (!b.indexed) {
        parts.push(el('div', { class: 'recipe-msg bad' },
          `${b.brand}: its pages are not indexed yet, so there is nothing to match against. `,
          el('button', { type: 'button', class: 'btn small', disabled: !!S.indexing || S.running, onclick: () => indexBrand(b) }, S.indexing === b.id ? 'Reading…' : 'Index sitemap')));
      } else if (!b.products.length) parts.push(el('p', { class: 'muted small', text: `${b.brand}: no products with this brand.` }));
      else if (b.capped) parts.push(el('p', { class: 'muted small', text: `${b.brand}: only the first ${Number(b.scanned).toLocaleString()} of ${Number(b.indexed).toLocaleString()} stored pages were compared.` }));
    }
    if (S.note) parts.push(el('p', { class: 'small', role: 'status', text: S.note }));
    const shown = S.rows.filter(r => S.only === 'all' || !r.p.current || !r.p.pulled);
    const matched = S.rows.filter(r => r.p.candidates.length || r.p.current).length;
    if (S.rows.length) {
      const ticked = S.rows.filter(r => r.tick && chosenUrl(r).url).length;
      parts.push(
        el('p', { class: 'muted small', text: `${S.rows.length} product${S.rows.length === 1 ? '' : 's'}, ${matched} with a suggested or saved page. Pick the right page for each (or paste a link, or choose no page), tick the ones to use, then save. Nothing is fetched until you press “Save and pull data”. Details already filled in on a product are kept. Pages you set by hand are never replaced by a suggestion.` }),
        el('div', { class: 'actions' },
          el('label', { class: 'check small' }, el('input', { type: 'checkbox', checked: S.only === 'all', disabled: S.running, onchange: e => { S.only = e.target.checked ? 'all' : 'todo'; paint(); } }), ' Also show products already pulled'),
          el('button', { type: 'button', class: 'btn ghost small', disabled: S.running, onclick: () => { for (const r of shown) r.tick = !!chosenUrl(r).url && (r.p.candidates[0]?.confidence !== 'low' || r.sel !== '0'); paint(); } }, 'Tick all with a page'),
          el('button', { type: 'button', class: 'btn ghost small', disabled: S.running, onclick: () => { for (const r of S.rows) r.tick = false; paint(); } }, 'Untick all')),
        el('div', { class: 'table-wrap' }, el('table', { class: 'data compact' },
          el('thead', {}, el('tr', {}, el('th', {}), list.length > 1 ? el('th', { text: 'Brand' }) : null, el('th', { text: 'Product' }), el('th', { text: 'Manufacturer page' }), el('th', { text: 'Match' }), el('th', { text: 'Result' }))),
          el('tbody', {}, shown.map(r => matchRow(r))))),
        el('div', { class: 'actions' },
          S.running
            ? el('button', { type: 'button', class: 'btn danger', disabled: S.stop, onclick: () => { S.stop = true; paint(); } }, S.stop ? 'Stopping…' : 'Stop')
            : [el('button', { type: 'button', class: 'btn', disabled: !ticked, onclick: saveAndPull }, `Save and pull data (${ticked})`),
              el('button', { type: 'button', class: 'btn ghost', disabled: !ticked, onclick: saveOnly }, 'Save pages only')]));
      if (S.total) {
        parts.push(el('progress', { class: 'pull-progress', max: S.total, value: S.done, 'aria-label': 'Pull progress' }),
          el('div', { class: 'small', text: `${S.done} of ${S.total} · ${S.found} pulled · ${S.missed} failed${S.running ? ' · keep this tab open' : ''}` }));
        if (S.lanes && S.lanes.some(l => l.blocked)) parts.push(el('p', { class: 'recipe-msg bad', text: `Paused by the site: ${S.lanes.filter(l => l.blocked).map(l => l.m.brand).join(', ')}` }));
      }
    }
    host.replaceChildren(...parts);
  }

  function matchRow(r) {
    const { p } = r;
    const opts = [];
    if (p.current) opts.push(el('option', { value: 'current', selected: r.sel === 'current', text: `${p.current.manual ? 'Set by hand' : 'Saved'}: ${p.current.url}` }));
    p.candidates.forEach((c, i) => opts.push(el('option', { value: String(i), selected: r.sel === String(i), text: `${c.url} (${c.confidence})` })));
    opts.push(el('option', { value: 'link', selected: r.sel === 'link', text: 'Enter a link…' }));
    opts.push(el('option', { value: 'none', selected: r.sel === 'none', text: 'No page' }));
    const linkIn = el('input', { type: 'url', class: 'match-pick', value: r.link, placeholder: `https://${r.m.domain}/…`, 'aria-label': `Page link for ${p.sku || p.id}`, hidden: r.sel !== 'link', disabled: S.running });
    linkIn.addEventListener('input', () => { r.link = linkIn.value; r.tick = !!r.link.trim(); });
    const pick = el('select', { class: 'match-pick', 'aria-label': `Page for ${p.sku || p.id}`, disabled: S.running }, opts);
    pick.addEventListener('change', () => { r.sel = pick.value; r.tick = !!chosenUrl(r).url; paint(); });
    const tick = el('input', { type: 'checkbox', checked: r.tick, disabled: S.running || !chosenUrl(r).url, 'aria-label': `Use page for ${p.sku || p.id}` });
    tick.addEventListener('change', () => { r.tick = tick.checked; paint(); });
    const cand = r.sel !== 'current' && /^\d+$/.test(r.sel) ? p.candidates[+r.sel] : null;
    const href = safeUrl(chosenUrl(r).url);
    return el('tr', {},
      el('td', {}, tick),
      list.length > 1 ? el('td', { class: 'small', text: r.m.brand }) : null,
      el('td', {}, el('strong', { text: p.sku || p.mpn || `#${p.id}` }), p.description ? el('div', { class: 'muted small', text: p.description }) : null),
      el('td', {}, pick, linkIn, href ? el('div', { class: 'small' }, el('a', { href, target: '_blank', rel: 'noopener noreferrer', text: 'Open page' })) : null),
      el('td', {}, cand ? confBadge(cand.confidence) : r.sel === 'current' ? el('span', { class: 'muted small', text: p.current.manual ? 'By hand' : 'Saved' }) : el('span', { class: 'muted small', text: r.sel === 'link' ? 'Your link' : p.candidates.length ? '' : 'No match' })),
      el('td', { class: 'small', text: r.status || (p.pulled ? 'Already pulled' : '') }));
  }

  load();
}

// per-brand buttons: open this brand's products on the dashboard, or match them to its website pages and pull the data
function brandActions(m) {
  const view = el('button', {
    type: 'button', class: 'btn ghost small', title: `Show ${m.brand} products on the dashboard`,
    onclick: () => { state.dash.brand = m.brand; location.hash = '#/'; },
  }, 'View products');
  const pull = el('button', { type: 'button', class: 'btn small', title: `Match ${m.brand} products to pages on its website (from the stored sitemap), review them, then pull the data` }, 'Match products and pull data');
  if (!m.domain || m.blockedUntil) {
    pull.disabled = true;
    pull.title = m.blockedUntil ? `Paused until ${fmtWhen(m.blockedUntil)}` : 'Save a website for this brand first';
  }
  pull.addEventListener('click', () => openMatchModal([m]));
  return el('span', { class: 'brand-actions' }, view, ' ', pull);
}

function openMfrModal(m) {
  const domainIn = el('input', { type: 'text', value: m.domain || '', placeholder: 'manufacturer.com', 'aria-label': `Website for ${m.brand}` });
  const searchIn = el('input', { type: 'text', value: m.searchUrl || '', placeholder: 'https://manufacturer.com/search?q={q} (optional)', 'aria-label': `Search URL for ${m.brand}` });
  const regionIn = el('input', { type: 'text', value: m.regionPath || '', placeholder: m.regionAuto ? `auto: ${m.regionAuto}` : 'auto (en-au preferred)', 'aria-label': `Region path for ${m.brand}`, maxlength: 8 });
  const save = async body => {
    try {
      await api(`/api/manufacturers/${encodeURIComponent(m.id)}`, { method: 'PUT', body });
      notify('ok', `Saved ${m.brand}.`);
    } catch (e) {
      notify('error', e.message);
      return;
    }
    closeRefModal();
    render();
  };
  const link = m.domain ? safeUrl(/^https?:\/\//i.test(m.domain) ? m.domain : `https://${m.domain}`) : null;
  openRefModal(m.brand, el('form', {
    class: 'stack-form',
    onsubmit: e => { e.preventDefault(); save({ domain: domainIn.value.trim(), searchUrl: searchIn.value.trim(), regionPath: regionIn.value.trim() }); },
  },
  el('p', { class: 'muted small', text: `${m.products || 0} product${m.products === 1 ? '' : 's'} with this brand.` }),
  m.discovered
    ? el('p', { class: 'small' }, 'This website was found automatically ', confBadge(m.discovered.confidence),
      ` on ${fmtWhen(m.discovered.at)}. If it is wrong, type the right address and press Save.`)
    : null,
  el('label', { class: 'field' }, el('span', { text: 'Website' }), domainIn),
  link ? el('p', { class: 'small' }, el('a', { href: link, target: '_blank', rel: 'noopener noreferrer', text: `Open ${m.domain}` })) : null,
  el('label', { class: 'field' }, el('span', { text: 'Region path (optional)' }), regionIn),
  el('p', { class: 'muted small', text: m.regions && m.regions.length
    ? `Some sites keep each country under a path, e.g. benq.com/en-au/ (not au.benq.com). Leave blank to auto-detect (en-au preferred); type another such as en-us, or "all" to keep every region. ${m.regionUsed ? `Indexing only /${m.regionUsed}/ pages and global ones. ` : ''}Seen in the sitemap: ${m.regions.slice(0, 12).join(', ')}.`
    : 'Some sites keep each country under a path, e.g. benq.com/en-au/ (not au.benq.com). Leave blank to auto-detect from the sitemap (en-au preferred); type another such as en-us, or "all" to keep every region. Applies the next time you press Index sitemap.' }),
  el('label', { class: 'field' }, el('span', { text: 'Search URL (optional)' }), searchIn),
  el('p', { class: 'muted small', text: 'A product page’s “Search manufacturer site” button looks the product up on this site (robots.txt respected, requests paced, pauses when the site says back off). The search URL is learned after the first hit, so it can usually stay empty.' }),
  m.linkPattern ? el('p', { class: 'muted small' }, 'Learned product link pattern: ', el('code', { text: m.linkPattern })) : null,
  m.domain ? structureBlock('manufacturer', m.id, m.brand, { structure: m.structure }) : null,
  m.domain ? siteIndexBlock({ ...m, name: m.brand }, 'manufacturer') : null,
  m.blockedUntil
    ? el('div', { class: 'recipe-msg bad' }, `Paused until ${fmtWhen(m.blockedUntil)} (the site asked us to back off). `,
      el('button', { type: 'button', class: 'btn small', onclick: () => save({ unblock: true }) }, 'Clear pause'))
    : null,
  el('div', { class: 'actions' },
    el('button', { type: 'submit', class: 'btn' }, 'Save'),
    el('button', {
      type: 'button', class: 'btn danger',
      onclick: async () => {
        if (!confirm(`Remove the ${m.brand} manufacturer website?`)) return;
        try {
          await api(`/api/manufacturers/${encodeURIComponent(m.id)}`, { method: 'DELETE' });
          notify('ok', `Removed ${m.brand}.`);
        } catch (e) {
          notify('error', e.message);
        }
        closeRefModal();
        render();
      },
    }, 'Delete'))));
  domainIn.focus();
}

async function deleteCompetitor(c) {
  if (!confirm(`Delete “${c.name}”? This cannot be undone.`)) return;
  try {
    await api(`/api/competitors/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
    notify('ok', `Deleted “${c.name}”.`);
  } catch (e) {
    notify('error', e.message, e.details);
  }
  render();
}

async function addCompetitor(body) {
  try {
    await api('/api/competitors', { method: 'POST', body });
    notify('ok', `Added “${body.name}”.`);
  } catch (e) {
    notify('error', e.message, e.details);
  }
  render();
}

// a wholesale competitor with no file but a web address: save the address (and login) and pull it by button, like our own feed.
// CSV, XML, JSON and web pages with a price table all work. Nothing is fetched until a button is pressed.
function competitorFeedForm(c) {
  const urlIn = el('input', { type: 'url', placeholder: 'https://supplier.example.com/prices.csv', 'aria-label': `Feed address for ${c.name}` });
  const userIn = el('input', { type: 'text', autocomplete: 'off', placeholder: 'username (optional)', 'aria-label': 'Feed username' });
  const passIn = el('input', { type: 'password', autocomplete: 'new-password', placeholder: 'password (optional)', 'aria-label': 'Feed password' });
  const msg = el('p', { class: 'muted small', role: 'status' });
  const btn = el('button', { type: 'button', class: 'btn' }, 'Save and pull now');
  let savedId = null; // pressed again after a failed pull: the same feed is changed, not added twice
  btn.addEventListener('click', async () => {
    const url = urlIn.value.trim();
    if (!/^https?:\/\//i.test(url)) { msg.textContent = 'Enter an address starting with http:// or https://'; return; }
    btn.disabled = true;
    try {
      const login = { username: userIn.value.trim() || undefined, password: passIn.value || undefined };
      if (savedId) await api(`/api/feeds/${savedId}`, { method: 'PUT', body: { url, ...login } });
      else savedId = (await api('/api/feeds', { method: 'POST', body: { name: c.name, kind: 'wholesale', competitor_id: c.id, url, ...login } })).id;
      const r = await api(`/api/feeds/${savedId}/pull`, { method: 'POST' });
      msg.textContent = r.ok ? `Saved. ${r.status}` : `Saved, but the pull failed: ${r.status}. Open the feed to fix the column mapping.`;
      notify(r.ok ? 'ok' : 'warn', msg.textContent);
      feedsState.list = await api('/api/feeds');
    } catch (e) { msg.textContent = e.message; notify('error', e.message); }
    btn.disabled = false;
  });
  return el('div', { class: 'stack-form' },
    el('h3', { text: 'Add a feed address' }),
    el('p', { class: 'muted small', text: 'For a supplier with no file to upload. Press Pull now on the feed each day. The address and login are stored on the server only and shown masked.' }),
    el('label', { class: 'field' }, el('span', { text: 'Feed address' }), urlIn),
    el('div', { class: 'row' }, userIn, passIn),
    el('div', { class: 'actions' }, btn), msg);
}

function wholesaleSection(list) {
  const nameIn = el('input', { type: 'text', name: 'name', placeholder: 'Competitor name', required: true, 'aria-label': 'New wholesale competitor name' });
  const feedsFor = c => feedsState.list.filter(f => String(f.competitor_id) === String(c.id));
  const open = c => {
    const feeds = feedsFor(c);
    openRefModal(c.name, el('div', {},
      el('p', { class: 'muted small', text: 'Wholesale competitor. Its prices come from its saved feed URLs or file uploads.' }),
      el('h3', { text: 'Feeds' }),
      feeds.length
        ? el('ul', { class: 'list' }, feeds.map(f => el('li', {},
          el('span', { text: `${f.name} · ${f.url}` }), ' ',
          el('button', { type: 'button', class: 'btn ghost small', onclick: () => openFeedModal(f) }, 'Open feed'))))
        : el('p', { class: 'muted', text: 'No saved feed for this competitor.' }),
      competitorFeedForm(c),
      el('div', { class: 'actions' },
        el('button', { type: 'button', class: 'btn danger', onclick: () => { closeRefModal(); deleteCompetitor(c); } }, 'Delete competitor'))));
  };
  return el('section', { class: 'card-block' },
    el('h2', { text: `Wholesale competitors (${list.length})` }),
    list.length
      ? el('div', { class: 'table-wrap' },
        el('table', { class: 'data compact' },
          el('thead', {}, el('tr', {}, el('th', { text: 'Competitor' }), el('th', { text: 'Feeds' }), el('th', {}))),
          el('tbody', {}, list.map(c => {
            const feeds = feedsFor(c);
            return openRow(() => open(c), [
              el('td', {}, el('strong', { text: c.name })),
              el('td', { class: 'small', text: feeds.length ? feeds.map(f => f.name).join(', ') : '—' }),
              el('td', { class: 'num' }, editBtn(() => open(c))),
            ], `${c.name}: open details`);
          }))))
      : el('p', { class: 'muted', text: 'None yet.' }),
    el('form', {
      class: 'inline-form',
      onsubmit: e => {
        e.preventDefault();
        const name = nameIn.value.trim();
        if (!name) { notify('error', 'Enter a name.'); return; }
        addCompetitor({ name, kind: 'wholesale' });
      },
    }, nameIn, el('button', { type: 'submit', class: 'btn' }, 'Add')));
}

function websiteCard(c, inModal = false) {
  const domainIn = el('input', { type: 'text', value: c.domain || '', placeholder: 'example.com', 'aria-label': `Domain for ${c.name}` });
  const recipeIn = el('textarea', { rows: 6, spellcheck: 'false', 'aria-label': `Recipe for ${c.name}`, text: prettyRecipe(c.recipe) });
  const msg = el('span', { class: 'recipe-msg muted', role: 'status' });
  const saveBtn = el('button', { type: 'button', class: 'btn' }, 'Save');
  saveBtn.addEventListener('click', async () => {
    const raw = recipeIn.value.trim();
    let recipe = null;
    if (raw) {
      try {
        recipe = JSON.parse(raw);
      } catch (e) {
        msg.className = 'recipe-msg bad';
        msg.textContent = `Recipe is not valid JSON: ${e.message}`;
        return;
      }
      if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) {
        msg.className = 'recipe-msg bad';
        msg.textContent = 'Recipe must be a JSON object.';
        return;
      }
    }
    // The server merges with COALESCE, so null means "keep current". To clear a
    // stored value, send an empty one: {} for the recipe, '' for the domain.
    if (!recipe && c.recipe) recipe = {};
    const domain = domainIn.value.trim() || (c.domain ? '' : null);
    saveBtn.disabled = true;
    try {
      await api(`/api/competitors/${encodeURIComponent(c.id)}`, {
        method: 'PUT',
        body: { domain, recipe },
      });
      notify('ok', `Saved “${c.name}”.`);
    } catch (e) {
      notify('error', e.message, e.details);
      saveBtn.disabled = false;
      return;
    }
    render();
  });

  return el('article', { class: inModal ? '' : 'card-block' },
    el('div', { class: 'section-head' },
      inModal ? null : el('h3', { text: c.name }),
      el('button', { type: 'button', class: 'btn danger small', onclick: () => { closeRefModal(); deleteCompetitor(c); } }, 'Delete')),
    el('label', { class: 'field' }, el('span', { text: 'Domain' }), domainIn),
    el('label', { class: 'field' }, el('span', { text: 'Recipe (JSON)' }), recipeIn),
    el('div', { class: 'actions' }, saveBtn, msg),
    structureBlock('retail', c.id, c.name, parseRecipe(c.recipe)),
    siteIndexBlock(c));
}

// "Work out recipe": looks at how one site is built (robots.txt, home page, a sitemap, one product page) in at most
// 5 paced requests and saves the result as its recipe. Runs only when the button is pressed.
function structureBlock(kind, id, name, recipeObj, onDone) {
  const base = kind === 'manufacturer' ? `/api/manufacturers/${encodeURIComponent(id)}` : `/api/sites/${encodeURIComponent(id)}`;
  const out = el('div', { role: 'status', class: 'small' });
  const btn = el('button', { type: 'button', class: 'btn small' }, 'Work out recipe');
  const paint = (st, filled) => {
    const rows = [];
    const row = (k, v) => v ? rows.push(el('tr', {}, el('th', { text: k }), el('td', {}, v))) : null;
    row('Platform', st.platform);
    row('robots.txt', st.robots ? (st.robots.found ? `found · ${st.robots.disallowRules} rules${st.robots.crawlDelay ? ` · crawl-delay ${st.robots.crawlDelay}s` : ''}` : 'none') : null);
    row('Sitemap', st.sitemap ? `${st.sitemap.url}${st.sitemap.index ? ` (index of ${st.sitemap.children} sitemaps${st.sitemap.productSitemaps?.length ? `, ${st.sitemap.productSitemaps.length} product` : ''})` : ''}` : 'not found');
    row('Product URL pattern', st.urlPattern ? el('span', {}, el('code', { text: st.urlPattern.template }), ` (${st.urlPattern.share}% of ${st.sitemap?.sampled || 0} sampled urls)`) : null);
    row('Search URL', st.search ? el('span', {}, el('code', { text: st.search.url }), ` via ${st.search.via}`) : 'not found');
    row('Price', st.page?.price ? `${st.page.price.label} (sample ${st.page.price.sample})` : st.page ? 'not found on the sample page' : null);
    row('EAN / barcode', st.page && (st.page.ids.gtin || 'not found'));
    row('MPN', st.page && (st.page.ids.mpn || 'not found'));
    row('SKU', st.page && (st.page.ids.sku || 'not found'));
    row('JSON-LD fields', st.page?.jsonld?.length ? st.page.jsonld.join(', ') : null);
    row('Meta tags', st.page?.meta?.length ? st.page.meta.join(', ') : null);
    row('Sample page', st.page ? el('a', { href: safeUrl(st.page.url) || '#', target: '_blank', rel: 'noopener noreferrer', text: st.page.url }) : null);
    out.replaceChildren(
      el('p', { text: `Analysed ${fmtWhen(st.analyzedAt)} with ${st.requests} request${st.requests === 1 ? '' : 's'}.${st.summary ? ' Recipe: ' + st.summary + '.' : ''}` }),
      el('div', { class: 'table-wrap' }, el('table', { class: 'data compact' }, el('tbody', {}, rows))),
      filled && filled.length ? el('p', { class: 'ok', text: `Saved to the recipe: ${filled.join(', ')} (values you set by hand are kept).` }) : null,
      st.strategies && st.strategies.length ? el('div', {},
        el('h5', { text: 'What was tried' }),
        el('ul', { class: 'small' }, st.strategies.map(x => el('li', {}, el('strong', { class: x.ok ? 'ok' : 'bad', text: `${x.ok ? '✓' : '✗'} ${x.label}: ` }), x.detail)))) : null,
      ...(st.notes || []).map(n => el('p', { class: 'muted', text: n })));
  };
  if (recipeObj && recipeObj.structure) paint(recipeObj.structure, null);
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.replaceChildren(spinner(), ' Looking at the site…');
    try {
      const r = await api(`${base}/analyze`, { method: 'POST' });
      if (r.blocked) {
        out.replaceChildren(el('p', { class: 'bad', text: `The site asked us to back off. Paused until ${fmtWhen(r.until)}.` }));
      } else {
        paint(r.structure, r.filled);
        notify('ok', `${name}: recipe worked out.`);
        if (onDone) onDone();
      }
    } catch (e) {
      notify('error', e.message, e.details);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Work out recipe';
    }
  });
  // Re-map: forget what was learned automatically (never values typed by hand) and try other ways
  const sitemapIn = el('input', { type: 'text', placeholder: 'https://example.com/sitemap.xml (optional)', 'aria-label': 'Sitemap address' });
  const priceIn = el('input', { type: 'text', placeholder: 'span.price, .price, [data-price], meta:product:price:amount (optional)', 'aria-label': 'Price selector' });
  const remapBtn = el('button', { type: 'button', class: 'btn small ghost' }, 'Re-map / try another way');
  remapBtn.addEventListener('click', async () => {
    remapBtn.disabled = true;
    remapBtn.replaceChildren(spinner(), ' Trying other ways (can take a minute)…');
    try {
      const r = await api(`${base}/remap`, { method: 'POST', body: { sitemapUrl: sitemapIn.value.trim() || undefined, priceSelector: priceIn.value.trim() || undefined } });
      if (r.blocked) {
        out.replaceChildren(el('p', { class: 'bad', text: `The site asked us to back off. Paused until ${fmtWhen(r.until)}.` }));
      } else {
        paint(r.structure, r.filled);
        if (r.discarded && r.discarded.length) out.append(el('p', { class: 'muted small', text: `Forgot the auto-learned: ${r.discarded.join(', ')}.` }));
        const w = r.worked || {};
        notify(w.price && w.find ? 'ok' : 'error', `${name}: ${w.find ? `products found via ${w.find}` : 'no way found to list products'}, price ${w.price ? 'found' : 'not found'}.`);
        if (onDone) onDone();
      }
    } catch (e) {
      notify('error', e.message, e.details);
    } finally {
      remapBtn.disabled = false;
      remapBtn.textContent = 'Re-map / try another way';
    }
  });
  return el('div', { class: 'site-index' },
    el('h4', { text: 'Site structure' }),
    el('p', { class: 'muted small', text: 'Looks at robots.txt, the home page, one sitemap and one product page (5 requests at most, paced) to find the product URL pattern, search URL and where the price, EAN, MPN and SKU are. Saved as this site’s recipe. Only runs when you press the button.' }),
    el('div', { class: 'actions' }, btn),
    el('details', {},
      el('summary', { class: 'small', text: 'Not working or not mapped? Re-map' }),
      el('p', { class: 'muted small', text: 'Forgets what was learned automatically (anything you typed by hand is kept) and tries other ways: sitemap addresses (yours first, then robots.txt and common places), category pages, a search engine site: search, and every price location (JSON-LD, meta tags, microdata, data attributes, CSS class). Shows what worked and why the rest failed. Paced, at most 14 requests, only when you press the button.' }),
      el('label', { class: 'field' }, el('span', { text: 'Sitemap address (optional)' }), sitemapIn),
      el('label', { class: 'field' }, el('span', { text: 'Price selector (optional)' }), priceIn),
      el('div', { class: 'actions' }, remapBtn)),
    out);
}

// what the analysed sites have in common: the method to try first when pulling product data
function commonPatternSection() {
  const host = el('section', { class: 'card-block', 'aria-label': 'Common pattern' }, el('p', { class: 'muted', text: 'Loading…' }));
  api('/api/structure').then(r => {
    if (!r.analysed) {
      host.replaceChildren(el('h2', { text: 'Common pattern' }), el('p', { class: 'muted', text: 'No sites analysed yet. Open a site and press “Work out recipe”.' }));
      return;
    }
    const top = l => l.map(x => `${x.value} (${x.n})`).join(' · ');
    const rows = [['Find products', r.find], ['Price', r.price], ['EAN', r.gtin], ['MPN', r.mpn], ['SKU', r.sku], ['Platform', r.platform]];
    host.replaceChildren(
      el('h2', { text: 'Common pattern' }),
      el('p', { class: 'muted small', text: `From ${r.analysed} analysed site${r.analysed === 1 ? '' : 's'}. The most shared source is what product pulls rely on first.` }),
      el('div', { class: 'table-wrap' }, el('table', { class: 'data compact' }, el('tbody', {}, rows.map(([k, l]) =>
        el('tr', {}, el('th', { text: k }), el('td', { class: 'small', text: top(l) || '—' })))))));
  }).catch(e => host.replaceChildren(el('p', { class: 'bad', text: e.message })));
  return host;
}

// Sitemap index and page crawl controls for one website.
function siteIndexBlock(c, kind = 'retail') {
  const mfr = kind === 'manufacturer';
  const statusEl = el('div', { class: 'muted small', role: 'status', text: 'Loading index status…' });
  const resultEl = el('div', { class: 'muted small', role: 'status' });
  const errEl = el('div', { class: 'recipe-msg bad', role: 'alert' });
  const pauseText = el('span', {});
  const clearBtn = el('button', { type: 'button', class: 'btn small' }, 'Clear pause');
  const pauseEl = el('div', { class: 'recipe-msg bad', role: 'alert', hidden: true }, pauseText, ' ', clearBtn);
  const indexBtn = el('button', { type: 'button', class: 'btn small' }, 'Index sitemap');
  const crawlBtn = el('button', { type: 'button', class: 'btn small' }, 'Crawl pages');
  const refreshBtn = el('button', { type: 'button', class: 'btn small' }, 'Refresh prices');
  const allBox = el('input', { type: 'checkbox', 'aria-label': `Crawl all pages for ${c.name}` });
  const allLabel = el('label', { class: 'muted small' }, allBox, ' Looser match (brand or product type alone is enough)');
  const styleEl = el('div', { class: 'muted small' });
  const sitemapEl = el('div', { class: 'muted small', role: 'status' });
  const verdictEl = el('div', { class: 'muted small', role: 'status' });
  const pagesBtn = el('button', { type: 'button', class: 'btn small' }, 'View pages');
  const base = `${mfr ? '/api/manufacturers' : '/api/sites'}/${encodeURIComponent(c.id)}`;
  // for sites that block us: open the sitemap in your own browser, save it, pick the file(s) here. Nothing is requested from the site.
  const importIn = el('input', { type: 'file', multiple: true, accept: '.xml,.txt,.gz,text/xml,application/xml,text/plain', hidden: true, 'aria-label': `Sitemap files for ${c.name}` });
  const importBtn = el('button', { type: 'button', class: 'btn small ghost', title: 'For sites that block this app: save their sitemap from your own browser, then pick the file(s) here. Nothing is requested from the site.' }, 'Import sitemap file');
  const importMsg = el('div', { class: 'muted small', role: 'status' });
  importBtn.addEventListener('click', () => importIn.click());
  importIn.addEventListener('change', async () => {
    const picked = [...importIn.files];
    importIn.value = '';
    if (!picked.length) return;
    importBtn.disabled = true;
    importMsg.textContent = 'Reading files…';
    try {
      const files = [];
      for (const f of picked) {
        let text;
        if (/\.gz$/i.test(f.name) && typeof DecompressionStream !== 'undefined') text = await new Response(f.stream().pipeThrough(new DecompressionStream('gzip'))).text();
        else text = await f.text();
        files.push({ name: f.name, text });
      }
      const r = await api(`${base}/sitemap/import`, { method: 'POST', body: { files } });
      importMsg.textContent = `Stored ${Number(r.stored).toLocaleString()} pages (${Number(r.pages).toLocaleString()} in total). ${r.note || ''}` +
        (r.childSitemaps.length ? ` This was a sitemap list: also save and import these ${r.childSitemaps.length} sitemaps: ${r.childSitemaps.slice(0, 5).join(', ')}${r.childSitemaps.length > 5 ? '…' : ''}` : '') +
        (r.otherSite ? ` ${r.otherSite} addresses on other sites were ignored.` : '');
      notify('ok', `Imported ${r.stored} pages for ${c.name}.`);
    } catch (e) { importMsg.textContent = e.message; notify('error', e.message); }
    importBtn.disabled = false;
  });
  // links products to stored sitemap pages by address; works even while the site blocks us
  const matchBtn = el('button', { type: 'button', class: 'btn small ghost', title: 'Links your products to pages already stored from the sitemap, by their address. Nothing is requested from the site.' }, 'Match from sitemap');
  matchBtn.addEventListener('click', async () => {
    matchBtn.disabled = true;
    importMsg.textContent = 'Matching…';
    try {
      const r = await api(`${base}/match`, { method: 'POST' });
      importMsg.textContent = r.pages
        ? `Linked ${Number(r.matched).toLocaleString()} products to pages. ${Number(r.already).toLocaleString()} already had a page${r.dropped ? `, ${Number(r.dropped).toLocaleString()} old doubtful links were removed` : ''}${r.unsure ? `, ${Number(r.unsure).toLocaleString()} had more than one equally good page and were left` : ''}.`
        : 'No pages stored yet: press Index sitemap or Import sitemap file first.';
    } catch (e) { importMsg.textContent = e.message; notify('error', e.message); }
    matchBtn.disabled = false;
  });
  // brands: says how this brand's details can be pulled, and reads a data sheet that covers several products
  const howBox = el('div', { class: 'muted small', role: 'status' });
  const howBtn = el('button', { type: 'button', class: 'btn small', title: 'Looks at the pages already stored. Nothing is requested from the site.' }, 'How to index this brand');
  const pageUrl = el('input', { type: 'url', placeholder: 'Data sheet or series page link', 'aria-label': `Data page link for ${c.name || c.brand}` });
  const pageFile = el('input', { type: 'file', accept: '.html,.htm,text/html', hidden: true, 'aria-label': 'Saved page file' });
  const readBtn = el('button', { type: 'button', class: 'btn small ghost' }, 'Read page');
  const fileBtn = el('button', { type: 'button', class: 'btn small ghost', title: 'For pages the app cannot open: save the page in your browser, then pick it here.' }, 'Pick saved page');
  const pageOut = el('div', { class: 'muted small', role: 'status' });
  howBtn.addEventListener('click', async () => {
    howBtn.disabled = true;
    howBox.textContent = 'Checking…';
    try {
      const r = await api(`${base}/match`, { method: 'POST' });
      const total = r.products.length;
      const linked = r.products.filter(p => p.current).length;
      const found = r.products.filter(p => !p.current && p.candidates.some(x => x.confidence !== 'low')).length;
      let next;
      if (!total) next = 'You have no products with this brand yet.';
      else if (!r.indexed) next = 'Next: press Index sitemap.';
      else if (found) next = 'Next: press "Match products and pull data" on this brand, check the ticks, then pull.';
      else if (linked === total) next = 'Every product already has its page.';
      else next = 'Its page addresses do not name your part numbers. Next: paste the link of a data sheet or series page below and press Read page. If the sitemap looks wrong, press Index sitemap again.';
      howBox.textContent = `${Number(r.indexed).toLocaleString()} pages stored. Of ${total} products, ${linked} already have a page and ${found} more were found by address. ${next}`;
    } catch (e) { howBox.textContent = e.message; }
    howBtn.disabled = false;
  });
  async function readPage(body) {
    readBtn.disabled = fileBtn.disabled = true;
    pageOut.textContent = 'Reading…';
    try {
      const r = await api(`${base}/page`, { method: 'POST', body });
      if (!r.items.length) pageOut.textContent = `None of this brand's ${r.total} part numbers are in a table on that page.`;
      else {
        const save = el('button', { type: 'button', class: 'btn small' }, `Save details for ${r.items.length}`);
        save.addEventListener('click', async () => {
          save.disabled = true;
          try {
            const done = await api(`${base}/page`, { method: 'POST', body: { apply: true, items: r.items, url: body.url || '' } });
            pageOut.textContent = `Saved details for ${done.saved} products. Fields you already had are unchanged.`;
          } catch (e) { notify('error', e.message); save.disabled = false; }
        });
        pageOut.textContent = '';
        pageOut.append(el('div', {}, `Found ${r.items.length} of ${r.total} products:`),
          ...r.items.map(i => el('div', {}, `${i.sku}: ${i.description || Object.entries(i.specs).map(([k, v]) => `${k} ${v}`).join(', ')}`)), save);
      }
    } catch (e) { pageOut.textContent = e.message; }
    readBtn.disabled = fileBtn.disabled = false;
  }
  readBtn.addEventListener('click', () => readPage({ url: pageUrl.value.trim() }));
  fileBtn.addEventListener('click', () => pageFile.click());
  pageFile.addEventListener('change', async () => {
    const f = pageFile.files[0];
    pageFile.value = '';
    if (f) readPage({ html: await f.text(), url: pageUrl.value.trim() });
  });
  const BATCH = 15;
  const mfrState = { pages: c.pageCount, note: c.listsProductsNote, lists: c.listsProducts, sitemapIndex: c.sitemapIndex };   // manufacturers have no status endpoint

  let running = null;   // 'index' | 'crawl' | 'refresh' | null
  let remaining = { crawl: null, refresh: null };   // what the last batch said is left, shown on the buttons
  let pause = null;     // { until: epoch ms | null } while the site has asked us to slow down

  const fmt = n => Number(n || 0).toLocaleString();
  const showError = e => { errEl.textContent = e.message || String(e); if (e.details) errEl.textContent += ` (${detailText(e.details)})`; };

  // Accepts epoch seconds, epoch milliseconds, or an ISO date string.
  function toMs(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number' || /^\d+$/.test(String(v))) {
      const n = Number(v);
      return n < 1e12 ? n * 1000 : n;
    }
    const t = Date.parse(v);
    return Number.isNaN(t) ? null : t;
  }

  function applyPause(untilRaw) {
    pause = { until: toMs(untilRaw) };
    paintPause();
  }

  function paintPause() {
    if (!pause) { pauseEl.hidden = true; return; }
    pauseText.textContent = pause.until
      ? `Site asked us to slow down. Paused until ${new Date(pause.until).toLocaleString()}`
      : 'Site asked us to slow down. Paused for now.';
    pauseEl.hidden = false;
  }

  function paintButtons() {
    const busy = running !== null;
    indexBtn.disabled = busy;
    crawlBtn.disabled = busy;
    refreshBtn.disabled = busy;
    const label = (kind, verb) => running === kind ? `${verb}…`
      : `${verb} next ${BATCH}` + (remaining[kind] ? ` (${fmt(remaining[kind])} left)` : '');
    crawlBtn.textContent = label('crawl', 'Crawl');
    refreshBtn.textContent = label('refresh', 'Refresh');
  }

  async function refresh() {
    if (mfr) {
      statusEl.textContent = mfrState.pages == null ? 'Sitemap not indexed yet.' : `${fmt(mfrState.pages)} pages stored`;
      const msi = mfrState.sitemapIndex;
      if (msi) sitemapEl.textContent = `Sitemaps: ${sitemapLine(msi)}${msi.done ? '' : `. ${fmt(msi.read)} of ${fmt(msi.found)} indexed, press Index sitemap again to continue`}.`;
      if (mfrState.note) {
        verdictEl.textContent = mfrState.note;
        verdictEl.className = mfrState.lists === false ? 'recipe-msg bad' : 'muted small';
      }
      return;
    }
    try {
      const s = await api(base);
      let text = `${fmt(s.total)} pages found · ${fmt(s.crawled)} crawled · ${fmt(s.withIdentifiers)} with EAN/MPN/SKU`;
      if (s.skipped !== undefined && s.skipped !== null) text += ` · ${fmt(s.skipped)} skipped (robots.txt)`;
      statusEl.textContent = text;
      const si = s.recipe && s.recipe.sitemapIndex;
      if (si) sitemapEl.textContent = `Sitemaps: ${sitemapLine(si)}${si.done ? '' : `. ${fmt(si.read)} of ${fmt(si.found)} indexed, press Index sitemap again to continue`}.`;
      const st = s.recipe && s.recipe.urlStyle;
      const spot = s.recipe && s.recipe.priceSpot;
      const bits = [];
      if (st) {
        const uses = [st.brands && 'brand', st.categories && 'product type'].filter(Boolean);
        bits.push(uses.length ? `URLs show ${uses.join(' and ')}: crawl only opens pages whose URL matches` : 'URLs show no brand or type: crawl only opens pages whose URL has a product code or model');
      }
      if (spot) bits.push(`Price read from ${spot.label || spot.type}`);
      styleEl.textContent = bits.join(' · ');
      const rc = s.recipe || {};
      if (rc.listsProductsNote) {
        verdictEl.textContent = rc.listsProductsNote;
        verdictEl.className = rc.listsProducts === false ? 'recipe-msg bad' : 'muted small';
      }
      const until = toMs(s.blockedUntil);
      if (until && until > Date.now()) applyPause(until);
      else if (pause && pause.until && pause.until <= Date.now()) { pause = null; paintPause(); }
    } catch (e) {
      statusEl.textContent = '';
      showError(e);
    }
  }

  // Crawl and Refresh prices: one batch of BATCH pages per press, then stop. Nothing continues on its own.
  async function runBatch(kind) {
    const isCrawl = kind === 'crawl';
    const path = isCrawl ? '/crawl' : '/refresh';
    const body = isCrawl
      ? { limit: BATCH, ...(allBox.checked ? { all: true } : {}) }
      : { limit: BATCH };
    running = kind; paintButtons();
    errEl.textContent = ''; resultEl.textContent = '';
    let done = 0;
    let skipped = 0;
    let redirected = 0;
    let ignored = 0;
    let blockedHit = false;
    try {
      const r = await api(`${base}${path}`, { method: 'POST', body });
      done += Number(isCrawl ? r.crawled : r.refreshed) || 0;
      skipped += Number(r.skipped) || 0;
      if (isCrawl) { redirected += Number(r.redirected) || 0; ignored = Number(r.ignored) || 0; }
      const until = toMs(r.until ?? r.blockedUntil);
      if (r.blocked === true || (until && until > Date.now())) {
        blockedHit = true;
        applyPause(r.until ?? r.blockedUntil);
      }
      remaining[kind] = Number(r.remaining) || 0;
      const label = isCrawl ? 'Crawl' : 'Refresh';
      const verb = isCrawl ? 'crawled' : 'refreshed';
      const head = blockedHit ? `${label} paused by site.` : `${label} batch done.`;
      resultEl.textContent = `${head} ${fmt(done)} ${verb}${skipped ? `, ${fmt(skipped)} skipped (robots.txt)` : ''}` +
        `${redirected ? `, ${fmt(redirected)} moved to a new URL` : ''}.` +
        (isCrawl && ignored ? ` ${fmt(ignored)} URLs not opened (don't look like your products).` : '') +
        (!blockedHit && r.note ? ` ${r.note}` : !blockedHit && remaining[kind] ? ` ${fmt(remaining[kind])} left: press again for the next ${BATCH}.` : '');
    } catch (e) {
      showError(e);
    } finally {
      running = null; paintButtons();
      await refresh();
    }
  }

  // one press reads as many sitemaps as one request safely can; press again to carry on where it stopped
  const sitemapLine = r => {
    const bits = [`${fmt(r.found)} sitemap${r.found === 1 ? '' : 's'} found`, `${fmt(r.read)} read`];
    if (r.failed) bits.push(`${fmt(r.failed)} failed`);
    if (r.skipped) bits.push(`${fmt(r.skipped)} skipped (tag/category/blog)`);
    return bits.join(', ');
  };
  indexBtn.addEventListener('click', async () => {
    running = 'index'; paintButtons();
    errEl.textContent = ''; resultEl.textContent = '';
    try {
      const r = await api(`${base}/index`, { method: 'POST' });
      if (r.blocked) { applyPause(r.until); resultEl.textContent = 'The site asked us to back off, so nothing more was fetched.'; }
      else {
        resultEl.textContent = `Stored ${fmt(r.pages)} page URLs (${fmt(r.productLike)} look like products). Sitemaps: ${sitemapLine(r)}.` +
          (r.done ? '' : ` ${fmt(r.read)} of ${fmt(r.found)} sitemaps indexed, press again to continue (${fmt(r.pending)} left).`) +
          (r.capped ? ' Page limit reached for this site.' : '') + ' Nothing else was fetched.' + (r.done && r.note ? ` ${r.note}` : '');
        if (r.failures && r.failures.length) resultEl.textContent += ` Failed: ${r.failures.map(f => `${f.u} (${f.why})`).join('; ')}.`;
        if (mfr) { mfrState.pages = r.pages; mfrState.note = r.note; mfrState.lists = r.listsProducts; mfrState.sitemapIndex = r; }
      }
    } catch (e) {
      showError(e);
    } finally {
      running = null; paintButtons();
      await refresh();
    }
  });

  pagesBtn.addEventListener('click', () => openRefModal(`${c.name}: indexed pages`, sitePagesView(c, kind), { wide: true }));
  crawlBtn.addEventListener('click', () => { if (!running) runBatch('crawl'); });
  refreshBtn.addEventListener('click', () => { if (!running) runBatch('refresh'); });

  clearBtn.addEventListener('click', async () => {
    clearBtn.disabled = true;
    errEl.textContent = '';
    try {
      await (mfr ? api(base, { method: 'PUT', body: { unblock: true } }) : api(`${base}/unblock`, { method: 'POST' }));
      pause = null; paintPause();
      await refresh();
    } catch (e) {
      showError(e);
    } finally {
      clearBtn.disabled = false;
    }
  });

  paintButtons();
  refresh();

  return el('div', { class: 'site-index' },
    el('h4', { text: 'Site index' }),
    el('p', { class: 'muted small', text: '1. Index sitemap stores the site\'s page addresses (it reads only the sitemap). 2. Match from sitemap links your products to those pages without asking the site anything. 3. Refresh reads the prices of linked pages, a few at a time. Crawl is only needed when page addresses do not name the product.' }),
    statusEl,
    verdictEl,
    mfr ? null : styleEl,
    sitemapEl,
    pauseEl,
    el('div', { class: 'actions' }, indexBtn, importBtn, importIn, mfr ? null : matchBtn, pagesBtn, mfr ? null : crawlBtn, mfr ? null : refreshBtn), importMsg,
    mfr ? el('div', { class: 'actions' }, howBtn) : null, mfr ? howBox : null,
    mfr ? el('div', { class: 'actions' }, pageUrl, readBtn, fileBtn, pageFile) : null, mfr ? pageOut : null,
    mfr ? null : el('p', { class: 'muted small', text: 'Refresh re-reads only pages for products you carry, once a day. Slow on purpose to stay polite.' }),
    mfr ? null : allLabel,
    resultEl,
    errEl);
}

// table of every stored page for one website: search box, 100 per page (reads the database only)
function sitePagesView(c, kind = 'retail') {
  const PAGE = 100;
  const base = `${kind === 'manufacturer' ? '/api/manufacturers' : '/api/sites'}/${encodeURIComponent(c.id)}/pages`;
  let offset = 0;
  let q = '';
  const qIn = el('input', { type: 'search', placeholder: 'Search URL, name, SKU (Enter)', 'aria-label': 'Search indexed pages' });
  const info = el('div', { class: 'muted small', role: 'status' });
  const tbody = el('tbody', {});
  const prev = el('button', { type: 'button', class: 'btn small' }, 'Previous');
  const next = el('button', { type: 'button', class: 'btn small' }, 'Next');
  const KIND = { product: 'Product', listing: 'Listing', other: 'Other' };
  async function load() {
    info.textContent = 'Loading…';
    try {
      const r = await api(`${base}?limit=${PAGE}&offset=${offset}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
      tbody.replaceChildren(...r.pages.map(pg => {
        const link = safeUrl(pg.url);
        let path = pg.url;
        try { const u = new URL(pg.url); path = u.pathname + u.search; } catch {}
        return el('tr', {},
          el('td', { class: 'small' }, link ? el('a', { href: link, target: '_blank', rel: 'noopener noreferrer', text: path }) : path),
          el('td', { class: 'small', text: pg.name || '' }),
          el('td', { class: 'small', text: KIND[pg.kind] || '' }),
          el('td', { class: 'small', text: pg.product_sku || '' }),
          el('td', { class: 'num small', text: pg.last_price != null ? `$${Number(pg.last_price).toFixed(2)}` : '' }));
      }));
      const to = Math.min(offset + PAGE, r.total);
      info.textContent = r.total ? `${(offset + 1).toLocaleString()}–${to.toLocaleString()} of ${r.total.toLocaleString()} pages` : 'No pages stored. Press Index sitemap first.';
      prev.disabled = offset === 0;
      next.disabled = offset + PAGE >= r.total;
    } catch (e) {
      info.textContent = e.message || String(e);
    }
  }
  qIn.addEventListener('keydown', e => { if (e.key === 'Enter') { q = qIn.value.trim(); offset = 0; load(); } });
  prev.addEventListener('click', () => { offset = Math.max(0, offset - PAGE); load(); });
  next.addEventListener('click', () => { offset += PAGE; load(); });
  load();
  return el('div', {},
    el('div', { class: 'actions' }, qIn, prev, next),
    info,
    el('div', { class: 'table-wrap' },
      el('table', { class: 'data compact' },
        el('thead', {}, el('tr', {}, ['Page', 'Name', 'Type', 'Our SKU', 'Price'].map(h => el('th', { text: h })))),
        tbody)));
}

// References tab: find new websites that list technology products in Australia. Every search is one button press.
function discoverView(existingList) {
  const msg = el('div', { class: 'muted small', role: 'status' });
  const errEl = el('div', { class: 'recipe-msg bad', role: 'alert' });
  const addedHosts = new Set(existingList.map(c => (c.domain || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')));
  async function add(item, btn) {
    btn.disabled = true; errEl.textContent = '';
    try {
      await api('/api/competitors', { method: 'POST', body: { name: item.name, kind: 'web', domain: item.domain } });
      btn.textContent = 'Added'; addedHosts.add(item.domain);
      msg.textContent = `${item.name} added to Retail website feeds. Open it there to index its sitemap.`;
    } catch (e) { errEl.textContent = e.message || String(e); btn.disabled = false; }
  }
  const row = item => {
    const done = addedHosts.has(item.domain);
    const btn = el('button', { type: 'button', class: 'btn small', disabled: done }, done ? 'Added' : 'Add');
    btn.addEventListener('click', () => add(item, btn));
    const link = safeUrl(`https://${item.domain}`);
    return el('tr', {},
      el('td', {}, el('strong', { text: item.name })),
      el('td', {}, link ? el('a', { href: link, target: '_blank', rel: 'noopener noreferrer', text: item.domain }) : item.domain),
      el('td', { class: 'small', text: item.snippet || '' }),
      el('td', { class: 'num' }, btn));
  };
  const table = rows => el('div', { class: 'table-wrap' }, el('table', { class: 'data compact' },
    el('thead', {}, el('tr', {}, ['Website', 'Domain', 'About', ''].map(h => el('th', { text: h })))),
    el('tbody', {}, rows.map(row))));

  const curatedHost = el('div', {}, el('p', { class: 'muted', text: 'Loading…' }));
  api('/api/discover').then(r => curatedHost.replaceChildren(table(r.retailers.map(x => ({ ...x, snippet: '' }))))).catch(e => { errEl.textContent = e.message || String(e); });

  const qIn = el('input', { type: 'search', value: '', placeholder: 'Type what to search for, then press Search', autocomplete: 'off', 'aria-label': 'Search for websites', size: 40 });
  const goBtn = el('button', { type: 'button', class: 'btn small', disabled: true }, 'Search');
  let busy = false;
  const syncBtn = () => { goBtn.disabled = busy || !qIn.value.trim(); };
  const resHost = el('div', {});
  async function search() {
    const q = qIn.value.trim();
    if (busy || !q) return; // never search on empty input or while a search is running
    busy = true; syncBtn(); errEl.textContent = ''; resHost.replaceChildren(); msg.textContent = 'Searching…';
    try {
      const r = await api('/api/discover/search', { method: 'POST', body: { q } });
      const fresh = r.results.filter(x => !x.added);
      msg.textContent = fresh.length ? `${fresh.length} site${fresh.length === 1 ? '' : 's'} you do not have yet. Check each before adding.` : 'Every result is already in your list. Try a different search.';
      if (fresh.length) resHost.replaceChildren(table(fresh.map(x => ({ name: x.title.slice(0, 60), domain: x.domain, snippet: x.snippet }))));
    } catch (e) { errEl.textContent = e.message || String(e); msg.textContent = ''; }
    finally { busy = false; syncBtn(); }
  }
  goBtn.addEventListener('click', search);
  qIn.addEventListener('input', syncBtn);
  qIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); search(); } });
  return [
    el('p', { class: 'muted small', text: 'Find websites that sell technology products in Australia. Nothing runs by itself: a search happens only when you press Search. Add puts a site in Retail website feeds (no fetching); index its sitemap there.' }),
    el('section', { class: 'card-block' },
      el('h2', { text: 'Search for websites' }),
      el('div', { class: 'actions' }, qIn, goBtn),
      msg, errEl, resHost),
    el('section', { class: 'card-block' },
      el('h2', { text: 'Australian tech retailers (starter list)' }),
      curatedHost),
  ];
}


// ---------- bulk "Work out recipe" and "Index sitemap" for many websites (retail and manufacturers) ----------
// One press goes through every ticked (or filtered) site, one site at a time, one request per site, with a pause
// between sites. The limits are per site (the server paces each site and caps its requests and pages); there is no
// cap on how many sites one press handles. A Stop button ends it after the current site. Sites already done are
// skipped unless "Do again" is ticked. It only runs while this tab is open and only because a button was pressed.
const BULK_GAP_MS = 3000;

function siteState(kind, x) {
  const r = kind === 'manufacturer'
    ? { structure: x.structure, indexedAt: x.indexedAt, pageCount: x.pageCount, blockedUntil: x.blockedUntil, sitemapRoots: x.sitemapRoots }
    : parseRecipe(x.recipe);
  const sm = r.structure;
  const hasRoots = Array.isArray(r.sitemapRoots) && r.sitemapRoots.length > 0;
  return {
    hasRoots,
    // analysed, but no sitemap was found and none was given by hand, or an index read stored no pages
    needsSitemap: !!sm && !sm.sitemap && !hasRoots || (!!r.indexedAt && !r.pageCount && !hasRoots),
    hasRecipe: !!sm,
    // analysed but price or a way to list products was not found: worth a Re-map
    broken: !!sm && !(sm.page?.price && (sm.find || sm.sitemap)),
    indexedAt: r.indexedAt || null,
    pages: r.pageCount ?? null,
    sitemaps: r.sitemapIndex || null,
    paused: !!(r.blockedUntil && Date.parse(r.blockedUntil) > Date.now()),
  };
}

// one run per kind of site, shared by every drawing of the table: leaving the page and coming back shows Stop again
const siteRun = { manufacturer: { busy: false, stopping: false, paint: null, out: null }, retail: { busy: false, stopping: false, paint: null, out: null } };

// registry for one table: add(x, tr) once per row, then tools() returns the bar to show above the table
function bulkSiteTools(kind, tbody) {
  const run_ = siteRun[kind === 'manufacturer' ? 'manufacturer' : 'retail'];
  const rows = new Map();   // id -> { x, st, tr, check, statusTd }
  const label = kind === 'manufacturer' ? 'manufacturers' : 'websites';
  const nameOf = x => (kind === 'manufacturer' ? x.brand : x.name);
  const statusText = st => `${st.hasRecipe ? 'Recipe ✓' : 'No recipe'} · ${st.indexedAt ? `${Number(st.pages || 0).toLocaleString()} pages${st.sitemaps ? ` · sitemaps ${st.sitemaps.read}/${st.sitemaps.found}${st.sitemaps.failed ? ` (${st.sitemaps.failed} failed)` : ''}${st.sitemaps.done ? '' : ', more to read'}` : ''}` : 'Not indexed'}${st.needsSitemap ? ' · Needs a sitemap address' : ''}${st.paused ? ' · Paused' : ''}`;
  const paintRow = r => { r.statusTd.textContent = statusText(r.st); r.statusTd.className = r.st.paused ? 'small bad' : 'small'; };

  function add(x, tr) {
    const st = siteState(kind, x);
    const check = el('input', { type: 'checkbox', 'aria-label': `Select ${nameOf(x)}` });
    const statusTd = el('td', { class: 'small' });
    const r = { x, st, tr, check, statusTd };
    rows.set(x.id, r);
    paintRow(r);
    check.addEventListener('change', () => { handled.recipe.clear(); handled.index.clear(); handled.remap.clear(); handled.setup.clear(); run_.paint(); });
    return { checkTd: el('td', {}, check), statusTd };
  }

  const handled = { recipe: new Set(), index: new Set(), remap: new Set(), setup: new Set() };   // sites touched since the selection last changed
  const failed = new Set();
  const countEl = el('span', { class: 'muted small', role: 'status' });
  const outEl = el('div', { class: 'small', role: 'status' });
  // a run started before this table was drawn carries on here, with its progress text and Stop
  if (run_.busy && run_.out) outEl.append(...run_.out.childNodes);
  run_.out = outEl;
  run_.paint = paintCount;
  const forceBox = el('input', { type: 'checkbox', 'aria-label': 'Do again for sites already done' });
  const setupBtn = el('button', { type: 'button', class: 'btn small primary', title: 'Recipe, then sitemap index, for every site in turn, paced to avoid blocks. Sites with no sitemap are listed for you to review.' }, 'Set up sites');
  const reviewBtn = el('button', { type: 'button', class: 'btn small ghost', title: 'Sites where no sitemap was found: pick or type where it is' }, 'Sitemaps to review');
  const recipeBtn = el('button', { type: 'button', class: 'btn small' }, 'Work out recipe');
  const indexBtn = el('button', { type: 'button', class: 'btn small' }, 'Index sitemap');
  const remapBtn = el('button', { type: 'button', class: 'btn small ghost', title: 'For sites whose recipe or sitemap did not work: forget what was learned automatically and try other ways' }, 'Re-map problem sites');
  const stopBtn = el('button', { type: 'button', class: 'btn small danger', hidden: true }, 'Stop');
  const matchBtn = kind === 'manufacturer'
    ? el('button', { type: 'button', class: 'btn small', title: 'Match the products of the ticked brands to their website pages, then pull data' }, 'Match products and pull data')
    : el('button', { type: 'button', class: 'btn small primary', title: 'Links your products to the pages stored from each site’s sitemap. No shop is contacted.' }, 'Match products to stored pages');
  if (kind !== 'manufacturer') matchBtn.addEventListener('click', runMatch);
  else matchBtn.addEventListener('click', () => { const t = targets(); if (t.length) openMatchModal(t.map(r => r.x)); });
  const headCheck = el('input', { type: 'checkbox', 'aria-label': `Select all shown ${label}` });

  const shown = () => [...rows.values()].filter(r => !r.tr.hidden);
  // ticked rows win; with nothing ticked, whatever the filter currently shows
  const targets = () => {
    const ticked = [...rows.values()].filter(r => r.check.checked);
    return (ticked.length ? ticked : shown()).filter(r => r.x.domain && String(r.x.domain).trim());
  };
  const needs = (act, r, force) => {
    if (r.st.paused || handled[act].has(r.x.id)) return false;
    if (act === 'setup') {
      if (r.st.needsSitemap && !force) return false;
      return force || !r.st.hasRecipe || !r.st.indexedAt || !!(r.st.sitemaps && !r.st.sitemaps.done);
    }
    if (act === 'remap') return force || r.st.broken || failed.has(`recipe:${r.x.id}`) || failed.has(`index:${r.x.id}`);
    return !failed.has(`${act}:${r.x.id}`) && (force || (act === 'recipe' ? !r.st.hasRecipe : (!r.st.indexedAt || (r.st.sitemaps && !r.st.sitemaps.done))));
  };

  function paintCount() {
    const ticked = [...rows.values()].filter(r => r.check.checked).length;
    const t = targets();
    const f = forceBox.checked;
    const left = a => t.filter(r => needs(a, r, f)).length;
    countEl.textContent = (ticked ? `${ticked} selected` : `${t.length} shown (nothing ticked, so the current filter applies)`) +
      ` · ${left('setup')} not set up yet · ${left('recipe')} need a recipe · ${left('index')} need a sitemap index · ${left('remap')} could use a re-map`;
    const idle = !run_.busy;
    const review = [...rows.values()].filter(r => r.st.needsSitemap && r.x.domain);
    reviewBtn.hidden = !review.length;
    reviewBtn.textContent = `Sitemaps to review (${review.length})`;
    setupBtn.disabled = !idle || !left('setup');
    recipeBtn.disabled = !idle || !left('recipe');
    indexBtn.disabled = !idle || !left('index');
    remapBtn.disabled = !idle || !left('remap');
    matchBtn.disabled = !idle;
    stopBtn.hidden = idle;
    forceBox.disabled = !idle;
  }

  const ACT = { recipe: ['analyze', 'Recipe'], index: ['index', 'Sitemap index'], remap: ['remap', 'Re-map'] };
  async function run(act) {
    if (run_.busy) return;
    const force = forceBox.checked;
    const batch = targets().filter(r => needs(act, r, force));
    if (!batch.length) { run_.paint(); return; }
    run_.busy = true; run_.stopping = false; run_.paint();
    const btn = { recipe: recipeBtn, index: indexBtn, remap: remapBtn }[act];
    const idle = btn.textContent;
    let ok = 0, paused = 0, done = 0, more = 0;
    const errs = [];
    try {
      for (let i = 0; i < batch.length; i++) {
        if (run_.stopping) break;
        const r = batch[i];
        const msg = `${ACT[act][1]}: ${nameOf(r.x)} (${i + 1} of ${batch.length})…`;
        btn.replaceChildren(spinner(), ` ${i + 1}/${batch.length}`);
        run_.out.replaceChildren(el('p', { class: 'muted', role: 'status', text: msg + ' One site at a time; press Stop to end after this one.' }));
        try {
          const base = `${kind === 'manufacturer' ? '/api/manufacturers' : '/api/sites'}/${encodeURIComponent(r.x.id)}`;
          const res = await api(`${base}/${ACT[act][0]}`, { method: 'POST' });
          handled[act].add(r.x.id);
          done++;
          if (act === 'index' && !res.blocked && !res.error && !res.done) handled.index.delete(r.x.id);
          if (res.blocked) { r.st.paused = true; paused++; }
          else if (res.error) { failed.add(`${act}:${r.x.id}`); errs.push(`${nameOf(r.x)}: ${res.error}`); }
          else if (act === 'index') {
            r.st.indexedAt = new Date().toISOString(); r.st.pages = res.pages; ok++; failed.delete(`index:${r.x.id}`);
            r.st.sitemaps = { found: res.found, read: res.read, failed: res.failed, done: res.done };
            if (!res.done) more++;
          }
          else {
            r.st.hasRecipe = true; ok++;
            failed.delete(`recipe:${r.x.id}`);
            const sm = res.structure;
            r.st.broken = !(sm?.page?.price && (sm.find || sm.sitemap));
            if (act === 'remap') { failed.delete(`index:${r.x.id}`); if (r.st.broken) errs.push(`${nameOf(r.x)}: still not working (${(res.strategies || []).filter(x => !x.ok).map(x => x.label).join(', ') || 'see Site structure'})`); }
          }
        } catch (e) {
          failed.add(`${act}:${r.x.id}`);
          errs.push(`${nameOf(r.x)}: ${e.message}`);
          handled[act].add(r.x.id);
          done++;
        }
        paintRow(r);
        run_.paint();
        if (i < batch.length - 1 && !run_.stopping) await new Promise(res => setTimeout(res, BULK_GAP_MS));
      }
    } finally {
      run_.busy = false;
      btn.textContent = idle;
      run_.paint();
    }
    const left = targets().filter(r => needs(act, r, force)).length;
    run_.out.replaceChildren(
      el('p', { class: errs.length || paused ? 'bad' : 'ok', text:
        `${ACT[act][1]} ${run_.stopping ? 'stopped' : 'finished'}: ${ok} of ${done} ${label} done` +
        `${paused ? `, ${paused} paused (site asked us to back off)` : ''}${errs.length ? `, ${errs.length} failed or still not working` : ''}. ` +
        (more ? `${more} site${more === 1 ? ' has' : 's have'} more sitemaps to read: press Index sitemap again to continue them. ` : '') +
        (left ? `${left} left, press the button again to continue.` : 'None left.') }),
      ...errs.map(m => el('p', { class: 'muted small', text: m })));
    run_.stopping = false;
  }


  // links products to stored pages for every ticked (or shown) site; works on saved data only, so paused sites are fine too
  async function runMatch() {
    if (run_.busy) return;
    const batch = targets().filter(r => r.st.pages);
    if (!batch.length) { run_.out.replaceChildren(el('p', { class: 'muted', text: 'No stored pages yet: press Set up sites first.' })); return; }
    run_.busy = true; run_.stopping = false; run_.paint();
    const idle = matchBtn.textContent;
    let linked = 0, dropped = 0, done = 0;
    const lines = [];
    for (const r of batch) {
      if (run_.stopping) break;
      matchBtn.replaceChildren(spinner(), ` ${++done}/${batch.length}`);
      try {
        const m = await api(`/api/sites/${encodeURIComponent(r.x.id)}/match`, { method: 'POST' });
        linked += m.matched; dropped += m.dropped || 0;
        if (m.matched || m.dropped) lines.push(`${nameOf(r.x)}: ${m.matched} linked${m.dropped ? `, ${m.dropped} doubtful removed` : ''}`);
      } catch (e) { lines.push(`${nameOf(r.x)}: ${e.message}`); }
    }
    run_.busy = false;
    matchBtn.textContent = idle;
    run_.paint();
    run_.out.replaceChildren(
      el('p', { class: 'ok', text: `${run_.stopping ? 'Stopped' : 'Done'}: ${linked.toLocaleString()} product pages linked on ${done} ${label}${dropped ? `, ${dropped} doubtful links removed` : ''}. No shop was contacted. Next: pull prices from the dashboard.` }),
      ...lines.map(m => el('p', { class: 'muted small', text: m })));
    run_.stopping = false;
  }

  // one button: for each site in turn (random order, jittered pause between sites) work out the recipe, then read one
  // batch of its sitemap. A site with no sitemap is not guessed at: it goes on the review list with suggested
  // addresses. Stops by itself when 3 sites in a row push back. Nothing runs unless this button was pressed.
  async function runSetup() {
    if (run_.busy) return;
    const force = forceBox.checked;
    const batch = targets().filter(r => needs('setup', r, force)).sort(() => Math.random() - 0.5);
    if (!batch.length) { run_.paint(); return; }
    run_.busy = true; run_.stopping = false; run_.paint();
    const idle = setupBtn.textContent;
    const base = r => `${kind === 'manufacturer' ? '/api/manufacturers' : '/api/sites'}/${encodeURIComponent(r.x.id)}`;
    let ok = 0, paused = 0, noMap = 0, more = 0, pushback = 0, aborted = false;
    const errs = [];
    try {
      for (let i = 0; i < batch.length; i++) {
        if (run_.stopping) break;
        const r = batch[i];
        setupBtn.replaceChildren(spinner(), ` ${i + 1}/${batch.length}`);
        let hitBlock = false;
        try {
          if (!r.st.hasRecipe || force) {
            run_.out.replaceChildren(el('p', { class: 'muted', role: 'status', text: `Recipe: ${nameOf(r.x)} (${i + 1} of ${batch.length})… Press Stop to end after this site.` }));
            const a = await api(`${base(r)}/analyze`, { method: 'POST' });
            if (a.blocked) { r.st.paused = true; paused++; hitBlock = true; }
            else if (a.error) { errs.push(`${nameOf(r.x)}: ${a.error}`); }
            else {
              r.st.hasRecipe = true;
              const sm = a.structure;
              r.st.broken = !(sm?.page?.price && (sm.find || sm.sitemap));
              if (!sm?.sitemap && !r.st.hasRoots) r.st.needsSitemap = true;
              else r.st.needsSitemap = false;
            }
            paintRow(r);
          }
          if (!hitBlock && r.st.hasRecipe && !r.st.needsSitemap && !errs.some(m => m.startsWith(`${nameOf(r.x)}:`))) {
            run_.out.replaceChildren(el('p', { class: 'muted', role: 'status', text: `Sitemap: ${nameOf(r.x)} (${i + 1} of ${batch.length})… Press Stop to end after this site.` }));
            const res = await api(`${base(r)}/index`, { method: 'POST' });
            if (res.blocked) { r.st.paused = true; paused++; hitBlock = true; }
            else if (res.error) errs.push(`${nameOf(r.x)}: ${res.error}`);
            else {
              r.st.indexedAt = new Date().toISOString(); r.st.pages = res.pages;
              r.st.sitemaps = { found: res.found, read: res.read, failed: res.failed, done: res.done };
              if (!res.pages && !r.st.hasRoots) r.st.needsSitemap = true;
              if (!res.done) more++;
              ok++;
            }
          }
          if (r.st.needsSitemap) noMap++;
          handled.setup.add(r.x.id);
        } catch (e) {
          errs.push(`${nameOf(r.x)}: ${e.message}`);
          handled.setup.add(r.x.id);
          hitBlock = /429|403|block|back off/i.test(e.message);
        }
        paintRow(r); run_.paint();
        pushback = hitBlock ? pushback + 1 : 0;
        if (pushback >= 3) { aborted = true; break; }
        if (i < batch.length - 1 && !run_.stopping) await new Promise(res => setTimeout(res, BULK_GAP_MS + Math.random() * 3000));
      }
    } finally {
      run_.busy = false;
      setupBtn.textContent = idle;
      run_.paint();
    }
    const left = targets().filter(r => needs('setup', r, force)).length;
    run_.out.replaceChildren(
      el('p', { class: errs.length || paused || aborted ? 'bad' : 'ok', text:
        `Set up ${aborted ? 'stopped (3 sites in a row pushed back, so it paused to stay safe)' : run_.stopping ? 'stopped' : 'finished'}: ${ok} ${label} indexed` +
        `${paused ? `, ${paused} paused (site asked us to back off)` : ''}${noMap ? `, ${noMap} with no sitemap found (use Sitemaps to review)` : ''}${errs.length ? `, ${errs.length} failed` : ''}. ` +
        (more ? `${more} have more sitemaps to read: press Set up sites again. ` : '') +
        (left ? `${left} left, press the button again to continue.` : 'None left.') }),
      ...errs.map(m => el('p', { class: 'muted small', text: m })));
    run_.stopping = false;
    if (noMap && outEl.isConnected) openSitemapReview([...rows.values()].filter(r => r.st.needsSitemap && r.x.domain));
  }

  // popup: for each site with no sitemap, likely addresses to tick, a box to type one, Test (one paced request) and Save
  function openSitemapReview(list) {
    const kindPath = kind === 'manufacturer' ? '/api/manufacturers' : '/api/sites';
    const wrap = el('div', {}, el('p', { class: 'muted small', text: 'No sitemap was found for these sites. Tick likely addresses (nothing is requested until you press Test), or type your own. Save, then press Set up sites again to read it. Saved addresses are never overwritten by automatic runs.' }));
    const body = el('div', {});
    wrap.append(body);
    const modal = openRefModal('Sitemaps to review', wrap, { wide: true });
    const card = r => {
      const box = el('div', { class: 'card-block' }, el('h3', { text: nameOf(r.x) }), el('p', { class: 'muted small', text: 'Loading suggestions…' }));
      api(`${kindPath}/${encodeURIComponent(r.x.id)}/sitemap-suggestions`).then(sg => {
        const checks = [];
        const list = el('div', {});
        const addRow = (url, source, on) => {
          const cb = el('input', { type: 'checkbox', 'aria-label': url }); cb.checked = !!on;
          const out = el('span', { class: 'muted small' });
          const test = el('button', { type: 'button', class: 'btn ghost small' }, 'Test');
          test.addEventListener('click', async () => {
            test.disabled = true; out.textContent = ' Opening…';
            try {
              const t = await api(`${kindPath}/${encodeURIComponent(r.x.id)}/sitemap/test`, { method: 'POST', body: { url: txt.value } });
              out.textContent = t.blocked ? ' Site asked us to back off; try later.' : ` ${t.ok ? '✓' : '✗'} ${t.detail}`;
              if (t.ok) cb.checked = true;
            } catch (e) { out.textContent = ` ✗ ${e.message}`; }
            test.disabled = false;
          });
          const txt = el('input', { type: 'text', value: url || '', placeholder: 'https://…/sitemap.xml', 'aria-label': 'Sitemap address', size: 50 });
          const line = el('div', { class: 'row' }, cb, txt, el('span', { class: 'muted small', text: source }), test, out);
          checks.push({ cb, txt }); list.append(line);
        };
        for (const c of sg.candidates.slice(0, 12)) addRow(c.url, c.source, c.source === 'Saved by you' || c.source === 'Listed in robots.txt');
        addRow('', 'Your own address', false);
        const save = el('button', { type: 'button', class: 'btn small' }, 'Save');
        const status = el('span', { class: 'small', role: 'status' });
        save.addEventListener('click', async () => {
          const roots = checks.filter(c => c.cb.checked && c.txt.value.trim()).map(c => c.txt.value.trim());
          if (!roots.length) { status.textContent = ' Tick or type at least one address.'; return; }
          save.disabled = true;
          try {
            await api(`${kindPath}/${encodeURIComponent(r.x.id)}/sitemap`, { method: 'POST', body: { roots } });
            r.st.hasRoots = true; r.st.needsSitemap = false; r.st.indexedAt = null; handled.setup.delete(r.x.id);
            paintRow(r); paintCount();
            status.className = 'small ok'; status.textContent = ' Saved. Press Set up sites to read it.';
          } catch (e) { status.className = 'small bad'; status.textContent = ` ${e.message}`; save.disabled = false; }
        });
        box.replaceChildren(el('h3', { text: nameOf(r.x) }), el('p', { class: 'muted small', text: sg.note }), list, el('div', { class: 'actions' }, save, status));
      }).catch(e => box.replaceChildren(el('h3', { text: nameOf(r.x) }), el('p', { class: 'bad small', text: e.message })));
      return box;
    };
    body.replaceChildren(...list.map(card));
    return modal;
  }

  setupBtn.addEventListener('click', runSetup);
  reviewBtn.addEventListener('click', () => openSitemapReview([...rows.values()].filter(r => r.st.needsSitemap && r.x.domain)));
  recipeBtn.addEventListener('click', () => run('recipe'));
  indexBtn.addEventListener('click', () => run('index'));
  remapBtn.addEventListener('click', () => run('remap'));
  stopBtn.addEventListener('click', () => { run_.stopping = true; stopBtn.disabled = true; setTimeout(() => { stopBtn.disabled = false; }, 1500); });
  forceBox.addEventListener('change', () => { handled.recipe.clear(); handled.index.clear(); handled.remap.clear(); handled.setup.clear(); paintCount(); });
  headCheck.addEventListener('change', () => {
    for (const r of shown()) r.check.checked = headCheck.checked;
    handled.recipe.clear(); handled.index.clear(); handled.remap.clear(); handled.setup.clear();
    paintCount();
  });
  // filter box edits hide rows: keep the counts in step
  tbody.addEventListener('filterchange', paintCount);

  const bar = () => {
    paintCount();
    return el('div', { class: 'bulk-bar' },
      el('p', { class: 'muted small', text: kind === 'manufacturer'
        ? 'Set up sites first, then match products. Works on the ticked rows, or on all rows shown when none is ticked. Keep this tab open while it runs.'
        : '1. Set up sites reads each site’s sitemap. 2. Match products to stored pages links your products without contacting any shop. 3. Pull prices from the dashboard. Works on the ticked rows, or on all rows shown when none is ticked. Keep this tab open while it runs.' }),
      el('div', { class: 'actions' }, setupBtn, matchBtn, reviewBtn, recipeBtn, indexBtn, remapBtn, stopBtn,
        el('label', { class: 'muted small' }, forceBox, ' Do again for sites already done')),
      countEl, outEl);
  };
  return { add, bar, headCheck, rows };
}

// one condensed row per retail website; domain, recipe and index/crawl controls are in the popup
function websiteTable(list) {
  const open = c => openRefModal(c.name, websiteCard(c, true), { wide: true });
  const tbody = el('tbody', {});
  const bulk = bulkSiteTools('retail', tbody);
  tbody.replaceChildren(...list.map(c => {
    const recipe = parseRecipe(c.recipe);
    const paused = recipe.blockedUntil && Date.parse(recipe.blockedUntil) > Date.now();
    const learned = recipe.searchUrl || recipe.priceSpot || recipe.linkPattern || recipe.method;
    const link = c.domain ? safeUrl(/^https?:\/\//i.test(c.domain) ? c.domain : `https://${c.domain}`) : null;
    const ex = bulk.add(c, null);
    const tr = openRow(() => open(c), [
      ex.checkTd,
      el('td', {}, el('strong', { text: c.name })),
      el('td', {}, link ? el('a', { href: link, target: '_blank', rel: 'noopener noreferrer', text: c.domain }) : el('span', { class: 'muted', text: 'No domain' })),
      el('td', { class: 'small', text: learned ? 'Learned' : 'Not yet' }),
      ex.statusTd,
      el('td', { class: 'small' }, paused ? el('span', { class: 'bad', text: `Paused until ${fmtWhen(recipe.blockedUntil)}` }) : el('span', { class: 'muted', text: 'OK' })),
      el('td', { class: 'num' }, editBtn(() => open(c))),
    ], `${c.name}: open details`);
    bulk.rows.get(c.id).tr = tr;
    return tr;
  }));
  return el('div', {},
    list.length > 8 ? el('div', { class: 'actions' }, tableFilter(tbody, 'Filter websites')) : null,
    bulk.bar(),
    el('div', { class: 'table-wrap' },
      el('table', { class: 'data compact' },
        el('thead', {}, el('tr', {}, el('th', {}, bulk.headCheck), el('th', { text: 'Website' }), el('th', { text: 'Domain' }), el('th', { text: 'Recipe' }), el('th', { text: 'Structure / sitemap' }), el('th', { text: 'Status' }), el('th', {}))),
        tbody)));
}

function websiteSection(list) {
  const nameIn = el('input', { type: 'text', name: 'name', placeholder: 'Shop name', required: true, 'aria-label': 'New website name' });
  const domainIn = el('input', { type: 'text', name: 'domain', placeholder: 'example.com', 'aria-label': 'New website domain' });
  return el('section', { class: 'card-block' },
    el('h2', { text: `Websites (${list.length})` }),
    el('p', { class: 'muted small', text: 'Click a row to open one site.' }),
    el('details', { class: 'help' },
      el('summary', { text: 'Recipe fields (all optional)' }),
      el('ul', {},
        el('li', {}, el('code', { text: 'searchUrl' }), ' — search page URL with a ', el('code', { text: '{q}' }), ' placeholder.'),
        el('li', {}, el('code', { text: 'linkPattern' }), ' — path substring that identifies product URLs, e.g. ', el('code', { text: '/product/' }), '.'),
        el('li', {}, el('code', { text: 'method' }), ' — ', el('code', { text: 'jsonld' }), ', ', el('code', { text: 'meta' }), ' or ', el('code', { text: 'regex' }), '.'),
        el('li', {}, el('code', { text: 'priceRegex' }), ' — regular expression with one capture group for the price; used when method is regex.')),
      el('p', { text: 'The recipe is learned automatically after a successful check, so it can usually be left empty.' })),
    list.length
      ? websiteTable(list)
      : el('p', { class: 'muted', text: 'No websites yet.' }),
    el('form', {
      class: 'inline-form',
      onsubmit: e => {
        e.preventDefault();
        const name = nameIn.value.trim();
        if (!name) { notify('error', 'Enter a name.'); return; }
        addCompetitor({ name, kind: 'web', domain: domainIn.value.trim() || undefined });
      },
    }, nameIn, domainIn, el('button', { type: 'submit', class: 'btn' }, 'Add website')));
}

/* ==========================================================================
   Start
   ========================================================================== */

/* ==========================================================================
   Login and session
   ========================================================================== */

const navEl = $('.nav');

function setNavVisible(on) {
  navEl.hidden = !on;
}

function onLoggedOut() {
  state.authed = false;
  alerts.length = 0;
  showLogin();
}

function showLogin() {
  state.authed = false;
  setNavVisible(false);
  alerts.length = 0;
  paintAlerts();

  const pw = el('input', {
    type: 'password',
    name: 'password',
    autocomplete: 'current-password',
    required: true,
    disabled: !state.configured,
    'aria-label': 'Password',
  });
  const err = el('p', { class: 'login-error', role: 'alert' });
  const btn = el('button', { type: 'submit', class: 'btn', disabled: !state.configured }, 'Sign in');

  const form = el('form', {
    class: 'stack-form',
    onsubmit: async e => {
      e.preventDefault();
      err.textContent = '';
      const password = pw.value;
      if (!password) { err.textContent = 'Enter the password.'; return; }
      pw.disabled = true;
      btn.disabled = true;
      btn.replaceChildren(spinner(), ' Signing in…');
      try {
        await api('/api/login', { method: 'POST', body: { password } });
        state.authed = true;
        setNavVisible(true);
        render();
      } catch (ex) {
        err.textContent = ex.message || 'Sign in failed.';
        pw.disabled = false;
        btn.disabled = false;
        btn.replaceChildren('Sign in');
        pw.select();
      }
    },
  },
  el('label', { class: 'field' }, el('span', { text: 'Password' }), pw),
  err,
  el('div', { class: 'actions' }, btn));

  appEl.replaceChildren(el('section', { class: 'login card-block' },
    el('h1', { text: 'Sign in' }),
    state.configured
      ? null
      : el('p', { class: 'alert error', role: 'alert', text: 'Site not configured: APP_PASSWORD secret missing' }),
    form));
  if (state.configured) pw.focus();
}

async function logout() {
  try {
    await api('/api/logout', { method: 'POST' });
  } catch {
    // Whatever happened server-side, this browser shows the login screen.
  }
  onLoggedOut();
}

async function boot() {
  $('.nav-logout').addEventListener('click', logout);
  try {
    const s = await api('/api/session');
    state.configured = s.configured !== false;
    if (!s.authed) { showLogin(); return; }
    state.authed = true;
  } catch (e) {
    appEl.replaceChildren(el('p', { class: 'alert error', role: 'alert', text: `Could not reach the server: ${e.message}` }));
    return;
  }
  setNavVisible(true);
  render();
}

/* ==========================================================================
   Add product
   ========================================================================== */

const productLink = id => `#/product/${encodeURIComponent(id)}`;

function addSinglePanel() {
  const ids = [
    ['sku', 'SKU'],
    ['ean', 'EAN'],
    ['mpn', 'MPN'],
  ];
  const optional = [
    ['name', 'Name (optional)'],
    ['brand', 'Brand (optional)'],
  ];
  const inputs = {};
  for (const [k, label] of [...ids, ...optional]) {
    inputs[k] = el('input', { type: 'text', name: k, autocomplete: 'off', 'aria-label': label });
  }
  const priceIn = el('input', {
    type: 'number', name: 'price', step: '0.01', min: '0', inputmode: 'decimal',
    'aria-label': 'Our price (optional)',
  });
  const err = el('p', { class: 'login-error', role: 'alert' });
  const btn = el('button', { type: 'submit', class: 'btn' }, 'Add product');

  const setBusy = on => {
    for (const i of Object.values(inputs)) i.disabled = on;
    priceIn.disabled = on;
    btn.disabled = on;
    btn.replaceChildren(...(on ? [spinner(), ' Looking up details…'] : ['Add product']));
  };

  const form = el('form', {
    class: 'stack-form',
    onsubmit: async e => {
      e.preventDefault();
      err.textContent = '';
      const body = {};
      for (const k of ['sku', 'ean', 'mpn', 'name', 'brand']) {
        const v = inputs[k].value.trim();
        if (v) body[k] = v;
      }
      if (!body.sku && !body.ean && !body.mpn) {
        err.textContent = 'Enter at least one of SKU, EAN or MPN.';
        return;
      }
      const priceRaw = priceIn.value.trim();
      if (priceRaw !== '') {
        const n = Number(priceRaw);
        if (!Number.isFinite(n) || n < 0) {
          err.textContent = 'Our price must be a positive number.';
          return;
        }
        body.price = n;
      }
      setBusy(true);
      try {
        const r = await api('/api/products', { method: 'POST', body });
        flash = { kind: 'ok', text: 'Product added. No website was contacted; press Re-lookup details when you want its details looked up.' };
        closeAddProduct();
        location.hash = productLink(r.id);
      } catch (ex) {
        err.textContent = ex.message + (ex.details ? ` (${detailText(ex.details)})` : '');
        setBusy(false);
      }
    },
  },
  el('div', { class: 'form-grid' },
    ...[...ids, ...optional].map(([k, label]) => el('label', { class: 'field' }, el('span', { text: label }), inputs[k])),
    el('label', { class: 'field' }, el('span', { text: 'Our price (optional)' }), priceIn)),
  err,
  el('div', { class: 'actions' }, btn));

  return el('section', { class: 'card-block' }, form);
}

function addBulkPanel() {
  const ta = el('textarea', { rows: 8, spellcheck: 'false', 'aria-label': 'SKUs, one per line', placeholder: 'One SKU per line' });
  const btn = el('button', { type: 'button', class: 'btn' }, 'Add all');
  const status = el('p', { class: 'muted', role: 'status' });
  const list = el('ol', { class: 'bulk-results' });

  btn.addEventListener('click', async () => {
    const skus = [...new Set(ta.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
    list.replaceChildren();
    if (!skus.length) {
      status.textContent = 'Enter at least one SKU.';
      return;
    }
    const total = skus.length;
    let done = 0;
    let ok = 0;
    btn.disabled = true;
    ta.disabled = true;
    status.replaceChildren(spinner(), ` ${done}/${total}`);
    try {
      for (const sku of skus) {
        try {
          const r = await api('/api/products', { method: 'POST', body: { sku } });
          ok++;
          addModal.changed = true;
          list.append(el('li', {},
            el('a', { href: productLink(r.id), text: sku, onclick: () => closeAddProduct() }),
            ' — added'));
        } catch (ex) {
          list.append(el('li', { class: 'bad' }, `${sku} — error: ${ex.message}`));
        }
        done++;
        status.replaceChildren(spinner(), ` ${done}/${total}`);
      }
      status.textContent = `Done: ${ok} added, ${total - ok} failed.`;
    } finally {
      btn.disabled = false;
      ta.disabled = false;
    }
  });

  return el('section', { class: 'card-block' },
    el('label', { class: 'field' },
      el('span', { text: 'SKUs' }),
      ta),
    el('div', { class: 'actions' }, btn, status),
    list);
}

// Add product: a popup on the dashboard with a single-product and a bulk-SKU tab
const addModal = { dialog: null, changed: false };

// closes and removes the popup straight away (the close event fires later, after a new one may be open)
function closeAddProduct() {
  const dialog = addModal.dialog;
  if (!dialog) return;
  addModal.dialog = null;
  if (dialog.open) dialog.close();
  dialog.remove();
  // products added in bulk show up straight away
  if (addModal.changed && dashUI && parseHash().path === '/') { loadDashboard(); loadBrands(); }
  addModal.changed = false;
}

function openAddProduct() {
  if (addModal.dialog) { addModal.dialog.showModal(); return; }
  const tabs = [
    { id: 'single', label: 'Single product' },
    { id: 'bulk', label: 'Bulk SKUs' },
  ];
  const tabBtns = {};
  const panels = {
    single: addSinglePanel(),
    bulk: addBulkPanel(),
  };
  const select = id => {
    for (const t of tabs) {
      const on = t.id === id;
      tabBtns[t.id].setAttribute('aria-selected', String(on));
      tabBtns[t.id].classList.toggle('active', on);
      panels[t.id].hidden = !on;
    }
  };
  for (const t of tabs) {
    tabBtns[t.id] = el('button', {
      type: 'button',
      role: 'tab',
      class: 'tab',
      onclick: () => select(t.id),
    }, t.label);
  }
  select('single');
  addModal.changed = false;
  const dialog = el('dialog', { class: 'modal', 'aria-labelledby': 'add-product-title' },
    el('div', { class: 'section-head' },
      el('h2', { id: 'add-product-title', text: 'Add product' }),
      el('button', { type: 'button', class: 'icon', 'aria-label': 'Close', onclick: () => closeAddProduct() }, '×')),
    el('div', { class: 'tabs', role: 'tablist' }, tabBtns.single, tabBtns.bulk),
    panels.single,
    panels.bulk);
  // clicking the backdrop closes it
  dialog.addEventListener('click', e => { if (e.target === dialog) closeAddProduct(); });
  // Escape closes the dialog itself
  dialog.addEventListener('close', () => { if (addModal.dialog === dialog) closeAddProduct(); });
  addModal.dialog = dialog;
  document.body.append(dialog);
  dialog.showModal();
  dialog.querySelector('input')?.focus();
}

const lowestOf = arr => {
  const v = arr.filter(x => x !== null && x !== undefined);
  return v.length ? Math.min(...v) : null;
};

// "SKU  description" line used in product lists
const skuLine = p => el('span', { class: 'sku-line' },
  el('span', { class: 'sku', text: p.sku || p.mpn || p.ean || `#${p.id}` }),
  el('span', { class: 'sku-desc', text: nameOfProduct(p) }),
  p.added_via ? el('span', { class: 'chip small', title: 'Added to the list by ' + p.added_via, text: 'new · ' + p.added_via }) : null);

/* ==========================================================================
   Equivalent products (linked as interchangeable; prices shown together)
   ========================================================================== */

function equivalentsSection(id, product, data, mine) {
  const day = data.day || todayStr();
  const list = data.equivalents || [];
  const linked = new Set(list.map(e => String(e.id)));
  const priceTd = (v, ref) => {
    if (v === null || v === undefined) return el('td', { class: 'num muted', text: '—' });
    const tone = ref !== null && ref !== undefined && v < ref ? 'bad' : '';
    return el('td', { class: 'num' }, el('span', { class: `price ${tone}`, text: money(v) }));
  };
  // our own row first so the equivalents can be compared against it
  const rows = [
    el('tr', { class: 'this-row' },
      el('td', {}, skuLine({ ...product, id }), el('div', { class: 'muted small', text: 'This product' })),
      el('td', { text: product.brand || '—' }),
      priceTd(mine.own), priceTd(mine.webLow), priceTd(mine.wholesaleLow),
      el('td', {})),
    ...list.map(e => el('tr', {},
      el('td', {}, el('a', { href: `#/product/${encodeURIComponent(e.id)}?day=${day}` }, skuLine(e))),
      el('td', { text: e.brand || '—' }),
      priceTd(e.own, mine.own), priceTd(e.webLow, mine.own), priceTd(e.wholesaleLow, mine.own),
      el('td', { class: 'num' }, el('button', {
        type: 'button', class: 'btn danger small',
        onclick: async ev => {
          ev.currentTarget.disabled = true;
          try {
            await api(`/api/products/${encodeURIComponent(id)}/equivalents/${encodeURIComponent(e.id)}`, { method: 'DELETE' });
            notify('ok', `Unlinked ${e.sku || e.name || e.id}.`);
          } catch (ex) {
            notify('error', ex.message);
          }
          render();
        },
      }, 'Unlink')))),
  ];

  const results = el('ul', { class: 'pick-list', 'aria-label': 'Matching products' });
  let seq = 0;
  // filters narrow the search (brand, category, attributes); with any filter set, an empty search lists matches
  const pf = { brand: '', category: '', attrs: [] };
  const hasFilter = () => !!(pf.brand || pf.category || pf.attrs.length);
  const search = debounce(async q => {
    const mySeq = ++seq;
    if (!q && !hasFilter()) { results.replaceChildren(); return; }
    try {
      const params = [qs({ q, brand: pf.brand, category: pf.category }), ...pf.attrs.map(a => 'attr=' + encodeURIComponent(`${a.key}=${a.value}`))].filter(Boolean).join('&');
      const r = await api('/api/products?' + params);
      if (mySeq !== seq) return;
      const hits = (r.products || []).filter(p => String(p.id) !== String(id) && !linked.has(String(p.id)));
      results.replaceChildren(...(hits.length
        ? hits.map(p => el('li', {}, el('button', {
          type: 'button', class: 'pick',
          onclick: async ev => {
            ev.currentTarget.disabled = true;
            try {
              await api(`/api/products/${encodeURIComponent(id)}/equivalents`, { method: 'POST', body: { product_id: p.id } });
              notify('ok', `Linked ${p.sku || p.name || p.id} as an equivalent.`);
            } catch (ex) {
              notify('error', ex.message);
            }
            render();
          },
        }, skuLine(p), p.brand ? el('span', { class: 'muted small', text: ` · ${p.brand}` }) : null)))
        : [el('li', { class: 'muted small', text: 'No other products match.' })]));
    } catch (ex) {
      notify('error', ex.message);
    }
  }, 250);
  const findIn = el('input', {
    type: 'search', placeholder: 'Search SKU, description, MPN, EAN…', 'aria-label': 'Find an equivalent product',
    oninput: e => search(e.target.value.trim()),
  });
  const runSearch = () => search(findIn.value.trim());

  // filter row: brand, category, attribute = value (chips)
  const brandSel = el('select', { 'aria-label': 'Filter by brand', onchange: e => { pf.brand = e.target.value; runSearch(); } }, el('option', { value: '', text: 'Any brand' }));
  const catSel = el('select', { 'aria-label': 'Filter by category', onchange: e => { pf.category = e.target.value; pf.attrs = []; paintChips(); loadAttrs(); runSearch(); } }, el('option', { value: '', text: 'Any category' }));
  const attrSel = el('select', { 'aria-label': 'Attribute to filter on', onchange: () => paintValues() }, el('option', { value: '', text: 'Attribute…' }));
  const valSel = el('select', { 'aria-label': 'Attribute value', onchange: e => {
    if (!attrSel.value || !e.target.value) return;
    pf.attrs = pf.attrs.filter(a => a.key !== attrSel.value).concat([{ key: attrSel.value, value: e.target.value }]);
    valSel.value = '';
    paintChips();
    runSearch();
  } }, el('option', { value: '', text: 'Value…' }));
  const chips = el('span', { class: 'chips' });
  let attrData = [];
  function paintChips() {
    chips.replaceChildren(...pf.attrs.map(a => el('button', {
      type: 'button', class: 'chip', title: 'Remove filter',
      onclick: () => { pf.attrs = pf.attrs.filter(x => x !== a); paintChips(); runSearch(); },
    }, `${a.key}: ${a.value} ×`)));
  }
  function paintValues() {
    const a = attrData.find(x => x.key === attrSel.value);
    valSel.replaceChildren(el('option', { value: '', text: 'Value…' }), ...(a ? a.values.map(v => el('option', { value: v, text: v })) : []));
  }
  async function loadAttrs() {
    try {
      const f = await api('/api/products/facets?' + qs({ category: pf.category }));
      attrData = f.attrs || [];
      attrSel.replaceChildren(el('option', { value: '', text: 'Attribute…' }), ...attrData.map(a => el('option', { value: a.key, text: a.key })));
      paintValues();
      if (!catSel.dataset.ready) {
        catSel.dataset.ready = '1';
        catSel.append(...(f.categories || []).map(c => el('option', { value: String(c.id), text: `${c.name} (${c.n})` })));
      }
    } catch {}
  }
  api('/api/brands').then(r => brandSel.append(...(r.brands || []).map(b => el('option', { value: b.brand, text: `${b.brand} (${b.n})` })))).catch(() => {});
  loadAttrs();

  return el('section', { class: 'card-block' },
    el('h2', { text: 'Equivalent products' }),
    el('p', { class: 'muted small', text: 'Products linked here are interchangeable. Linking two products that are already in different groups joins the groups. Prices are for ' + day + '; red means cheaper than our price for this product.' }),
    list.length
      ? dataTable(['Product', 'Brand', 'Our price', 'Web lowest', 'Wholesale lowest', ''], rows)
      : el('p', { class: 'muted', text: 'No equivalents linked yet.' }),
    suggestionsBlock(id),
    el('label', { class: 'field' }, el('span', { text: 'Link an equivalent' }), findIn),
    el('div', { class: 'toolbar' }, brandSel, catSel, attrSel, valSel, chips),
    results);
}


// button-triggered: suggests same-brand SKU replacements and likely equivalents from our own list (no fetching)
function suggestionsBlock(id) {
  const host = el('div', { class: 'suggest-host' });
  const btn = el('button', { type: 'button', class: 'btn ghost small' }, 'Suggest equivalents and replacements');
  const link = async (c, ev) => {
    ev.currentTarget.disabled = true;
    try {
      await api(`/api/products/${encodeURIComponent(id)}/equivalents`, { method: 'POST', body: { product_id: c.id } });
      notify('ok', `Linked ${c.sku || c.name || c.id}.`);
      render();
    } catch (ex) { notify('error', ex.message); ev.currentTarget.disabled = false; }
  };
  const list = (title, note, rows) => el('div', {},
    el('h3', { text: title }), el('p', { class: 'muted small', text: note }),
    rows.length
      ? el('ul', { class: 'pick-list' }, rows.map(c => el('li', {},
        el('a', { href: `#/product/${encodeURIComponent(c.id)}` }, skuLine(c)),
        c.brand ? el('span', { class: 'muted small', text: ` · ${c.brand}` }) : null,
        el('div', { class: 'muted small', text: c.reason }),
        el('button', { type: 'button', class: 'btn small', onclick: ev => link(c, ev) }, 'Link as equivalent'))))
      : el('p', { class: 'muted small', text: 'None found.' }));
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    host.replaceChildren(el('p', { class: 'muted small' }, spinner(), ' Looking…'));
    try {
      const r = await api(`/api/products/${encodeURIComponent(id)}/suggestions`);
      host.replaceChildren(
        list('Possible replacements (same brand, only the SKU changes)', 'Linking a replacement puts it in the same equivalents group so prices compare together.', r.replacements || []),
        list('Possible equivalents', 'Similar description and matching specs, any brand.', r.equivalents || []));
    } catch (ex) { host.replaceChildren(el('p', { class: 'muted small', text: ex.message })); }
    btn.disabled = false;
  });
  return el('div', {}, btn, host);
}

/* ==========================================================================
   Custom columns on the product page
   ========================================================================== */

function customFieldsSection(id, data) {
  const cols = data.columns || [];
  const values = data.custom || {};
  return el('section', { class: 'card-block' },
    el('h2', { text: 'Custom columns' }),
    cols.length
      ? el('div', { class: 'custom-grid' }, cols.map(c => {
        const input = el('input', { type: 'text', value: values[c.id] || '', 'aria-label': c.label, maxlength: 1000 });
        let last = values[c.id] || '';
        input.addEventListener('change', async () => {
          const value = input.value.trim();
          if (value === last) return;
          try {
            await api(`/api/products/${encodeURIComponent(id)}/custom/${encodeURIComponent(c.id)}`, { method: 'PUT', body: { value } });
            last = value;
            notify('ok', `Saved ${c.label}.`);
          } catch (ex) {
            notify('error', ex.message);
          }
        });
        return el('label', { class: 'field' }, el('span', { text: c.label }), input);
      }))
      : el('p', { class: 'muted', text: 'No custom columns yet. Add one from the Columns menu on the dashboard.' }));
}

/* ==========================================================================
   Manufacturer website lookup (on the product page)
   ========================================================================== */

function manufacturerBlock(id, product, data) {
  const brand = (product.brand || '').trim();
  const mfr = data.manufacturer;
  const box = el('div', { class: 'mfr-box' });
  if (!brand) {
    box.append(el('p', { class: 'muted small', text: 'Set a brand (Edit details below) to look this product up on its manufacturer’s website.' }));
    return box;
  }
  if (!mfr || !mfr.domain) {
    const domainIn = el('input', { type: 'text', placeholder: 'manufacturer.com', 'aria-label': `Manufacturer website for ${brand}` });
    box.append(
      el('p', { class: 'small', text: `No manufacturer website saved for ${brand}. Add it once and every ${brand} product can use it.` }),
      el('form', {
        class: 'inline-form',
        onsubmit: async e => {
          e.preventDefault();
          const domain = domainIn.value.trim();
          if (!domain) return;
          try {
            if (mfr) await api(`/api/manufacturers/${encodeURIComponent(mfr.id)}`, { method: 'PUT', body: { domain } });
            else await api('/api/manufacturers', { method: 'POST', body: { brand, domain } });
            notify('ok', `Saved ${domain} as the ${brand} website.`);
          } catch (ex) {
            notify('error', ex.message);
          }
          render();
        },
      }, domainIn, el('button', { type: 'submit', class: 'btn small' }, 'Save website')),
      (() => {
        const pageIn = el('input', { type: 'url', placeholder: 'https://… product page link', 'aria-label': 'Manufacturer product page link' });
        return el('form', {
          class: 'inline-form',
          onsubmit: async e => {
            e.preventDefault();
            if (!pageIn.value.trim()) return;
            try {
              await api(`/api/products/${encodeURIComponent(id)}/manufacturer-page`, { method: 'PUT', body: { url: pageIn.value.trim() } });
              notify('ok', 'Manufacturer page saved.');
            } catch (ex) { notify('error', ex.message); }
            render();
          },
        }, el('span', { class: 'muted small', text: 'Or save this product’s page now (the website is taken from it):' }), pageIn, el('button', { type: 'submit', class: 'btn small' }, 'Save page'));
      })());
    return box;
  }

  const overwrite = el('input', { type: 'checkbox' });
  const urlIn = el('input', { type: 'url', placeholder: `https://${mfr.domain.replace(/^https?:\/\//, '')}/…`, 'aria-label': 'Product page link on the manufacturer website' });
  const run = async (btn, url) => {
    btn.disabled = true;
    const label = btn.textContent;
    btn.replaceChildren(spinner(), ' Searching…');
    try {
      const r = await api(`/api/products/${encodeURIComponent(id)}/manufacturer`, {
        method: 'POST', body: { overwrite: overwrite.checked, url: url || undefined },
      });
      notify('ok', r.filled && r.filled.length
        ? `Saved details from ${hostOf(r.url)}: ${r.filled.join(', ')}.`
        : `Found the page on ${hostOf(r.url)}; nothing new to add${overwrite.checked ? '' : ' (tick “Replace existing details” to overwrite)'}.`);
      render();
    } catch (ex) {
      notify('error', ex.message, ex.details);
      btn.disabled = false;
      btn.textContent = label;
    }
  };
  const saveLinkBtn = el('button', { type: 'button', class: 'btn ghost small' }, 'Save link only');
  saveLinkBtn.addEventListener('click', async () => {
    const u = urlIn.value.trim();
    if (!u) { notify('error', 'Paste the product page link first.'); return; }
    saveLinkBtn.disabled = true;
    try {
      await api(`/api/products/${encodeURIComponent(id)}/manufacturer-page`, { method: 'PUT', body: { url: u } });
      notify('ok', 'Manufacturer page saved (not fetched).');
      render();
    } catch (ex) { notify('error', ex.message, ex.details); saveLinkBtn.disabled = false; }
  });
  const clearBtn = el('button', { type: 'button', class: 'btn ghost small' }, 'Clear saved page');
  clearBtn.addEventListener('click', async () => {
    clearBtn.disabled = true;
    try {
      await api(`/api/products/${encodeURIComponent(id)}/manufacturer-page`, { method: 'DELETE' });
      render();
    } catch (ex) { notify('error', ex.message); clearBtn.disabled = false; }
  });
  const searchBtn = el('button', { type: 'button', class: 'btn' }, 'Search manufacturer site');
  searchBtn.addEventListener('click', () => run(searchBtn));
  const readBtn = el('button', { type: 'button', class: 'btn small' }, 'Read this page');
  readBtn.addEventListener('click', () => {
    const u = urlIn.value.trim();
    if (!u) { notify('error', 'Paste the product page link first.'); return; }
    run(readBtn, u);
  });
  const page = data.manufacturerPage;
  const pageUrl = safeUrl(page?.url);
  box.append(...[
    el('h2', { text: 'Manufacturer details' }),
    el('p', { class: 'muted small' },
      `${brand}: ${mfr.domain}`,
      pageUrl ? el('span', {}, ' · page found: ', el('a', { href: pageUrl, target: '_blank', rel: 'noopener noreferrer', text: hostOf(pageUrl) }),
        page.checked_at ? ` (${fmtWhen(page.checked_at)})` : '') : null),
    mfr.blockedUntil
      ? el('p', { class: 'recipe-msg bad', text: `The site asked us to back off; paused until ${fmtWhen(mfr.blockedUntil)}. Clear the pause on the References page (Manufacturers' websites tab).` })
      : null,
    el('div', { class: 'actions' },
      searchBtn,
      el('label', { class: 'check' }, overwrite, ' Replace existing details')),
    el('details', { class: 'edit', open: !data.manufacturerPage }, 
      el('summary', { text: 'Have the product page link? (Read it, or just save it)' }),
      el('div', { class: 'inline-form' }, urlIn, readBtn, saveLinkBtn, data.manufacturerPage ? clearBtn : null)),
    el('p', { class: 'muted small', text: 'Searches by MPN, then SKU. Follows the site’s robots.txt, waits between requests and stops if the site says to back off. Blank fields are filled; existing details are kept unless you tick Replace.' }),
  ].filter(Boolean));
  return box;
}

/* ==========================================================================
   Product details (image, description, specs, edit, re-lookup)
   ========================================================================== */

function specValue(v) {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

function extrasBlock(id, product) {
  const ex = product.extras && typeof product.extras === 'object' ? product.extras : null;
  const btn = el('button', { type: 'button', class: 'btn' }, ex ? 'Pull again' : 'Pull manuals & more');
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.replaceChildren(spinner(), ' Reading page…');
    try {
      const r = await api(`/api/products/${encodeURIComponent(id)}/extras`, { method: 'POST', body: {} });
      notify('ok', `Read ${hostOf(r.url)}: ${r.documents} document${r.documents === 1 ? '' : 's'} (${r.newDocuments} new), ${r.features} feature${r.features === 1 ? '' : 's'}${r.addedSpecs.length ? `, added specs: ${r.addedSpecs.join(', ')}` : ''}.`);
      render();
    } catch (e) {
      notify('error', e.message, e.details);
      btn.disabled = false;
      btn.textContent = ex ? 'Pull again' : 'Pull manuals & more';
    }
  });
  const docs = ex && Array.isArray(ex.documents) ? ex.documents : [];
  const feats = ex && Array.isArray(ex.features) ? ex.features : [];
  return el('div', { class: 'mfr-box' },
    el('h2', { text: 'Manuals, documents and key info' }),
    el('p', { class: 'muted small', text: ex
      ? `Read from ${hostOf(ex.page) || 'the product page'} ${fmtWhen(ex.pulled_at)}.`
      : 'Reads the one saved manufacturer page for manuals, datasheets, feature lists and key facts. Nothing is fetched until you press the button.' }),
    docs.length
      ? el('ul', { class: 'doc-list' }, docs.map(d => {
          const u = safeUrl(d.url);
          return el('li', {}, el('span', { class: 'chip', text: d.kind || 'document' }), ' ',
            u ? el('a', { href: u, target: '_blank', rel: 'noopener noreferrer', text: d.title || u }) : (d.title || ''));
        }))
      : (ex ? el('p', { class: 'muted small', text: 'No manuals or documents found on that page.' }) : null),
    feats.length
      ? el('div', {}, el('h3', { text: 'Features' }), el('ul', {}, feats.map(f => el('li', { text: f }))))
      : null,
    el('div', { class: 'actions' }, btn));
}

function productDetails(id, product, data = {}) {
  const img = safeUrl(product.image);
  const src = safeUrl(product.source_url);
  const specs = product.specs && typeof product.specs === 'object' && !Array.isArray(product.specs)
    ? Object.entries(product.specs)
    : [];

  const relookBtn = el('button', { type: 'button', class: 'btn' }, 'Re-lookup details');
  relookBtn.addEventListener('click', async () => {
    relookBtn.disabled = true;
    relookBtn.replaceChildren(spinner(), ' Looking up…');
    try {
      const r = await api(`/api/products/${encodeURIComponent(id)}/enrich`, { method: 'POST' });
      if (r?.enriched) notify('ok', 'Details refreshed.');
      else notify('warn', 'No page with this product’s details was found. Nothing was changed.');
    } catch (e) {
      notify('error', e.message, e.details);
    }
    render();
  });

  const nameIn = el('input', { type: 'text', name: 'name', value: product.name || '', 'aria-label': 'Name' });
  const statusIn = el('select', { name: 'lifecycle', 'aria-label': 'Status' },
    el('option', { value: '', text: 'Normal (no status)' }),
    LIFECYCLES.map(([v, t]) => el('option', { value: v, text: t, selected: product.lifecycle === v })));
  const descIn = el('textarea', { rows: 5, name: 'description', 'aria-label': 'Description', text: product.description || '' });
  const saveBtn = el('button', { type: 'submit', class: 'btn' }, 'Save details');
  const editForm = el('form', {
    class: 'stack-form',
    onsubmit: async e => {
      e.preventDefault();
      saveBtn.disabled = true;
      try {
        await api(`/api/products/${encodeURIComponent(id)}`, {
          method: 'PUT',
          body: {
            name: nameIn.value.trim(),
            description: descIn.value.trim(),
            lifecycle: statusIn.value,
          },
        });
        notify('ok', 'Saved.');
        render();
      } catch (ex) {
        notify('error', ex.message, ex.details);
        saveBtn.disabled = false;
      }
    },
  },
  el('label', { class: 'field' }, el('span', { text: 'Name' }), nameIn),
  el('label', { class: 'field' }, el('span', { text: 'Status (set by hand; feeds never change it)' }), statusIn),
  el('label', { class: 'field' }, el('span', { text: 'Description' }), descIn),
  el('div', { class: 'actions' }, saveBtn));

  // change manufacturer: always visible, search a saved one or type a new name, saves at once
  const mfrPick = manufacturerPicker('');
  const mfrBtn = el('button', { type: 'button', class: 'btn', disabled: true }, 'Change manufacturer');
  mfrPick.onChange = m => { mfrBtn.disabled = !m || m.brand.toLowerCase() === (product.brand || '').trim().toLowerCase(); };
  mfrBtn.addEventListener('click', async () => {
    const m = mfrPick.get();
    if (!m) return;
    mfrBtn.disabled = true;
    try {
      await api('/api/products/retag', { method: 'POST', body: { ids: [Number(id)], brand: m.brand } });
      notify('ok', `Manufacturer is now ${m.brand}.`);
      render();
    } catch (ex) { notify('error', ex.message, ex.details); mfrBtn.disabled = false; }
  });
  const mfrChange = el('div', { class: 'card-block' },
    el('h2', { text: 'Manufacturer' }),
    el('p', { class: 'small', text: `Currently ${product.brand ? product.brand : 'not set'}. Search the saved manufacturers and pick the right one, or type a new name to add it. No website address is needed.` }),
    mfrPick.node,
    el('div', { class: 'actions' }, mfrBtn));

  return el('section', { class: 'card-block' },
    el('div', { class: 'product-top' },
      img ? el('img', { class: 'product-img', src: img, alt: product.name || 'Product image', loading: 'lazy' }) : null,
      el('div', { class: 'product-desc' },
        lifecycleChip(product) ? el('p', {}, lifecycleChip(product)) : null,
        product.description
          ? el('p', { class: 'desc', text: product.description })
          : el('p', { class: 'muted', text: 'No description yet.' }),
        el('p', { class: 'muted small' },
          src ? el('span', {}, 'Source: ', el('a', { href: src, target: '_blank', rel: 'noopener noreferrer', text: hostOf(src) }), ' · ') : null,
          product.enriched_at ? `Details enriched ${fmtWhen(product.enriched_at)}` : 'Not enriched yet'),
        el('div', { class: 'actions' }, relookBtn))),
    categoryBlock(id, product, data),
    mfrChange,
    manufacturerBlock(id, product, data),
    extrasBlock(id, product),
    el('h2', { text: 'Specs' }),
    specs.length
      ? el('div', { class: 'table-wrap' },
        el('table', { class: 'data specs' },
          el('thead', {}, el('tr', {}, el('th', { text: 'Name' }), el('th', { text: 'Value' }))),
          el('tbody', {}, specs.map(([k, v]) => el('tr', {},
            el('td', { text: k }),
            el('td', { text: specValue(v) }))))))
      : el('p', { class: 'muted', text: 'No specs yet.' }),
    el('details', { class: 'edit' },
      el('summary', { text: 'Edit details' }),
      editForm));
}

/* ==========================================================================
   Feeds (our own feed and wholesale competitor feeds)
   ========================================================================== */

const FEED_FIELDS = [
  ['sku', 'SKU'],
  ['ean', 'EAN / GTIN'],
  ['mpn', 'MPN'],
  ['name', 'Name'],
  ['brand', 'Brand'],
  ['price', 'Price'],
  ['image', 'Image URL'],
  ['description', 'Description'],
  ['weight', 'Weight'],
  ['unit', 'Unit'],
  ['status', 'Status'],
  ['stock', 'Stock'],
];

const feedsState = {
  list: [],
  competitors: [],
  results: new Map(),   // feed id -> { ok, text } from the last pull; survives re-renders
  pulling: new Set(),   // feed ids with a pull in progress
  editing: new Map(),   // feed id -> draft URL while the "Change URL" form is open
  saving: new Set(),    // feed ids whose URL is being saved
  pullingAll: false,
  open: null,           // feed id shown in the details popup
  modal: null,          // that popup's { setBody, setTitle }
  mapping: null,        // Test & map panel: { id, feed, loading, error, headers, sample, rowCount, format, values, saved, saving }
};

let feedsUI = null;

const feedOk = s => typeof s === 'string' && s.startsWith('ok');

// Cell text from a preview row, which may be an array (by position) or an object (by header).
function feedCellText(row, header, index) {
  const v = Array.isArray(row) ? row[index] : (row ? row[header] : null);
  if (v === null || v === undefined) return '';
  return typeof v === 'object' ? JSON.stringify(v) : String(v);
}

async function viewFeeds() {
  const kindName = 'feed-kind-new';
  const ownRadio = el('input', { type: 'radio', name: kindName, value: 'own', checked: true });
  const wlRadio = el('input', { type: 'radio', name: kindName, value: 'wholesale' });
  const nameIn = el('input', { type: 'text', name: 'name', required: true, autocomplete: 'off', 'aria-label': 'Feed name' });
  const urlIn = el('input', {
    type: 'text', name: 'url', required: true, autocomplete: 'off', spellcheck: 'false',
    inputmode: 'url', 'aria-label': 'Feed URL', 'aria-describedby': 'feed-url-help',
  });
  const userIn = el('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Feed username (optional)' });
  const passIn = el('input', { type: 'password', autocomplete: 'new-password', 'aria-label': 'Feed password (optional)' });
  const addNewBox = el('input', { type: 'checkbox', checked: true, 'aria-label': 'Add products we do not list yet' });
  const compSel = el('select', { 'aria-label': 'Wholesale competitor' });
  const quickIn = el('input', {
    type: 'text', autocomplete: 'off', placeholder: 'New competitor name', 'aria-label': 'New wholesale competitor name',
  });
  const quickBtn = el('button', { type: 'button', class: 'btn ghost' }, 'Add competitor');
  const submitBtn = el('button', { type: 'submit', class: 'btn' }, 'Save feed');
  const compBox = el('div', { class: 'form-row', hidden: true },
    el('label', { class: 'field grow' }, el('span', { text: 'Competitor' }), compSel),
    el('div', { class: 'inline-form' }, quickIn, quickBtn));

  const addHost = el('section', { class: 'card-block', hidden: true },
    el('form', {
      class: 'stack-form',
      onsubmit: e => { e.preventDefault(); submitFeed(); },
    },
    el('h2', { text: 'New feed' }),
    el('div', { class: 'form-row' },
      el('label', { class: 'field grow' }, el('span', { text: 'Name' }), nameIn)),
    el('fieldset', { class: 'radios' },
      el('legend', { text: 'Type' }),
      el('label', { class: 'radio' }, ownRadio, el('span', { text: 'Our feed' })),
      el('label', { class: 'radio' }, wlRadio, el('span', { text: 'Wholesale competitor' }))),
    compBox,
    el('label', { class: 'field' }, el('span', { text: 'Feed URL' }), urlIn),
    el('div', { class: 'form-row' },
      el('label', { class: 'field grow' }, el('span', { text: 'Username (if the supplier gives one)' }), userIn),
      el('label', { class: 'field grow' }, el('span', { text: 'Password' }), passIn)),
    el('label', { class: 'check' }, addNewBox, ' Add products we do not list yet (marked “new” on the dashboard)'),
    el('p', {
      id: 'feed-url-help', class: 'muted small',
      text: 'Paste the feed URL (http or https). Put a username and password in the boxes, or paste an access token in the URL. They are stored server-side only and shown masked. For a wholesale feed you can leave the competitor empty and one is created from the feed name.',
    }),
    el('div', { class: 'actions' }, submitBtn)));

  const addBtn = el('button', { type: 'button', class: 'btn', 'aria-expanded': 'false' }, 'New feed');
  const pullAllBtn = el('button', { type: 'button', class: 'btn ghost' }, 'Pull all now');
  pullAllBtn.addEventListener('click', () => pullAllFeeds());
  addBtn.addEventListener('click', () => {
    const opening = addHost.hidden;
    addHost.hidden = !opening;
    addBtn.setAttribute('aria-expanded', String(opening));
    addBtn.textContent = opening ? 'Cancel' : 'New feed';
    if (opening) nameIn.focus();
  });

  const onKindChange = () => { compBox.hidden = !wlRadio.checked; };
  ownRadio.addEventListener('change', onKindChange);
  wlRadio.addEventListener('change', onKindChange);
  quickBtn.addEventListener('click', () => quickAddCompetitor());
  quickIn.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); quickAddCompetitor(); }
  });

  feedsUI = {
    addHost, addBtn, pullAllBtn, nameIn, urlIn, userIn, passIn, addNewBox, ownRadio, wlRadio, compSel, compBox, quickIn, quickBtn, submitBtn,
    mapHost: el('div', {}),
    listHost: el('div', {}),
  };

  try {
    const comps = await api('/api/competitors');
    feedsState.competitors = (Array.isArray(comps) ? comps : []).filter(c => c.kind === 'wholesale');
  } catch (e) {
    notify('error', `Could not load competitors: ${e.message}`, e.details);
    feedsState.competitors = [];
  }
  fillCompetitorSelect();
  feedsState.mapping = null;
  await loadFeeds();

  return el('div', {},
    el('div', { class: 'header-row' },
      el('div', {},
        el('h2', { text: 'Saved feeds' }),
        el('p', { class: 'muted small', text: 'Save a feed URL once, then press Pull now to fetch the latest feed. Feeds are only pulled when you press a button: nothing runs on a schedule.' })),
      el('div', { class: 'actions' }, pullAllBtn, addBtn)),
    addHost,
    feedsUI.mapHost,
    feedsUI.listHost);
}

function fillCompetitorSelect() {
  const sel = feedsUI.compSel;
  const current = sel.value;
  sel.replaceChildren(
    el('option', { value: '', text: '— choose —' }),
    feedsState.competitors.map(c => el('option', { value: String(c.id), text: c.name })));
  sel.value = current;
}

async function quickAddCompetitor() {
  const f = feedsUI;
  const name = f.quickIn.value.trim();
  if (!name) { notify('error', 'Enter a competitor name.'); return; }
  f.quickBtn.disabled = true;
  try {
    await api('/api/competitors', { method: 'POST', body: { name, kind: 'wholesale' } });
    const list = await api('/api/competitors');
    feedsState.competitors = (Array.isArray(list) ? list : []).filter(c => c.kind === 'wholesale');
    fillCompetitorSelect();
    const added = feedsState.competitors.find(c => c.name === name);
    if (added) f.compSel.value = String(added.id);
    f.quickIn.value = '';
    notify('ok', `Added competitor “${name}”.`);
  } catch (e) {
    notify('error', e.message, e.details);
  }
  f.quickBtn.disabled = false;
}

async function loadFeeds() {
  try {
    const list = await api('/api/feeds');
    feedsState.list = Array.isArray(list) ? list : [];
  } catch (e) {
    notify('error', `Could not load feeds: ${e.message}`, e.details);
  }
  paintFeedList();
}

function paintFeedList() {
  const host = feedsUI.listHost;
  const anyEnabled = feedsState.list.some(f => f.enabled);
  feedsUI.pullAllBtn.hidden = !feedsState.list.length;
  feedsUI.pullAllBtn.disabled = feedsState.pullingAll || !anyEnabled;
  feedsUI.pullAllBtn.replaceChildren(...(feedsState.pullingAll ? [spinner(), ' Pulling all…'] : ['Pull all now']));
  if (!feedsState.list.length) {
    host.replaceChildren(el('p', { class: 'muted', text: 'No feeds yet. Add your own feed or a wholesale competitor feed.' }));
    return;
  }
  host.replaceChildren(el('div', { class: 'table-wrap' },
    el('table', { class: 'data compact' },
      el('thead', {}, el('tr', {},
        el('th', { text: 'Feed' }), el('th', { text: 'Type' }), el('th', { text: 'Last pulled' }),
        el('th', { text: 'Last status' }), el('th', { class: 'num', text: 'Rows' }), el('th', { text: 'Pull all' }), el('th', {}))),
      el('tbody', {}, feedsState.list.map(feedRow)))));
  // keep an open popup in step with the list
  if (feedsState.open) {
    const f = feedsState.list.find(x => String(x.id) === feedsState.open);
    if (f && feedsState.modal) { feedsState.modal.setTitle(f.name || `Feed #${f.id}`); feedsState.modal.setBody(feedCard(f, true)); }
    else closeRefModal();
  }
}

// one condensed row per feed; the popup has the URL, switches and all actions
function feedRow(f) {
  const key = String(f.id);
  const isOwn = f.kind === 'own';
  const pulling = feedsState.pulling.has(key);
  const result = feedsState.results.get(key);
  const status = f.last_status ? String(f.last_status) : '';
  const bad = status !== '' && !feedOk(status);
  const open = () => openFeedModal(f);
  const pullBtn = el('button', { type: 'button', class: 'btn small', disabled: pulling, onclick: () => pullFeed(f) }, pulling ? [spinner(), ' Pulling…'] : 'Pull now');
  return openRow(open, [
    el('td', {}, el('strong', { text: f.name || `Feed #${f.id}` }),
      result ? el('div', { class: `feed-result small ${result.ok ? 'ok' : 'bad'}`, role: 'status', text: result.text }) : null),
    el('td', {}, el('span', { class: `feed-type ${isOwn ? 'own' : 'wholesale'}`, text: isOwn ? 'Our feed' : `Wholesale · ${f.competitor_name || '—'}` })),
    el('td', { class: 'small', text: f.last_pulled_at ? fmtWhen(f.last_pulled_at) : 'Never' }),
    el('td', { class: 'small' }, el('span', { class: `feed-status ${bad ? 'bad' : ''}`, text: status || 'Not pulled yet' })),
    el('td', { class: 'num', text: f.last_count ?? '—' }),
    el('td', { class: 'small', text: f.enabled ? 'Included' : 'Left out' }),
    el('td', { class: 'num nowrap' }, pullBtn, ' ', editBtn(open)),
  ], `${f.name}: open details`);
}

function openFeedModal(f) {
  feedsState.open = String(f.id);
  feedsState.modal = openRefModal(f.name || `Feed #${f.id}`, feedCard(f, true), {
    onClose: () => { feedsState.open = null; feedsState.modal = null; },
  });
}

function feedCard(f, inModal = false) {
  const key = String(f.id);
  const isOwn = f.kind === 'own';
  const pulling = feedsState.pulling.has(key);
  const result = feedsState.results.get(key);
  const status = f.last_status ? String(f.last_status) : '';
  const bad = status !== '' && !feedOk(status);

  const enabledText = el('span', { text: f.enabled ? 'Included in Pull all now' : 'Left out of Pull all now' });
  const enabledBox = el('input', {
    type: 'checkbox', role: 'switch', checked: !!f.enabled, 'aria-label': `Include in Pull all now: ${f.name}`,
  });
  enabledBox.addEventListener('change', () => setFeedEnabled(f, enabledBox, enabledText));

  const addNewText = el('span', { text: f.add_new ? 'Adds products we do not list yet' : 'Only prices products already listed' });
  const addNewBox = el('input', { type: 'checkbox', role: 'switch', checked: !!f.add_new, 'aria-label': `Add new products: ${f.name}` });
  addNewBox.addEventListener('change', async () => {
    try {
      await api(`/api/feeds/${encodeURIComponent(f.id)}`, { method: 'PUT', body: { add_new: addNewBox.checked } });
      f.add_new = addNewBox.checked;
      addNewText.textContent = f.add_new ? 'Adds products we do not list yet' : 'Only prices products already listed';
    } catch (e) { addNewBox.checked = !addNewBox.checked; notify('error', e.message, e.details); }
  });
  const pullBtn = el('button', { type: 'button', class: 'btn small', disabled: pulling }, pulling ? [spinner(), ' Pulling…'] : 'Pull now');
  pullBtn.addEventListener('click', () => pullFeed(f));
  const editing = feedsState.editing.has(key);
  const editBtn = el('button', { type: 'button', class: 'btn ghost small', 'aria-expanded': String(editing) }, 'Change URL');
  editBtn.addEventListener('click', () => {
    if (editing) feedsState.editing.delete(key); else feedsState.editing.set(key, '');
    paintFeedList();
    if (!editing) document.querySelector(`[data-feed-url-input="${key}"]`)?.focus();
  });
  const mapBtn = el('button', { type: 'button', class: 'btn ghost small' }, 'Test & map');
  mapBtn.addEventListener('click', () => { closeRefModal(); openMapping(f); });
  const delBtn = el('button', { type: 'button', class: 'btn danger small' }, 'Delete');
  delBtn.addEventListener('click', () => deleteFeed(f));

  return el('article', { class: inModal ? 'feed-card' : 'card-block feed-card' },
    el('div', { class: 'section-head' },
      inModal ? null : el('h3', { text: f.name || `Feed #${f.id}` }),
      el('span', { class: `feed-type ${isOwn ? 'own' : 'wholesale'}`, text: isOwn ? 'Our feed' : 'Wholesale' })),
    el('p', { class: 'muted small', text: isOwn ? 'Our own catalogue' : `Competitor: ${f.competitor_name || '—'}` }),
    el('div', { class: 'feed-url-row' },
      el('span', { class: 'muted small', text: 'Saved URL' }),
      el('code', { class: 'feed-url', text: f.url || '' })),
    f.auth_user ? el('p', { class: 'muted small', text: `Login: ${f.auth_user}${f.has_pass ? ' / password saved' : ''}` }) : null,
    editing ? feedUrlForm(f) : null,
    el('label', { class: 'switch' }, enabledBox, enabledText),
    isOwn ? null : el('label', { class: 'switch' }, addNewBox, addNewText),
    el('dl', { class: 'meta feed-meta' },
      el('div', {},
        el('dt', { text: 'Last pulled' }),
        el('dd', { text: f.last_pulled_at ? fmtWhen(f.last_pulled_at) : 'Never' })),
      el('div', {},
        el('dt', { text: 'Last status' }),
        el('dd', {},
          el('span', { class: `feed-status ${bad ? 'bad' : ''}`, text: status || 'Not pulled yet' }),
          f.last_count !== null && f.last_count !== undefined
            ? el('span', { class: 'muted small', text: ` · ${f.last_count} rows` })
            : null))),
    el('div', { class: 'actions' },
      pullBtn, editBtn, mapBtn, delBtn,
      result ? el('span', { class: `feed-result ${result.ok ? 'ok' : 'bad'}`, role: 'status', text: result.text }) : null));
}

async function setFeedEnabled(f, box, label) {
  const want = box.checked;
  box.disabled = true;
  try {
    await api(`/api/feeds/${encodeURIComponent(f.id)}`, { method: 'PUT', body: { enabled: want } });
    f.enabled = want;
    label.textContent = want ? 'Included in Pull all now' : 'Left out of Pull all now';
    notify('ok', `${f.name}: ${want ? 'included in' : 'left out of'} Pull all now.`);
  } catch (e) {
    box.checked = !want;
    notify('error', e.message, e.details);
  }
  box.disabled = false;
}

async function pullFeed(f, opts = {}) {
  const key = String(f.id);
  if (feedsState.pulling.has(key)) return { ok: true }; // already being pulled by its own button
  feedsState.pulling.add(key);
  feedsState.results.delete(key);
  paintFeedList();
  paintMapping();
  try {
    const r = await api(`/api/feeds/${encodeURIComponent(f.id)}/pull`, { method: 'POST' });
    const failed = !!(r && r.error) || (r && r.ok === false);
    const status = (r && (r.status || r.error)) || '';
    const text = failed
      ? `Failed: ${status.replace(/^error:\s*/, '') || 'unknown error'}`
      : `Updated: ${status.replace(/^ok:\s*/, '') || 'ok'}`;
    feedsState.results.set(key, { ok: !failed, text });
  } catch (e) {
    feedsState.results.set(key, { ok: false, text: `Failed: ${e.message}` });
  }
  feedsState.pulling.delete(key);
  if (!opts.batch) {
    await loadFeeds();
    paintMapping();
  }
  return feedsState.results.get(key);
}

// Pulls every included feed one after another (own feeds first), only when the button is pressed.
async function pullAllFeeds() {
  const feeds = feedsState.list
    .filter(f => f.enabled)
    .sort((a, b) => (a.kind === 'own' ? 0 : 1) - (b.kind === 'own' ? 0 : 1));
  if (!feeds.length) return;
  feedsState.pullingAll = true;
  let ok = 0;
  for (const f of feeds) {
    const r = await pullFeed(f, { batch: true });
    if (r && r.ok) ok++;
  }
  feedsState.pullingAll = false;
  await loadFeeds();
  paintMapping();
  notify(ok === feeds.length ? 'ok' : 'error', `Pulled ${ok} of ${feeds.length} feeds.`);
}

// Inline form to replace a saved URL. The saved URL is never sent back to the browser in full,
// so the box starts empty and the new URL replaces it.
function feedUrlForm(f) {
  const key = String(f.id);
  const saving = feedsState.saving.has(key);
  const input = el('input', {
    type: 'text', autocomplete: 'off', spellcheck: 'false', inputmode: 'url',
    placeholder: 'Paste the new feed URL (https://…)', 'aria-label': `New feed URL for ${f.name}`,
    'data-feed-url-input': key, value: feedsState.editing.get(key) || '', disabled: saving,
  });
  input.addEventListener('input', () => feedsState.editing.set(key, input.value));
  const userIn = el('input', { type: 'text', autocomplete: 'off', spellcheck: 'false', placeholder: f.auth_user ? `Username (now ${f.auth_user})` : 'Username (optional)', 'aria-label': 'Feed username', disabled: saving });
  const passIn = el('input', { type: 'password', autocomplete: 'new-password', placeholder: f.has_pass ? 'Password (leave empty to keep)' : 'Password (optional)', 'aria-label': 'Feed password', disabled: saving });
  const saveBtn = el('button', { type: 'submit', class: 'btn small', disabled: saving }, saving ? [spinner(), ' Saving…'] : 'Save & pull now');
  const saveOnlyBtn = el('button', { type: 'button', class: 'btn ghost small', disabled: saving }, 'Save only');
  const cancelBtn = el('button', { type: 'button', class: 'btn ghost small', disabled: saving }, 'Cancel');
  const login = () => ({ username: userIn.value.trim(), password: passIn.value });
  saveOnlyBtn.addEventListener('click', () => saveFeedUrl(f, input.value, false, login()));
  cancelBtn.addEventListener('click', () => { feedsState.editing.delete(key); paintFeedList(); });
  return el('form', {
    class: 'stack-form feed-url-form',
    onsubmit: e => { e.preventDefault(); saveFeedUrl(f, input.value, true, login()); },
  },
  input,
  el('div', { class: 'form-row' }, userIn, passIn),
  el('p', { class: 'muted small', text: 'The URL may contain an access token. It is stored server-side only and shown masked.' }),
  el('div', { class: 'actions' }, saveBtn, saveOnlyBtn, cancelBtn));
}

async function saveFeedUrl(f, value, pullAfter, login = {}) {
  const key = String(f.id);
  const url = String(value || '').trim();
  if (!url) { notify('error', 'Paste the new feed URL.'); return; }
  if (!/^https?:\/\//i.test(url)) { notify('error', 'The feed URL must start with http:// or https://'); return; }
  feedsState.saving.add(key);
  paintFeedList();
  try {
    const body = { url };
    if (login.username) { body.username = login.username; if (login.password) body.password = login.password; }
    else if (login.password) body.password = login.password;
    await api(`/api/feeds/${encodeURIComponent(f.id)}`, { method: 'PUT', body });
    feedsState.editing.delete(key);
    notify('ok', `${f.name}: feed URL saved.`);
  } catch (e) {
    notify('error', e.message, e.details);
    feedsState.saving.delete(key);
    paintFeedList();
    return;
  }
  feedsState.saving.delete(key);
  if (pullAfter) await pullFeed(f);
  else await loadFeeds();
}

async function deleteFeed(f) {
  if (!confirm(`Delete feed “${f.name}”? This cannot be undone.`)) return;
  try {
    await api(`/api/feeds/${encodeURIComponent(f.id)}`, { method: 'DELETE' });
    feedsState.results.delete(String(f.id));
    if (feedsState.mapping && feedsState.mapping.id === String(f.id)) feedsState.mapping = null;
    notify('ok', `Deleted “${f.name}”.`);
  } catch (e) {
    notify('error', e.message, e.details);
  }
  await loadFeeds();
  paintMapping();
}

async function submitFeed() {
  const f = feedsUI;
  const name = f.nameIn.value.trim();
  const url = f.urlIn.value.trim();
  const kind = f.wlRadio.checked ? 'wholesale' : 'own';
  if (!name) { notify('error', 'Enter a feed name.'); return; }
  if (!url) { notify('error', 'Enter the feed URL.'); return; }
  const body = { name, kind, url, add_new: f.addNewBox.checked };
  if (f.userIn.value.trim()) { body.username = f.userIn.value.trim(); body.password = f.passIn.value; }
  if (kind === 'wholesale' && f.compSel.value) body.competitor_id = numOrStr(f.compSel.value);
  f.submitBtn.disabled = true;
  f.submitBtn.replaceChildren(spinner(), ' Saving…');
  try {
    const created = await api('/api/feeds', { method: 'POST', body });
    notify('ok', `Feed “${name}” saved. Check the column mapping, then press Pull now.`);
    f.nameIn.value = '';
    f.urlIn.value = '';
    f.userIn.value = '';
    f.passIn.value = '';
    f.addHost.hidden = true;
    f.addBtn.setAttribute('aria-expanded', 'false');
    f.addBtn.textContent = 'New feed';
    await loadFeeds();
    const feed = feedsState.list.find(x => String(x.id) === String(created?.id)) || feedsState.list.find(x => x.name === name);
    if (feed) await openMapping(feed);
  } catch (e) {
    notify('error', e.message, e.details);
  } finally {
    f.submitBtn.disabled = false;
    f.submitBtn.replaceChildren('Save feed');
  }
}

// Test & map: reads the feed through the server, then lets the user map columns.
async function openMapping(feed) {
  feedsState.mapping = {
    id: String(feed.id), feed, loading: true, error: null,
    headers: [], sample: [], rowCount: null, format: '', values: {}, saved: false, saving: false,
  };
  paintMapping();
  feedsUI.mapHost.scrollIntoView({ block: 'start' });
  const m = feedsState.mapping;
  try {
    const p = await api(`/api/feeds/${encodeURIComponent(feed.id)}/preview`, { method: 'POST' });
    const headers = Array.isArray(p?.headers) ? p.headers.map(String) : [];
    const saved = feed.mapping && typeof feed.mapping === 'object' ? feed.mapping : {};
    const guessed = p?.guessedMapping && typeof p.guessedMapping === 'object' ? p.guessedMapping : {};
    const values = {};
    for (const [k] of FEED_FIELDS) {
      const pick = [saved[k], guessed[k]].find(c => c && headers.includes(String(c)));
      values[k] = pick ? String(pick) : '';
    }
    Object.assign(m, {
      loading: false,
      headers,
      sample: Array.isArray(p?.sample) ? p.sample : [],
      rowCount: p?.rowCount ?? null,
      format: p?.format || '',
      values,
    });
  } catch (e) {
    Object.assign(m, { loading: false, error: e.details ? `${e.message} (${detailText(e.details)})` : e.message });
  }
  if (feedsState.mapping === m) paintMapping();
}

function paintMapping() {
  const host = feedsUI.mapHost;
  const m = feedsState.mapping;
  if (!m) { host.replaceChildren(); return; }

  const close = el('button', {
    type: 'button', class: 'btn ghost small',
    onclick: () => { feedsState.mapping = null; paintMapping(); },
  }, 'Close');
  const head = el('div', { class: 'section-head' },
    el('h2', { text: `Test & map: ${m.feed.name || `Feed #${m.id}`}` }),
    close);

  if (m.loading) {
    host.replaceChildren(el('section', { class: 'card-block' }, head,
      el('p', { class: 'muted' }, spinner(), ' Reading feed…')));
    return;
  }
  if (m.error) {
    const retry = el('button', { type: 'button', class: 'btn small', onclick: () => openMapping(m.feed) }, 'Retry');
    host.replaceChildren(el('section', { class: 'card-block' }, head,
      el('p', { class: 'recipe-msg bad', role: 'alert', text: `Could not read this feed: ${m.error}` }),
      el('div', { class: 'actions' }, retry)));
    return;
  }

  const v = m.values;
  const problems = [];
  if (!v.price) problems.push('Choose a price column (required).');
  if (!(v.sku || v.ean || v.mpn)) problems.push('Map at least one identifier: SKU, EAN or MPN.');

  const previewRows = m.sample.slice(0, 5);
  const previewTable = previewRows.length
    ? el('div', { class: 'table-wrap' },
      el('table', { class: 'data' },
        el('thead', {}, el('tr', {}, m.headers.map(h => el('th', { text: h })))),
        el('tbody', {}, previewRows.map(row => el('tr', {},
          m.headers.map((h, i) => el('td', { text: feedCellText(row, h, i) })))))))
    : el('p', { class: 'muted', text: 'The feed has no rows to preview.' });

  const mappingGrid = el('div', { class: 'mapping' }, FEED_FIELDS.map(([key, label]) =>
    el('label', { class: 'field' },
      el('span', { text: key === 'price' ? `${label} *` : label }),
      el('select', {
        'aria-label': `${label} column`,
        onchange: e => {
          v[key] = e.target.value;
          m.saved = false;
          paintMapping();
        },
      },
        el('option', { value: '', text: '— none —' }),
        m.headers.map(h => el('option', { value: h, selected: v[key] === h, text: h }))))));

  const saveBtn = el('button', {
    type: 'button', class: 'btn',
    disabled: m.saving || problems.length > 0,
    onclick: () => saveFeedMapping(),
  }, m.saving ? [spinner(), ' Saving…'] : 'Save mapping');

  const pulling = feedsState.pulling.has(m.id);
  const pullBtn = m.saved
    ? el('button', { type: 'button', class: 'btn', disabled: pulling }, pulling ? [spinner(), ' Pulling…'] : 'Pull now')
    : null;
  if (pullBtn) pullBtn.addEventListener('click', () => pullFeed(m.feed));
  const pullResult = feedsState.results.get(m.id);

  host.replaceChildren(el('section', { class: 'card-block' },
    head,
    el('p', { class: 'muted small', text: `${m.format || 'Format unknown'} · ${m.rowCount ?? '?'} rows` }),
    el('h3', { text: 'Sample (first 5 rows)' }),
    el('div', { class: 'preview-wrap' }, previewTable),
    el('h3', { text: 'Column mapping' }),
    el('p', { class: 'muted small', text: 'Each field takes a column from this feed. * = required. Price, plus at least one of SKU, EAN or MPN.' }),
    mappingGrid,
    problems.length ? el('div', { class: 'problems' }, el('ul', {}, problems.map(p => el('li', { text: p })))) : null,
    el('div', { class: 'actions' },
      saveBtn,
      m.saved ? el('span', { class: 'muted small', role: 'status', text: 'Mapping saved.' }) : null,
      pullBtn,
      pullResult ? el('span', { class: `feed-result ${pullResult.ok ? 'ok' : 'bad'}`, role: 'status', text: pullResult.text }) : null)));
}

async function saveFeedMapping() {
  const m = feedsState.mapping;
  if (!m) return;
  const mapping = {};
  for (const [k] of FEED_FIELDS) if (m.values[k]) mapping[k] = m.values[k];
  m.saving = true;
  paintMapping();
  try {
    await api(`/api/feeds/${encodeURIComponent(m.id)}`, { method: 'PUT', body: { mapping } });
    m.feed.mapping = mapping;
    m.saved = true;
    notify('ok', `Mapping saved for “${m.feed.name}”.`);
  } catch (e) {
    notify('error', e.message, e.details);
  }
  m.saving = false;
  if (feedsState.mapping === m) paintMapping();
}

boot();

/* ==========================================================================
   Find a product's page with a search engine (button only; nothing saved until you pick a result)
   ========================================================================== */

function openPageSearch(productId, comp, indexed, onSaved) {
  const pid = encodeURIComponent(productId);
  const body = el('div', { class: 'stack-form' });
  const modal = openRefModal(`Find ${comp.name} page`, body, { wide: true });
  const qIn = el('input', { type: 'text', 'aria-label': 'Search query', placeholder: 'e.g. "SKU" site:example.com' });
  const status = el('p', { class: 'muted small', role: 'status' });
  const chips = el('div', { class: 'actions' });
  const links = el('p', { class: 'muted small' });
  const list = el('div', { class: 'stack-form' });
  const pasteIn = el('input', { type: 'url', 'aria-label': 'Page link', placeholder: `Paste a ${comp.name} page link to check` });
  const manual = !!indexed?.manual;

  const useBtnFor = (url, btn) => async () => {
    btn.disabled = true;
    try {
      const r = await api(`/api/products/${pid}/pages/${encodeURIComponent(comp.id)}`, { method: 'PUT', body: { url } });
      notify('ok', `${comp.name}: page set. Pulls now read ${r.url}`);
      closeRefModal();
      onSaved();
    } catch (err) {
      notify('error', `${comp.name}: ${err.message}`);
      btn.disabled = false;
    }
  };

  const checkBtnFor = (url, out, btn) => async () => {
    btn.disabled = true;
    out.className = 'muted small';
    out.textContent = 'Reading the page (one request, follows robots.txt)…';
    try {
      const r = await api('/api/lookup/check', { method: 'POST', body: { productId, target: 'web', siteId: comp.id, url } });
      out.className = `small ${r.ok ? '' : 'recipe-msg bad'}`;
      out.textContent = r.ok
        ? `Looks like this product's page${r.title ? `: ${r.title}` : ''}${r.price != null ? ` · price ${money(r.price)}` : ''}${r.redirected ? ` · redirects to ${r.url}` : ''}`
        : `Not a match: ${r.reason}`;
    } catch (err) {
      out.className = 'recipe-msg bad small';
      out.textContent = err.message;
    }
    btn.disabled = false;
  };

  const resultRow = r => {
    const out = el('div', { class: 'muted small' });
    const useBtn = el('button', { type: 'button', class: 'btn small' }, 'Use this page');
    const chk = el('button', { type: 'button', class: 'btn ghost small' }, 'Check page');
    const why = manual ? 'A page was set by hand; clear it first.'
      : !r.onSite ? `Not on ${comp.domain}`
      : r.listing ? 'Search/listing page, not a product page'
      : r.takenBy ? `Already set for ${r.takenBy}`
      : r.current ? 'Already the saved page' : null;
    useBtn.disabled = !!why;
    if (why) useBtn.title = why;
    useBtn.addEventListener('click', useBtnFor(r.url, useBtn));
    chk.disabled = !r.onSite || r.listing;
    chk.addEventListener('click', checkBtnFor(r.url, out, chk));
    return el('div', { class: 'card-block' },
      el('div', {}, el('a', { href: safeUrl(r.url) || '#', target: '_blank', rel: 'noopener noreferrer', text: r.title || r.url })),
      el('div', { class: 'muted small', text: r.url }),
      r.snippet ? el('div', { class: 'small', text: r.snippet }) : null,
      r.page ? el('div', { class: `small ${r.page.error || r.page.ok === false ? 'recipe-msg bad' : ''}`, text: r.page.error ||
        [r.page.ok ? 'Looks like this product' : `Not confirmed: ${r.page.reason}`, r.page.price != null ? `price ${money(r.page.price)}` : null,
          r.page.sku ? `SKU ${r.page.sku}` : null, r.page.mpn ? `MPN ${r.page.mpn}` : null, r.page.gtin ? `EAN ${r.page.gtin}` : null].filter(Boolean).join(' · ') }) : null,
      el('div', { class: 'muted small', text: [r.idInUrl ? 'SKU/MPN in link' : r.idMatch ? 'SKU/MPN in result text' : 'identifier not seen', why].filter(Boolean).join(' · ') }),
      el('div', { class: 'actions' }, useBtn, chk), out);
  };

  let busy = false;
  const search = async q => {
    if (busy) return;
    busy = true;
    status.textContent = 'Searching…';
    list.replaceChildren();
    try {
      const r = await api('/api/lookup/search', { method: 'POST', body: { productId, target: 'web', siteId: comp.id, q: q || undefined } });
      if (!qIn.value || !q) qIn.value = r.query;
      chips.replaceChildren(...r.queries.map(x => {
        const b = el('button', { type: 'button', class: 'btn ghost small', title: x.q }, x.label);
        b.addEventListener('click', () => { qIn.value = x.q; search(x.q); });
        return b;
      }));
      links.replaceChildren('Open in your browser: ',
        ...[['Google', r.links.google], ['Bing', r.links.bing], ['DuckDuckGo', r.links.duckduckgo]].flatMap(([n, u]) =>
          [el('a', { href: u, target: '_blank', rel: 'noopener noreferrer', text: n }), ' · ']), 'then paste the link below.');
      if (!r.results.length) {
        status.textContent = r.note || `${r.providerLabel}: no results for ${r.query}. Try another query.`;
      } else {
        status.textContent = `${r.note || `${r.providerLabel}: ${r.results.length} result${r.results.length === 1 ? '' : 's'} for ${r.query}.`} Nothing is saved until you press Use this page.`;
        list.replaceChildren(...r.results.map(resultRow));
      }
    } catch (err) {
      status.textContent = '';
      list.replaceChildren(el('p', { class: 'recipe-msg bad', text: err.message }));
    }
    busy = false;
  };

  const go = el('button', { type: 'button', class: 'btn' }, 'Search');
  go.addEventListener('click', () => search(qIn.value.trim()));
  qIn.addEventListener('keydown', e => { if (e.key === 'Enter') go.click(); });
  const pasteOut = el('div', { class: 'muted small' });
  const pasteCheck = el('button', { type: 'button', class: 'btn ghost small' }, 'Check page');
  const pasteUse = el('button', { type: 'button', class: 'btn small' }, 'Use this page');
  pasteUse.disabled = manual;
  if (manual) pasteUse.title = 'A page was set by hand; clear it first.';
  pasteCheck.addEventListener('click', () => { const u = pasteIn.value.trim(); if (u) checkBtnFor(u, pasteOut, pasteCheck)(); });
  pasteUse.addEventListener('click', () => { const u = pasteIn.value.trim(); if (u) useBtnFor(u, pasteUse)(); });

  body.append(
    el('p', { class: 'muted small', text: 'One search per press. Pick a result to read it first, then save it as this product’s page. Hand-set pages are never replaced.' }),
    el('div', { class: 'inline-form' }, qIn, go), chips, status, list, links,
    el('div', { class: 'inline-form' }, pasteIn, pasteCheck, pasteUse), pasteOut);
  // the queries are suggested when the popup opens, but no search runs until Search is pressed
  api('/api/lookup/search', { method: 'POST', body: { productId, target: 'web', siteId: comp.id, suggest: true } })
    .then(r => {
      qIn.value = r.query;
      chips.replaceChildren(...r.queries.map(x => {
        const b = el('button', { type: 'button', class: 'btn ghost small', title: x.q }, x.label);
        b.addEventListener('click', () => { qIn.value = x.q; search(x.q); });
        return b;
      }));
      links.replaceChildren('Open in your browser: ',
        ...[['Google', r.links.google], ['Bing', r.links.bing], ['DuckDuckGo', r.links.duckduckgo]].flatMap(([n, u]) =>
          [el('a', { href: u, target: '_blank', rel: 'noopener noreferrer', text: n }), ' · ']), 'then paste the link below.');
      status.textContent = `Press Search to look up ${r.providerLabel} (one request; the site's own search is the last fallback).`;
    }).catch(err => { status.textContent = err.message; });
}

/* ==========================================================================
   Categories and their attributes (References > Categories)
   Pulling specs happens only when the button is pressed: one batch, then it stops.
   ========================================================================== */

/* Search / AI APIs used by "Find page" to look up product links. Keys are stored in the app's database, shown masked,
   and only used when a search button is pressed. */
function searchApisSection(data) {
  const reload = () => render();
  const rows = data.apis.map(a => {
    const keyIn = el('input', { type: 'password', autocomplete: 'off', 'aria-label': `${a.label} API key`, placeholder: a.saved ? `Saved ${a.masked}: paste to replace` : 'Paste API key' });
    const cxIn = a.needsCx ? el('input', { type: 'text', autocomplete: 'off', 'aria-label': 'Search engine ID (cx)', placeholder: a.hasCx ? 'cx saved: paste to replace' : 'Search engine ID (cx)' }) : null;
    const out = el('span', { class: 'muted small', role: 'status' });
    const btn = (label, cls, fn) => {
      const b = el('button', { type: 'button', class: `btn ${cls} small` }, label);
      b.addEventListener('click', async () => {
        b.disabled = true;
        try { await fn(); } catch (e) { out.className = 'recipe-msg bad small'; out.textContent = e.message; }
        b.disabled = false;
      });
      return b;
    };
    const save = enabled => async () => {
      await api(`/api/search-apis/${a.id}`, { method: 'PUT', body: { key: keyIn.value.trim() || undefined, cx: cxIn?.value.trim() || undefined, enabled } });
      notify('ok', `${a.label}: saved.`);
      reload();
    };
    const test = async () => {
      out.className = 'muted small';
      out.textContent = 'Testing (one search)…';
      const r = await api(`/api/search-apis/${a.id}/test`, { method: 'POST', body: {} });
      out.className = r.ok ? 'small' : 'recipe-msg bad small';
      out.textContent = r.ok ? `Works: ${r.count} results, first ${r.first}` : (r.error || 'No results came back.');
    };
    const status = a.saved ? (a.enabled ? 'On' : 'Off') : a.fromSecret ? 'On (Worker secret)' : 'Not set';
    return el('div', { class: 'card-block' },
      el('div', {}, el('strong', { text: a.label }), ' · ', status, ' · ', el('a', { href: a.signup, target: '_blank', rel: 'noopener noreferrer', text: 'get a key' })),
      el('div', { class: 'muted small', text: a.note }),
      a.free && (a.saved || a.fromSecret) ? el('div', { class: 'small', text: `Used ${Number(a.used).toLocaleString()} of ${Number(a.free).toLocaleString()} free searches${a.total ? '' : ' this month'}. The app stops there, so a free plan is never exceeded.` }) : null,
      el('div', { class: 'inline-form' }, keyIn, cxIn),
      el('div', { class: 'actions' },
        btn(a.saved ? 'Save changes' : 'Save key', '', save(a.saved ? a.enabled : true)),
        a.saved ? btn(a.enabled ? 'Switch off' : 'Switch on', 'ghost', save(!a.enabled)) : null,
        a.saved || a.fromSecret ? btn('Test (1 search)', 'ghost', test) : null,
        a.saved ? btn('Remove', 'ghost', async () => { await api(`/api/search-apis/${a.id}`, { method: 'DELETE' }); reload(); }) : null,
        out));
  });
  const names = data.order.map(id => id === 'duckduckgo' ? 'DuckDuckGo' : data.apis.find(a => a.id === id)?.label || id);
  return el('section', { class: 'ref-block' },
    el('p', { class: 'muted small', text: 'One free key here is enough: searches then go through a real search service instead of DuckDuckGo’s web page, which blocks quickly. Start with the first one in the list. Used by Find page, Find new websites and Re-map, only when you press a button. Keys stay on the server and are shown masked.' }),
    el('p', { class: 'small', text: `Order tried: ${names.join(' → ')}. The next one is used only if the first fails or is rate-limited.` }),
    ...rows);
}

const catPull = { running: false, stop: false, after: {} };   // category id -> last product id handled

function categoriesSection(data) {
  const host = el('div', {});
  const reload = () => render();

  const sortBtn = el('button', { type: 'button', class: 'btn' }, 'Sort products into categories');
  sortBtn.addEventListener('click', async () => {
    sortBtn.disabled = true;
    try {
      const r = await api('/api/categories/sort', { method: 'POST', body: {} });
      notify('ok', `Sorted ${r.sorted} product${r.sorted === 1 ? '' : 's'} by name and description; ${r.notMatched} not matched. Nothing was fetched.`);
    } catch (e) { notify('error', e.message); }
    reload();
  });
  const suggestBtn = el('button', { type: 'button', class: 'btn ghost' }, 'Find new specs & categories');
  suggestBtn.addEventListener('click', async () => {
    suggestBtn.disabled = true;
    try { openSuggestionsModal(await api('/api/categories/suggestions'), reload); } catch (e) { notify('error', e.message); }
    suggestBtn.disabled = false;
  });
  const nameIn = el('input', { type: 'text', placeholder: 'New category, e.g. Docking station', 'aria-label': 'New category name' });
  const addForm = el('form', { class: 'inline-form', onsubmit: async e => {
    e.preventDefault();
    if (!nameIn.value.trim()) return;
    try { await api('/api/categories', { method: 'POST', body: { name: nameIn.value.trim() } }); } catch (ex) { notify('error', ex.message); }
    reload();
  } }, nameIn, el('button', { type: 'submit', class: 'btn small' }, 'Add category'));

  const tbody = el('tbody', {}, data.categories.map(c => openRow(() => openCategoryModal(c, reload), [
    el('td', { text: c.name }),
    el('td', { class: 'num', text: String(c.products) }),
    el('td', { class: 'num', text: c.products ? `${c.complete} / ${c.products}` : '—' }),
    el('td', { class: 'muted small', text: c.attributes.map(a => a.label).join(', ') || 'no attributes' }),
    el('td', {}, editBtn(() => openCategoryModal(c, reload))),
  ], c.name)));
  host.append(
    el('p', { class: 'muted small', text: 'Each category has attribute definitions (laptop: processor, RAM, storage, screen). Values are saved with the product’s specs, so they show on its page and become dashboard attribute filters. Sorting and filling use saved names and descriptions only. Pulling from a manufacturer site happens only when you press Pull, in batches of ' + data.pullBatch + '.' }),
    el('div', { class: 'actions' }, sortBtn, suggestBtn, el('span', { class: 'muted small', text: `${data.uncategorised} product${data.uncategorised === 1 ? '' : 's'} without a category` })),
    addForm,
    el('div', { class: 'table-wrap' }, el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, ['Category', 'Products', 'All attributes set', 'Attributes', ''].map((h, i) => el('th', { class: i === 1 || i === 2 ? 'num' : '', text: h })))),
      tbody)));
  return el('section', { class: 'ref-block' }, el('h2', { text: 'Categories' }), host);
}

// spec names on our products that no category lists, and product types with no category: tick what to add
function openSuggestionsModal(data, reload) {
  const body = el('div', { class: 'stack-form' });
  openRefModal('New specs and categories found', body, { wide: true, onClose: reload });
  const attrBoxes = data.attributes.map(a => ({ a, box: el('input', { type: 'checkbox', checked: a.count / a.of >= 0.3 }) }));
  const catBoxes = data.categories.map(c => ({ c, box: el('input', { type: 'checkbox', checked: true }) }));
  const msg = el('p', { class: 'muted small', role: 'status' });
  const addBtn = el('button', { type: 'button', class: 'btn' }, 'Add ticked');
  addBtn.addEventListener('click', async () => {
    addBtn.disabled = true;
    try {
      const r = await api('/api/categories/suggestions/apply', { method: 'POST', body: {
        attributes: attrBoxes.filter(x => x.box.checked).map(x => ({ categoryId: x.a.categoryId, label: x.a.label })),
        categories: catBoxes.filter(x => x.box.checked).map(x => x.c),
      } });
      msg.textContent = `Added ${r.attributes} attribute${r.attributes === 1 ? '' : 's'} and ${r.categories} categor${r.categories === 1 ? 'y' : 'ies'}; ${r.sorted} product${r.sorted === 1 ? '' : 's'} sorted. Nothing was fetched.`;
      notify('ok', msg.textContent);
    } catch (e) { msg.textContent = e.message; notify('error', e.message); }
    addBtn.disabled = false;
  });
  body.append(
    el('p', { class: 'muted small', text: 'Found in the specs already saved on your products. Nothing is added until you press the button.' }),
    el('h3', { text: 'Specs not yet listed on a category' }),
    attrBoxes.length
      ? el('div', { class: 'table-wrap' }, el('table', { class: 'data compact' },
        el('thead', {}, el('tr', {}, ['', 'Category', 'Spec', 'On products', 'Example'].map(h => el('th', { text: h })))),
        el('tbody', {}, attrBoxes.map(({ a, box }) => el('tr', {}, el('td', {}, box), el('td', { text: a.categoryName }), el('td', { text: a.label }),
          el('td', { class: 'num', text: `${a.count} of ${a.of}` }), el('td', { class: 'small muted', text: a.sample }))))))
      : el('p', { class: 'muted', text: 'Every spec found is already covered.' }),
    el('h3', { text: 'Product types with no category' }),
    catBoxes.length
      ? el('div', { class: 'table-wrap' }, el('table', { class: 'data compact' },
        el('thead', {}, el('tr', {}, ['', 'New category', 'Products', 'Starting specs'].map(h => el('th', { text: h })))),
        el('tbody', {}, catBoxes.map(({ c, box }) => el('tr', {}, el('td', {}, box), el('td', { text: c.name }),
          el('td', { class: 'num', text: String(c.products) }), el('td', { class: 'small muted', text: c.attributes.join(', ') || 'none found' }))))))
      : el('p', { class: 'muted', text: 'No uncategorised product type needs a new category.' }),
    el('div', { class: 'actions' }, addBtn),
    msg);
}

function openCategoryModal(c, reload) {
  const body = el('div', { class: 'stack-form' });
  openRefModal(`${c.name} attributes`, body, { wide: true, onClose: reload });
  const msg = el('p', { class: 'muted small', role: 'status' });
  const say = t => { msg.textContent = t; };
  const act = (btn, fn) => async () => {
    btn.disabled = true;
    try { await fn(); } catch (e) { say(e.message); notify('error', e.message); }
    btn.disabled = false;
  };

  const nameIn = el('input', { type: 'text', value: c.name, 'aria-label': 'Category name' });
  const kwIn = el('input', { type: 'text', value: c.keywords || '', 'aria-label': 'Keywords' });
  const saveCat = el('button', { type: 'button', class: 'btn small' }, 'Save category');
  saveCat.addEventListener('click', act(saveCat, async () => {
    await api(`/api/categories/${c.id}`, { method: 'PUT', body: { name: nameIn.value.trim(), keywords: kwIn.value } });
    say('Saved. Use “Sort products” to apply new keywords.');
  }));

  const rows = c.attributes.map(a => {
    const l = el('input', { type: 'text', value: a.label, 'aria-label': 'Attribute name' });
    const al = el('input', { type: 'text', value: a.aliases, 'aria-label': `Other names for ${a.label}`, placeholder: 'other names used on websites' });
    const sv = el('button', { type: 'button', class: 'btn ghost small' }, 'Save');
    sv.addEventListener('click', act(sv, async () => { await api(`/api/attributes/${a.id}`, { method: 'PUT', body: { label: l.value.trim(), aliases: al.value } }); say(`Saved ${l.value}.`); }));
    const del = el('button', { type: 'button', class: 'btn ghost small' }, 'Delete');
    del.addEventListener('click', act(del, async () => { await api(`/api/attributes/${a.id}`, { method: 'DELETE' }); closeRefModal(); }));
    return el('tr', {}, el('td', {}, l), el('td', {}, al), el('td', {}, sv, ' ', del));
  });
  const newL = el('input', { type: 'text', placeholder: 'New attribute', 'aria-label': 'New attribute name' });
  const newA = el('input', { type: 'text', placeholder: 'other names (optional)', 'aria-label': 'Other names' });
  const addA = el('button', { type: 'button', class: 'btn small' }, 'Add');
  addA.addEventListener('click', act(addA, async () => {
    if (!newL.value.trim()) return;
    await api(`/api/categories/${c.id}/attributes`, { method: 'POST', body: { label: newL.value.trim(), aliases: newA.value } });
    closeRefModal();
  }));

  const applyBtn = el('button', { type: 'button', class: 'btn' }, 'Fill from saved details');
  applyBtn.addEventListener('click', act(applyBtn, async () => {
    const r = await api(`/api/categories/${c.id}/apply`, { method: 'POST' });
    say(`Filled ${r.values} value${r.values === 1 ? '' : 's'} on ${r.products} product${r.products === 1 ? '' : 's'} from saved specs and descriptions. Nothing was fetched.`);
  }));

  const pullBtn = el('button', { type: 'button', class: 'btn' }, 'Pull specs from manufacturer sites');
  pullBtn.addEventListener('click', async () => {
    if (catPull.running) { catPull.stop = true; pullBtn.disabled = true; return; }
    catPull.running = true; catPull.stop = false;
    pullBtn.textContent = 'Stop';
    try {
      const after = catPull.after[c.id] || 0;
      const q = await api(`/api/categories/${c.id}/pending?after=${after}`);
      if (!q.products.length) {
        catPull.after[c.id] = 0;
        say(q.waiting ? 'End of the list. Press again to start over.' : `Nothing to pull: every product with a manufacturer website already has these attributes${q.noSite ? ` (${q.noSite} product${q.noSite === 1 ? ' has' : 's have'} no manufacturer website saved)` : ''}.`);
      } else {
        let ok = 0, miss = 0, stopped = null;
        for (let i = 0; i < q.products.length; i++) {
          if (catPull.stop || !pullBtn.isConnected) { stopped = 'by you.'; break; } // Stop, or the popup was closed
          const p = q.products[i];
          say(`Reading manufacturer site ${i + 1} of ${q.products.length} (${p.sku || p.id})…`);
          try {
            const r = await api(`/api/products/${p.id}/manufacturer`, { method: 'POST', body: { bulk: true } });
            if (r.filled && r.filled.length) ok++; else miss++;
          } catch (e) {
            miss++;
            if (e.status === 409) { stopped = e.message; break; }
          }
          catPull.after[c.id] = p.id;
        }
        say(`Batch done: ${ok} product${ok === 1 ? '' : 's'} updated, ${miss} with nothing new or not found.${stopped ? ' Stopped: ' + stopped : ''} ${q.waiting - q.products.length > 0 ? 'Press again for the next batch.' : ''}`);
        notify('ok', `Spec pull for ${c.name}: ${ok} updated.`);
      }
    } catch (e) { say(e.message); notify('error', e.message); }
    catPull.running = false;
    pullBtn.disabled = false;
    pullBtn.textContent = 'Pull specs from manufacturer sites';
  });

  const delCat = el('button', { type: 'button', class: 'btn ghost small' }, 'Delete category');
  delCat.addEventListener('click', act(delCat, async () => {
    if (!confirm(`Delete ${c.name}? Products keep their saved values.`)) return;
    await api(`/api/categories/${c.id}`, { method: 'DELETE' });
    closeRefModal();
  }));

  body.append(
    el('label', { class: 'field' }, el('span', { text: 'Name' }), nameIn),
    el('label', { class: 'field' }, el('span', { text: 'Keywords (words in a product name or description that put it here)' }), kwIn),
    el('div', { class: 'actions' }, saveCat),
    el('h3', { text: 'Attributes' }),
    el('div', { class: 'table-wrap' }, el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, ['Attribute', 'Other names on websites', ''].map(h => el('th', { text: h })))),
      el('tbody', {}, rows, el('tr', {}, el('td', {}, newL), el('td', {}, newA), el('td', {}, addA))))),
    el('div', { class: 'actions' }, applyBtn, pullBtn, delCat),
    el('p', { class: 'muted small', text: `${c.products} product${c.products === 1 ? '' : 's'} in this category. Pull reads each product’s page on its brand’s website (saved on the Manufacturers tab), follows robots.txt, waits between requests and stops if the site asks us to back off. Values you set by hand are never replaced.` }),
    msg);
}

// category picker and attribute editing on a product page
function categoryBlock(id, product, data) {
  const cats = data.categories || [];
  const cur = data.category;
  const sel = el('select', { 'aria-label': 'Category' },
    el('option', { value: '', text: '(none)' }),
    ...cats.map(c => el('option', { value: c.id, text: c.name, selected: cur?.id === c.id })));
  sel.addEventListener('change', async () => {
    try { await api(`/api/products/${encodeURIComponent(id)}/category`, { method: 'PUT', body: { categoryId: sel.value || null } }); } catch (e) { notify('error', e.message); }
    render();
  });
  const specs = product.specs && typeof product.specs === 'object' ? product.specs : {};
  const inputs = (cur?.attributes || []).map(a => {
    const input = el('input', { type: 'text', value: specs[a.label] ?? '', 'aria-label': a.label, maxlength: 200 });
    let last = specs[a.label] ?? '';
    input.addEventListener('change', async () => {
      const v = input.value.trim();
      if (v === last) return;
      try {
        await api(`/api/products/${encodeURIComponent(id)}/attributes`, { method: 'PUT', body: { values: { [a.label]: v } } });
        last = v;
        notify('ok', `Saved ${a.label}.`);
      } catch (e) { notify('error', e.message); }
    });
    return el('label', { class: 'field' }, el('span', { text: a.label }), input);
  });
  return el('div', {},
    el('h2', { text: 'Category' }),
    el('label', { class: 'field' }, el('span', { text: 'Product category' }), sel),
    inputs.length ? el('div', { class: 'custom-grid' }, inputs) : el('p', { class: 'muted small', text: cur ? 'This category has no attributes yet.' : 'Pick a category to get its attributes (CPU, RAM and so on). “Search manufacturer site” fills them in.' }));
}
