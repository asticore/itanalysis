// Which product is this page about? Everything that ties a shop page to one of our products lives here.
// Nothing in this file asks a website for anything.
//
// The rules come from real wrong matches: "65W adapter for DS725+" priced as the NAS, MA320UG priced as MA320U,
// SH-130 priced as SH-125, USW-24-POE priced as USW-24, open-box units priced as new ones.
//   1. A code only counts as whole words ("ma320u" is not found inside "ma320ug").
//   2. A longer code of ours on the same spot wins, and a variant word right after a code (POE, MAX, MINI) is another product.
//   3. "adapter for <code>", "<code> rail kit" and the like are parts for our product, not our product.
//   4. Without a code, a model number must agree, nothing may contradict it, and computers never match on words alone.
const clean = (v) => { const s = String(v ?? '').trim(); return s || null; };

export const alnum = (v) => (clean(v) || '').toLowerCase().replace(/[^a-z0-9]/g, '');
export const tokensOf = (s) => (s || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
export const hasDigit = (t) => /\d/.test(t);
// identifiers are compared normalized: gtin digits only without leading zeros
export const normGtin = (v) => clean(v)?.replace(/\D/g, '').replace(/^0+/, '') || null;

// product types: a word in our description that also shows up in competitor slugs/paths
export const PRODUCT_TYPES = new Set(`mouse mice keyboard monitor display screen laptop notebook tablet desktop pc workstation
  printer toner ink cartridge drum scanner projector lamp tv speaker soundbar headset headphone earbud earphone
  microphone webcam camera dock docking hub adapter adaptor cable charger battery ups pdu switch router modem
  firewall nas server rack cabinet ssd hdd drive memory ram flash card gpu cpu processor motherboard case cover
  sleeve bag backpack stand mount arm bracket kvm extender splitter converter transceiver sfp antenna licence
  license software warranty stylus pen trolley cart locker enclosure fan cooler psu supply phone handset
  controller tray rail shelf bay whiteboard`.split(/\s+/).filter(Boolean));
export const TYPE_ALIAS = { mice: 'mouse', adaptor: 'adapter', license: 'licence', earphone: 'earbud', docking: 'dock' };
export const stem = (t) => {
  if (TYPE_ALIAS[t]) return TYPE_ALIAS[t];
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) {
    const s = t.slice(0, -1);
    return TYPE_ALIAS[s] || s;
  }
  return t;
};
// the first product-type word in a description ("Logitech M185 Wireless Mouse" -> "mouse"), or null
export const productType = (text) => {
  for (const t of tokensOf(text)) {
    const st = stem(t);
    if (PRODUCT_TYPES.has(st) || PRODUCT_TYPES.has(t)) return TYPE_ALIAS[st] || st;
  }
  return null;
};
export const slugTokens = (url, title) => {
  let path = url;
  try { path = decodeURIComponent(new URL(url).pathname); } catch {}
  return tokensOf(`${path} ${title || ''}`);
};
export const brandSlug = (b) => tokensOf(b).join('-');
// how shops write some brands
const BRAND_ALIAS = {
  'western-digital': ['wd'], ubiquiti: ['unifi', 'ui'], j5create: ['j5'], 'hewlett-packard-enterprise': ['hpe'], hpe: ['hewlett-packard-enterprise', 'aruba'],
  hp: ['hewlett-packard'], 'hp-inc': ['hp'], 'tp-link': ['tplink'], 'd-link': ['dlink'], 'alta-labs': ['alta'],
};
const brandNames = (b) => (b ? [b, ...(BRAND_ALIAS[b] || [])] : []);
const hasBrand = (dashed, brand) => brandNames(brand).some((x) => dashed.includes(`-${x}-`));

// identifiers worth matching: long enough not to collide with words or site ids
export const goodId = (id) => id.length >= 4 && (/^\d+$/.test(id) ? id.length >= 7 : hasDigit(id) || id.length >= 6);
// codes that could also be an ordinary word or a short label ("CONTROL", "UDR7", "AC-MP"): the brand has to be there too
const weakId = (id, split) => id.length < 5 || (!hasDigit(id) && split.split('-').length < 3);

