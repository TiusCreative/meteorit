// scripts/sync-podcast-playlist-thumbnails.js
// Sync thumbnail semua video di YouTube Podcast playlist (PLdy8efOO8Zu8)
// agar menggunakan gambar banner artikel masing-masing (dari data/podcast/episodes.json).
// Mendukung checkpoint di R2 agar aman terhadap batas kuota harian YouTube API (10.000 unit/hari).
import 'dotenv/config';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { google } from 'googleapis';
import { fetchJsonFromR2, uploadToR2, downloadImageFromUrl } from '../src/lib/r2Client.js';
import { setThumbnail } from '../src/lib/youtubeClient.js';

process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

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

const DEFAULT_PLAYLISTS = ['PLdy8efOO8Zu8', 'PLIxFsHQZ1MDM'];
const PLAYLIST_IDS = args.playlist ? [args.playlist] : DEFAULT_PLAYLISTS;
const LIMIT = args.limit ? parseInt(args.limit, 10) : 140;
const DRY_RUN = args['dry-run'] === 'true';
const CHECKPOINT_KEY = 'data/podcast/yt-playlist-thumb-checkpoint.json';
const BLOCKED_LOGO_RE = /(logo\.png|logo\.jpg|logo-meteor|logo-cuaca|placehold\.co)/i;

function normalizeTitle(t) {
  return String(t || '')
    .replace(/^\[EN\]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

async function listAllPlaylistVideos(playlistId) {
  const auth = new google.auth.OAuth2(process.env.YOUTUBE_CLIENT_ID, process.env.YOUTUBE_CLIENT_SECRET);
  auth.setCredentials(JSON.parse(process.env.YOUTUBE_TOKEN_JSON));
  const yt = google.youtube({ version: 'v3', auth });

  const videos = [];
  let pageToken = undefined;
  do {
    const res = await yt.playlistItems.list({
      part: ['snippet'],
      playlistId,
      maxResults: 50,
      pageToken,
    });
    for (const item of res.data.items || []) {
      const vid = item.snippet?.resourceId?.videoId;
      const title = item.snippet?.title;
      if (vid && title) videos.push({ videoId: vid, title });
    }
    pageToken = res.data.nextPageToken;
  } while (pageToken);

  return videos;
}

async function main() {
  console.log(`\n=== Sync YouTube Podcast Playlists (${PLAYLIST_IDS.join(', ')}) Thumbnails (limit=${LIMIT}, dryRun=${DRY_RUN}) ===\n`);
  const [episodes, checkpointRaw, ...lists] = await Promise.all([
    fetchJsonFromR2('data/podcast/episodes.json'),
    fetchJsonFromR2(CHECKPOINT_KEY),
    ...PLAYLIST_IDS.map((pid) => listAllPlaylistVideos(pid)),
  ]);
  const playlistVideos = lists.flat();

  const checkpoint = checkpointRaw || { completedVideoIds: {}, updatedAt: null };
  const epByTitle = new Map();
  for (const ep of episodes || []) {
    const norm = normalizeTitle(ep.title);
    if (norm && !epByTitle.has(norm)) epByTitle.set(norm, ep);
  }

  console.log(`Playlist videos: ${playlistVideos.length}, Episodes: ${(episodes || []).length}, Already done: ${Object.keys(checkpoint.completedVideoIds).length}`);

  const tmpDir = path.join(os.tmpdir(), 'yt-podcast-thumbs');
  if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

  let processed = 0;
  let okCount = 0;
  let failCount = 0;
  let quotaHit = false;

  for (const pv of playlistVideos) {
    if (checkpoint.completedVideoIds[pv.videoId]) continue;
    if (processed >= LIMIT) break;
    processed++;

    const ep = epByTitle.get(normalizeTitle(pv.title));
    let sourceImg = ep?.sourceImageUrl || '';
    if (!sourceImg || BLOCKED_LOGO_RE.test(sourceImg)) {
      sourceImg = 'https://cdn.meteorit.my.id/data/glossary/images/nasa-apod.webp';
    }
    if (sourceImg.includes('pub-a60a40fd84104aa089d4cd04cdb98d19.r2.dev')) {
      sourceImg = sourceImg.replace('pub-a60a40fd84104aa089d4cd04cdb98d19.r2.dev', 'cdn.meteorit.my.id');
    }

    const cfThumbUrl = `https://meteorit.my.id/cdn-cgi/image/width=1280,height=720,fit=cover,format=jpeg,quality=88/https://meteorit.my.id/api/image-proxy?url=${encodeURIComponent(sourceImg)}`;

    if (DRY_RUN) {
      console.log(`  [DRY-RUN] ${pv.videoId} | ${pv.title} <- ${sourceImg}`);
      okCount++;
      continue;
    }

    const thumbPath = path.join(tmpDir, `pod-${pv.videoId}.jpg`);
    try {
      await downloadImageFromUrl(cfThumbUrl, thumbPath);
      const setOk = await setThumbnail(pv.videoId, thumbPath);
      if (!setOk) {
        failCount++;
        // Stop early if quota exceeded
        quotaHit = true;
        break;
      }
      okCount++;
      checkpoint.completedVideoIds[pv.videoId] = { at: new Date().toISOString(), sourceImg };
      if (okCount <= 5 || okCount % 20 === 0) {
        console.log(`  [OK ${okCount}] ${pv.videoId}: ${pv.title}`);
      }
    } catch (err) {
      failCount++;
      console.warn(`  [FAIL] ${pv.videoId}: ${err.message}`);
    } finally {
      try { if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath); } catch {}
    }

    if (okCount > 0 && okCount % 25 === 0) {
      checkpoint.updatedAt = new Date().toISOString();
      await uploadToR2(CHECKPOINT_KEY, JSON.stringify(checkpoint, null, 2), 'application/json');
    }
    await new Promise((r) => setTimeout(r, 350));
  }

  if (!DRY_RUN && okCount > 0) {
    checkpoint.updatedAt = new Date().toISOString();
    await uploadToR2(CHECKPOINT_KEY, JSON.stringify(checkpoint, null, 2), 'application/json');
  }

  console.log('\n=== Summary ===', {
    playlistTotal: playlistVideos.length,
    totalCompleted: Object.keys(checkpoint.completedVideoIds).length,
    processed,
    okCount,
    failCount,
    quotaHit,
  });
}

main().catch((err) => {
  console.error('Fatal:', err);
  process.exit(1);
});

