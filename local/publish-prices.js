/**
 * Runs on YOUR computer (Windows Task Scheduler): updates data/prices.json and data/news.json from the shops' public
 * pages and uploads them to the GitHub repository. Korzinka blocks GitHub's servers (HTTP 403), so prices cannot be updated in GitHub Actions (news can: .github/workflows/update-news.yml).
 *
 * Needs the environment variable SAVATCHA_GH_TOKEN: a GitHub fine-grained token for the Savatcha-PRICES repo only,
 * permission "Contents: Read and write". Never put the token in a file or share it.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO = 'ibrohimbahtiyorov4/Savatcha-PRICES';
const FILES = ['data/prices.json', 'data/news.json'];
const root = path.join(__dirname, '..');
const token = process.env.SAVATCHA_GH_TOKEN;

async function upload(file) {
  const content = fs.readFileSync(path.join(root, file));
  const api = `https://api.github.com/repos/${REPO}/contents/${file}`;
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'savatcha-price-publisher', 'X-GitHub-Api-Version': '2022-11-28' };
  const cur = await fetch(api, { headers });
  if (!cur.ok && cur.status !== 404) throw new Error(`GitHub answered ${cur.status} when reading ${file}`);
  const sha = cur.ok ? (await cur.json()).sha : undefined;
  const put = await fetch(api, {
    method: 'PUT', headers,
    body: JSON.stringify({ message: `Update ${file} ${new Date().toISOString().slice(0, 10)}`, content: content.toString('base64'), ...(sha ? { sha } : {}) }),
  });
  if (!put.ok) throw new Error(`GitHub answered ${put.status} when uploading ${file}: ${(await put.text()).slice(0, 200)}`);
  console.log('Uploaded', file);
}

(async () => {
  console.log(new Date().toISOString(), 'updating…');
  // One failing part must not stop the other.
  const ok = ['update-prices.js', 'update-news.js'].map((s) => {
    try { execFileSync(process.execPath, [path.join(root, 'scripts', s)], { stdio: 'inherit', cwd: root }); return true; } catch { console.error(s, 'failed'); return false; }
  });
  if (!ok.some(Boolean)) throw new Error('both updates failed');
  if (!token) { console.log('SAVATCHA_GH_TOKEN is not set: files were updated locally only.'); return; }
  for (const [i, f] of FILES.entries()) if (ok[i] && fs.existsSync(path.join(root, f))) await upload(f);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
