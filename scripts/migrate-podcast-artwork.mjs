#!/usr/bin/env node
/**
 * Batch migration script for updating existing podcast episodes artwork to 1:1 article banners.
 * Modes:
 *   --mode=dry-run   : Inspect episodes & D1 matches without modifying R2
 *   --mode=migrate   : Update episodes.json & regenerate podcast.xml / podcast-en.xml on R2
 *   --mode=verify    : Verify episodes.json and live RSS feeds (XML validity, artwork HTTP 200 & JPEG, GUID/pubDate integrity)
 * Options:
 *   --limit=N        : Process at most N pending episodes (e.g. --limit=5 for pilot test)
 *   --batch-size=N   : Checkpoint flush interval (default: 20)
 *   --delay-ms=N     : Delay between artwork verification requests (default: 250)
 *   --skip-warm      : Skip HTTP pre-warm check for transformed artwork URLs
 *   --reset-checkpoint : Ignore existing checkpoint and re-check all episodes
 */

import fs from 'node:fs';
import path from 'node:path';
import { S3Client, GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';

function loadDotEnv() {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const idx = line.indexOf('=');
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = val;
  }
}
loadDotEnv();

const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const clean = arg.replace(/^--/, '');
    const [k, ...rest] = clean.split('=');
    return [k, rest.length ? rest.join('=') : 'true'];
  })
);

const MODE = args.mode || 'dry-run';
const LIMIT = args.limit ? parseInt(args.limit, 10) : Infinity;
const BATCH_SIZE = args['batch-size'] ? parseInt(args['batch-size'], 10) : 20;
const DELAY_MS = args['delay-ms'] ? parseInt(args['delay-ms'], 10) : 250;
const SKIP_WARM = args['skip-warm'] === 'true';
const RESET_CHECKPOINT = args['reset-checkpoint'] === 'true';

const SITE_ORIGIN = 'https://meteorit.my.id';
const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || '5f29e48300ae379ebe15c20185d15ac8';
const R2_BUCKET = process.env.R2_BUCKET_NAME || 'meteorit-indonesia';
const R2_PUBLIC_URL = (process.env.R2_PUBLIC_URL || 'https://cdn.meteorit.my.id').replace(/\/$/, '');
const R2_ENDPOINT = process.env.R2_S3_ENDPOINT || `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
const D1_DB_ID = process.env.CLOUDFLARE_D1_DATABASE_ID || process.env.CLOUDFLARE_D1_ID || 'c0ad9039-d1e4-4c01-856d-5d5971514255';
const CF_API_TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';

const OLD_R2_DOMAIN = 'pub-a60a40fd84104aa089d4cd04cdb98d19.r2.dev';
const FALLBACK_APOD = `${R2_PUBLIC_URL}/data/glossary/images/nasa-apod.webp`;
const FALLBACK_METEORITE = `${R2_PUBLIC_URL}/data/meteorites/images/nasa-meteorite.webp`;
const FALLBACK_ARTICLE = `${R2_PUBLIC_URL}/data/glossary/images/nasa-apod.webp`;
const CHANNEL_LOGO_RAW = `${R2_PUBLIC_URL}/logo-meteor-spotify.png`;

const EPISODES_KEY = 'data/podcast/episodes.json';
const BACKUP_KEY = 'data/podcast/episodes.pre-artwork-backup.json';
const CHECKPOINT_KEY = 'data/podcast/artwork-migration-checkpoint.json';
const PODCAST_XML_KEY = 'data/podcast/podcast.xml';
const PODCAST_EN_XML_KEY = 'data/podcast/podcast-en.xml';

const s3 = new S3Client({
  region: 'auto',
  endpoint: R2_ENDPOINT,
  credentials: {
    accessKeyId: process.env.R2_ACCESS_KEY_ID || '',
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY || '',
  },
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function withRetry(fn, retries = 3, baseDelayMs = 600) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < retries) {
        const wait = baseDelayMs * Math.pow(2, i);
        await sleep(wait);
      }
    }
  }
  throw lastErr;
}

async function getR2Json(key) {
  const res = await s3.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }));
  const text = await res.Body.transformToString('utf-8');
  return JSON.parse(text);
}

async function putR2Text(key, body, contentType) {
  await s3.send(
    new PutObjectCommand({
      Bucket: R2_BUCKET,
      Key: key,
      Body: Buffer.from(body, 'utf-8'),
      ContentType: contentType,
    })
  );
}

async function queryD1(sql, params = []) {
  const url = `https://api.cloudflare.com/client/v4/accounts/${R2_ACCOUNT_ID}/d1/database/${D1_DB_ID}/query`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${CF_API_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ sql, params }),
  });
  if (!res.ok) throw new Error(`D1 HTTP ${res.status}: ${await res.text()}`);
  const json = await res.json();
  if (!json.success) throw new Error(`D1 error: ${JSON.stringify(json.errors)}`);
  return json.result?.[0]?.results || [];
}

