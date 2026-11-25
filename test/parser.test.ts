import { describe, it, expect } from 'vitest';
import {
  parseTimestampToSeconds,
  extractUrls,
  extractAspectRatio,
  parseDeterministic,
  parseMessage,
} from '../src/parser.js';
import { validateTwitchUrl, validateMediaUrl } from '../src/schema.js';

describe('Multi-Platform URL Validation & SSRF Prevention', () => {
  it('accepts standard Twitch clip URLs', () => {
    expect(
      validateTwitchUrl('https://clips.twitch.tv/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk').valid,
    ).toBe(true);
    expect(
      validateTwitchUrl(
        'https://www.twitch.tv/asianjeff/clip/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk',
      ).valid,
    ).toBe(true);
  });

  it('accepts standard Twitch VOD URLs and /v/ mobile links', () => {
    const res1 = validateTwitchUrl('https://www.twitch.tv/videos/2301982312');
    expect(res1.valid).toBe(true);
    expect(res1.type).toBe('vod');

    const res2 = validateTwitchUrl('https://www.twitch.tv/kaicenat/v/2932305259?sr=a');
    expect(res2.valid).toBe(true);
    expect(res2.type).toBe('vod');

    const res3 = validateTwitchUrl('https://twitch.tv/v/2932305259');
    expect(res3.valid).toBe(true);
    expect(res3.type).toBe('vod');
  });

  it('accepts Kick clip and VOD URLs', () => {
    const clip1 = validateMediaUrl('https://kick.com/xqc/clips/clip_01M7KECPEW9P1Y63PHKN8KZ0W8');
    expect(clip1.valid).toBe(true);
    expect(clip1.platform).toBe('kick');
    expect(clip1.type).toBe('clip');

    const clip2 = validateMediaUrl('https://kick.com/xqc?clip=clip_01M7KECPEW9P1Y63PHKN8KZ0W8');
    expect(clip2.valid).toBe(true);
    expect(clip2.platform).toBe('kick');
    expect(clip2.type).toBe('clip');

    const vod1 = validateMediaUrl(
      'https://kick.com/xqc/videos/01a1f59e-bb58-7ee4-a5ad-0a97dc718b1a',
    );
    expect(vod1.valid).toBe(true);
    expect(vod1.platform).toBe('kick');
    expect(vod1.type).toBe('vod');
  });

  it('accepts live channel URLs for Twitch and Kick (Phase 9)', () => {
    const liveTwitch1 = validateMediaUrl('https://twitch.tv/tarik');
    expect(liveTwitch1.valid).toBe(true);
    expect(liveTwitch1.platform).toBe('twitch');
    expect(liveTwitch1.type).toBe('live');

    const liveTwitch2 = validateMediaUrl('https://www.twitch.tv/kaicenat');
    expect(liveTwitch2.valid).toBe(true);
    expect(liveTwitch2.platform).toBe('twitch');
    expect(liveTwitch2.type).toBe('live');

    const liveKick = validateMediaUrl('https://kick.com/xqc');
    expect(liveKick.valid).toBe(true);
    expect(liveKick.platform).toBe('kick');
    expect(liveKick.type).toBe('live');
  });

  it('accepts YouTube video, short, and clip URLs', () => {
    const yt1 = validateMediaUrl('https://www.youtube.com/watch?v=jNQXAC9IVRw');
    expect(yt1.valid).toBe(true);
    expect(yt1.platform).toBe('youtube');
    expect(yt1.type).toBe('video');

    const yt2 = validateMediaUrl('https://youtu.be/jNQXAC9IVRw');
    expect(yt2.valid).toBe(true);
    expect(yt2.platform).toBe('youtube');
    expect(yt2.type).toBe('video');

    const ytShort = validateMediaUrl('https://www.youtube.com/shorts/abcd1234efg');
    expect(ytShort.valid).toBe(true);
    expect(ytShort.platform).toBe('youtube');
    expect(ytShort.type).toBe('short');
  });

  it('rejects unsupported domains (SSRF protection)', () => {
    expect(validateMediaUrl('https://facebook.com/video/123').valid).toBe(false);
    expect(validateMediaUrl('https://tiktok.com/@user/video/123').valid).toBe(false);
    expect(validateMediaUrl('https://evil-twitch.tv/clip/123').valid).toBe(false);
    expect(validateMediaUrl('https://clips.twitch.tv.attacker.com/abc').valid).toBe(false);
    expect(validateMediaUrl('https://kick.com.attacker.com/clip_123').valid).toBe(false);
  });

  it('rejects non-HTTP protocols', () => {
    expect(validateMediaUrl('file:///etc/passwd').valid).toBe(false);
    expect(validateMediaUrl('javascript:alert(1)').valid).toBe(false);
  });

  it('rejects reserved Twitch and Kick navigation paths and empty root URLs', () => {
    expect(validateMediaUrl('https://twitch.tv/directory').valid).toBe(false);
    expect(validateMediaUrl('https://twitch.tv/videos').valid).toBe(false);
    expect(validateMediaUrl('https://twitch.tv/settings').valid).toBe(false);
    expect(validateMediaUrl('https://twitch.tv/').valid).toBe(false);

    expect(validateMediaUrl('https://kick.com/categories').valid).toBe(false);
    expect(validateMediaUrl('https://kick.com/community').valid).toBe(false);
    expect(validateMediaUrl('https://kick.com/').valid).toBe(false);
    expect(validateMediaUrl('https://www.youtube.com/').valid).toBe(false);
  });

  it('accepts YouTube /live URLs without misclassifying /shorts paths containing "live"', () => {
    const ytLive1 = validateMediaUrl('https://www.youtube.com/live/jfKfPfyJRdk');
    expect(ytLive1.valid).toBe(true);
    expect(ytLive1.platform).toBe('youtube');
    expect(ytLive1.type).toBe('live');

    const ytLive2 = validateMediaUrl('https://www.youtube.com/@LofiGirl/live');
    expect(ytLive2.valid).toBe(true);
    expect(ytLive2.platform).toBe('youtube');
    expect(ytLive2.type).toBe('live');

    const ytShortLive = validateMediaUrl('https://www.youtube.com/shorts/live_clip_123');
    expect(ytShortLive.valid).toBe(true);
    expect(ytShortLive.type).toBe('short');
  });
});

