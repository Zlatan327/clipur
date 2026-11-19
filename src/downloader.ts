/**
 * Video Downloader, HLS Parser, Transmuxer, and Verification for Clipur.
 *
 * Implements Phase 2 & Phase 3:
 * 1. Native Twitch Clip GQL Resolver:
 *    - Resolves official signed CloudFront playback stream URLs directly from Twitch GQL.
 *    - Pure TypeScript, zero external Python or binary dependencies.
 *    - Fast streaming & verification for short clips.
 * 2. Native Twitch VOD HLS Resolver & Segment Transmuxer:
 *    - Resolves VOD master M3U8 playlists via Twitch GQL + Usher API.
 *    - Parses variant playlists and selects exact TS segments covering the requested time window.
 *    - Transmuxes MPEG-TS chunks into standard MP4 using pure-JS mux.js (no heavy ffmpeg binary required).
 * 3. Buffer streaming & container verification:
 *    - Validates MP4 container magic bytes (ftyp signature).
 *    - Enforces file size limits (<= 48MB).
 * 4. Vercel Blob upload:
 *    - Uploads directly to high-speed public Blob storage.
 */

import { put } from '@vercel/blob';
import { logger } from './logger.js';
import { QualityPreset } from './schema.js';
import { transmuxTsToMp4 } from './transmuxer.js';

export interface DownloadResult {
  success: boolean;
  blobUrl?: string;
  downloadUrl?: string;
  fileSizeBytes?: number;
  durationSeconds?: number;
  error?: string;
}

/** Extracts the clip slug from a Twitch clip URL. */
export function extractClipSlug(url: string): string | null {
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname;

    // clips.twitch.tv/<slug>
    if (parsed.hostname.includes('clips.twitch.tv')) {
      const parts = pathname.split('/').filter(Boolean);
      return parts[0] || null;
    }

    // twitch.tv/<channel>/clip/<slug>
    if (pathname.includes('/clip/')) {
      const parts = pathname.split('/clip/');
      const slugPart = parts[1]?.split('/')[0]?.split('?')[0];
      return slugPart || null;
    }

    return null;
  } catch {
    return null;
  }
}

/** Extracts the numeric VOD ID from a Twitch video URL (supports /videos/<id>, /<channel>/v/<id>, /v/<id>). */
export function extractVodId(url: string): string | null {
  try {
    const parsed = new URL(url.startsWith('http') ? url : `https://${url}`);
    const pathname = parsed.pathname;
    const match = pathname.match(/(?:\/videos\/|\/video\/|\/v\/)(\d+)/);
    return match ? match[1] || null : null;
  } catch {
    return null;
  }
}

/** Verifies that a buffer contains a valid MP4 container by checking magic bytes. */
export function verifyMp4MagicBytes(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  // In MP4 files, bytes 4..8 must be 'ftyp'
  const brand = buffer.toString('utf8', 4, 8);
  return brand === 'ftyp';
}

interface TwitchQuality {
  quality: string;
  frameRate: number;
  sourceURL: string;
}

interface TwitchClipData {
  id: string;
  title: string;
  durationSeconds: number;
  playbackAccessToken: {
    signature: string;
    value: string;
  };
  videoQualities: TwitchQuality[];
}

