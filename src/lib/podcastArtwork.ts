import R2_CONFIG from './cloudflareR2Config';

export type PodcastSourceType = 'article' | 'apod' | 'meteorite';

export const PODCAST_CHANNEL_LOGO_RAW = `${R2_CONFIG.publicUrl}/logo-meteor-spotify.png`;
export const PODCAST_FALLBACK_APOD = `${R2_CONFIG.publicUrl}/data/glossary/images/nasa-apod.webp`;
export const PODCAST_FALLBACK_METEORITE = `${R2_CONFIG.publicUrl}/data/meteorites/images/nasa-meteorite.webp`;
export const PODCAST_FALLBACK_ARTICLE = `${R2_CONFIG.publicUrl}/data/glossary/images/nasa-apod.webp`;

const OLD_R2_DOMAIN = 'pub-a60a40fd84104aa089d4cd04cdb98d19.r2.dev';
const SITE_ORIGIN = 'https://meteorit.my.id';

/**
 * Normalizes legacy R2 public dev URLs to the custom CDN domain.
 */
export function normalizeR2ImageUrl(url: string): string {
  if (!url) return '';
  let trimmed = url.trim();
  if (trimmed.includes(OLD_R2_DOMAIN)) {
    const cdnHost = R2_CONFIG.publicUrl.replace(/^https?:\/\//, '');
    trimmed = trimmed.replace(OLD_R2_DOMAIN, cdnHost);
  }
  return trimmed;
}

/**
 * Extracts YouTube thumbnail URL when an APOD/article source URL is a YouTube video.
 */
export function extractYouTubeThumbnail(url: string): string | null {
  const match = url.match(
    /(?:youtube\.com\/(?:embed\/|watch\?v=|shorts\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/
  );
  if (match && match[1]) {
    return `https://img.youtube.com/vi/${match[1]}/hqdefault.jpg`;
  }
  return null;
}

export function getSafeFallbackImage(sourceType?: PodcastSourceType): string {
  if (sourceType === 'meteorite') return PODCAST_FALLBACK_METEORITE;
  if (sourceType === 'apod') return PODCAST_FALLBACK_APOD;
  return PODCAST_FALLBACK_ARTICLE;
}

export interface ResolvedSourceImage {
  sourceImageUrl: string;
  usedFallback: boolean;
  fallbackReason?: string;
}

/**
 * Resolves a raw database image/media URL into a valid raster image URL suitable for podcast artwork.
 * Handles YouTube video links, non-image media (.mp4/Vimeo), placeholders, and legacy R2 domains.
 */
export function resolvePodcastSourceImage(
  rawUrl: string | null | undefined,
  sourceType?: PodcastSourceType
): ResolvedSourceImage {
  if (!rawUrl || !rawUrl.trim()) {
    return {
      sourceImageUrl: getSafeFallbackImage(sourceType),
      usedFallback: true,
      fallbackReason: 'missing_source_image',
    };
  }

  const normalized = normalizeR2ImageUrl(rawUrl);
  const lower = normalized.toLowerCase();

  // Check for YouTube video URLs -> extract thumbnail
  if (lower.includes('youtube.com') || lower.includes('youtu.be')) {
    const ytThumb = extractYouTubeThumbnail(normalized);
    if (ytThumb) {
      return { sourceImageUrl: ytThumb, usedFallback: false };
    }
    return {
      sourceImageUrl: getSafeFallbackImage(sourceType),
      usedFallback: true,
      fallbackReason: 'youtube_id_not_found',
    };
  }

  // Non-image video/placeholder URLs cannot be transformed into artwork
  if (
    lower.endsWith('.mp4') ||
    lower.includes('.mp4?') ||
    lower.includes('vimeo.com') ||
    lower.includes('placehold.co') ||
    lower.includes('pollinations.ai') ||
    lower.startsWith('data:')
  ) {
    return {
      sourceImageUrl: getSafeFallbackImage(sourceType),
      usedFallback: true,
      fallbackReason: 'non_image_or_placeholder_source',
    };
  }

  // Relative paths -> anchor to site origin
  if (normalized.startsWith('/')) {
    return { sourceImageUrl: `${SITE_ORIGIN}${normalized}`, usedFallback: false };
  }

  if (!/^https?:\/\//i.test(normalized)) {
    return {
      sourceImageUrl: getSafeFallbackImage(sourceType),
      usedFallback: true,
      fallbackReason: 'invalid_url_scheme',
    };
  }

  return { sourceImageUrl: normalized, usedFallback: false };
}

/**
 * Builds a 1400x1400 1:1 JPEG artwork URL using Cloudflare Image Transformations.
 * Uses `fit=pad` with dark space background (#0f172a) so the main subject is never cropped or stretched.
 * Routes non-zone origins through `/api/image-proxy` (7-day CDN cache) so Transformations work reliably.
 */
export function buildPodcastArtworkUrl(rawSourceImageUrl: string): string {
  const normalized = normalizeR2ImageUrl(rawSourceImageUrl);
  const originUrl = normalized.startsWith(`${SITE_ORIGIN}/`)
    ? normalized
    : `${SITE_ORIGIN}/api/image-proxy?url=${encodeURIComponent(normalized)}`;

  return `${SITE_ORIGIN}/cdn-cgi/image/width=1400,height=1400,fit=pad,background=rgb(15,23,42),format=jpeg,quality=85/${originUrl}`;
}

export function getPodcastChannelArtworkUrl(): string {
  return buildPodcastArtworkUrl(PODCAST_CHANNEL_LOGO_RAW);
}

export function getEpisodeArticleLink(
  sourceType?: PodcastSourceType,
  sourceId?: string
): string | null {
  if (!sourceId || sourceId === 'fallback-static') return null;
  if (sourceType === 'article') return `${SITE_ORIGIN}/blog/${encodeURIComponent(sourceId)}`;
  if (sourceType === 'apod') return `${SITE_ORIGIN}/apod/${encodeURIComponent(sourceId)}`;
  if (sourceType === 'meteorite') return `${SITE_ORIGIN}/ensiklopedia/${encodeURIComponent(sourceId)}`;
  return null;
}

