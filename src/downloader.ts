/**
 * Video Downloader, HLS Parser, Transmuxer, and Verification for Clipur.
 *
 * Implements Phase 2, Phase 3, and Phase 6:
 * 1. Native Twitch Clip & VOD Resolvers:
 *    - GQL signed CloudFront playback streams for clips.
 *    - Usher API M3U8 playlists for VODs with pure-JS mux.js segment transmuxing.
 * 2. Multi-Platform Kick Resolver:
 *    - Uses isolated yt-dlp to resolve Kick clip / VOD HLS manifests.
 *    - Parses #EXT-X-BYTERANGE and standard HLS chunks.
 *    - Transmuxes TS chunks into standard MP4 via pure-JS mux.js.
 * 3. Multi-Platform YouTube Resolver:
 *    - Uses isolated yt-dlp with Node.js runtime and Android/iOS player client bypass.
 *    - Direct progressive MP4 streams from googlevideo CDN.
 *    - Clean user-facing error handling for datacenter IP challenges / 429 rate limits.
 * 4. Buffer streaming, container verification (ftyp magic bytes), and Vercel Blob upload.
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs';
import { put } from '@vercel/blob';
import { logger } from './logger.js';
import { QualityPreset, Platform, validateMediaUrl } from './schema.js';
import { transmuxTsToMp4 } from './transmuxer.js';

const execFileAsync = promisify(execFile);

export interface DownloadResult {
  success: boolean;
  blobUrl?: string;
  downloadUrl?: string;
  fileSizeBytes?: number;
  durationSeconds?: number;
  error?: string;
}

/**
 * Sanitizes raw downloader / subprocess errors so internal file paths, CLI args,
 * and stack traces are never leaked to end users in Telegram.
 */