const VARIANT = new Set('poe xg max mini lite plus pro ultra se xl hd wall outdoor'.split(' '));
const GUARD = new Set('for suits suit suitable fits fit replaces replace replacing compatible compat pairs pair paired works'.split(' '));
const FAMILY = new Set(`with to the and or a series model models synology diskstation rackstation nas unifi thinkpad thinkbook elitebook probook
  latitude laserjet ideapad surface proliant poweredge monitor laptop printer projector server switch dgx`.split(/\s+/));
// parts named right after a code ("DS225+ RAM"), and the ones that also count a word or two later ("RS1626XS+ sliding rail kit")
const PART = new Set('psu sodimm rdimm udimm adapter rail railkit kit caddy tray lamp remote bracket strap gasket fan battery charger cable care licence warranty cover case skin protector protection replacement memory ram module mount'.split(' '));
const PART_NEAR = new Set(['psu', 'sodimm', 'rdimm', 'udimm', 'adapter', 'rail', 'railkit', 'caddy', 'tray', 'lamp', 'care', 'licence', 'protection', 'replacement', 'power supply']);
const USED = [['open', 'box'], ['openbox'], ['refurbished'], ['refurb'], ['renewed'], ['ex', 'demo'], ['ex', 'lease'], ['preowned'], ['pre', 'owned'], ['second', 'hand'], ['pre', 'loved'], ['nqr'], ['box', 'damaged']];

const hasSeq = (toks, seq) => toks.some((_, i) => seq.every((w, k) => toks[i + k] === w));
const partsAt = (toks, i) => {
  if (toks[i] === 'power' && toks[i + 1] === 'supply') return 'power supply';
  if (toks[i] === 'battery' && toks[i + 1] === 'backup') return null;
  const s = stem(toks[i] || '');
  return PART.has(s) ? s : null;
};

// words about a product that are not model numbers: sizes, speeds, processors, connectors, Windows versions
const SPEC = new RegExp('^(' + [
  '\\d+(gb|tb|mb|w|wh|kw|hz|khz|mhz|ghz|mm|cm|m|ft|in|inch|va|kva|v|a|k|p|mp|mah|ports?|yrs?|year|y|u|btu|lm|g|gbe|gbps|gbit|mbps|t|pk|pack|bay|way|pin|cell|core|nm|hr|ms|fps|d|dpi|x\\d+)',
  'x\\d', 'ddr\\d\\w*', 'usb\\w*', 'wifi\\w*', 'rj\\d+', 'cat\\d\\w*', 'win\\d+\\w*', 'w1[01]\\w*', 'pcie\\w*', 'm2', 'hdmi\\w*', 'dp\\d*', 'sata\\d*', 'mp[34]', '80211\\w*',
  'tb\\d', 'nvme\\d*', 'g\\d+\\w?', 'gen\\d+', '[iur][3579]', 'rtx\\w+', 'gtx\\w+', 'ip\\d\\d', 'l[1-3]', 'v\\d+', 'q?sfp\\w*', 'raid\\d*', 'hdr\\w*', 'srgb\\w*',
  '\\d{3,5}(h|hx|hs|hq|u|v|t|k|kf|f|p|x|x3d|e|g\\d)',
].join('|') + ')$');
const isModel = (t) => t.length >= 4 && hasDigit(t) && /[a-z]/.test(t) && !SPEC.test(t);
// same family, many configurations: "ThinkPad E14 G7" is sold in dozens of builds, only the part number tells them apart
const CONFIGURED = new Set(['laptop', 'notebook', 'desktop', 'pc', 'workstation', 'server']);
const CONFIG_WORDS = new Set('thinkpad thinkbook thinkcentre thinkstation ideapad elitebook elitedesk probook prodesk zbook omnibook vivobook zenbook latitude precision optiplex macbook surface nuc'.split(' '));
const FILLER = new Set('inc pty ltd and with the for of to a w in only new black white grey gray silver series retail int internal'.split(' '));
const UNITS = ['tb', 'gb', 'w', 'va', 'hz', 'port', 'mm'];
const sizes = (toks) => {
  const out = {};
  toks.forEach((t, i) => {
    const m = t.match(/^(\d+)([a-z]*)$/);
    if (!m) return;
    const u = (m[2] || (toks[i + 1] || '')).replace(/^ports$/, 'port');
    if (UNITS.includes(u)) (out[u] ||= new Set()).add(m[1]);
  });
  return out;
};