/** Resolves the signed direct CloudFront MP4 URL from Twitch GraphQL for clips. */
export async function resolveTwitchClipStream(
  slug: string,
  qualityPreference: QualityPreset,
): Promise<{ streamUrl: string; durationSeconds: number; title: string }> {
  const query = {
    query: `query {
      clip(slug: "${slug}") {
        id
        title
        durationSeconds
        playbackAccessToken(params: { platform: "web", playerType: "site" }) {
          signature
          value
        }
        videoQualities {
          frameRate
          quality
          sourceURL
        }
      }
    }`,
  };

  const res = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: {
      'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(query),
  });

  if (!res.ok) {
    throw new Error(`Twitch GraphQL request failed: ${res.status} ${res.statusText}`);
  }

  const data = (await res.json()) as { data?: { clip?: TwitchClipData } };
  const clip = data.data?.clip;

  if (
    !clip ||
    !clip.playbackAccessToken ||
    !clip.videoQualities ||
    clip.videoQualities.length === 0
  ) {
    throw new Error('Twitch clip not found or playback access denied. Verify the clip is public.');
  }

  const token = clip.playbackAccessToken;
  const qualities = clip.videoQualities;

  // Select target quality matching user preference
  let selectedQuality: TwitchQuality;
  if (qualityPreference === 'best') {
    selectedQuality = qualities[0] || qualities[0]!;
  } else if (qualityPreference === '480p') {
    selectedQuality = qualities.find((q) => q.quality === '480') || qualities[0]!;
  } else if (qualityPreference === '360p') {
    selectedQuality = qualities.find((q) => q.quality === '360') || qualities[0]!;
  } else {
    // Default 720p
    selectedQuality =
      qualities.find((q) => q.quality === '720') ||
      qualities.find((q) => Number(q.quality) <= 720) ||
      qualities[0]!;
  }

  const streamUrl = `${selectedQuality.sourceURL}?sig=${token.signature}&token=${encodeURIComponent(token.value)}`;

  return {
    streamUrl,
    durationSeconds: clip.durationSeconds,
    title: clip.title,
  };
}

/** Parses HLS Master Playlist to select the variant playlist URL matching quality preference. */
export function parseHlsMasterPlaylist(
  masterM3u8: string,
  qualityPreference: QualityPreset,
): string {
  const lines = masterM3u8
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  interface Variant {
    resolution?: string;
    videoName?: string;
    url: string;
  }

  const variants: Variant[] = [];
  let currentInfo: { resolution?: string; videoName?: string } = {};

  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const resMatch = line.match(/RESOLUTION=(\d+x\d+)/);
      const nameMatch = line.match(/VIDEO="([^"]+)"/);
      currentInfo = {
        resolution: resMatch ? resMatch[1] : undefined,
        videoName: nameMatch ? nameMatch[1] : undefined,
      };
    } else if (!line.startsWith('#') && currentInfo) {
      variants.push({
        ...currentInfo,
        url: line,
      });
      currentInfo = {};
    }
  }

  if (variants.length === 0) {
    throw new Error('No video variants found in HLS master playlist.');
  }

  if (qualityPreference === 'best') {
    return variants[0]!.url;
  }

  const targetHeight =
    qualityPreference === '480p' ? 480 : qualityPreference === '360p' ? 360 : 720;

  const match =
    variants.find(
      (v) =>
        v.videoName?.includes(qualityPreference) ||
        (v.resolution && v.resolution.endsWith(`x${targetHeight}`)),
    ) ||
    variants.find((v) => {
      const height = v.resolution ? Number(v.resolution.split('x')[1]) : 0;
      return height > 0 && height <= targetHeight;
    }) ||
    variants[0]!;

  return match.url;
}

/** Parses HLS Variant Playlist to select segments covering the specified time window. */
export function parseHlsSegmentList(
  variantM3u8: string,
  baseUrl: string,
  startTimeSeconds: number,
  durationSeconds: number,
): Array<{ url: string; duration: number }> {
  const lines = variantM3u8
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const targetStart = Math.max(0, startTimeSeconds);
  const targetEnd = targetStart + Math.max(1, durationSeconds);

  let accumulatedTime = 0;
  let currentSegmentDuration = 0;
  const selectedSegments: Array<{ url: string; duration: number }> = [];

  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      const durMatch = line.match(/#EXTINF:([0-9.]+)/);
      currentSegmentDuration = durMatch ? parseFloat(durMatch[1]!) : 0;
    } else if (!line.startsWith('#') && currentSegmentDuration > 0) {
      const segStart = accumulatedTime;
      const segEnd = accumulatedTime + currentSegmentDuration;
      accumulatedTime = segEnd;

      // Overlap check
      if (segStart < targetEnd && segEnd > targetStart) {
        const absoluteUrl =
          line.startsWith('http://') || line.startsWith('https://')
            ? line
            : new URL(line, baseUrl).toString();

        selectedSegments.push({
          url: absoluteUrl,
          duration: currentSegmentDuration,
        });
      }

      currentSegmentDuration = 0;

      // Safety limit: Never download more than 10 segments (max ~60-100s) to keep memory <= 30MB
      if (selectedSegments.length >= 10) {
        break;
      }
    }
  }

  return selectedSegments;
}

