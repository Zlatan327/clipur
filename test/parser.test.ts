import { describe, it, expect } from 'vitest';
import {
  parseTimestampToSeconds,
  extractUrls,
  parseDeterministic,
  parseMessage,
} from '../src/parser.js';
import { validateTwitchUrl } from '../src/schema.js';

describe('Twitch URL Validation & SSRF Prevention', () => {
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

  it('rejects non-Twitch domains (SSRF protection)', () => {
    expect(validateTwitchUrl('https://youtube.com/watch?v=12345').valid).toBe(false);
    expect(validateTwitchUrl('https://kick.com/streamer').valid).toBe(false);
    expect(validateTwitchUrl('https://evil-twitch.tv/clip/123').valid).toBe(false);
    expect(validateTwitchUrl('https://clips.twitch.tv.attacker.com/abc').valid).toBe(false);
  });

  it('rejects non-HTTP protocols', () => {
    expect(validateTwitchUrl('file:///etc/passwd').valid).toBe(false);
    expect(validateTwitchUrl('javascript:alert(1)').valid).toBe(false);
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
});

describe('Deterministic Message Parser', () => {
  const clipUrl = 'https://clips.twitch.tv/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk';
  const vodUrl = 'https://www.twitch.tv/videos/2301982312';

  it('handles bare clip URLs with safe defaults (0s start, 30s duration, 720p)', () => {
    const result = parseDeterministic(clipUrl, clipUrl);
    expect(result).not.toBeNull();
    expect(result?.startTimeSeconds).toBe(0);
    expect(result?.durationSeconds).toBe(30);
    expect(result?.quality).toBe('720p');
  });

  it('extracts start time and duration: "0:30 15s"', () => {
    const result = parseDeterministic(`${clipUrl} 0:30 15s`, clipUrl);
    expect(result).not.toBeNull();
    expect(result?.startTimeSeconds).toBe(30);
    expect(result?.durationSeconds).toBe(15);
  });

  it('extracts "from 1:20 for 45s"', () => {
    const result = parseDeterministic(`${vodUrl} from 1:20 for 45s`, vodUrl);
    expect(result).not.toBeNull();
    expect(result?.startTimeSeconds).toBe(80);
    expect(result?.durationSeconds).toBe(45);
  });

  it('enforces duration clamp (min 5s, max 60s)', () => {
    const lowResult = parseDeterministic(`${clipUrl} from 0:10 for 2s`, clipUrl);
    expect(lowResult?.durationSeconds).toBe(5);

    const highResult = parseDeterministic(`${clipUrl} from 0:10 for 120s`, clipUrl);
    expect(highResult?.durationSeconds).toBe(60);
  });

  it('parses URL query timestamps ?t=1h2m3s', () => {
    const urlWithT = 'https://www.twitch.tv/videos/2301982312?t=1h2m3s';
    const result = parseDeterministic(urlWithT, urlWithT);
    expect(result?.startTimeSeconds).toBe(3723);
  });

  it('extracts requested quality presets', () => {
    const resultBest = parseDeterministic(`${clipUrl} 10 20 best`, clipUrl);
    expect(resultBest?.quality).toBe('best');

    const result480 = parseDeterministic(`${clipUrl} 10 20 480p`, clipUrl);
    expect(result480?.quality).toBe('480p');
  });
});

describe('Full parseMessage Pipeline', () => {
  it('rejects messages without any links', async () => {
    const res = await parseMessage('hello can you clip something for me?');
    expect(res.success).toBe(false);
    expect(res.error).toContain('No link found');
  });

  it('rejects messages with non-Twitch links', async () => {
    const res = await parseMessage('check this out https://youtube.com/watch?v=123');
    expect(res.success).toBe(false);
    expect(res.error).toContain('only supports official Twitch links');
  });

  it('successfully parses valid Twitch clip message', async () => {
    const res = await parseMessage(
      'https://clips.twitch.tv/AlertWimpyDogeBCouch-u7VJ1kXWw72CzBhk 0:15 20s',
    );
    expect(res.success).toBe(true);
    expect(res.urlType).toBe('clip');
    expect(res.request?.startTimeSeconds).toBe(15);
    expect(res.request?.durationSeconds).toBe(20);
  });
});