const infoCache = new WeakMap();
// what we know about one of our products, ready for comparing
export function productInfo(p) {
  let x = infoCache.get(p);
  if (x) return x;
  const brand = brandSlug(p.brand);
  const text = `${p.description || ''} ${p.name || ''}`;
  // "Non-PoE" and "(uses RKS-04 rail kit)" say what the product is not
  const words = tokensOf(text.replace(/\bnon[- ]\w+/gi, ' ').replace(/\((uses|new|needs|requires|replaces|for|suits|fits)\b[^)]*\)?/gi, ' '));
  const codes = new Map(); // normalized code -> how we split it ("920-008233" -> "920-008233")
  for (const v of [p.mpn, p.sku]) {
    const a = alnum(v), split = tokensOf(v).join('-');
    if (!goodId(a) && !(a.length >= 4 && split.includes('-') && !/^\d+$/.test(a))) continue;
    codes.set(a, split);
    if (/\+$/.test(v.trim())) codes.set(`${a}plus`, `${split}-plus`); // "DS725+" is written ds725plus or ds725-plus
  }
  const gtin = normGtin(p.ean);
  if (gtin && gtin.length >= 8) codes.set(gtin, gtin);
  const stems = new Set(words.map(stem));
  const codeToks = new Set([p.mpn, p.sku].flatMap(tokensOf));
  const partial = new Set([p.mpn, p.sku].map(tokensOf).filter((l) => l.length > 1).flat());
  x = {
    brand, words, stems, codes, codeToks, gtin: gtin && gtin.length >= 8 ? gtin : null,
    types: new Set([...stems].filter((t) => PRODUCT_TYPES.has(t))),
    // one part of a longer code ("E10G30" of E10G30-T2) is shared with its siblings, so it proves nothing by itself
    models: new Set([...words, ...codeToks].filter((t) => isModel(t) && !partial.has(t))),
    // a bare model number only means something right after the brand ("HP 235", "Everki 808")
    bare: new Set(words.filter((t, i) => /^\d{3,4}$/.test(t) && brandNames(brand).includes(words[i - 1]))),
    configured: [...stems].some((t) => CONFIGURED.has(t)) || words.some((t) => CONFIG_WORDS.has(t)),
    sizes: sizes(words),
  };
  infoCache.set(p, x);
  return x;
}

// the code written as whole words starting at token i; returns the index after it, or 0
function codeAt(toks, i, code, split) {
  let joined = '', j = i;
  while (j < toks.length && joined.length < code.length) joined += toks[j++];
  if (joined.replace(/^0+(?=\d{8})/, '') !== code && joined !== code) return 0;
  // an all-digit code must be one word, or be split the way we write it: "5-6500-1200" is not "565001200"
  if (/^\d+$/.test(code) && j - i > 1 && toks.slice(i, j).join('-') !== split) return 0;
  return j;
}

// one place where our code stands in a title or address -> null when it names our product, else why not ({ ok: false, kind, reason })
function doubtAt(info, toks, start, end) {
  const next = toks[end];
  const after = toks[end + 1] || '';
  if (VARIANT.has(next) && !info.configured && !info.stems.has(next) && !info.codeToks.has(next) && !hasDigit(after) && after !== 'compact') return { ok: false, kind: 'variant', reason: `is the ${next.toUpperCase()} version` };
  for (let g = start - 1; g >= Math.max(0, start - 9); g--) {
    if (!GUARD.has(toks[g])) {
      if (hasDigit(toks[g]) || FAMILY.has(toks[g])) continue;
      break;
    }
    const head = toks.slice(0, g);
    const kinds = head.map((_, i) => partsAt(head, i) || (PRODUCT_TYPES.has(stem(head[i])) ? stem(head[i]) : null)).filter(Boolean);
    if (kinds.length ? !kinds.some((k) => info.stems.has(k)) : start - g <= 2) return { ok: false, kind: 'part', reason: 'is a part or accessory for this product' };
    break;
  }
  for (let i = end; i < Math.min(toks.length, end + 3); i++) {
    const k = partsAt(toks, i);
    if (k && (i === end || PART_NEAR.has(k)) && !info.stems.has(k) && !(k === 'power supply' && info.stems.has('psu'))) return { ok: false, kind: 'part', reason: `is a ${k} for this product` };
  }
  return null;
}