describe('Timestamp Parsing (parseTimestampToSeconds)', () => {
  it('parses mm:ss and hh:mm:ss formats', () => {
    expect(parseTimestampToSeconds('0:30')).toBe(30);
    expect(parseTimestampToSeconds('1:20')).toBe(80);
    expect(parseTimestampToSeconds('01:30:15')).toBe(5415);
  });

  it('parses 1h2m3s formats', () => {
    expect(parseTimestampToSeconds('45s')).toBe(45);
    expect(parseTimestampToSeconds('2m15s')).toBe(135);
    expect(parseTimestampToSeconds('1h10m')).toBe(4200);
  });

  it('parses raw numbers', () => {
    expect(parseTimestampToSeconds('60')).toBe(60);
    expect(parseTimestampToSeconds('15.5')).toBe(15);
  });

  it('rejects invalid or negative timestamps', () => {
    expect(parseTimestampToSeconds('invalid')).toBe(null);
    expect(parseTimestampToSeconds('-10')).toBe(null);
  });
});

describe('URL Extraction (extractUrls)', () => {
  it('extracts standard http/https URLs', () => {
    const urls = extractUrls('Check this out: https://clips.twitch.tv/abc 720p');
    expect(urls).toEqual(['https://clips.twitch.tv/abc']);
  });

  it('extracts bare Twitch URLs without protocol', () => {
    const urls = extractUrls('twitch.tv/kaicenat/v/2932305259\n\n30 secs');
    expect(urls).toEqual(['https://twitch.tv/kaicenat/v/2932305259']);
  });

  it('extracts bare Kick and YouTube URLs without protocol', () => {
    const kickUrls = extractUrls('kick.com/xqc/clips/clip_01M7KECPEW9P1Y63PHKN8KZ0W8 15s');
    expect(kickUrls).toEqual(['https://kick.com/xqc/clips/clip_01M7KECPEW9P1Y63PHKN8KZ0W8']);

    const ytUrls = extractUrls('youtu.be/jNQXAC9IVRw 10s');
    expect(ytUrls).toEqual(['https://youtu.be/jNQXAC9IVRw']);
  });
});

