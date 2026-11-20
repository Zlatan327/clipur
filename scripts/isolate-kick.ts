/**
 * Isolation test for Kick video extraction, segment fetching, and pure-JS transmuxing.
 *
 * Usage: npx tsx scripts/isolate-kick.ts [kick_url]
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs';
import { transmuxTsToMp4 } from '../src/transmuxer.js';
import { verifyMp4MagicBytes } from '../src/downloader.js';

const execFileAsync = promisify(execFile);

function getYtDlpPath(): string {
  const isWin = process.platform === 'win32';
  const binName = isWin ? 'yt-dlp.exe' : 'yt-dlp_linux';
  const localBin = path.resolve(process.cwd(), 'bin', binName);
  if (fs.existsSync(localBin)) {
    return localBin;
  }
  return 'yt-dlp';
}

interface KickSegment {
  url: string;
  byteRange?: { offset: number; length: number };
  duration: number;
}

function parseKickHlsPlaylist(
  playlistM3u8: string,
  baseUrl: string,
  maxDurationSeconds: number = 30,
): KickSegment[] {
  const lines = playlistM3u8
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const segments: KickSegment[] = [];

  let currentDuration = 0;
  let currentByteRange: { offset: number; length: number } | undefined;
  let accumulatedTime = 0;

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
      const fullUrl = line.startsWith('http') ? line : new URL(line, baseUrl).toString();
      segments.push({
        url: fullUrl,
        byteRange: currentByteRange,
        duration: currentDuration || 2,
      });

      accumulatedTime += currentDuration || 2;
      currentByteRange = undefined;
      currentDuration = 0;

      if (accumulatedTime >= maxDurationSeconds || segments.length >= 10) {
        break;
      }
    }
  }

  return segments;
}

export async function isolateKick(
  kickUrl: string = 'https://kick.com/xqc/clips/clip_01M7KECPEW9P1Y63PHKN8KZ0W8',
) {
  console.log(`[Kick Isolation] Testing URL: ${kickUrl}`);
  const ytDlp = getYtDlpPath();
  console.log(`[Kick Isolation] Using binary: ${ytDlp}`);

  // 1. Resolve metadata via yt-dlp
  const { stdout } = await execFileAsync(ytDlp, ['-j', '--no-warnings', kickUrl]);
  const meta = JSON.parse(stdout);
  console.log(`[Kick Isolation] Title: "${meta.title}", Duration: ${meta.duration}s`);

  const manifestUrl = meta.url;
  console.log(`[Kick Isolation] Manifest URL: ${manifestUrl}`);

  // 2. Fetch HLS manifest
  const playlistRes = await fetch(manifestUrl);
  if (!playlistRes.ok) {
    throw new Error(`Failed to fetch manifest: ${playlistRes.status}`);
  }
  const playlistText = await playlistRes.text();

  // 3. Parse segments
  const segments = parseKickHlsPlaylist(playlistText, manifestUrl, 10); // 10s cut
  console.log(`[Kick Isolation] Selected ${segments.length} segments`);

  // 4. Fetch TS chunks (with ByteRange header if present)
  const chunks: Buffer[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const headers: Record<string, string> = {};
    if (seg.byteRange) {
      const start = seg.byteRange.offset;
      const end = start + seg.byteRange.length - 1;
      headers['Range'] = `bytes=${start}-${end}`;
    }

    const res = await fetch(seg.url, { headers });
    if (!res.ok) {
      throw new Error(`Segment fetch failed: ${res.status}`);
    }
    const ab = await res.arrayBuffer();
    chunks.push(Buffer.from(ab));
    console.log(`[Kick Isolation] Fetched segment #${i + 1} (${ab.byteLength} bytes)`);
  }

  // 5. Transmux with pure-JS mux.js
  console.log('[Kick Isolation] Transmuxing to MP4 in memory...');
  const mp4Buffer = await transmuxTsToMp4(chunks);

  // 6. Verification
  const isValidMp4 = verifyMp4MagicBytes(mp4Buffer);
  const sizeMb = (mp4Buffer.length / (1024 * 1024)).toFixed(2);
  console.log(`[Kick Isolation] Result MP4 size: ${sizeMb} MB (${mp4Buffer.length} bytes)`);
  console.log(`[Kick Isolation] MP4 Magic Bytes Valid: ${isValidMp4}`);

  if (!isValidMp4) {
    throw new Error('Verification failed: Magic bytes do not match MP4 container!');
  }

  console.log(
    '[Kick Isolation] ✅ Kick extraction, section cut, and transmuxing PROVEN SUCCESSFUL!',
  );
  return {
    success: true,
    sizeBytes: mp4Buffer.length,
    duration: segments.reduce((a, s) => a + s.duration, 0),
  };
}

const inputUrl = process.argv[2];
isolateKick(inputUrl).catch((err) => {
  console.error('[Kick Isolation] ❌ Error:', err);
  process.exit(1);
});