// does this title or address name our product? { ok: true } | { ok: false, reason } | null when no code of ours is in it
export function namedIn(p, toks) {
  const info = productInfo(p);
  const dashed = `-${toks.join('-')}-`;
  let bad = null;
  for (let i = 0; i < toks.length; i++) {
    for (const [code, split] of info.codes) {
      const end = codeAt(toks, i, code, split);
      if (!end) continue;
      if (weakId(code, split) && info.brand && !hasBrand(dashed, info.brand)) continue;
      const why = doubtAt(info, toks, i, end);
      if (!why) return notNew(p, toks) || { ok: true };
      bad ||= why;
    }
  }
  return bad;
}
// open-box, refurbished or multi-pack stock is not the same offer as one new unit
export function notNew(p, toks) {
  const info = productInfo(p);
  const u = USED.find((seq) => hasSeq(toks, seq) && !hasSeq(info.words, seq));
  if (u) return { ok: false, kind: 'stock', reason: `is ${u.join(' ')} stock, not new` };
  const pack = toks.findIndex((t, i) => /^\d+$/.test(t) && +t > 1 && /^(pack|pk)$/.test(toks[i + 1] || ''));
  return pack >= 0 && !info.stems.has('pack') && !info.stems.has('pk') ? { ok: false, kind: 'stock', reason: `is a pack of ${toks[pack]}` } : null;
}

// a code that looks like ours but is not: MA320UG for MA320U, SH-130 for SH-125, 920-003057 for 920-010937. Returns it, or null
const shape = (t) => t.replace(/\d+/g, '9').replace(/[a-z]+/g, 'a');
export function siblingIn(p, toks) {
  const info = productInfo(p);
  if (toks.some((t) => info.models.has(t))) return null;
  for (const [code, split] of info.codes) {
    if (code === info.gtin || code.endsWith('plus')) continue;
    const parts = split.split('-');
    for (let i = 0; i < toks.length; i++) {
      if (code.length >= 5 && toks[i].startsWith(code) && /^[a-z]{1,3}$/.test(toks[i].slice(code.length))) return toks[i].toUpperCase();
      if (parts.length < 2 || toks[i] !== parts[0] || parts[0].length < 2) continue;
      const run = toks.slice(i, i + parts.length);
      if (run.length === parts.length && run.join('-') !== split && run.slice(1).some(hasDigit) && run.every((t, k) => shape(t) === shape(parts[k])) &&
        run.some((t, k) => (hasDigit(t) ? t.replace(/\D/g, '') !== parts[k].replace(/\D/g, '') : t !== parts[k]))) return run.join('-').toUpperCase();
    }
  }
  return null;
}

// no code: do brand, model number and sizes all say it is ours, with nothing against it?
export function wordsAgree(p, toks) {
  const info = productInfo(p);
  if (!info.brand || info.configured || notNew(p, toks)) return false;
  const set = new Set(toks);
  if (!hasBrand(`-${toks.join('-')}-`, info.brand)) return false;
  if (siblingIn(p, toks)) return false;
  const known = new Set([...info.words, ...info.codeToks]);
  if (toks.some((t) => isModel(t) && !known.has(t))) return false; // some other model number
  const theirs = sizes(toks);
  for (const u of UNITS) if (info.sizes[u] && theirs[u] && ![...info.sizes[u]].some((n) => theirs[u].has(n))) return false;
  const typesHere = new Set(toks.map(stem).filter((t) => PRODUCT_TYPES.has(t)));
  if (info.types.size && typesHere.size && ![...info.types].some((t) => typesHere.has(t))) return false;
  const hit = (at) => {
    const n = toks[at + 1];
    return !(VARIANT.has(n) && !info.stems.has(n));
  };
  // "990 EVO Plus" is not a "990"
  const nextWord = (t) => { const n = info.words[info.words.indexOf(t) + 1]; return n && !hasDigit(n) ? n : null; };
  if (toks.some((t, i) => isModel(t) && info.models.has(t) && hit(i))) return true;
  if (toks.some((t, i) => info.bare.has(t) && brandNames(info.brand).includes(toks[i - 1]) && hit(i) && (!nextWord(t) || set.has(nextWord(t)))) && typesHere.size) return true;
  // no model number anywhere: all of our description has to be there, and no number we don't know
  const mine = [...new Set(info.words)].filter((t) => !FILLER.has(t) && !info.codeToks.has(t));
  if (mine.length < 6 || toks.some((t) => /^\d{3,}$/.test(t) && !known.has(t))) return false;
  const stems = new Set(toks.map(stem));
  return mine.every((t) => (hasDigit(t) ? set.has(t) : stems.has(stem(t))));
}