/** Resolves Twitch VOD variant HLS stream URL using Twitch GQL + Usher API. */
export async function resolveTwitchVodStream(
  vodId: string,
  qualityPreference: QualityPreset,
): Promise<{ playlistUrl: string }> {
  const tokenQuery = {
    query: `query {
      videoPlaybackAccessToken(
        id: "${vodId}",
        params: {
          platform: "web",
          playerBackend: "mediaplayer",
          playerType: "site"
        }
      ) {
        signature
        value
      }
    }`,
  };

  const tokenRes = await fetch('https://gql.twitch.tv/gql', {
    method: 'POST',
    headers: {
      'Client-Id': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(tokenQuery),
  });

  if (!tokenRes.ok) {
    throw new Error(`Twitch GQL token request failed: ${tokenRes.status}`);
  }

  const tokenData = (await tokenRes.json()) as {
    data?: { videoPlaybackAccessToken?: { signature: string; value: string } };
  };
  const token = tokenData.data?.videoPlaybackAccessToken;

  if (!token || !token.signature || !token.value) {
    throw new Error('Twitch VOD playback access denied or VOD is private/subscriber-only.');
  }

  const rand = Math.floor(Math.random() * 99999);
  const usherUrl = `https://usher.ttvnw.net/vod/${vodId}.m3u8?nauthsig=${token.signature}&nauth=${encodeURIComponent(token.value)}&allow_source=true&allow_audio_only=true&player=twitchweb&p=${rand}`;

  const usherRes = await fetch(usherUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
    },
  });

  if (!usherRes.ok) {
    throw new Error(`Twitch Usher playlist request failed: ${usherRes.status}`);
  }

  const masterM3u8 = await usherRes.text();
  const playlistUrl = parseHlsMasterPlaylist(masterM3u8, qualityPreference);

  return { playlistUrl };
}

/**
 * Downloads a Twitch clip, validates it, and uploads to Vercel Blob.
 */
export async function downloadAndUploadClip(
  jobId: string,
  sourceUrl: string,
  quality: QualityPreset,
): Promise<DownloadResult> {
  const startTime = Date.now();

  try {
    const slug = extractClipSlug(sourceUrl);
    if (!slug) {
      throw new Error('Could not parse clip slug from URL.');
    }

    logger.info('Resolving Twitch clip stream', { jobId, slug, quality });
    const { streamUrl, durationSeconds, title } = await resolveTwitchClipStream(slug, quality);

    logger.info('Streaming clip from Twitch CDN', { jobId, durationSeconds, title });
    const response = await fetch(streamUrl);
    if (!response.ok) {
      throw new Error(`Failed to stream video from CDN: ${response.status} ${response.statusText}`);
    }

    // Read response into memory buffer
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const fileSizeBytes = buffer.length;

    // 1. Enforce size limits (Telegram 50MB max, safe 48MB)
    if (fileSizeBytes === 0) {
      throw new Error('Downloaded video stream is empty (0 bytes).');
    }
    if (fileSizeBytes > 48 * 1024 * 1024) {
      throw new Error(
        `Clip size (${(fileSizeBytes / (1024 * 1024)).toFixed(1)}MB) exceeds 48MB limit.`,
      );
    }

    // 2. Verify MP4 container magic bytes
    if (!verifyMp4MagicBytes(buffer)) {
      throw new Error('Video stream failed MP4 container magic bytes verification.');
    }

    // 3. Upload to Vercel Blob
    const blobKey = `clips/${jobId}.mp4`;
    logger.info('Uploading verified clip to Vercel Blob', { jobId, fileSizeBytes, blobKey });

    const blob = await put(blobKey, buffer, {
      access: 'public',
      contentType: 'video/mp4',
    });

    const totalDurationMs = Date.now() - startTime;
    logger.info('Clip downloaded, verified, and uploaded successfully', {
      jobId,
      blobUrl: blob.url,
      fileSizeBytes,
      totalDurationMs,
    });

    return {
      success: true,
      blobUrl: blob.url,
      downloadUrl: blob.downloadUrl,
      fileSizeBytes,
      durationSeconds,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Failed to download or upload clip', {
      jobId,
      error: message,
      durationMs: Date.now() - startTime,
    });

    return {
      success: false,
      error: message,
    };
  }
}

