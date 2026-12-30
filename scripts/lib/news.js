/**
 * News module: official shop sources -> checked, de-duplicated items. No dependencies.
 * Sources are listed in config/news-sources.json:
 *   feed              any public RSS 2.0, Atom or JSON feed
 *   makro-news        the JSON API behind makromarket.uz (news)
 *   makro-promotions  the same API (promotions)
 */
const MAX_BODY = 280;
const UA = 'SavatchaPriceBot/1.0 (grocery-budget app; a few requests a day)';
const ENTITIES = { nbsp: ' ', amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', ndash: '–', mdash: '—', hellip: '…' };
const code = (n) => String.fromCodePoint(Math.min(n, 0x10ffff));

const cleanText = (s) => String(s ?? '')
  .replace(/<!\[CDATA\[|\]\]>/g, '')
  .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => code(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => code(Number(d)))
  .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
  .replace(/\s+/g, ' ')
  .trim();

/** http(s) link without tracking parameters, hash and trailing slash, or undefined. */
function canonicalUrl(raw) {
  let u;
  try { u = new URL(cleanText(raw)); } catch { return undefined; }
  if (!/^https?:$/.test(u.protocol)) return undefined;
  for (const k of [...u.searchParams.keys()]) if (/^(utm_|fbclid|gclid|yclid)/i.test(k)) u.searchParams.delete(k);
  u.hash = '';
  u.pathname = u.pathname.replace(/\/+$/, '');
  return u.toString().replace(/\/$/, '');
}

const classify = (text) => (/(акци|скидк|распродаж|розыгрыш|aksiya|chegirma|discount|promo)/i.test(text) ? 'promo' : 'news');

/** Required: title, valid date (not in the future), web link. The short text falls back to the title. Returns null if not usable. */
function toItem(raw, source, now = new Date()) {
  const title = cleanText(raw.title);
  const url = canonicalUrl(raw.url);
  const time = Date.parse(raw.date ?? '');
  if (!title || !url || Number.isNaN(time) || time > now.getTime() + 2 * 864e5) return null;
  const text = cleanText(raw.body) || title;
  const same = (s) => ({ uz: s, ru: s, en: s }); // the shops publish in one language
  return {
    id: `${source.id}:${cleanText(raw.guid) || url}`, storeId: source.storeId, type: raw.type ?? classify(`${title} ${text}`),
    date: new Date(time).toISOString(),
    ...(raw.discountPercent ? { discountPercent: raw.discountPercent } : {}),
    ...(raw.validUntil ? { validUntil: raw.validUntil } : {}),
    title: same(title), body: same(text.length > MAX_BODY ? `${text.slice(0, MAX_BODY - 1).trimEnd()}…` : text), url,
  };
}

/** Same GUID, or same link + title. (All Makro promotions share one link, so the link alone is not enough.) */
function dedupe(items) {
  const seen = new Set();
  return items.filter((n) => {
    const keys = [`id ${n.id}`, `url ${n.storeId} ${n.url} ${n.title.ru.toLowerCase()}`];
    if (keys.some((k) => seen.has(k))) return false;
    keys.forEach((k) => seen.add(k));
    return true;
  });
}

const tag = (xml, name) => (xml.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i')) ?? [])[1];

function parseFeed(text) {
  if (!text.trimStart().startsWith('<')) {
    const j = JSON.parse(text);
    const list = Array.isArray(j) ? j : [j.items, j.results, j.data, j.news].find(Array.isArray);
    if (!list) throw new Error('JSON without a list of news');
    return list.map((r) => ({ guid: r.guid ?? r.id, title: r.title, body: r.summary ?? r.description ?? r.content_text, date: r.date_published ?? r.date ?? r.created_at, url: r.url ?? r.link }));
  }
  if (!/<(rss|feed|rdf:RDF)[\s>]/i.test(text)) throw new Error('not an RSS/Atom feed (perhaps a protection page)');
  const rss = text.match(/<item[\s>][\s\S]*?<\/item>/gi) ?? [];
  if (rss.length) return rss.map((x) => ({ guid: tag(x, 'guid'), title: tag(x, 'title'), body: tag(x, 'description'), date: cleanText(tag(x, 'pubDate') ?? tag(x, 'dc:date')), url: tag(x, 'link') }));
  return (text.match(/<entry[\s>][\s\S]*?<\/entry>/gi) ?? []).map((x) => {
    const links = x.match(/<link\b[^>]*>/gi) ?? [];
    const link = links.find((l) => !/rel=/i.test(l) || /rel=["']alternate/i.test(l)) ?? links[0] ?? '';
    return { guid: tag(x, 'id'), title: tag(x, 'title'), body: tag(x, 'summary') ?? tag(x, 'content'), date: cleanText(tag(x, 'published') ?? tag(x, 'updated')), url: (link.match(/href=["']([^"']+)/i) ?? [])[1] };
  });
}

const results = (text) => { const r = JSON.parse(text).results; if (!Array.isArray(r)) throw new Error('unexpected answer'); return r; };
const ADAPTERS = {
  feed: parseFeed,
  'makro-news': (text) => results(text).map((n) => ({ guid: n.id, title: n.title, body: n.description, date: n.created_at, url: `https://makromarket.uz/news/${n.id}` })),
  'makro-promotions': (text) => results(text).map((p) => ({
    guid: p.id, type: 'promo', title: `${p.title} −${p.percent}%`, date: p.created_at, discountPercent: p.percent, validUntil: p.end_date, url: 'https://makromarket.uz/promotions',
    body: `${p.title}: ${Math.round(p.old_price)} → ${Math.round(p.new_price)} сум${p.end_date ? ` (до ${p.end_date.split('-').reverse().join('.')})` : ''}`,
  })),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Timeout 20 s; repeats after network errors, 429 and 5xx. Other answers (401, 403, 404) are final. */
async function fetchText(url, { fetchImpl = fetch, tries = 3, delayMs = 3000 } = {}) {
  for (let i = 1; ; i++) {
    let error; let final = false;
    try {
      const res = await fetchImpl(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'ru' }, signal: AbortSignal.timeout(20000) });
      if (res.ok) return await res.text();
      error = new Error(`HTTP ${res.status}`);
      final = res.status !== 429 && res.status < 500;
    } catch (e) { error = e; }
    if (final || i >= tries) throw error;
    await sleep(delayMs * i);
  }
}

async function readSource(source, options = {}) {
  const adapter = ADAPTERS[source.type];
  if (!adapter) throw new Error(`unknown source type "${source.type}"`);
  const raw = adapter(await fetchText(source.url, options));
  const items = raw.map((r) => toItem(r, source, options.now)).filter(Boolean).slice(0, source.limit ?? 20);
  if (raw.length && !items.length) throw new Error('no item passed the checks (the format may have changed)');
  return items;
}

/**
 * Reads all sources one after another. A source that fails keeps its previous items (safe fallback).
 * ok = false when every source failed: then nothing must be overwritten.
 */
async function updateNews(sources, previous = [], options = {}) {
  const items = []; const report = [];
  for (const s of sources) {
    try {
      const got = await readSource(s, options);
      items.push(...got);
      report.push({ id: s.id, ok: true, count: got.length });
    } catch (e) {
      const old = previous.filter((n) => String(n.id).startsWith(`${s.id}:`));
      items.push(...old);
      report.push({ id: s.id, ok: false, count: old.length, error: e.message });
    }
  }
  return { ok: report.some((r) => r.ok), items: dedupe(items).sort((a, b) => b.date.localeCompare(a.date)), report };
}

module.exports = { cleanText, canonicalUrl, toItem, dedupe, parseFeed, fetchText, updateNews };
