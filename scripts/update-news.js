/** Updates data/news.json from config/news-sources.json. Runs in GitHub Actions (schedule or button) and in local/publish-prices.js. */
const fs = require('fs');
const path = require('path');
const { updateNews } = require('./lib/news');

const root = path.dirname(__dirname);
const OUT = path.join(root, 'data', 'news.json');

(async () => {
  const sources = JSON.parse(fs.readFileSync(path.join(root, 'config', 'news-sources.json'), 'utf8'));
  let previous = [];
  try { previous = JSON.parse(fs.readFileSync(OUT, 'utf8')).items ?? []; } catch { /* first run */ }
  const { ok, items, report } = await updateNews(sources, previous);
  for (const r of report) {
    console.log(r.ok ? `${r.id}: ${r.count} items` : `${r.id}: FAILED (${r.error}), kept ${r.count} previous items`);
    if (!r.ok && process.env.GITHUB_ACTIONS) console.log(`::warning::News source ${r.id} failed: ${r.error}`);
  }
  if (!ok) throw new Error('all news sources failed, news.json was not changed');
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ updatedAt: new Date().toISOString(), items }, null, 1) + '\n');
  console.log(`news.json: ${items.length} items`);
})().catch((e) => { console.error('NEWS UPDATE FAILED:', e.message); process.exit(1); });