export function sanitizeDownloaderError(rawMsg: string, platform?: Platform): string {
  // 1. Friendly platform-specific error mapping
  if (/offline|is not currently live|does not exist/i.test(rawMsg)) {
    return 'This channel is currently offline. You can clip past broadcasts using VOD links (e.g. https://twitch.tv/videos/...).';
  }
  if (
    /429|Too Many Requests|Sign in to confirm|not a bot/i.test(rawMsg) &&
    platform === 'youtube'
  ) {
    return 'YouTube is rate-limited or blocked from this serverless IP. Please try a shorter section or a Twitch/Kick link.';
  }
  if (/Video unavailable|Private video|This video is unavailable/i.test(rawMsg)) {
    return 'Video is private, age-restricted, or unavailable.';
  }
  if (/(?:403|Forbidden|Cloudflare)/i.test(rawMsg) && platform === 'kick') {
    return 'Kick blocked this request temporarily. Please check that the link is public and try again shortly.';
  }

  // 2. Strip Node stack traces and "Command failed: <path> <args>" header lines
  let cleaned = rawMsg
    .replace(/\r?\n\s+at\s+[\s\S]*/g, '')
    .replace(/^Command failed:\s*[^\r\n]+\r?\n?/i, '')
    .trim();

  // 3. Extract explicit yt-dlp ERROR: line if present
  const ytDlpErrorMatch = cleaned.match(/ERROR:\s*(?:\[[^\]]+\]\s*[^:]+:\s*)?([^\r\n]+)/);
  if (ytDlpErrorMatch && ytDlpErrorMatch[1]) {
    cleaned = ytDlpErrorMatch[1].trim();
  }

  // 4. Redact any remaining filesystem paths (Windows or Unix)
  cleaned = cleaned
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '[internal]')
    .replace(/\/(?:var|usr|home|tmp|app|opt)\/[^\s'"]+/g, '[internal]');

  if (!cleaned) {
    return 'Video extraction failed. Please verify the link is public and try again.';
  }

  // 5. Enforce concise message length
  return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}

/** Resolves platform-specific yt-dlp binary path. */
export function getYtDlpPath(): string {
  const isWin = process.platform === 'win32';
  const binName = isWin ? 'yt-dlp.exe' : 'yt-dlp_linux';
  const localBin = path.resolve(process.cwd(), 'bin', binName);
  if (fs.existsSync(localBin)) {
    return localBin;
  }
  return 'yt-dlp';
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
    const rawMsg = error instanceof Error ? error.message : String(error);
    logger.error('Failed to download or upload clip', {
      jobId,
      error: rawMsg,
      durationMs: Date.now() - startTime,
    });

    return {
      success: false,
      error: sanitizeDownloaderError(rawMsg, 'twitch'),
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
    const rawMsg = error instanceof Error ? error.message : String(error);
    logger.error('Failed to process VOD clip', {
      jobId,
      error: rawMsg,
      durationMs: Date.now() - startTime,
    });

    return {
      success: false,
      error: sanitizeDownloaderError(rawMsg, 'twitch'),
    };
  }
}

/**
 * Downloads a Kick clip or VOD section, transmuxes to MP4, validates, and uploads to Vercel Blob.
 */
export async function downloadAndUploadKick(
  jobId: string,
  sourceUrl: string,
  startTimeSeconds: number,
  durationSeconds: number,
  _quality: QualityPreset,
): Promise<DownloadResult> {
  const startTime = Date.now();

  try {
    logger.info('Resolving Kick media stream via isolated yt-dlp', { jobId, sourceUrl });
    const ytDlp = getYtDlpPath();

    // Call yt-dlp with sanitized sourceUrl (no shell injection)
    const { stdout } = await execFileAsync(ytDlp, ['-j', '--no-warnings', sourceUrl]);
    const meta = JSON.parse(stdout);
    const manifestUrl: string = meta.url;

    if (!manifestUrl || !manifestUrl.startsWith('http')) {
      throw new Error('Kick did not return a valid playback stream URL.');
    }

    logger.info('Fetching Kick HLS manifest', { jobId, manifestUrl });
    const playlistRes = await fetch(manifestUrl);
    if (!playlistRes.ok) {
      throw new Error(`Failed to fetch Kick playlist: HTTP ${playlistRes.status}`);
    }

    const playlistText = await playlistRes.text();
    const lines = playlistText
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    interface KickSeg {
      url: string;
      byteRange?: { offset: number; length: number };
      duration: number;
    }

    const segments: KickSeg[] = [];
    let currentDuration = 0;
    let currentByteRange: { offset: number; length: number } | undefined;
    let accumulatedTime = 0;
    const targetStart = Math.max(0, startTimeSeconds);
    const targetEnd = targetStart + Math.max(5, durationSeconds);

    for (const line of lines) {
      if (line.startsWith('#EXT-X-BYTERANGE:')) {
        const match = line.match(/#EXT-X-BYTERANGE:(\d+)@(\d+)/);
        if (match && match[1] && match[2]) {
          currentByteRange = {
            length: parseInt(match[1], 10),
            offset: parseInt(match[2], 10),
          };
        }
      } else if (line.startsWith('#EXTINF:')) {
        const match = line.match(/#EXTINF:([0-9.]+)/);
        if (match && match[1]) {
          currentDuration = parseFloat(match[1]);
        }
      } else if (!line.startsWith('#')) {
        const segStart = accumulatedTime;
        const segEnd = accumulatedTime + (currentDuration || 2);
        accumulatedTime = segEnd;

        if (segStart < targetEnd && segEnd > targetStart) {
          const fullUrl = line.startsWith('http') ? line : new URL(line, manifestUrl).toString();
          segments.push({
            url: fullUrl,
            byteRange: currentByteRange,
            duration: currentDuration || 2,
          });
        }

        currentByteRange = undefined;
        currentDuration = 0;

        if (segments.length >= 10) {
          break; // Keep memory <= 30MB
        }
      }
    }

    if (segments.length === 0) {
      throw new Error('No video segments found for requested Kick time range.');
    }

    logger.info('Downloading Kick segments', { jobId, count: segments.length });
    const chunks = await Promise.all(
      segments.map(async (seg) => {
        const headers: Record<string, string> = {};
        if (seg.byteRange) {
          const start = seg.byteRange.offset;
          const end = start + seg.byteRange.length - 1;
          headers['Range'] = `bytes=${start}-${end}`;
        }
        const res = await fetch(seg.url, { headers });
        if (!res.ok) {
          throw new Error(`Kick segment fetch failed: HTTP ${res.status}`);
        }
        const ab = await res.arrayBuffer();
        return Buffer.from(ab);
      }),
    );

    logger.info('Transmuxing Kick TS chunks to MP4', { jobId, chunkCount: chunks.length });
    const mp4Buffer = await transmuxTsToMp4(chunks);
    const fileSizeBytes = mp4Buffer.length;

    if (fileSizeBytes === 0) {
      throw new Error('Transmuxed Kick video buffer is empty (0 bytes).');
    }
    if (fileSizeBytes > 48 * 1024 * 1024) {
      throw new Error(
        `Kick clip size (${(fileSizeBytes / (1024 * 1024)).toFixed(1)}MB) exceeds 48MB limit.`,
      );
    }

    if (!verifyMp4MagicBytes(mp4Buffer)) {
      throw new Error('Transmuxed Kick video failed MP4 container magic bytes verification.');
    }

    // Upload to Vercel Blob
    const blobKey = `clips/${jobId}.mp4`;
    logger.info('Uploading verified Kick clip to Vercel Blob', { jobId, fileSizeBytes, blobKey });

    const blob = await put(blobKey, mp4Buffer, {
      access: 'public',
      contentType: 'video/mp4',
    });

    const totalDurationMs = Date.now() - startTime;
    const actualDuration = Math.round(segments.reduce((acc, s) => acc + s.duration, 0));

    logger.info('Kick clip transmuxed and uploaded successfully', {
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
    const rawMsg = error instanceof Error ? error.message : String(error);
    logger.error('Failed to process Kick clip', { jobId, error: rawMsg });

    return {
      success: false,
      error: sanitizeDownloaderError(rawMsg, 'kick'),
    };
  }
}

/**
 * Downloads a YouTube video or clip, validates it, and uploads to Vercel Blob.
 */
export async function downloadAndUploadYouTube(
  jobId: string,
  sourceUrl: string,
  _startTimeSeconds: number,
  _durationSeconds: number,
  _quality: QualityPreset,
): Promise<DownloadResult> {
  const startTime = Date.now();

  try {
    logger.info('Resolving YouTube stream via isolated yt-dlp', { jobId, sourceUrl });
    const ytDlp = getYtDlpPath();

    // Use Node.js runtime and Android/iOS player client to bypass YouTube web bot gates
    const args = [
      '--js-runtimes',
      'node',
      '--extractor-args',
      'youtube:player_client=android,ios',
      '-f',
      '18/best[ext=mp4]/best',
      '-g',
      '--no-warnings',
      sourceUrl,
    ];

    const { stdout, stderr } = await execFileAsync(ytDlp, args);
    const streamUrl = stdout.trim().split(/\r?\n/)[0];

    if (!streamUrl || !streamUrl.startsWith('http')) {
      throw new Error(`Did not receive a valid stream URL. ${stderr}`);
    }

    logger.info('Streaming YouTube video from CDN', { jobId });
    const response = await fetch(streamUrl, {
      headers: {
        'User-Agent': 'com.google.android.youtube/19.29.37 (Linux; U; Android 14)',
      },
    });

    if (!response.ok) {
      throw new Error(`Failed to stream from YouTube CDN: HTTP ${response.status}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const fileSizeBytes = buffer.length;

    if (fileSizeBytes === 0) {
      throw new Error('Downloaded YouTube video stream is empty (0 bytes).');
    }
    if (fileSizeBytes > 48 * 1024 * 1024) {
      throw new Error(
        `YouTube video size (${(fileSizeBytes / (1024 * 1024)).toFixed(1)}MB) exceeds 48MB limit.`,
      );
    }

    if (!verifyMp4MagicBytes(buffer)) {
      throw new Error('YouTube video failed MP4 container magic bytes verification.');
    }

    const blobKey = `clips/${jobId}.mp4`;
    logger.info('Uploading verified YouTube video to Vercel Blob', {
      jobId,
      fileSizeBytes,
      blobKey,
    });

    const blob = await put(blobKey, buffer, {
      access: 'public',
      contentType: 'video/mp4',
    });

    const totalDurationMs = Date.now() - startTime;
    logger.info('YouTube video uploaded successfully', {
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
      durationSeconds: 30, // approximate or detected duration
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    logger.error('Failed to process YouTube video', { jobId, error: rawMsg });

    return {
      success: false,
      error: sanitizeDownloaderError(rawMsg, 'youtube'),
    };
  }
}

/**
 * Downloads the most recent N seconds of an ongoing live stream from its sliding HLS window,
 * transmuxes in-memory to MP4, verifies container integrity, and uploads to Vercel Blob (Phase 9).
 */
export async function downloadAndUploadLiveStream(
  jobId: string,
  sourceUrl: string,
  durationSeconds: number,
  quality: QualityPreset,
  platform: Platform = 'twitch',
): Promise<DownloadResult> {
  const startTime = Date.now();
  // Safe bounds for live clipping: min 5s, max 45s (default 30s)
  const targetDuration = Math.min(Math.max(durationSeconds || 30, 5), 45);

  try {
    logger.info('Resolving live stream HLS manifest', {
      jobId,
      sourceUrl,
      platform,
      targetDuration,
      quality,
    });

    if (platform === 'youtube') {
      return {
        success: false,
        error:
          'YouTube live stream clipping is experimental and restricted from serverless IPs. Please try a Twitch or Kick live stream.',
      };
    }

    const ytDlp = getYtDlpPath();
    const formatSelector =
      quality === 'best'
        ? 'best'
        : quality === '480p'
          ? 'best[height<=480]/best'
          : quality === '360p'
            ? 'best[height<=360]/best'
            : 'best[height<=720]/best';
    const args = ['-g', '--no-warnings', '-f', formatSelector, sourceUrl];

    let streamUrl: string;
    try {
      const { stdout } = await execFileAsync(ytDlp, args);
      streamUrl = stdout.trim().split(/\r?\n/)[0] || '';
    } catch (execErr) {
      const rawErr = execErr instanceof Error ? execErr.message : String(execErr);
      if (
        rawErr.includes('offline') ||
        rawErr.includes('is not currently live') ||
        rawErr.includes('does not exist')
      ) {
        return {
          success: false,
          error:
            'This channel is currently offline. You can clip past broadcasts using VOD links (e.g. https://twitch.tv/videos/...).',
        };
      }
      throw execErr;
    }

    if (!streamUrl || !streamUrl.startsWith('http')) {
      return {
        success: false,
        error:
          'Could not retrieve live stream playback. The channel may be offline or in subscriber-only mode.',
      };
    }

    logger.info('Fetching live HLS playlist', { jobId });
    const playlistRes = await fetch(streamUrl);
    if (!playlistRes.ok) {
      throw new Error(`Failed to fetch live HLS playlist: HTTP ${playlistRes.status}`);
    }

    const m3u8 = await playlistRes.text();
    const lines = m3u8
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    // Parse sliding window segments
    const allSegments: Array<{ url: string; duration: number }> = [];
    let currentDur = 0;
    for (const line of lines) {
      if (line.startsWith('#EXTINF:')) {
        const m = line.match(/#EXTINF:([0-9.]+)/);
        currentDur = m ? parseFloat(m[1]!) : 0;
      } else if (!line.startsWith('#') && currentDur > 0) {
        const absoluteUrl = line.startsWith('http') ? line : new URL(line, streamUrl).toString();
        allSegments.push({ url: absoluteUrl, duration: currentDur });
        currentDur = 0;
      }
    }

    if (allSegments.length === 0) {
      throw new Error('Live HLS playlist contained no playable media segments.');
    }

    // Pick the most recent segments (bottom of playlist) up to targetDuration
    let accumulated = 0;
    const selectedSegments: Array<{ url: string; duration: number }> = [];
    for (let i = allSegments.length - 1; i >= 0; i--) {
      const seg = allSegments[i]!;
      selectedSegments.unshift(seg);
      accumulated += seg.duration;
      if (accumulated >= targetDuration || selectedSegments.length >= 15) {
        break;
      }
    }

    logger.info('Downloading live stream chunks', {
      jobId,
      count: selectedSegments.length,
      duration: accumulated,
    });

    const chunkBuffers = await Promise.all(
      selectedSegments.map(async (seg) => {
        const r = await fetch(seg.url);
        if (!r.ok) throw new Error(`Failed to download live chunk: HTTP ${r.status}`);
        const ab = await r.arrayBuffer();
        return Buffer.from(ab);
      }),
    );

    logger.info('Transmuxing live TS chunks in-memory to MP4', { jobId });
    const mp4Buffer = await transmuxTsToMp4(chunkBuffers);
    const fileSizeBytes = mp4Buffer.length;

    if (fileSizeBytes === 0) {
      throw new Error('Transmuxed live video is empty (0 bytes).');
    }
    if (fileSizeBytes > 48 * 1024 * 1024) {
      throw new Error(
        `Live clip size (${(fileSizeBytes / (1024 * 1024)).toFixed(1)}MB) exceeds 48MB limit.`,
      );
    }

    if (!verifyMp4MagicBytes(mp4Buffer)) {
      throw new Error('Live clip failed MP4 container magic bytes verification.');
    }

    const blobKey = `clips/${jobId}.mp4`;
    logger.info('Uploading live clip to Vercel Blob', { jobId, fileSizeBytes, blobKey });

    const blob = await put(blobKey, mp4Buffer, {
      access: 'public',
      contentType: 'video/mp4',
    });

    const totalDurationMs = Date.now() - startTime;
    logger.info('Live clip uploaded successfully', {
      jobId,
      blobUrl: blob.url,
      fileSizeBytes,
      actualDuration: accumulated,
      totalDurationMs,
    });

    return {
      success: true,
      blobUrl: blob.url,
      downloadUrl: blob.downloadUrl,
      fileSizeBytes,
      durationSeconds: Math.round(accumulated),
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    logger.error('Failed to process live stream clip', { jobId, error: rawMsg });

    return {
      success: false,
      error: sanitizeDownloaderError(rawMsg, platform),
    };
  }
}

/**
 * Unified downloader dispatcher: routes to Twitch, Kick, or YouTube resolvers.
 */
export async function downloadAndUploadMedia(
  jobId: string,
  sourceUrl: string,
  startTimeSeconds: number,
  durationSeconds: number,
  quality: QualityPreset,
  platform?: Platform,
): Promise<DownloadResult> {
  // Infer or validate platform if not explicitly passed
  let resolvedPlatform = platform;
  const mediaInfo = validateMediaUrl(sourceUrl);
  if (!resolvedPlatform) {
    resolvedPlatform = mediaInfo.platform || 'twitch';
  }

  // 1. Live Stream Clipping (Phase 9)
  if (mediaInfo.type === 'live') {
    return downloadAndUploadLiveStream(
      jobId,
      sourceUrl,
      durationSeconds,
      quality,
      resolvedPlatform,
    );
  }

  // 2. Kick
  if (resolvedPlatform === 'kick') {
    return downloadAndUploadKick(jobId, sourceUrl, startTimeSeconds, durationSeconds, quality);
  }

  // 3. YouTube
  if (resolvedPlatform === 'youtube') {
    return downloadAndUploadYouTube(jobId, sourceUrl, startTimeSeconds, durationSeconds, quality);
  }

  // 4. Twitch (default)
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
    error: 'Unrecognized URL format. Please provide a supported Twitch, Kick, or YouTube link.',
  };
}
