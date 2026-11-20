/**
 * Isolation test for YouTube extraction and section streaming.
 *
 * Usage: npx tsx scripts/isolate-youtube.ts [youtube_url]
 */

import { execFile } from 'child_process';
import { promisify } from 'util';
import path from 'path';
import fs from 'fs';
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

export async function isolateYouTube(
  youtubeUrl: string = 'https://www.youtube.com/watch?v=jNQXAC9IVRw',
) {
  console.log(`[YouTube Isolation] Testing URL: ${youtubeUrl}`);
  const ytDlp = getYtDlpPath();
  console.log(`[YouTube Isolation] Using binary: ${ytDlp}`);

  try {
    // 1. Resolve stream URL using Android/iOS player client bypass
    console.log('[YouTube Isolation] Resolving format 18 (360p progressive MP4) or best mp4...');
    const args = [
      '--js-runtimes',
      'node',
      '--extractor-args',
      'youtube:player_client=android,ios',
      '-f',
      '18/best[ext=mp4]/best',
      '-g',
      '--no-warnings',
      youtubeUrl,
    ];

    const { stdout, stderr } = await execFileAsync(ytDlp, args);
    const streamUrl = stdout.trim().split(/\r?\n/)[0];

    if (!streamUrl || !streamUrl.startsWith('http')) {
      throw new Error(`Did not receive a valid stream URL. Stderr: ${stderr}`);
    }

    console.log(`[YouTube Isolation] Direct Stream URL resolved: ${streamUrl.slice(0, 80)}...`);

    // 2. Fetch stream with Android User-Agent
    console.log('[YouTube Isolation] Streaming video buffer from googlevideo CDN...');
    const res = await fetch(streamUrl, {
      headers: {
        'User-Agent': 'com.google.android.youtube/19.29.37 (Linux; U; Android 14)',
      },
    });

    if (!res.ok) {
      throw new Error(`Stream fetch failed: HTTP ${res.status} ${res.statusText}`);
    }

    const arrayBuffer = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    const sizeMb = (buffer.length / (1024 * 1024)).toFixed(2);
    console.log(`[YouTube Isolation] Stream received: ${sizeMb} MB (${buffer.length} bytes)`);

    // 3. Verify MP4 magic bytes
    const isValidMp4 = verifyMp4MagicBytes(buffer);
    console.log(`[YouTube Isolation] MP4 Magic Bytes Valid: ${isValidMp4}`);

    if (!isValidMp4) {
      throw new Error('Verification failed: Magic bytes do not match MP4 container!');
    }

    console.log('[YouTube Isolation] ✅ YouTube extraction and streaming PROVEN SUCCESSFUL!');
    return { success: true, sizeBytes: buffer.length };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);

    // Map YouTube errors to clean user messages per Phase 6 requirements
    let cleanMessage = rawMsg;
    if (rawMsg.includes('429') || rawMsg.includes('Too Many Requests') || rawMsg.includes('bot')) {
      cleanMessage =
        'YouTube is rate-limited or blocked from this IP. Try a shorter section or a different quality.';
    } else if (rawMsg.includes('Video unavailable') || rawMsg.includes('Private video')) {
      cleanMessage = 'YouTube video is private, age-restricted, or unavailable.';
    }

    console.error(`[YouTube Isolation] ⚠️ User-facing message: "${cleanMessage}"`);
    console.error(`[YouTube Isolation] Raw error: ${rawMsg}`);
    return { success: false, error: cleanMessage };
  }
}

const inputUrl = process.argv[2];
isolateYouTube(inputUrl).then((res) => {
  if (!res.success) {
    process.exit(1);
  }
});