describe('Deterministic Message Parser', () => {
  const clipUrl = 'https://clips.twitch.tv/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk';
  const vodUrl = 'https://www.twitch.tv/videos/2301982312';
  const kickUrl = 'https://kick.com/xqc/clips/clip_01M7KECPEW9P1Y63PHKN8KZ0W8';

  it('handles bare clip URLs with safe defaults (0s start, 30s duration, 720p)', () => {
    const result = parseDeterministic(clipUrl, clipUrl, 'twitch');
    expect(result).not.toBeNull();
    expect(result?.startTimeSeconds).toBe(0);
    expect(result?.durationSeconds).toBe(30);
    expect(result?.quality).toBe('720p');
    expect(result?.platform).toBe('twitch');
  });

  it('extracts start time and duration: "0:30 15s"', () => {
    const result = parseDeterministic(`${clipUrl} 0:30 15s`, clipUrl, 'twitch');
    expect(result).not.toBeNull();
    expect(result?.startTimeSeconds).toBe(30);
    expect(result?.durationSeconds).toBe(15);
  });

  it('extracts "from 1:20 for 45s"', () => {
    const result = parseDeterministic(`${vodUrl} from 1:20 for 45s`, vodUrl, 'twitch');
    expect(result).not.toBeNull();
    expect(result?.startTimeSeconds).toBe(80);
    expect(result?.durationSeconds).toBe(45);
  });

  it('enforces duration clamp (min 5s, max 60s)', () => {
    const lowResult = parseDeterministic(`${clipUrl} from 0:10 for 2s`, clipUrl, 'twitch');
    expect(lowResult?.durationSeconds).toBe(5);

    const highResult = parseDeterministic(`${clipUrl} from 0:10 for 120s`, clipUrl, 'twitch');
    expect(highResult?.durationSeconds).toBe(60);
  });

  it('parses URL query timestamps ?t=1h2m3s', () => {
    const urlWithT = 'https://www.twitch.tv/videos/2301982312?t=1h2m3s';
    const result = parseDeterministic(urlWithT, urlWithT, 'twitch');
    expect(result?.startTimeSeconds).toBe(3723);
  });

  it('extracts requested quality presets', () => {
    const resultBest = parseDeterministic(`${clipUrl} 10 20 best`, clipUrl, 'twitch');
    expect(resultBest?.quality).toBe('best');

    const result480 = parseDeterministic(`${clipUrl} 10 20 480p`, clipUrl, 'twitch');
    expect(result480?.quality).toBe('480p');
  });

  it('handles Kick clip URLs in deterministic parser', () => {
    const res = parseDeterministic(`${kickUrl} from 0:10 for 20s`, kickUrl, 'kick');
    expect(res).not.toBeNull();
    expect(res?.platform).toBe('kick');
    expect(res?.startTimeSeconds).toBe(10);
    expect(res?.durationSeconds).toBe(20);
  });

  it('correctly parses duration-only specifications (10s, 10secs, 10 secs, for 15s)', () => {
    // 10secs without space
    const res1 = parseDeterministic(`${vodUrl} 10secs`, vodUrl, 'twitch');
    expect(res1?.startTimeSeconds).toBe(0);
    expect(res1?.durationSeconds).toBe(10);

    // 10 secs with space
    const res2 = parseDeterministic(`${kickUrl} 10 secs`, kickUrl, 'kick');
    expect(res2?.startTimeSeconds).toBe(0);
    expect(res2?.durationSeconds).toBe(10);

    // 10s short form
    const res3 = parseDeterministic(`${vodUrl} 10s`, vodUrl, 'twitch');
    expect(res3?.startTimeSeconds).toBe(0);
    expect(res3?.durationSeconds).toBe(10);

    // for 15s / for 15 secs
    const res4 = parseDeterministic(`${vodUrl} for 15 secs`, vodUrl, 'twitch');
    expect(res4?.startTimeSeconds).toBe(0);
    expect(res4?.durationSeconds).toBe(15);

    // duration 25s
    const res5 = parseDeterministic(`${vodUrl} duration 25s`, vodUrl, 'twitch');
    expect(res5?.startTimeSeconds).toBe(0);
    expect(res5?.durationSeconds).toBe(25);
  });

  it('correctly parses single start timestamp (1:20 -> start 80s, duration 30s)', () => {
    const res = parseDeterministic(`${vodUrl} 1:20`, vodUrl, 'twitch');
    expect(res?.startTimeSeconds).toBe(80);
    expect(res?.durationSeconds).toBe(30);
  });

  it('correctly parses duration with start timestamp in reverse (10s at 1:20)', () => {
    const res = parseDeterministic(`${vodUrl} 10s at 1:20`, vodUrl, 'twitch');
    expect(res?.startTimeSeconds).toBe(80);
    expect(res?.durationSeconds).toBe(10);
  });

  it('correctly parses duration-only combined with quality preset', () => {
    const res = parseDeterministic(`${vodUrl} 10secs 480p`, vodUrl, 'twitch');
    expect(res?.startTimeSeconds).toBe(0);
    expect(res?.durationSeconds).toBe(10);
    expect(res?.quality).toBe('480p');
  });
});