// products: rows with id, brand, sku, mpn, ean, description, name
export function buildMatcher(products, style = {}) {
  const byId = new Map(products.map((p) => [p.id, p]));
  const ids = new Map();      // code -> [product ids]
  const typeIdx = new Map();  // brand|type -> [product ids]
  const typeAny = new Set();  // every type we carry
  const modelCount = new Map(), modelIdx = new Map(), brandSet = new Set();
  const push = (m, k, v) => { if (!m.has(k)) m.set(k, []); m.get(k).push(v); };
  const wordModels = (info) => new Set([...info.words, ...info.codeToks].filter((t) => (t.length >= 4 && hasDigit(t) && /[a-z]/.test(t)) || /^\d{3,4}$/.test(t)));
  let longest = 0;
  for (const p of products) {
    const info = productInfo(p);
    if (info.brand) brandSet.add(info.brand);
    for (const c of info.codes.keys()) { push(ids, c, p.id); longest = Math.max(longest, c.length); }
    for (const t of wordModels(info)) modelCount.set(t, (modelCount.get(t) || 0) + 1);
  }
  for (const p of products) {
    const info = productInfo(p);
    for (const t of info.types) { typeAny.add(t); push(typeIdx, `${info.brand}|${t}`, p.id); }
    // model words shared by many of our products say little: keep the rare ones
    for (const t of wordModels(info)) if (modelCount.get(t) <= 5) push(modelIdx, t, p.id);
  }
  const brands = [...brandSet];

  // every product whose code stands in the tokens; at one spot the longest code wins
  function codesIn(toks) {
    const out = new Set();
    for (let i = 0; i < toks.length; i++) {
      let joined = '', hit = null;
      for (let j = i; j < Math.min(toks.length, i + 8) && joined.length <= longest + 4; j++) {
        joined += toks[j];
        const pids = ids.get(joined) || ids.get(joined.replace(/^0+(?=\d{8})/, ''));
        if (pids) hit = pids;
      }
      for (const pid of hit || []) out.add(pid);
    }
    return out;
  }

  // best match of a url to one of our products: { score, pid, via, sure } or null.
  // sure: good enough to link the page to the product; otherwise it is only a page worth looking at.
  function match(url, title) {
    const toks = slugTokens(url, title);
    let refused = false;
    const good = [];
    for (const pid of codesIn(toks)) {
      const v = namedIn(byId.get(pid), toks);
      if (v?.ok) good.push(pid);
      else if (v) refused = true;
    }
    // two of our products named by one address (a bundle, a "fits these models" list): not a page for either
    if (good.length === 1) return { score: 100, pid: good[0], via: 'id', sure: true };
    if (good.length || refused) return null;

    const dashed = `-${toks.join('-')}-`;
    const here = brands.filter((b) => hasBrand(dashed, b));
    if (style.brands && !here.length) return null;
    const typesHere = new Set(toks.map(stem).filter((t) => PRODUCT_TYPES.has(t)));
    const cand = new Map(); // pid -> { m, n }
    const add = (pid) => { if (!cand.has(pid)) cand.set(pid, { m: 0, n: 0 }); return cand.get(pid); };
    for (const b of here) for (const t of typesHere) for (const pid of typeIdx.get(`${b}|${t}`) || []) add(pid);
    for (const t of new Set(toks)) for (const pid of modelIdx.get(t) || []) add(pid)[/^\d+$/.test(t) ? 'n' : 'm']++;
    let best = null, second = null;
    for (const [pid, h] of cand) {
      const info = productInfo(byId.get(pid));
      const b = here.includes(info.brand);
      const c = [...info.types].some((t) => typesHere.has(t));
      if ((style.brands && !b) || (style.categories && !c)) continue;
      const models = h.m + (b ? h.n : 0);
      if (!b && !c && !h.m) continue;
      const sure = b && wordsAgree(byId.get(pid), toks);
      const score = (b ? 40 : 0) + (c ? 25 : 0) + 30 * Math.min(models, 2);
      const x = { score: Math.min(score, 95), pid, via: 'words', sure };
      if (!best || sure > best.sure || (sure === best.sure && x.score > best.score)) { second = best; best = x; } else if (!second || sure > second.sure) second = x;
    }
    // two of our products fit the words equally: too unsure to pick one
    if (best?.sure && second?.sure && second.score === best.score) best = { ...best, sure: false, tie: true };
    // one signal only (loose crawl): a brand we carry, or a product type we carry
    if (!best && here.length && !style.categories) best = { score: 40, pid: null, via: 'brand', sure: false };
    if (!best && !style.brands && [...typesHere].some((t) => typeAny.has(t))) best = { score: 25, pid: null, via: 'type', sure: false };
    return best;
  }

  // does this site put brands / product types in its urls? Judged on pages that carry one of our
  // identifiers (so we know which product they are); with too few of those, on how common our brands are.
  function profile(urls) {
    let idHits = 0, withBrand = 0, typed = 0, withType = 0, anyBrand = 0, anyType = 0, n = 0;
    for (const { url, name } of urls) {
      const toks = slugTokens(url, name);
      const dashed = `-${toks.join('-')}-`;
      const stems = new Set(toks.map(stem));
      n++;
      if (brands.some((b) => dashed.includes(`-${b}-`))) anyBrand++;
      if ([...stems].some((t) => PRODUCT_TYPES.has(t))) anyType++;
      const m = match(url, name);
      if (m?.via !== 'id') continue;
      const info = productInfo(byId.get(m.pid));
      idHits++;
      if (info.brand && hasBrand(dashed, info.brand)) withBrand++;
      if (info.types.size) {
        typed++;
        if ([...info.types].some((t) => stems.has(t))) withType++;
      }
    }
    const share = (a, b) => (b ? Math.round((a / b) * 100) / 100 : 0);
    const byIds = idHits >= 10;
    const brandShare = byIds ? share(withBrand, idHits) : share(anyBrand, n);
    const typeShare = typed >= 10 ? share(withType, typed) : share(anyType, n);
    return {
      brands: brandShare >= (byIds ? 0.5 : 0.25),
      categories: typeShare >= (typed >= 10 ? 0.5 : 0.6),
      brandShare,
      typeShare,
      basis: byIds ? `${idHits} pages with our identifiers` : `${n} urls`,
      checkedAt: new Date().toISOString(),
    };
  }

  return { match, profile };
}

