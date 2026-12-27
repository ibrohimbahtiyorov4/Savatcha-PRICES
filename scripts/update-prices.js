/**
 * Daily price updater for the Savatcha app (runs in GitHub Actions, Node 20+).
 *
 * Reads the public Korzinka catalogue page (korzinka.uz/ru/catalog, allowed by robots.txt), takes the product data the
 * site itself embeds in the HTML, maps a few products to the app's product ids (the 
ules list below) and writes data/prices.json.
 * One request per run. Entries that are not in today's catalogue are kept for KEEP_DAYS days, then dropped.
 *
 * Local test against a saved page:  node scripts/update-prices.js --file page.html --out data/prices.test.json
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const CATALOG_URL = 'https://korzinka.uz/ru/catalog';
const KEEP_DAYS = 30;
const root = path.join(__dirname, '..');
const arg = (name) => { const i = process.argv.indexOf(name); return i > -1 ? process.argv[i + 1] : undefined; };
const OUT = path.resolve(arg('--out') ?? path.join(root, 'data', 'prices.json'));
/** Which catalogue products map to which app product (regex on the Russian title; unit = kg / l / pc). Edit here to add products. */
const rules = [
  { "productId": "carrot",  "unit": "kg", "match": "^[^\\p{L}]*морковь\\s+(красная|новая)", "exclude": "салат|корей" },
  { "productId": "chicken", "unit": "kg", "match": "(куры|куриное)\\s+филе", "exclude": "рулет|колбас|нагетс|копчен" },
  { "productId": "milk",    "unit": "l",  "match": "^[^\\p{L}]*молоко\\s.*(?<![\\d.,])1\\s?л", "exclude": "каша|козье|козьем|сгущ|шоколад" },
  { "productId": "flour",   "unit": "kg", "match": "^[^\\p{L}]*мука\\s.*пшенич", "exclude": "каша|блин" },
  { "productId": "rice",    "unit": "kg", "match": "^[^\\p{L}]*рис\\s", "exclude": "каша|чипс|рисов|лапша|уксус|бумага" },
  { "productId": "eggs",    "unit": "pc", "match": "^[^\\p{L}]*яйц[аое]\\s", "exclude": "перепел|шоколад|киндер|kinder" }
];

const num = (s) => parseInt(String(s ?? '').replace(/[^\d]/g, ''), 10) || 0;

async function loadHtml() {
  const file = arg('--file');
  if (file) return fs.readFileSync(file, 'utf8');
  const res = await fetch(CATALOG_URL, {
    headers: { 'User-Agent': 'SavatchaPriceBot/1.0 (personal grocery-budget app; 1 request/day)', 'Accept-Language': 'ru' },
  });
  if (!res.ok) throw new Error(`Catalogue answered HTTP ${res.status}`);
  return res.text();
}

function extractProducts(html) {
  const m = html.match(/window\.__NUXT__=([\s\S]*?)<\/script>/);
  if (!m) throw new Error('Catalogue data block not found: the site layout has changed');
  const nuxt = vm.runInNewContext('(' + m[1].replace(/;\s*$/, '') + ')', {}, { timeout: 5000 });
  const out = [];
  (function walk(o, depth) {
    if (!o || typeof o !== 'object' || depth > 14) return;
    if (Array.isArray(o)) return o.forEach((x) => walk(x, depth + 1));
    if (o.title_ru && o.prices) out.push(o); else Object.values(o).forEach((x) => walk(x, depth + 1));
  })(nuxt, 0);
  return out;
}

/** Quantity in the rule's unit found in the title / weight field; "вес" items are sold per 1 kg. */
function quantity(p, unit) {
  const text = `${p.title_ru} ${p.weight_param ?? ''}`.toLowerCase();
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
  return 0;
}

function validUntil(p) {
  const tag = (p.promotion_tags ?? []).map((t) => String(t.value)).find((v) => /\d{2}\.\d{2}\.\d{4}\s*[-—–]\s*\d{2}\.\d{2}\.\d{4}/.test(v));
  const end = tag && tag.match(/(\d{2})\.(\d{2})\.(\d{4})\s*$/);
  return end ? `${end[3]}-${end[2]}-${end[1]}` : undefined;
}

(async () => {
  const products = extractProducts(await loadHtml());
  if (products.length < 50) throw new Error(`Only ${products.length} products parsed: refusing to overwrite the data`);
  const today = new Date().toISOString().slice(0, 10);

  const previous = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : { prices: [] };
  const fresh = new Map();

  for (const rule of rules) {
    const include = new RegExp(rule.match, 'iu');
    const exclude = rule.exclude ? new RegExp(rule.exclude, 'iu') : null;
    const candidates = products
      .filter((p) => include.test(p.title_ru) && !(exclude && exclude.test(p.title_ru)))
      .map((p) => {
        const q = quantity(p, rule.unit);
        const actual = num(p.prices.actual_price);
        const old = num(p.prices.old_price);
        if (!q || !actual) return null;
        const regular = p.prices.is_discount && old > actual ? old : actual;
        return { p, regularPerUnit: Math.round(regular / q), promoPerUnit: Math.round(actual / q), discounted: regular > actual };
      })
      .filter(Boolean)
      .sort((a, b) => a.promoPerUnit - b.promoPerUnit);
    const best = candidates[0];
    if (!best) continue;
    fresh.set(rule.productId, {
      storeId: 'korzinka',
      productId: rule.productId,
      price: best.regularPerUnit,
      ...(best.discounted ? { promoPrice: best.promoPerUnit, discountPercent: Math.round((1 - best.promoPerUnit / best.regularPerUnit) * 1000) / 10, validUntil: validUntil(best.p) } : {}),
      item: best.p.title_ru.replace(/^[^\p{L}\d]+/u, '').trim(),
      sourceUrl: CATALOG_URL,
      seenAt: today,
    });
  }

  const cutoff = new Date(Date.now() - KEEP_DAYS * 864e5).toISOString().slice(0, 10);
  const kept = (previous.prices ?? []).filter((e) => !fresh.has(e.productId) && e.seenAt >= cutoff);
  const prices = [...fresh.values(), ...kept].sort((a, b) => a.productId.localeCompare(b.productId));

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ updatedAt: new Date().toISOString(), source: CATALOG_URL, storeId: 'korzinka', prices }, null, 1) + '\n');
  console.log(`Parsed ${products.length} products, matched ${fresh.size} of ${rules.length} rules, kept ${kept.length} older entries.`);
  for (const e of prices) console.log(` ${e.productId.padEnd(10)} ${String(e.price).padStart(7)}${e.promoPrice ? ` -> ${e.promoPrice} (-${e.discountPercent}%, until ${e.validUntil ?? '?'})` : ''}  ${e.item}`);
})().catch((e) => { console.error('UPDATE FAILED:', e.message); process.exit(1); });
