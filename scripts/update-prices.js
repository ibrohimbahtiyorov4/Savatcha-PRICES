/**
 * Daily updater for the Savatcha app. Runs on the owner's computer (local/publish-prices.js), because Korzinka
 * blocks GitHub's servers. About 6 requests per run, spaced 2 s apart, all to public pages / the sites' own public JSON.
 *
 *   data/prices.json  shelf prices + promotions: Korzinka (page data) and Makro (api.makromarket.uz, the API its own website uses)
 * News are a separate module: scripts/update-news.js.
 *
 * Olma has no catalogue on its website, so it is not covered.
 * Local test against a saved Korzinka page:  node scripts/update-prices.js --file page.html --out data/prices.test.json
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const UA = { 'User-Agent': 'SavatchaPriceBot/1.0 (personal grocery-budget app; ~8 requests/day)', 'Accept-Language': 'ru' };
const KEEP_DAYS = 30;
const root = path.join(__dirname, '..');
const arg = (name) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : undefined; };
const OUT = path.resolve(arg('--out') ?? path.join(root, 'data', 'prices.json'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const today = new Date().toISOString().slice(0, 10);

/**
 * Which catalogue products map to which app product.
 * match / exclude: regular expressions on the Russian product title. unit: kg | l | pc (price is converted to this unit).
 * Edit here to add products.
 */
const RULES = {
  korzinka: [
    { productId: 'carrot',  unit: 'kg', match: '^[^\\p{L}]*морковь\\s+(красная|новая)', exclude: 'салат|корей' },
    { productId: 'chicken', unit: 'kg', match: '(куры|куриное)\\s+филе', exclude: 'рулет|колбас|нагетс|копчен' },
    { productId: 'milk',    unit: 'l',  match: '^[^\\p{L}]*молоко\\s.*(?<![\\d.,])1\\s?л', exclude: 'каша|козье|козьем|сгущ|шоколад' },
    { productId: 'flour',   unit: 'kg', match: '^[^\\p{L}]*мука\\s.*пшенич', exclude: 'каша|блин' },
    { productId: 'rice',    unit: 'kg', match: '^[^\\p{L}]*рис\\s', exclude: 'каша|чипс|рисов|лапша|уксус|бумага' },
    { productId: 'eggs',    unit: 'pc', match: '^[^\\p{L}]*яйц[аое]\\s', exclude: 'перепел|шоколад|киндер|kinder' },
  ],
  makro: [
    { productId: 'flour',     unit: 'kg', match: '^[^\\p{L}]*мука\\s', exclude: 'каша|блин' },
    { productId: 'buckwheat', unit: 'kg', match: '^[^\\p{L}]*крупа\\s+гречнев', exclude: 'пакетик' },
    { productId: 'pasta',     unit: 'kg', match: '^[^\\p{L}]*макаронные\\s+изделия' },
    { productId: 'oats',      unit: 'kg', match: '^[^\\p{L}]*хлопья\\s+овсян' },
  ],
};

const num = (s) => parseInt(String(s ?? '').replace(/[^\d]/g, ''), 10) || 0;
async function getText(url, headers = {}) {
  const res = await fetch(url, { headers: { ...UA, ...headers } });
  if (!res.ok) throw new Error(`${url} answered HTTP ${res.status}`);
  return res.text();
}
const getJson = async (url) => JSON.parse(await getText(url, { Accept: 'application/json' }));

/** Quantity in the rule's unit found in the title / weight field; "вес" items are sold per 1 kg. */
function quantity(title, weightHint, unit) {
  const text = `${title} ${weightHint ?? ''}`.toLowerCase();
  const re = /(\d+(?:[.,]\d+)?)\s*(кг|kg|гр|г|g|мл|ml|л|l|шт)(?![\p{L}\d])/gu;
  let m; let best;
  while ((m = re.exec(text))) {
    const v = parseFloat(m[1].replace(',', '.'));
    const u = m[2];
    if (unit === 'kg' && (u === 'кг' || u === 'kg')) best = v;
    else if (unit === 'kg' && ['г', 'гр', 'g'].includes(u)) best = v / 1000;
    else if (unit === 'l' && (u === 'л' || u === 'l')) best = v;
    else if (unit === 'l' && (u === 'мл' || u === 'ml')) best = v / 1000;
    else if (unit === 'pc' && u === 'шт') best = v;
  }
  if (best) return best;
  if (unit === 'kg' && /(^|[^\p{L}])вес(?![\p{L}])/u.test(text)) return 1;
  if (unit === 'kg' && /(^|[\s,])кг$/.test(text.trim())) return 1;
  return 0;
}

/* ---------------- Korzinka: product data embedded in the catalogue page ---------------- */