/**
 * Downloads a Twitch VOD segment, transmuxes it to MP4, validates it, and uploads to Vercel Blob.
 */
export async function downloadAndUploadVod(
  jobId: string,
  vodId: string,
  startTimeSeconds: number,
  durationSeconds: number,
  quality: QualityPreset,
): Promise<DownloadResult> {
  const startTime = Date.now();

  try {
    logger.info('Resolving Twitch VOD stream', {
      jobId,
      vodId,
      quality,
      startTimeSeconds,
      durationSeconds,
    });
    const { playlistUrl } = await resolveTwitchVodStream(vodId, quality);

    logger.info('Fetching VOD variant playlist', { jobId, playlistUrl });
    const variantRes = await fetch(playlistUrl);
    if (!variantRes.ok) {
      throw new Error(`Failed to fetch VOD variant playlist: ${variantRes.status}`);
    }

    const variantM3u8 = await variantRes.text();
    const segments = parseHlsSegmentList(
      variantM3u8,
      playlistUrl,
      startTimeSeconds,
      durationSeconds,
    );

    if (segments.length === 0) {
      throw new Error(`No video segments found covering time offset ${startTimeSeconds}s.`);
    }

    logger.info('Downloading VOD segments', { jobId, count: segments.length });

    // Download segments in parallel
    const segmentBuffers = await Promise.all(
      segments.map(async (seg, idx) => {
        const res = await fetch(seg.url);
        if (!res.ok) {
          throw new Error(`Failed to download segment #${idx}: ${res.status}`);
        }
        const ab = await res.arrayBuffer();
        return Buffer.from(ab);
      }),
    );

    logger.info('Transmuxing TS segments to MP4', { jobId, segmentCount: segmentBuffers.length });
    const mp4Buffer = await transmuxTsToMp4(segmentBuffers);
    const fileSizeBytes = mp4Buffer.length;

    if (fileSizeBytes === 0) {
      throw new Error('Transmuxed video buffer is empty (0 bytes).');
    }
    if (fileSizeBytes > 48 * 1024 * 1024) {
      throw new Error(
        `VOD clip size (${(fileSizeBytes / (1024 * 1024)).toFixed(1)}MB) exceeds 48MB limit.`,
      );
    }

    if (!verifyMp4MagicBytes(mp4Buffer)) {
      throw new Error('Transmuxed video failed MP4 container magic bytes verification.');
    }

    // Upload to Vercel Blob
    const blobKey = `clips/${jobId}.mp4`;
    logger.info('Uploading verified VOD clip to Vercel Blob', { jobId, fileSizeBytes, blobKey });

    const blob = await put(blobKey, mp4Buffer, {
      access: 'public',
      contentType: 'video/mp4',
    });

    const totalDurationMs = Date.now() - startTime;
    const actualDuration = Math.round(segments.reduce((acc, s) => acc + s.duration, 0));

    logger.info('VOD clip transmuxed and uploaded successfully', {
      jobId,
      blobUrl: blob.url,
      fileSizeBytes,
      totalDurationMs,
      actualDuration,
    });

    return {
      success: true,
      blobUrl: blob.url,
      downloadUrl: blob.downloadUrl,
      fileSizeBytes,
      durationSeconds: actualDuration,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('Failed to process VOD clip', {
      jobId,
      error: message,
      durationMs: Date.now() - startTime,
    });

    return {
      success: false,
      error: message,
    };
  }
}

/**
 * Unified downloader dispatcher: routes to Clip resolver or VOD HLS segment downloader.
 */
export async function downloadAndUploadMedia(
  jobId: string,
  sourceUrl: string,
  startTimeSeconds: number,
  durationSeconds: number,
  quality: QualityPreset,
): Promise<DownloadResult> {
  const clipSlug = extractClipSlug(sourceUrl);
  if (clipSlug) {
    return downloadAndUploadClip(jobId, sourceUrl, quality);
  }

  const vodId = extractVodId(sourceUrl);
  if (vodId) {
    return downloadAndUploadVod(jobId, vodId, startTimeSeconds, durationSeconds, quality);
  }

  return {
    success: false,
    error: 'Unrecognized Twitch URL format. Must be a Twitch clip or Twitch video.',
  };
}