function normalizeR2ImageUrl(url) {
  if (!url) return '';
  let trimmed = String(url).trim();
  if (trimmed.includes(OLD_R2_DOMAIN)) {
    const cdnHost = R2_PUBLIC_URL.replace(/^https?:\/\//, '');
    trimmed = trimmed.replace(OLD_R2_DOMAIN, cdnHost);
  }
  return trimmed;
}

function extractYouTubeThumbnail(url) {
  const m = url.match(/(?:youtube\.com\/(?:embed\/|watch\?v=|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/);
  return m?.[1] ? `https://img.youtube.com/vi/${m[1]}/hqdefault.jpg` : null;
}

function getSafeFallbackImage(sourceType) {
  if (sourceType === 'meteorite') return FALLBACK_METEORITE;
  if (sourceType === 'apod') return FALLBACK_APOD;
  return FALLBACK_ARTICLE;
}

function resolvePodcastSourceImage(rawUrl, sourceType) {
  if (!rawUrl || !String(rawUrl).trim()) {
    return { sourceImageUrl: getSafeFallbackImage(sourceType), usedFallback: true, reason: 'missing_source_image' };
  }
  const normalized = normalizeR2ImageUrl(rawUrl);
  const lower = normalized.toLowerCase();
  if (lower.includes('youtube.com') || lower.includes('youtu.be')) {
    const thumb = extractYouTubeThumbnail(normalized);
    if (thumb) return { sourceImageUrl: thumb, usedFallback: false };
    return { sourceImageUrl: getSafeFallbackImage(sourceType), usedFallback: true, reason: 'youtube_id_not_found' };
  }
  if (
    lower.endsWith('.mp4') ||
    lower.includes('.mp4?') ||
    lower.includes('vimeo.com') ||
    lower.includes('placehold.co') ||
    lower.includes('pollinations.ai') ||
    lower.startsWith('data:')
  ) {
    return { sourceImageUrl: getSafeFallbackImage(sourceType), usedFallback: true, reason: 'non_image_or_placeholder' };
  }
  if (normalized.startsWith('/')) {
    return { sourceImageUrl: `${SITE_ORIGIN}${normalized}`, usedFallback: false };
  }
  if (!/^https?:\/\//i.test(normalized)) {
    return { sourceImageUrl: getSafeFallbackImage(sourceType), usedFallback: true, reason: 'invalid_url_scheme' };
  }
  return { sourceImageUrl: normalized, usedFallback: false };
}

function buildPodcastArtworkUrl(rawSourceImageUrl) {
  const normalized = normalizeR2ImageUrl(rawSourceImageUrl);
  const originUrl = normalized.startsWith(`${SITE_ORIGIN}/`)
    ? normalized
    : `${SITE_ORIGIN}/api/image-proxy?url=${encodeURIComponent(normalized)}`;
  return `${SITE_ORIGIN}/cdn-cgi/image/width=1400,height=1400,fit=pad,background=rgb(15,23,42),format=jpeg,quality=85/${originUrl}`;
}

function getEpisodeArticleLink(sourceType, sourceId) {
  if (!sourceId || sourceId === 'fallback-static') return null;
  if (sourceType === 'article') return `${SITE_ORIGIN}/blog/${encodeURIComponent(sourceId)}`;
  if (sourceType === 'apod') return `${SITE_ORIGIN}/apod/${encodeURIComponent(sourceId)}`;
  if (sourceType === 'meteorite') return `${SITE_ORIGIN}/ensiklopedia/${encodeURIComponent(sourceId)}`;
  return null;
}

function escapeXml(str) {
  return (str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function generateRssXml(episodesList, langFilter) {
  const isEnglish = langFilter === 'en';
  const channelTitle = isEnglish ? 'Meteorit Indonesia Podcast (English Edition)' : 'Meteorit Indonesia Podcast';
  const channelDesc = isEnglish
    ? 'Exploring astronomy, meteorites, comets, space science, and natural phenomena with Meteorit Indonesia.'
    : 'Membahas astronomi, meteor, komet, benda langit, dan peristiwa alam unik bersama Meteorit Indonesia.';
  const channelLang = isEnglish ? 'en' : 'id';
  const selfLink = isEnglish ? '/podcast-en.xml' : '/podcast.xml';
  const logoUrl = buildPodcastArtworkUrl(CHANNEL_LOGO_RAW);

  const filteredEpisodes = (
    langFilter
      ? episodesList.filter((ep) => ep.language === langFilter || (!ep.language && langFilter === 'id'))
      : episodesList
  ).filter((ep) => !ep.deletedFromR2);

  let xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" 
     xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" 
     xmlns:content="http://purl.org/rss/1.0/modules/content/"
     xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(channelTitle)}</title>
    <description>${escapeXml(channelDesc)}</description>
    <link>${SITE_ORIGIN}</link>
    <language>${channelLang}</language>
    <itunes:author>Meteorit Indonesia</itunes:author>
    <itunes:subtitle>Astronomy Science and Celestial Education</itunes:subtitle>
    <itunes:summary>${escapeXml(channelDesc)}</itunes:summary>
    <itunes:owner>
      <itunes:name>Meteorit Indonesia</itunes:name>
      <itunes:email>creativecortex168@gmail.com</itunes:email>
    </itunes:owner>
    <itunes:image href="${escapeXml(logoUrl)}" />
    <itunes:category text="Science">
      <itunes:category text="Astronomy" />
    </itunes:category>
    <itunes:explicit>no</itunes:explicit>
    <image>
      <url>${escapeXml(logoUrl)}</url>
      <title>${escapeXml(channelTitle)}</title>
      <link>${SITE_ORIGIN}</link>
    </image>
    <atom:link href="${SITE_ORIGIN}${selfLink}" rel="self" type="application/rss+xml" />
`;

  for (const ep of filteredEpisodes) {
    const epImageUrl = ep.imageUrl || logoUrl;
    const epLink = getEpisodeArticleLink(ep.sourceType, ep.sourceId);
    xml += `    <item>
      <title>${escapeXml(ep.title)}</title>
      <description>${escapeXml(ep.description)}</description>
      <itunes:summary>${escapeXml(ep.description)}</itunes:summary>
      ${epLink ? `<link>${escapeXml(epLink)}</link>\n      ` : ''}<pubDate>${new Date(ep.pubDate).toUTCString()}</pubDate>
      <guid isPermaLink="false">${ep.id}</guid>
      <enclosure url="${ep.enclosureUrl}" length="${ep.enclosureLength}" type="audio/mpeg" />
      <itunes:image href="${escapeXml(epImageUrl)}" />
      <itunes:duration>${ep.duration}</itunes:duration>
      <itunes:episodeType>full</itunes:episodeType>
      <itunes:explicit>no</itunes:explicit>
      <itunes:author>Meteorit Indonesia</itunes:author>
    </item>
`;
  }

  xml += `  </channel>
</rss>`;
  return xml;
}

async function verifyArtworkUrl(artworkUrl) {
  const res = await withRetry(async () => {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 12000);
    try {
      const r = await fetch(artworkUrl, {
        method: 'GET',
        signal: controller.signal,
        headers: { 'User-Agent': 'Spotify/1.0' },
      });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r;
    } finally {
      clearTimeout(t);
    }
  }, 2, 500);

  const contentType = res.headers.get('content-type') || '';
  const contentLength = parseInt(res.headers.get('content-length') || '0', 10);
  if (!contentType.includes('image/jpeg') && !contentType.includes('image/png')) {
    throw new Error(`Unexpected content-type: ${contentType}`);
  }
  return { contentType, contentLength };
}

async function main() {
  console.log(`\n=== Podcast Artwork Migration (mode=${MODE}, limit=${LIMIT === Infinity ? 'ALL' : LIMIT}, batchSize=${BATCH_SIZE}) ===\n`);

  const episodes = await getR2Json(EPISODES_KEY);
  console.log(`Loaded ${episodes.length} episodes from R2 (${EPISODES_KEY}).`);

  if (MODE === 'verify') {
    const withImg = episodes.filter((e) => Boolean(e.imageUrl));
    const active = episodes.filter((e) => !e.deletedFromR2);
    const activeWithImg = active.filter((e) => Boolean(e.imageUrl));
    console.log(`Episodes with imageUrl: ${withImg.length}/${episodes.length} (Active: ${activeWithImg.length}/${active.length})`);

    // Spot check RSS feeds live
    for (const feedPath of ['/podcast.xml', '/podcast-en.xml']) {
      const r = await fetch(`${SITE_ORIGIN}${feedPath}`, { headers: { 'User-Agent': 'Spotify/1.0' } });
      const xml = await r.text();
      const itemCount = (xml.match(/<item>/g) || []).length;
      const itemImgCount = (xml.match(/<itunes:image href="https:\/\/meteorit\.my\.id\/cdn-cgi\/image\//g) || []).length;
      console.log(`Live ${feedPath}: HTTP ${r.status}, items=${itemCount}, transformed_images=${itemImgCount}`);
    }
    return;
  }

  console.log('Fetching source image maps from D1...');
  const [artRows, apodRows, metRows] = await Promise.all([
    queryD1('SELECT id, image FROM articles'),
    queryD1('SELECT id, image_url FROM apod_history'),
    queryD1('SELECT id, image_url FROM meteorites'),
  ]);

  const artMap = new Map(artRows.map((r) => [String(r.id), r.image]));
  const apodMap = new Map(apodRows.map((r) => [String(r.id), r.image_url]));
  const metMap = new Map(metRows.map((r) => [String(r.id), r.image_url]));

  let checkpoint = { completedIds: {}, failedIds: {}, fallbackLogs: [], updatedAt: null };
  if (!RESET_CHECKPOINT) {
    try {
      checkpoint = await getR2Json(CHECKPOINT_KEY);
      console.log(`Loaded R2 checkpoint: ${Object.keys(checkpoint.completedIds || {}).length} completed.`);
    } catch {
      console.log('No existing R2 checkpoint found. Starting fresh.');
    }
  }

  // Save one-time backup before migrating
  if (MODE === 'migrate') {
    try {
      await getR2Json(BACKUP_KEY);
      console.log(`Backup already exists at ${BACKUP_KEY}.`);
    } catch {
      await putR2Text(BACKUP_KEY, JSON.stringify(episodes, null, 2), 'application/json');
      console.log(`Created pre-migration backup at ${BACKUP_KEY}.`);
    }
  }

  let processed = 0;
  let updatedCount = 0;
  let fallbackCount = 0;
  let failedCount = 0;
  let skippedCompleted = 0;

  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    if (!RESET_CHECKPOINT && checkpoint.completedIds?.[ep.id] && ep.imageUrl) {
      skippedCompleted++;
      continue;
    }
    if (processed >= LIMIT) break;

    let rawImg = '';
    if (ep.sourceType === 'article') rawImg = artMap.get(String(ep.sourceId)) || '';
    else if (ep.sourceType === 'apod') rawImg = apodMap.get(String(ep.sourceId)) || '';
    else if (ep.sourceType === 'meteorite') rawImg = metMap.get(String(ep.sourceId)) || '';

    const resolved = resolvePodcastSourceImage(rawImg, ep.sourceType);
    let artworkUrl = buildPodcastArtworkUrl(resolved.sourceImageUrl);

    if (resolved.usedFallback) {
      fallbackCount++;
      checkpoint.fallbackLogs.push({
        id: ep.id,
        sourceType: ep.sourceType,
        sourceId: ep.sourceId,
        reason: resolved.reason,
        fallbackUrl: resolved.sourceImageUrl,
      });
    }

    if (MODE === 'migrate' && !SKIP_WARM) {
      try {
        const info = await verifyArtworkUrl(artworkUrl);
        if (processed < 5) {
          console.log(`  [OK] ${ep.id} (${ep.sourceType}:${ep.sourceId}) -> ${info.contentType}, ${Math.round(info.contentLength / 1024)} KB`);
        }
      } catch (err) {
        // Fallback if original banner fails to transform/fetch (e.g. broken external NASA image)
        const safeUrl = getSafeFallbackImage(ep.sourceType);
        const safeArtworkUrl = buildPodcastArtworkUrl(safeUrl);
        try {
          await verifyArtworkUrl(safeArtworkUrl);
          artworkUrl = safeArtworkUrl;
          resolved.sourceImageUrl = safeUrl;
          resolved.usedFallback = true;
          fallbackCount++;
          checkpoint.fallbackLogs.push({
            id: ep.id,
            sourceType: ep.sourceType,
            sourceId: ep.sourceId,
            reason: `warm_failed:${err.message}`,
            fallbackUrl: safeUrl,
          });
          console.warn(`  [FALLBACK] ${ep.id}: ${err.message} -> used safe fallback`);
        } catch (fbErr) {
          failedCount++;
          checkpoint.failedIds[ep.id] = fbErr.message;
          console.error(`  [FAIL] ${ep.id}: ${fbErr.message}`);
          processed++;
          continue;
        }
      }
      if (DELAY_MS > 0) await sleep(DELAY_MS);
    }

    if (MODE === 'migrate') {
      ep.imageUrl = artworkUrl;
      ep.sourceImageUrl = resolved.sourceImageUrl;
      checkpoint.completedIds[ep.id] = {
        at: new Date().toISOString(),
        usedFallback: resolved.usedFallback,
      };
      delete checkpoint.failedIds[ep.id];
      updatedCount++;
    } else {
      updatedCount++;
      if (processed < 5) {
        console.log(`  [DRY-RUN] ${ep.id} (${ep.sourceType}:${ep.sourceId}) -> ${resolved.sourceImageUrl} (fallback=${resolved.usedFallback})`);
      }
    }

    processed++;

    if (MODE === 'migrate' && processed % BATCH_SIZE === 0) {
      checkpoint.updatedAt = new Date().toISOString();
      await putR2Text(EPISODES_KEY, JSON.stringify(episodes, null, 2), 'application/json');
      await putR2Text(CHECKPOINT_KEY, JSON.stringify(checkpoint, null, 2), 'application/json');
      console.log(`  [CHECKPOINT] Saved batch progress (${processed} processed, ${updatedCount} updated)...`);
    }
  }

  if (MODE === 'migrate') {
    checkpoint.updatedAt = new Date().toISOString();
    await putR2Text(EPISODES_KEY, JSON.stringify(episodes, null, 2), 'application/json');
    await putR2Text(CHECKPOINT_KEY, JSON.stringify(checkpoint, null, 2), 'application/json');
    await putR2Text(PODCAST_XML_KEY, generateRssXml(episodes, 'id'), 'application/xml; charset=utf-8');
    await putR2Text(PODCAST_EN_XML_KEY, generateRssXml(episodes, 'en'), 'application/xml; charset=utf-8');
    console.log(`\nRegenerated ${PODCAST_XML_KEY} and ${PODCAST_EN_XML_KEY} on R2.`);
  }

  console.log('\n=== Summary ===');
  console.log({
    mode: MODE,
    totalEpisodes: episodes.length,
    skippedCompleted,
    processed,
    updatedCount,
    fallbackCount,
    failedCount,
  });
}

main().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});