describe('Full parseMessage Pipeline', () => {
  it('rejects messages without any links', async () => {
    const res = await parseMessage('hello can you clip something for me?');
    expect(res.success).toBe(false);
    expect(res.error).toContain('No link found');
  });

  it('rejects messages with unsupported links', async () => {
    const res = await parseMessage('check this out https://facebook.com/video/123');
    expect(res.success).toBe(false);
    expect(res.error).toContain('supports official Twitch, Kick, and YouTube');
  });

  it('successfully parses valid Twitch clip message', async () => {
    const res = await parseMessage(
      'https://clips.twitch.tv/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk 0:15 20s',
    );
    expect(res.success).toBe(true);
    expect(res.platform).toBe('twitch');
    expect(res.urlType).toBe('clip');
    expect(res.request?.startTimeSeconds).toBe(15);
    expect(res.request?.durationSeconds).toBe(20);
  });

  it('successfully parses valid Kick clip message', async () => {
    const res = await parseMessage(
      'https://kick.com/xqc/clips/clip_01M7KECPEW9P1Y63PHKN8KZ0W8 0:05 15s',
    );
    expect(res.success).toBe(true);
    expect(res.platform).toBe('kick');
    expect(res.urlType).toBe('clip');
    expect(res.request?.startTimeSeconds).toBe(5);
    expect(res.request?.durationSeconds).toBe(15);
  });

  it('successfully parses valid YouTube video message', async () => {
    const res = await parseMessage('https://www.youtube.com/watch?v=jNQXAC9IVRw 0:00 10s');
    expect(res.success).toBe(true);
    expect(res.platform).toBe('youtube');
    expect(res.urlType).toBe('video');
    expect(res.request?.startTimeSeconds).toBe(0);
    expect(res.request?.durationSeconds).toBe(10);
  });

  it('successfully routes batch sequential split request via parseMessage', async () => {
    const res = await parseMessage('https://www.twitch.tv/videos/2301982312 3 parts 15s');
    expect(res.success).toBe(true);
    expect(res.isBatch).toBe(true);
    expect(res.parserUsed).toBe('batch');
    expect(res.batchPlan?.totalParts).toBe(3);
    expect(res.batchPlan?.totalDurationSeconds).toBe(45);
    expect(res.platform).toBe('twitch');
    expect(res.urlType).toBe('vod');
  });

  it('successfully routes batch explicit range request via parseMessage', async () => {
    const res = await parseMessage(
      'https://kick.com/xqc/videos/01a1f59e-bb58-7ee4-a5ad-0a97dc718b1a 0:10-0:25, 0:40-0:55',
    );
    expect(res.success).toBe(true);
    expect(res.isBatch).toBe(true);
    expect(res.batchPlan?.type).toBe('ranges');
    expect(res.batchPlan?.totalParts).toBe(2);
    expect(res.platform).toBe('kick');
  });

  it('enforces early rejection on excessive batch parts via parseMessage', async () => {
    const res = await parseMessage('https://www.twitch.tv/videos/2301982312 8 parts 15s');
    expect(res.success).toBe(false);
    expect(res.error).toContain('Maximum allowed is 5 parts per batch');
  });

  it('parses live stream clipping requests ("last 30s", "clip last 15s", bare live URL)', async () => {
    const liveTwitch = await parseMessage('https://twitch.tv/tarik last 30s');
    expect(liveTwitch.success).toBe(true);
    expect(liveTwitch.platform).toBe('twitch');
    expect(liveTwitch.urlType).toBe('live');
    expect(liveTwitch.request?.durationSeconds).toBe(30);

    const liveKick = await parseMessage('https://kick.com/xqc clip last 15s');
    expect(liveKick.success).toBe(true);
    expect(liveKick.platform).toBe('kick');
    expect(liveKick.urlType).toBe('live');
    expect(liveKick.request?.durationSeconds).toBe(15);

    const bareLive = await parseMessage('twitch.tv/tarik 15s');
    expect(bareLive.success).toBe(true);
    expect(bareLive.urlType).toBe('live');
    expect(bareLive.sourceUrl).toBe('https://twitch.tv/tarik');
    expect(bareLive.request?.durationSeconds).toBe(15);

    const defaultLive = await parseMessage('https://twitch.tv/tarik');
    expect(defaultLive.success).toBe(true);
    expect(defaultLive.urlType).toBe('live');
    expect(defaultLive.request?.durationSeconds).toBe(30);
  });

  it('gracefully rejects batch and highlight requests on ongoing live stream URLs', async () => {
    const batchSplitLive = await parseMessage('https://twitch.tv/tarik 3 parts 10s');
    expect(batchSplitLive.success).toBe(false);
    expect(batchSplitLive.error).toContain('recorded VODs');

    const batchRangesLive = await parseMessage('https://kick.com/xqc 0:10-0:20, 0:30-0:40');
    expect(batchRangesLive.success).toBe(false);
    expect(batchRangesLive.error).toContain('live streams');

    const highlightLive = await parseMessage('https://twitch.tv/tarik highlights');
    expect(highlightLive.success).toBe(false);
    expect(highlightLive.error).toContain('Highlight detection scans recorded VODs');
  });
});

