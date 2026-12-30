const test = require('node:test');
const assert = require('node:assert');
const { canonicalUrl, parseFeed, toItem, updateNews } = require('../scripts/lib/news');

const now = new Date('2026-06-10T00:00:00Z');
const src = { id: 'havas', storeId: 'havas', type: 'feed', url: 'https://example.test/feed' };
const item = (guid, link, title = 'Новый магазин', date = 'Tue, 09 Jun 2026 10:00:00 +0500') =>
  `<item><title><![CDATA[${title}]]></title><link>${link}</link><guid isPermaLink="false">${guid}</guid><pubDate>${date}</pubDate><description><![CDATA[<p>Текст &amp; детали</p>]]></description></item>`;
const rss = (...items) => `<?xml version="1.0"?><rss version="2.0"><channel>${items.join('')}</channel></rss>`;
const answer = (body, status = 200) => async () => new Response(body, { status });
const opt = (fetchImpl) => ({ fetchImpl, now, delayMs: 1 });

test('RSS becomes checked items', async () => {
  const r = await updateNews([src], [], opt(answer(rss(item('1', 'https://a.uz/n/1/?utm_source=x')))));
  assert.equal(r.items.length, 1);
  assert.deepEqual([r.items[0].id, r.items[0].url, r.items[0].body.ru, r.items[0].date], ['havas:1', 'https://a.uz/n/1', 'Текст & детали', '2026-06-09T05:00:00.000Z']);
});

test('duplicates by GUID and by link are removed', async () => {
  const feed = rss(item('1', 'https://a.uz/1'), item('1', 'https://a.uz/other'), item('2', 'https://a.uz/1/?utm_medium=y'), item('3', 'https://a.uz/3'));
  const r = await updateNews([src], [], opt(answer(feed)));
  assert.deepEqual(r.items.map((n) => n.id), ['havas:1', 'havas:3']);
});

test('items without title, date or web link are refused', () => {
  const good = { title: 'T', date: '2026-06-01', url: 'https://a.uz/1' };
  assert.ok(toItem(good, src, now));
  for (const bad of [{ title: ' ' }, { date: 'soon' }, { date: '2027-01-01' }, { url: 'javascript:alert(1)' }, { url: '' }]) {
    assert.equal(toItem({ ...good, ...bad }, src, now), null);
  }
});

test('Atom feed', () => {
  const [e] = parseFeed('<feed xmlns="x"><entry><id>u1</id><title>Hi</title><link rel="self" href="https://a.uz/s"/><link href="https://a.uz/1"/><updated>2026-06-01T00:00:00Z</updated><summary>S</summary></entry></feed>');
  assert.deepEqual([e.guid, e.url, e.body], ['u1', 'https://a.uz/1', 'S']);
});

test('a failed source keeps its previous items; a protection page is a failure', async () => {
  const old = [{ id: 'havas:9', storeId: 'havas', url: 'https://a.uz/9', date: '2026-05-01T00:00:00.000Z', title: { ru: 'Old' } }];
  for (const f of [answer('no', 403), answer('<html>Checking your browser</html>'), async () => { throw new Error('offline'); }]) {
    const r = await updateNews([src], old, opt(f));
    assert.equal(r.ok, false);
    assert.deepEqual(r.items, old);
  }
});

test('temporary errors are repeated, 403 is not', async () => {
  let n = 0;
  const flaky = async () => (++n < 3 ? new Response('', { status: 503 }) : new Response(rss(item('1', 'https://a.uz/1'))));
  assert.equal((await updateNews([src], [], opt(flaky))).items.length, 1);
  n = 0;
  await updateNews([src], [], opt(async () => { n++; return new Response('', { status: 403 }); }));
  assert.equal(n, 1);
});

test('canonicalUrl', () => {
  assert.equal(canonicalUrl('https://A.uz/x/?a=1&fbclid=2#top'), 'https://a.uz/x?a=1');
  assert.equal(canonicalUrl('ftp://a.uz'), undefined);
});
