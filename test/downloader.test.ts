import { describe, it, expect } from 'vitest';
import {
  extractClipSlug,
  extractVodId,
  verifyMp4MagicBytes,
  parseHlsMasterPlaylist,
  parseHlsSegmentList,
  sanitizeDownloaderError,
} from '../src/downloader.js';

describe('Downloader Module (Phase 2 & 3)', () => {
  it('extracts clip slug from various Twitch URL formats', () => {
    expect(extractClipSlug('https://clips.twitch.tv/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk')).toBe(
      'AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk',
    );
    expect(
      extractClipSlug('https://www.twitch.tv/asianjeff/clip/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk'),
    ).toBe('AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk');
    expect(
      extractClipSlug(
        'https://m.twitch.tv/clip/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk?tt_medium=my_clips',
      ),
    ).toBe('AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk');
  });

  it('extracts numeric VOD ID from various Twitch VOD URLs', () => {
    expect(extractVodId('https://www.twitch.tv/videos/2932584079')).toBe('2932584079');
    expect(extractVodId('https://twitch.tv/videos/2932584079?t=01h20m15s')).toBe('2932584079');
    expect(extractVodId('https://m.twitch.tv/videos/2932584079/')).toBe('2932584079');
    expect(extractVodId('https://www.twitch.tv/kaicenat/v/2932305259?sr=a')).toBe('2932305259');
    expect(extractVodId('twitch.tv/kaicenat/v/2932305259')).toBe('2932305259');
    expect(extractVodId('https://twitch.tv/v/2932305259')).toBe('2932305259');
    expect(extractVodId('https://clips.twitch.tv/AlertWimpyDogeBCouch')).toBeNull();
  });

  it('correctly verifies MP4 magic bytes (ftyp brand)', () => {
    const validHeader = Buffer.from([
      0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
    ]);
    expect(verifyMp4MagicBytes(validHeader)).toBe(true);
  });

  it('rejects buffers without MP4 ftyp signature', () => {
    const invalidHeader = Buffer.from('NOT AN MP4 FILE HEADER');
    expect(verifyMp4MagicBytes(invalidHeader)).toBe(false);
  });

  it('parses HLS master playlist and selects requested quality variant', () => {
    const sampleMaster = `
#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=7350534,RESOLUTION=1920x1080,VIDEO="chunked"
https://cdn.example.com/chunked/index-dvr.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3436225,RESOLUTION=1280x720,VIDEO="720p60"
https://cdn.example.com/720p60/index-dvr.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1475118,RESOLUTION=852x480,VIDEO="480p30"
https://cdn.example.com/480p30/index-dvr.m3u8
    `.trim();

    expect(parseHlsMasterPlaylist(sampleMaster, 'best')).toBe(
      'https://cdn.example.com/chunked/index-dvr.m3u8',
    );
    expect(parseHlsMasterPlaylist(sampleMaster, '720p')).toBe(
      'https://cdn.example.com/720p60/index-dvr.m3u8',
    );
    expect(parseHlsMasterPlaylist(sampleMaster, '480p')).toBe(
      'https://cdn.example.com/480p30/index-dvr.m3u8',
    );
  });

  it('parses HLS variant playlist and selects exact segments for time window', () => {
    const sampleVariant = `
#EXTM3U
#EXT-X-TARGETDURATION:10
#EXTINF:10.000,
0.ts
#EXTINF:10.000,
1.ts
#EXTINF:10.000,
2.ts
#EXTINF:10.000,
3.ts
#EXTINF:10.000,
4.ts
    `.trim();

    const baseUrl = 'https://cdn.example.com/720p60/index-dvr.m3u8';

    // Window: from 15s for 15s (seconds 15 to 30) -> should cover segments 1 (10-20) and 2 (20-30)
    const segments = parseHlsSegmentList(sampleVariant, baseUrl, 15, 15);
    expect(segments.length).toBe(2);
    expect(segments[0]!.url).toBe('https://cdn.example.com/720p60/1.ts');
    expect(segments[1]!.url).toBe('https://cdn.example.com/720p60/2.ts');
  });

  it('handles start offset at 0 correctly', () => {
    const sampleVariant = `
#EXTM3U
#EXTINF:10.000,
0.ts
#EXTINF:10.000,
1.ts
    `.trim();

    const segments = parseHlsSegmentList(sampleVariant, 'https://cdn.example.com/', 0, 10);
    expect(segments.length).toBe(1);
    expect(segments[0]!.url).toBe('https://cdn.example.com/0.ts');
  });

  it('correctly selects the most recent sliding window segments for live stream', () => {
    const liveM3u8 = `
#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:2
#EXTINF:2.000,
chunk1.ts
#EXTINF:2.000,
chunk2.ts
#EXTINF:2.000,
chunk3.ts
#EXTINF:2.000,
chunk4.ts
#EXTINF:2.000,
chunk5.ts
#EXTINF:2.000,
chunk6.ts
    `.trim();

    const lines = liveM3u8
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const allSegments: Array<{ url: string; duration: number }> = [];
    let curDur = 0;
    for (const l of lines) {
      if (l.startsWith('#EXTINF:')) {
        curDur = parseFloat(l.match(/#EXTINF:([0-9.]+)/)![1]!);
      } else if (!l.startsWith('#') && curDur > 0) {
        allSegments.push({ url: l, duration: curDur });
        curDur = 0;
      }
    }

    // Pick last 6 seconds (should be chunk6, chunk5, chunk4)
    let acc = 0;
    const selected: Array<{ url: string; duration: number }> = [];
    for (let i = allSegments.length - 1; i >= 0; i--) {
      selected.unshift(allSegments[i]!);
      acc += allSegments[i]!.duration;
      if (acc >= 6) break;
    }

    expect(selected.length).toBe(3);
    expect(selected[0]?.url).toBe('chunk4.ts');
    expect(selected[1]?.url).toBe('chunk5.ts');
    expect(selected[2]?.url).toBe('chunk6.ts');
  });

  it('sanitizes yt-dlp stderr, stack traces, and filesystem paths from user errors', () => {
    const rawSubprocessErr =
      'Command failed: C:\\Users\\Admin\\Downloads\\clipur\\bin\\yt-dlp.exe -g https://kick.com/foo\n' +
      'ERROR: [kick:clip] foo: Connection timed out\n' +
      '    at ChildProcess.exithandler (node:child_process:422:12)';

    const cleaned = sanitizeDownloaderError(rawSubprocessErr, 'kick');
    expect(cleaned).not.toContain('Command failed');
    expect(cleaned).not.toContain('C:\\Users');
    expect(cleaned).not.toContain('ChildProcess');
    expect(cleaned).toBe('Connection timed out');

    const offlineErr = sanitizeDownloaderError(
      'ERROR: [kick:live] xqc: The channel is not currently live',
      'kick',
    );
    expect(offlineErr).toContain('currently offline');

    const ytBotErr = sanitizeDownloaderError(
      "ERROR: [youtube] ukOTVfR2_k4: Sign in to confirm you're not a bot",
      'youtube',
    );
    expect(ytBotErr).toContain('rate-limited or blocked');

    const unixPathErr = sanitizeDownloaderError('ENOENT: /var/task/bin/yt-dlp_linux missing');
    expect(unixPathErr).not.toContain('/var/task');
    expect(unixPathErr).toContain('[internal]');

    const longErr = sanitizeDownloaderError('A'.repeat(300));
    expect(longErr.length).toBeLessThanOrEqual(240);
    expect(longErr.endsWith('...')).toBe(true);
  });

  it('falls back safely for short buffers in verifyMp4MagicBytes and missing quality variants', () => {
    expect(verifyMp4MagicBytes(Buffer.alloc(4))).toBe(false);
    expect(verifyMp4MagicBytes(Buffer.alloc(0))).toBe(false);

    const minimalMaster = `
#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=3436225,RESOLUTION=1280x720,VIDEO="720p60"
https://cdn.example.com/720p60/index-dvr.m3u8
    `.trim();
    expect(parseHlsMasterPlaylist(minimalMaster, '360p')).toBe(
      'https://cdn.example.com/720p60/index-dvr.m3u8',
    );
  });
});
