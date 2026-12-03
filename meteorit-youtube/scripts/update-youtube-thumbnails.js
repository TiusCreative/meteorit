// scripts/update-youtube-thumbnails.js
// Update thumbnail seluruh video YouTube yang tercatat di D1 `youtube_uploads`
// menggunakan gambar banner artikel masing-masing (bukan logo statis).
import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { downloadImageFromUrl } from '../src/lib/r2Client.js';
import { createThumbnail } from '../src/lib/ffmpegRenderer.js';
import { setThumbnail } from '../src/lib/youtubeClient.js';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

// Load token.json if YOUTUBE_TOKEN_JSON is not set in env
if (!process.env.YOUTUBE_TOKEN_JSON) {
  const tokenFile = path.resolve(process.cwd(), 'token.json');
  if (fs.existsSync(tokenFile)) {
    process.env.YOUTUBE_TOKEN_JSON = fs.readFileSync(tokenFile, 'utf8');
  }
}

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, '').split('=');
    return [k, v.length ? v.join('=') : 'true'];
  })
);
const DRY_RUN = args['dry-run'] === 'true';
const LIMIT = args.limit ? parseInt(args.limit, 10) : Infinity;

const CF_ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID || process.env.R2_ACCOUNT_ID || '5f29e48300ae379ebe15c20185d15ac8';
const CF_D1_ID = process.env.CLOUDFLARE_D1_ID || process.env.CLOUDFLARE_D1_DATABASE_ID || 'c0ad9039-d1e4-4c01-856d-5d5971514255';
const CF_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';

async function queryD1(sql, params = []) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT_ID}/d1/database/${CF_D1_ID}/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${CF_API_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sql, params }),
  });
  if (!res.ok) throw new Error(`D1 HTTP ${res.status}: ${await res.text()}`);
  const json = await res.json();
  return json.result?.[0]?.results || [];
}

const BLOCKED_LOGO_RE = /(logo\.png|logo\.jpg|logo-meteor|logo-cuaca|placehold\.co)/i;

async function main() {
  console.log(`\n=== Update YouTube Thumbnails (dryRun=${DRY_RUN}, limit=${LIMIT === Infinity ? 'ALL' : LIMIT}) ===\n`);
  const [uploads, articles, apods, meteorites] = await Promise.all([
    queryD1('SELECT id, youtube_id, title, article_id, uploaded_at FROM youtube_uploads ORDER BY uploaded_at DESC'),
    queryD1('SELECT id, image FROM articles'),
    queryD1('SELECT id, image_url FROM apod_history'),
    queryD1('SELECT id, image_url FROM meteorites'),
  ]);

  const artMap = new Map(articles.map((r) => [String(r.id), r.image]));
  const apodMap = new Map(apods.map((r) => [String(r.id), r.image_url]));
  const metMap = new Map(meteorites.map((r) => [String(r.id), r.image_url]));

  const tmpDir = path.join(os.tmpdir(), 'yt-thumb-update');
  if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

  let okCount = 0;
  let failCount = 0;
  let processed = 0;

  for (const row of uploads) {
    if (processed >= LIMIT) break;
    processed++;

    const vid = row.youtube_id;
    const aid = String(row.article_id || '');
    let imgUrl = artMap.get(aid) || apodMap.get(aid.replace(/^apod-/, '')) || metMap.get(aid) || '';
    if (!imgUrl || BLOCKED_LOGO_RE.test(imgUrl) || /\.(mp4|mov)/i.test(imgUrl) || imgUrl.includes('vimeo.com')) {
      imgUrl = 'https://cdn.meteorit.my.id/data/glossary/images/nasa-apod.webp';
    }

    if (DRY_RUN) {
      console.log(`  [DRY-RUN] ${vid} (${aid}) <- ${imgUrl}`);
      okCount++;
      continue;
    }

    const thumbPath = path.join(tmpDir, `thumb-${vid}.jpg`);
    try {
      const normalizedImg = imgUrl.includes('pub-a60a40fd84104aa089d4cd04cdb98d19.r2.dev')
        ? imgUrl.replace('pub-a60a40fd84104aa089d4cd04cdb98d19.r2.dev', 'cdn.meteorit.my.id')
        : imgUrl;
      const cfThumbUrl = `https://meteorit.my.id/cdn-cgi/image/width=1280,height=720,fit=cover,format=jpeg,quality=88/https://meteorit.my.id/api/image-proxy?url=${encodeURIComponent(normalizedImg)}`;
      await downloadImageFromUrl(cfThumbUrl, thumbPath);
      const setOk = await setThumbnail(vid, thumbPath);
      if (!setOk) throw new Error('YouTube thumbnails.set gagal');
      okCount++;
      console.log(`  [OK ${okCount}] ${vid}: ${row.title}`);
    } catch (err) {
      failCount++;
      console.warn(`  [FAIL] ${vid} (${aid}): ${err.message}`);
    } finally {
      try { if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath); } catch {}
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  console.log('\n=== Summary ===', { total: uploads.length, processed, okCount, failCount });
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});
