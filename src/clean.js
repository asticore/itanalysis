// Spec value cleanup: strips HTML entities / odd whitespace and splits "number + unit" into a number in a
// per-dimension base unit (GHz, GB, mm, g, W, ...), so values compare and sort properly.
// Pure functions, no I/O: the Worker stores the result in product_spec_clean and never touches products.specs.

const NAMED = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", ndash: '-', mdash: '-', deg: '°', micro: 'µ', times: 'x', thinsp: ' ', ensp: ' ', emsp: ' ' };

export function cleanText(v) {
  let s = String(v ?? '');
  // entities, up to twice (&amp;nbsp; is common in scraped data)
  for (let i = 0; i < 2; i++) {
    s = s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === '#') {
        const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
      }
      const r = NAMED[e.toLowerCase()];
      return r === undefined ? m : r;
    });
  }
  return s
    .replace(/<[^>]*>/g, ' ')
    .replace(/[   -​  　﻿]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// dimension -> { base, units: { exact-case unit: factor to base } }
const DIMS = {
  freq: { base: 'GHz', units: { Hz: 1e-9, kHz: 1e-6, KHz: 1e-6, MHz: 1e-3, GHz: 1, THz: 1000 } },
  data: {
    base: 'GB',
    units: {
      B: 1 / 1024 ** 3, KB: 1 / 1024 ** 2, KiB: 1 / 1024 ** 2, MB: 1 / 1024, MiB: 1 / 1024, GB: 1, GiB: 1, TB: 1024, TiB: 1024, PB: 1024 ** 2,
      Kb: 1 / 8 / 1024 ** 2, Mb: 1 / 8 / 1024, Gb: 1 / 8, Tb: 128,
    },
  },
  length: { base: 'mm', units: { nm: 1e-6, um: 1e-3, 'µm': 1e-3, mm: 1, cm: 10, m: 1000, km: 1e6, in: 25.4, inch: 25.4, inches: 25.4, '"': 25.4, ft: 304.8, feet: 304.8 } },
  mass: { base: 'g', units: { mg: 0.001, g: 1, kg: 1000, lb: 453.59237, lbs: 453.59237, oz: 28.349523 } },
  power: { base: 'W', units: { mW: 0.001, W: 1, kW: 1000 } },
  voltage: { base: 'V', units: { mV: 0.001, V: 1, kV: 1000 } },
  current: { base: 'A', units: { mA: 0.001, A: 1 } },
  charge: { base: 'mAh', units: { mAh: 1, Ah: 1000 } },
  time: { base: 's', units: { ms: 0.001, s: 1, sec: 1, min: 60, h: 3600, hr: 3600, hrs: 3600 } },
};
const EXACT = new Map();
const LOWER = new Map();
for (const [dim, d] of Object.entries(DIMS)) {
  for (const [u, f] of Object.entries(d.units)) {
    EXACT.set(u, { dim, f });
    // case-insensitive fallback only when it is unambiguous (not mW/MW, Mb/MB, ...)
    if (!['mW', 'mV', 'mA', 'Kb', 'Mb', 'Gb', 'Tb'].includes(u)) if (!LOWER.has(u.toLowerCase())) LOWER.set(u.toLowerCase(), { dim, f });
  }
}

const unitInfo = (u) => EXACT.get(u) || LOWER.get(u.toLowerCase()) || null;
const round = (x) => Number(Number(x).toPrecision(10));

// "1,024" -> 1024 ; "3,2" -> 3.2 ; "1.5" -> 1.5
function parseNumber(s) {
  let t = s.replace(/\s/g, '');
  if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(t)) t = t.replace(/,/g, '');
  else if (/^\d+,\d+$/.test(t)) t = t.replace(',', '.');
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

const LEAD = /^(?:up to|max\.?|min\.?|approx\.?|about|~|≈|<=|>=|<|>|≤|≥)\s*/i;
const NUM_UNIT = /^(-?\d[\d,]*(?:\.\d+)?|-?\d+,\d+)\s*([A-Za-zµ"°%/]{1,8})?(?![\dA-Za-z])/;

// one value -> { text, n, u, dim } ; n is the number in the dimension's base unit (null when not a plain "number unit")
export function parseValue(raw) {
  if (raw === null || raw === undefined || typeof raw === 'object') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? { text: String(raw), n: round(raw), u: '', dim: '' } : null;
  if (typeof raw === 'boolean') return null;
  const text = cleanText(raw);
  if (!text) return { text, n: null, u: null, dim: null };
  const m = NUM_UNIT.exec(text.replace(LEAD, ''));
  if (!m) return { text, n: null, u: null, dim: null };
  const num = parseNumber(m[1]);
  // dimensions like "1920 x 1080" or "8 x 2 GB" are not a single number
  const after = text.replace(LEAD, '').slice(m[0].length);
  if (num === null || /^[x×]$/i.test(m[2] || '') || /^\s*[x×*]\s*\d/i.test(after)) return { text, n: null, u: null, dim: null };
  const unit = (m[2] || '').replace(/\/$/, '');
  if (!unit) {
    // a bare number only counts when it is the whole value
    return /^-?[\d,. ]+$/.test(text) ? { text, n: round(num), u: '', dim: '' } : { text, n: null, u: null, dim: null };
  }
  const info = unitInfo(unit);
  if (info) return { text, n: round(num * info.f), u: DIMS[info.dim].base, dim: info.dim };
  // an unknown short unit ("pcs", "rpm", "%"): keep the number and the unit as typed, compared only with itself
  if (/^(%|[A-Za-z]{1,6})$/.test(unit) && text.length <= 24) return { text, n: round(num), u: unit, dim: `x:${unit.toLowerCase()}` };
  return { text, n: null, u: null, dim: null };
}

// products: [{ id, specs: object }] -> { rows, attributes, ... } (see apply / preview)
export function analyse(products) {
  const byKey = new Map(); // key -> [{ pid, raw, p }]
  let values = 0;
  for (const prod of products) {
    for (const [key, raw] of Object.entries(prod.specs || {})) {
      const p = parseValue(raw);
      if (!p) continue;
      values++;
      (byKey.get(key) || byKey.set(key, []).get(key)).push({ pid: prod.id, raw: String(raw), p });
    }
  }
  const rows = [];
  const attributes = [];
  let textCleaned = 0, numeric = 0, skipped = 0;
  for (const [key, items] of byKey) {
    // the dimension most values share wins; others stay text so one attribute never mixes GHz with MB
    const tally = new Map();
    for (const it of items) if (it.p.n !== null) tally.set(it.p.dim, (tally.get(it.p.dim) || 0) + 1);
    let dim = null, best = 0;
    for (const [d, c] of tally) if (c > best || (c === best && d !== '' && dim === '')) { dim = d; best = c; }
    const attr = { key, numeric: 0, textCleaned: 0, skipped: 0, dim: dim === null ? null : dim, unit: null, samples: [] };
    for (const it of items) {
      const { p } = it;
      const useNum = p.n !== null && p.dim === dim;
      if (p.n !== null && !useNum) { attr.skipped++; skipped++; }
      const textChanged = p.text !== it.raw;
      if (textChanged) { attr.textCleaned++; textCleaned++; }
      if (useNum) {
        attr.numeric++; numeric++;
        attr.unit = p.u;
      }
      if (useNum || textChanged) {
        rows.push({ pid: it.pid, key, text: p.text, n: useNum ? p.n : null, u: useNum ? p.u : null, raw: it.raw });
        if (attr.samples.length < 3 && (textChanged || String(p.n) !== it.raw.trim())) {
          attr.samples.push({ raw: it.raw, text: p.text, n: useNum ? p.n : null, u: useNum ? p.u : null });
        }
      }
    }
    if (attr.numeric || attr.textCleaned || attr.skipped) attributes.push(attr);
  }
  attributes.sort((a, b) => b.numeric + b.textCleaned - (a.numeric + a.textCleaned) || a.key.localeCompare(b.key));
  return { rows, attributes, values, textCleaned, numeric, skipped };
}