function korzinkaOffers(html) {
  const m = html.match(/window\.__NUXT__=([\s\S]*?)<\/script>/);
  if (!m) throw new Error('Korzinka: catalogue data block not found (the site layout has changed)');
  const nuxt = vm.runInNewContext('(' + m[1].replace(/;\s*$/, '') + ')', {}, { timeout: 5000 });
  const found = [];
  (function walk(o, depth) {
    if (!o || typeof o !== 'object' || depth > 14) return;
    if (Array.isArray(o)) return o.forEach((x) => walk(x, depth + 1));
    if (o.title_ru && o.prices) found.push(o); else Object.values(o).forEach((x) => walk(x, depth + 1));
  })(nuxt, 0);
  if (found.length < 50) throw new Error(`Korzinka: only ${found.length} products parsed`);
  return found.map((p) => {
    const tag = (p.promotion_tags ?? []).map((t) => String(t.value)).find((v) => /\d{2}\.\d{2}\.\d{4}\s*[-—–]\s*\d{2}\.\d{2}\.\d{4}/.test(v));
    const end = tag && tag.match(/(\d{2})\.(\d{2})\.(\d{4})\s*$/);
    return { title: p.title_ru, weight: p.weight_param, actual: num(p.prices.actual_price), old: num(p.prices.old_price), until: end ? `${end[3]}-${end[2]}-${end[1]}` : undefined };
  });
}

/* ---------------- Makro: the JSON API behind makromarket.uz ---------------- */

async function makroOffers() {
  const all = [];
  for (let offset = 0; offset < 1000; offset += 100) {
    const j = await getJson(`https://api.makromarket.uz/api/v2/product-list/?p=1&limit=100&offset=${offset}`);
    all.push(...j.results);
    if (!j.next || all.length >= j.count) break;
    await sleep(2000);
  }
  if (all.length < 20) throw new Error(`Makro: only ${all.length} products returned`);
  return all.map((p) => ({ title: p.title, weight: p.weight, actual: Math.round(p.newPrice), old: Math.round(p.oldPrice), until: p.endDate }));
}

function matchRules(storeId, offers) {
  const out = [];
  for (const rule of RULES[storeId]) {
    const include = new RegExp(rule.match, 'iu');
    const exclude = rule.exclude ? new RegExp(rule.exclude, 'iu') : null;
    const best = offers
      .filter((o) => include.test(o.title) && !(exclude && exclude.test(o.title)))
      .map((o) => {
        const q = quantity(o.title, o.weight, rule.unit);
        if (!q || !o.actual) return null;
        const regular = o.old > o.actual ? o.old : o.actual;
        return { o, regular: Math.round(regular / q), promo: Math.round(o.actual / q), discounted: regular > o.actual };
      })
      .filter(Boolean)
      .sort((a, b) => a.promo - b.promo)[0];
    if (!best) continue;
    out.push({
      storeId, productId: rule.productId, price: best.regular,
      ...(best.discounted ? { promoPrice: best.promo, discountPercent: Math.round((1 - best.promo / best.regular) * 1000) / 10, validUntil: best.o.until } : {}),
      item: best.o.title.replace(/^[^\p{L}\d]+/u, '').trim(),
      sourceUrl: storeId === 'korzinka' ? 'https://korzinka.uz/ru/catalog' : 'https://makromarket.uz/promotions',
      seenAt: today,
    });
  }
  return out;
}

/* ---------------- main ---------------- */

const guard = async (label, fn) => { try { return await fn(); } catch (e) { console.error(`! ${label}: ${e.message}`); return null; } };

(async () => {
  const previous = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : { prices: [] };
  const fresh = [];

  const file = arg('--file');
  const kHtml = await guard('Korzinka', async () => file ? fs.readFileSync(file, 'utf8') : getText('https://korzinka.uz/ru/catalog'));
  const kOffers = kHtml && (await guard('Korzinka parse', async () => korzinkaOffers(kHtml)));
  if (kOffers) fresh.push(...matchRules('korzinka', kOffers));

  if (!file) {
    await sleep(2000);
    const mOffers = await guard('Makro prices', makroOffers);
    if (mOffers) fresh.push(...matchRules('makro', mOffers));
  }
  if (!fresh.length) throw new Error('No prices could be read from any shop: nothing was overwritten');

  const key = (e) => `${e.storeId}:${e.productId}`;
  const freshKeys = new Set(fresh.map(key));
  const cutoff = new Date(Date.now() - KEEP_DAYS * 864e5).toISOString().slice(0, 10);
  const kept = (previous.prices ?? []).filter((e) => !freshKeys.has(key(e)) && e.seenAt >= cutoff);
  const prices = [...fresh, ...kept].sort((a, b) => key(a).localeCompare(key(b)));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ updatedAt: new Date().toISOString(), prices }, null, 1) + '\n');
  console.log(`Prices: ${fresh.length} fresh, ${kept.length} kept from earlier days.`);
  for (const e of prices) console.log(` ${e.storeId.padEnd(8)} ${e.productId.padEnd(10)} ${String(e.price).padStart(7)}${e.promoPrice ? ` -> ${e.promoPrice} (-${e.discountPercent}%, until ${e.validUntil ?? '?'})` : ''}  ${e.item}`);
})().catch((e) => { console.error('UPDATE FAILED:', e.message); process.exit(1); });
