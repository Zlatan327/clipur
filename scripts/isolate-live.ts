import { execFile } from 'child_process';
import { promisify } from 'util';
import { getYtDlpPath } from '../src/downloader.js';
import { transmuxTsToMp4 } from '../src/transmuxer.js';

const execFileAsync = promisify(execFile);

function verifyMp4MagicBytes(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  const ftyp = buffer.subarray(4, 8).toString('utf-8');
  return ftyp === 'ftyp';
}

async function testLiveCapture() {
  const channel = 'tarik';
  const url = `https://twitch.tv/${channel}`;
  console.log(`Starting live capture test for ${url}...`);

  const ytDlp = getYtDlpPath();
  const { stdout } = await execFileAsync(ytDlp, ['-g', '--no-warnings', url]);
  const streamUrl = stdout.trim().split(/\r?\n/)[0];

  if (!streamUrl || !streamUrl.startsWith('http')) {
    throw new Error('Failed to obtain stream URL');
  }

  const res = await fetch(streamUrl);
  const m3u8 = await res.text();

  // Parse segments
  const segments: Array<{ url: string; duration: number }> = [];
  const lines = m3u8.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let currentDuration = 0;
  for (const line of lines) {
    if (line.startsWith('#EXTINF:')) {
      const m = line.match(/#EXTINF:([0-9.]+)/);
      currentDuration = m ? parseFloat(m[1]!) : 0;
    } else if (!line.startsWith('#') && currentDuration > 0) {
      const absoluteUrl = line.startsWith('http') ? line : new URL(line, streamUrl).toString();
      segments.push({ url: absoluteUrl, duration: currentDuration });
      currentDuration = 0;
    }
  }

  // Pick last 10 seconds of live broadcast (e.g. 5 segments of 2s each)
  let accumulated = 0;
  const targetSegments: Array<{ url: string; duration: number }> = [];
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!;
    targetSegments.unshift(seg);
    accumulated += seg.duration;
    if (accumulated >= 10) break;
  }

  console.log(`Downloading ${targetSegments.length} live segments (${accumulated.toFixed(1)}s)...`);
  const t0 = Date.now();
  const chunkBuffers = await Promise.all(
    targetSegments.map(async (seg) => {
      const r = await fetch(seg.url);
      const ab = await r.arrayBuffer();
      return Buffer.from(ab);
    }),
  );
  console.log(`Downloaded ${chunkBuffers.length} chunks in ${Date.now() - t0}ms`);

  console.log('Transmuxing live TS chunks in-memory to MP4...');
  const t1 = Date.now();
  const mp4Buffer = await transmuxTsToMp4(chunkBuffers);
  console.log(`Transmuxed in ${Date.now() - t1}ms! Size: ${(mp4Buffer.length / (1024 * 1024)).toFixed(2)} MB`);

  const isValid = verifyMp4MagicBytes(mp4Buffer);
  console.log(`MP4 Magic Bytes Valid: ${isValid}`);
}

testLiveCapture().catch(console.error);