// a price this far from ours is more often a wrong page (a part, a bundle, a used unit) than a real offer
export const oddPrice = (price, own) => own > 0 && price > 0 && (price < own * 0.5 || price > own * 2.2);

// why a saved page or price should be looked at by a person before it is trusted, or null
export function matchDoubt(p, url, title, price, own) {
  const slug = slugTokens(url);
  const v = namedIn(p, slug);
  if (v && !v.ok) return `The page address suggests it ${v.reason}.`;
  const t = title ? namedIn(p, tokensOf(title)) : null;
  if (t && !t.ok) return `The page title suggests it ${t.reason}.`;
  const other = !v && !t?.ok && (siblingIn(p, slug) || (title && siblingIn(p, tokensOf(title))));
  if (other) return `The page looks like another model (${other}).`;
  if (oddPrice(price, own)) return `The price is ${price < own ? 'less than half' : 'more than double'} ours.`;
  return null;
}

// our codes in running text, as whole words however they are punctuated ("920-008233", "920 008233")
export function codePatterns(p) {
  return [...productInfo(p).codes].map(([code, split]) => {
    const parts = code === productInfo(p).gtin ? [`0*${code}`] : split.split('-').map((x) => x.replace(/[^a-z0-9]/g, ''));
    return `(?<![a-z0-9])${parts.join('[^a-z0-9<>]{0,3}')}(?![a-z0-9])`;
  });
}
export const hasOurBrand = (p, toks) => !productInfo(p).brand || hasBrand(`-${toks.join('-')}-`, productInfo(p).brand);
export const isOurCode = (p, v) => productInfo(p).codes.has(alnum(v)) || (!!productInfo(p).gtin && normGtin(v) === productInfo(p).gtin && /^[\d\s-]+$/.test(v));