describe('Social-Ready Sizing & Aspect Ratio Extraction (Phase 11)', () => {
  it('recognizes vertical / Reels / Shorts phrasings as 9:16 without corrupting timestamps', async () => {
    const phrases = [
      'https://clips.twitch.tv/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk for ig reels',
      'https://www.twitch.tv/videos/2301982312 0:30 15s make vertical',
      'https://www.twitch.tv/videos/2301982312 1:20 20s youtube shorts size',
      'https://kick.com/xqc/clips/clip_01M7KECPEW9P1Y63PHKN8KZ0W8 9:16 tiktok ready',
      'https://www.twitch.tv/videos/2301982312 10s portrait 480p',
    ];

    for (const msg of phrases) {
      const res = await parseMessage(msg);
      expect(res.success).toBe(true);
      expect(res.request?.aspectRatio).toBe('9:16');
    }

    const withTime = await parseMessage(
      'https://www.twitch.tv/videos/2301982312 0:30 15s for ig reels',
    );
    expect(withTime.request?.startTimeSeconds).toBe(30);
    expect(withTime.request?.durationSeconds).toBe(15);
    expect(withTime.request?.aspectRatio).toBe('9:16');
  });

  it('recognizes square (1:1) and landscape (16:9) preferences across single, batch, and highlights', async () => {
    const sq = await parseMessage(
      'https://clips.twitch.tv/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk square',
    );
    expect(sq.success).toBe(true);
    expect(sq.request?.aspectRatio).toBe('1:1');

    const batchVert = await parseMessage(
      'https://www.twitch.tv/videos/2301982312 3 parts 10s vertical',
    );
    expect(batchVert.success).toBe(true);
    expect(batchVert.isBatch).toBe(true);
    expect(batchVert.batchPlan?.aspectRatio).toBe('9:16');
    expect(batchVert.aspectRatio).toBe('9:16');

    const hlVert = await parseMessage(
      'https://www.twitch.tv/videos/2301982312 top 3 highlights for reels',
    );
    expect(hlVert.success).toBe(true);
    expect(hlVert.isHighlight).toBe(true);
    expect(hlVert.aspectRatio).toBe('9:16');
  });

  it('does not confuse "short clip" or "04:03" timestamp with aspect ratios, while rejecting invalid ratios', async () => {
    expect(extractAspectRatio('make a short clip at 4:03').invalidSizeError).toBeUndefined();
    expect(extractAspectRatio('make a short clip at 4:03').aspectRatio).toBe('16:9');

    const invalid = await parseMessage(
      'https://clips.twitch.tv/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk size 21:9',
    );
    expect(invalid.success).toBe(false);
    expect(invalid.error).toContain('Unsupported size/aspect ratio');
  });
});
