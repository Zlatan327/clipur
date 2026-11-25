/**
 * Message Parser for Clipur.
 *
 * Implements a hybrid extraction pipeline supporting Twitch, Kick, and YouTube:
 * 1. URL extraction & strict domain validation (Twitch, Kick, YouTube).
 * 2. Deterministic regex fast-path for common patterns (e.g. "0:30 for 15s", "start 10 duration 20").
 * 3. Structured LLM fallback (Gemini) for natural language when an API key is available.
 * 4. Final Zod schema validation ensuring all constraints are strictly enforced.
 */

import { GoogleGenAI, Type } from '@google/genai';
import {
  AspectRatio,
  ClipRequest,
  ClipRequestSchema,
  UrlType,
  Platform,
  validateMediaUrl,
  QualityPreset,
} from './schema.js';
import { BatchPlan, parseBatchInstructions } from './batch.js';
import { detectHighlightRequest } from './highlights.js';
import { logger } from './logger.js';

export interface ParseResult {
  success: boolean;
  isBatch?: boolean;
  batchPlan?: BatchPlan;
  isHighlight?: boolean;
  highlightCount?: number;
  autoClip?: boolean;
  aspectRatio?: AspectRatio;
  request?: ClipRequest;
  sourceUrl?: string;
  platform?: Platform;
  urlType?: UrlType;
  error?: string;
  parserUsed?: 'deterministic' | 'llm' | 'default' | 'batch' | 'highlight';
}

/** Strips a validated URL (with or without scheme/trailing slash) from user text. */
function stripUrlFromText(text: string, validatedUrl: string): string {
  const withoutScheme = validatedUrl.replace(/^https?:\/\//i, '');
  const withoutTrailingSlash = withoutScheme.replace(/\/+$/, '');
  return text
    .replace(validatedUrl, '')
    .replace(withoutScheme, '')
    .replace(withoutTrailingSlash, '')
    .trim();
}

/** Parses timestamp strings into total seconds. Supports "01:23:45", "12:34", "1h2m3s", "45s", "10secs", "120". */
export function parseTimestampToSeconds(input: string): number | null {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return null;

  // Format: 01:23:45 or 12:34
  if (trimmed.includes(':')) {
    const parts = trimmed.split(':').map((p) => Number(p));
    if (parts.some((p) => isNaN(p) || p < 0)) return null;

    if (parts.length === 3) {
      const [hours = 0, minutes = 0, seconds = 0] = parts;
      return hours * 3600 + minutes * 60 + seconds;
    }
    if (parts.length === 2) {
      const [minutes = 0, seconds = 0] = parts;
      return minutes * 60 + seconds;
    }
    return null;
  }

  // Format: 1h20m30s / 2m15s / 45s / 10secs / 10sec / 10second / 10seconds
  const hmsRegex =
    /^(?:(\d+)\s*(?:h|hr|hrs|hours?))?\s*(?:(\d+)\s*(?:m|min|mins|minutes?))?\s*(?:(\d+)\s*(?:s|sec|secs|seconds?))?$/;
  const hmsMatch = trimmed.match(hmsRegex);
  if (hmsMatch && (hmsMatch[1] || hmsMatch[2] || hmsMatch[3])) {
    const hours = hmsMatch[1] ? parseInt(hmsMatch[1], 10) : 0;
    const minutes = hmsMatch[2] ? parseInt(hmsMatch[2], 10) : 0;
    const seconds = hmsMatch[3] ? parseInt(hmsMatch[3], 10) : 0;
    return hours * 3600 + minutes * 60 + seconds;
  }

  // Format: raw integer or float seconds
  const numeric = Number(trimmed);
  if (!isNaN(numeric) && numeric >= 0) {
    return Math.floor(numeric);
  }

  return null;
}

/** Extracts candidate URLs from message text, including bare domains without http(s). */
export function extractUrls(text: string): string[] {
  // 1. Matches standard http(s) URLs
  const urlRegex = /https?:\/\/[^\s<>"'{}|\\^`[\]]+/gi;
  const urls = text.match(urlRegex) || [];
  if (urls.length > 0) return urls;

  // 2. Matches bare URLs for supported platforms
  const bareRegex =
    /(?:^|\s)((?:clips\.twitch\.tv|twitch\.tv|www\.twitch\.tv|m\.twitch\.tv|kick\.com|www\.kick\.com|youtube\.com|www\.youtube\.com|m\.youtube\.com|youtu\.be)\/[^\s<>"'{}|\\^`[\]]+)/gi;
  const bareMatches: string[] = [];
  let m;
  while ((m = bareRegex.exec(text)) !== null) {
    if (m[1]) {
      bareMatches.push(`https://${m[1]}`);
    }
  }
  return bareMatches;
}

/** Extracts quality preference if mentioned in text. */
export function extractQuality(text: string): QualityPreset {
  const lower = text.toLowerCase();
  if (
    lower.includes('1080p') ||
    lower.includes('best') ||
    lower.includes('max') ||
    lower.includes('highest')
  ) {
    return 'best';
  }
  if (lower.includes('480p')) return '480p';
  if (lower.includes('360p')) return '360p';
  return '720p'; // default
}

/**
 * Extracts optional social-ready aspect ratio ("9:16", "vertical", "ig reels", "youtube shorts", "1:1", "square")
 * and returns the remaining text with sizing tokens stripped cleanly.
 */
export function extractAspectRatio(text: string): {
  aspectRatio: AspectRatio;
  cleanedText: string;
  invalidSizeError?: string;
} {
  // Flag explicit unsupported aspect ratios (without catching mm:ss timestamps like 1:20 or 4:03)
  const unsupportedMatch = text.match(
    /\b(?:(?:aspect(?:\s*ratio)?|size|crop)\s*(?:to|of|:)?\s*(21:9|4:3|4:5|3:4|ultrawide)|(21:9|4:5|ultrawide))\b/i,
  );
  if (unsupportedMatch) {
    return {
      aspectRatio: '16:9',
      cleanedText: text,
      invalidSizeError:
        'Unsupported size/aspect ratio requested. Supported formats: 9:16 (vertical / Reels / Shorts), 1:1 (square), or 16:9 (original).',
    };
  }

  let aspectRatio: AspectRatio = '16:9';

  const verticalRegex =
    /\b(?:make\s+(?:it\s+)?)?(?:for\s+)?(?:(?:ig|instagram|fb|facebook)\s*reels?|ig\s*ready|instagram\s*ready|(?:yt|youtube)\s*shorts?|reels?\s*(?:size|format|ready)?|shorts?\s*(?:size|format|ready)|tiktok(?:\s*(?:size|format|ready))?|9\s*[:x]\s*16|vertical|portrait|phone\s*size)\b/gi;
  const squareRegex =
    /\b(?:make\s+(?:it\s+)?)?(?:for\s+)?(?:1\s*[:x]\s*1|square(?:\s*(?:size|format|crop))?|(?:ig|instagram)\s*post)\b/gi;
  const landscapeRegex = /\b(?:for\s+)?(?:16\s*[:x]\s*9|landscape|widescreen|horizontal)\b/gi;

  let cleanedText = text;

  if (verticalRegex.test(cleanedText)) {
    aspectRatio = '9:16';
    cleanedText = cleanedText.replace(verticalRegex, ' ');
  } else if (squareRegex.test(cleanedText)) {
    aspectRatio = '1:1';
    cleanedText = cleanedText.replace(squareRegex, ' ');
  } else if (landscapeRegex.test(cleanedText)) {
    aspectRatio = '16:9';
    cleanedText = cleanedText.replace(landscapeRegex, ' ');
  }

  // Strip stray connector words left by phrase removal ("make it", "size", "format")
  cleanedText = cleanedText
    .replace(/\b(?:make\s+it|ready\s+for)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return { aspectRatio, cleanedText };
}

/**
 * Deterministic parser for standard structured messages across platforms.
 */
export function parseDeterministic(
  text: string,
  validatedUrl: string,
  platform: Platform = 'twitch',
): ClipRequest | null {
  // Check if URL has timestamp query param like ?t=1h2m3s, ?t=45s, or ?start=30
  let urlTimestampSeconds = 0;
  try {
    const parsedUrl = new URL(validatedUrl);
    const tParam = parsedUrl.searchParams.get('t') || parsedUrl.searchParams.get('start');
    if (tParam) {
      const parsedSeconds = parseTimestampToSeconds(tParam);
      if (parsedSeconds !== null && parsedSeconds >= 0) {
        urlTimestampSeconds = parsedSeconds;
      }
    }
  } catch {
    // Ignore URL parse error
  }

  // Remove the URL from the text to isolate instructions (handles both full and bare URLs)
  let textWithoutUrl = stripUrlFromText(text, validatedUrl);
  const { aspectRatio, cleanedText } = extractAspectRatio(textWithoutUrl);
  textWithoutUrl = cleanedText;
  const quality = extractQuality(textWithoutUrl);

  // Remove quality tokens from instruction text so they don't get mixed with times
  textWithoutUrl = textWithoutUrl
    .replace(/\b(?:best|1080p|720p|480p|360p|max|highest)\b/gi, '')
    .trim();

  // If there are no additional instructions, use defaults
  if (!textWithoutUrl) {
    return {
      sourceUrl: validatedUrl,
      platform,
      startTimeSeconds: urlTimestampSeconds,
      durationSeconds: 30,
      quality,
      aspectRatio,
    };
  }

  // Normalize multi-word units like "10 secs", "10 seconds", "5 mins", "1 hour" into "10s", "5m", "1h"
  const normalized = textWithoutUrl
    .replace(/(\d+)\s*(?:secs?|seconds?)\b/gi, '$1s')
    .replace(/(\d+)\s*(?:mins?|minutes?)\b/gi, '$1m')
    .replace(/(\d+)\s*(?:hrs?|hours?)\b/gi, '$1h')
    .trim();

  // 1. Pattern: "from <start> for <duration>" or "start <start> duration <duration>"
  const fromForMatch = normalized.match(
    /(?:from|start(?:ing)?\s*(?:at)?)\s*([\d:hms]+)\s*(?:for|duration|length)?\s*([\d:hms]+)?/i,
  );
  if (fromForMatch) {
    const startStr = fromForMatch[1];
    const durStr = fromForMatch[2];

    const start = startStr ? parseTimestampToSeconds(startStr) : null;
    const duration = durStr ? parseTimestampToSeconds(durStr) : null;

    if (start !== null) {
      return {
        sourceUrl: validatedUrl,
        platform,
        startTimeSeconds: start,
        durationSeconds: duration !== null ? Math.min(Math.max(duration, 5), 60) : 30,
        quality,
        aspectRatio,
      };
    }
  }

  // 2. Pattern: "<duration> from <start>" or "<duration> at <start>" e.g. "10s at 1:20"
  const durAtStartMatch = normalized.match(
    /^([\d:hms]+)\s*(?:at|from|start(?:ing)?\s*(?:at)?)\s*([\d:hms]+)/i,
  );
  if (durAtStartMatch && durAtStartMatch[1] && durAtStartMatch[2]) {
    const dur = parseTimestampToSeconds(durAtStartMatch[1]);
    const start = parseTimestampToSeconds(durAtStartMatch[2]);
    if (dur !== null && start !== null) {
      return {
        sourceUrl: validatedUrl,
        platform,
        startTimeSeconds: start,
        durationSeconds: Math.min(Math.max(dur, 5), 60),
        quality,
        aspectRatio,
      };
    }
  }

  // 3. Pattern: explicit duration only e.g. "for 10s", "duration 15s", "length 20s", "last 30s"
  const explicitDurationMatch = normalized.match(
    /(?:for|duration|length|last|clip\s*last)\s*([\d:hms]+)/i,
  );
  if (explicitDurationMatch && explicitDurationMatch[1]) {
    const dur = parseTimestampToSeconds(explicitDurationMatch[1]);
    if (dur !== null) {
      return {
        sourceUrl: validatedUrl,
        platform,
        startTimeSeconds: urlTimestampSeconds,
        durationSeconds: Math.min(Math.max(dur, 5), 60),
        quality,
        aspectRatio,
      };
    }
  }

  // 4. Token-based matching: split by whitespace
  const tokens = normalized.split(/\s+/).filter((t) => t.length > 0);

  // Case: Single token e.g. "10s", "1:20", "45", "10secs"
  if (tokens.length === 1) {
    const token = tokens[0]!;

    // If it contains a colon e.g. "1:20" or "0:30", it's a start timestamp
    if (token.includes(':')) {
      const parsedStart = parseTimestampToSeconds(token);
      if (parsedStart !== null) {
        return {
          sourceUrl: validatedUrl,
          platform,
          startTimeSeconds: parsedStart,
          durationSeconds: 30,
          quality,
          aspectRatio,
        };
      }
    }

    // If it ends with 's' or has explicit second/minute unit (e.g. "10s", "45s", "1m")
    if (token.endsWith('s') || token.endsWith('m') || token.endsWith('h')) {
      const parsedVal = parseTimestampToSeconds(token);
      if (parsedVal !== null) {
        // Single duration specification: clips for N seconds from urlTimestampSeconds
        return {
          sourceUrl: validatedUrl,
          platform,
          startTimeSeconds: urlTimestampSeconds,
          durationSeconds: Math.min(Math.max(parsedVal, 5), 60),
          quality,
          aspectRatio,
        };
      }
    }

    // Raw number without unit: e.g. "15" -> treat as duration if <= 60, otherwise start
    const numeric = Number(token);
    if (!isNaN(numeric) && numeric >= 0) {
      if (numeric <= 60 && urlTimestampSeconds === 0) {
        // User typed e.g. "<url> 15" -> 15 second clip
        return {
          sourceUrl: validatedUrl,
          platform,
          startTimeSeconds: 0,
          durationSeconds: Math.min(Math.max(numeric, 5), 60),
          quality,
          aspectRatio,
        };
      } else {
        return {
          sourceUrl: validatedUrl,
          platform,
          startTimeSeconds: Math.floor(numeric),
          durationSeconds: 30,
          quality,
          aspectRatio,
        };
      }
    }
  }

  // Case: Two or more tokens e.g. "0:30 15s", "10 20", "1:20 30"
  if (tokens.length >= 2) {
    const firstToken = tokens[0];
    const secondToken = tokens[1];

    if (firstToken) {
      const parsedStart = parseTimestampToSeconds(firstToken);
      if (parsedStart !== null) {
        let parsedDuration = 30;
        if (secondToken) {
          const dur = parseTimestampToSeconds(secondToken);
          if (dur !== null) {
            parsedDuration = Math.min(Math.max(dur, 5), 60);
          }
        }
        return {
          sourceUrl: validatedUrl,
          platform,
          startTimeSeconds: parsedStart,
          durationSeconds: parsedDuration,
          quality,
          aspectRatio,
        };
      }
    }
  }

  return null;
}

/**
 * Structured LLM Parser using Gemini.
 * Extracts start time, duration, quality, and optional title from natural language.
 */
export async function parseWithLLM(
  text: string,
  validatedUrl: string,
  platform: Platform,
  apiKey: string,
): Promise<ClipRequest | null> {
  try {
    const ai = new GoogleGenAI({ vertexai: false, apiKey });

    const prompt = `Extract clipping parameters from this user request:
User Message: "${text}"
Validated Media URL: "${validatedUrl}"
Platform: "${platform}"

Rules:
- startTimeSeconds: Start offset in seconds (non-negative number). If not specified or if it's a clip, use 0.
- durationSeconds: Length of clip in seconds (integer between 5 and 60). Default to 30 if not specified.
- quality: One of "best", "720p", "480p", "360p". Default to "720p".
- aspectRatio: One of "16:9" (default), "9:16" (vertical/Reels/Shorts/TikTok), "1:1" (square).
- title: Optional short title if requested by user, max 100 characters.`;

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            startTimeSeconds: { type: Type.NUMBER, description: 'Start time in seconds' },
            durationSeconds: { type: Type.NUMBER, description: 'Duration in seconds (5-60)' },
            quality: {
              type: Type.STRING,
              enum: ['best', '720p', '480p', '360p'],
              description: 'Video quality preference',
            },
            aspectRatio: {
              type: Type.STRING,
              enum: ['16:9', '9:16', '1:1'],
              description: 'Output video aspect ratio',
            },
            title: {
              type: Type.STRING,
              description: 'Optional title for the clip',
              nullable: true,
            },
          },
          required: ['startTimeSeconds', 'durationSeconds', 'quality'],
        },
      },
    });

    const responseText = response.text;
    if (!responseText) return null;

    const rawJson = JSON.parse(responseText) as Record<string, unknown>;
    const rawRatio = rawJson['aspectRatio'];
    const parsedRatio: AspectRatio =
      rawRatio === '9:16' || rawRatio === '1:1' || rawRatio === '16:9'
        ? rawRatio
        : extractAspectRatio(text).aspectRatio;

    return {
      sourceUrl: validatedUrl,
      platform,
      startTimeSeconds:
        typeof rawJson['startTimeSeconds'] === 'number' ? rawJson['startTimeSeconds'] : 0,
      durationSeconds:
        typeof rawJson['durationSeconds'] === 'number'
          ? Math.min(Math.max(rawJson['durationSeconds'], 5), 60)
          : 30,
      quality: (rawJson['quality'] as QualityPreset) || '720p',
      aspectRatio: parsedRatio,
      title: typeof rawJson['title'] === 'string' ? rawJson['title'] : undefined,
    };
  } catch (error) {
    logger.warn('LLM parsing failed, falling back to defaults', {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Main message parsing entrypoint.
 */
export async function parseMessage(text: string, geminiApiKey?: string): Promise<ParseResult> {
  // 1. Extract URLs from message
  const rawUrls = extractUrls(text);
  if (rawUrls.length === 0) {
    return {
      success: false,
      error:
        '❌ No link found. Please send a Twitch, Kick, or YouTube link (e.g. https://clips.twitch.tv/... or https://kick.com/.../clips/...).',
    };
  }

  // 2. Validate URL against security allowlist across platforms
  let validatedInfo: { valid: boolean; url?: string; platform?: Platform; type?: UrlType } = {
    valid: false,
  };
  for (const url of rawUrls) {
    const res = validateMediaUrl(url);
    if (res.valid && res.url && res.platform && res.type) {
      validatedInfo = res;
      break;
    }
  }

  if (
    !validatedInfo.valid ||
    !validatedInfo.url ||
    !validatedInfo.platform ||
    !validatedInfo.type
  ) {
    return {
      success: false,
      error: '❌ Invalid URL. Clipur supports official Twitch, Kick, and YouTube links.',
    };
  }

  const { url: validUrl, platform, type: urlType } = validatedInfo;

  // Extract URL timestamp query param like ?t=1h2m3s
  let urlTimestampSeconds = 0;
  try {
    const parsedUrl = new URL(validUrl);
    const tParam = parsedUrl.searchParams.get('t') || parsedUrl.searchParams.get('start');
    if (tParam) {
      const parsed = parseTimestampToSeconds(tParam);
      if (parsed !== null && parsed >= 0) urlTimestampSeconds = parsed;
    }
  } catch {
    // Ignore URL parse error
  }

  const remainingText = stripUrlFromText(text, validUrl);

  // Check requested aspect ratio early across all modes
  const aspectCheck = extractAspectRatio(remainingText);
  if (aspectCheck.invalidSizeError) {
    return {
      success: false,
      error: `❌ ${aspectCheck.invalidSizeError}`,
    };
  }
  const requestedAspectRatio = aspectCheck.aspectRatio;

  // 3. Check for Batch / Series Request
  const batchResult = parseBatchInstructions(remainingText, urlTimestampSeconds);
  if (batchResult.isBatch) {
    if (urlType === 'live') {
      return {
        success: false,
        error:
          '❌ Batch splitting and time-range series are only supported for recorded VODs, not ongoing live streams. Try clipping the last 30s instead!',
      };
    }
    if (batchResult.error) {
      return {
        success: false,
        error: `❌ ${batchResult.error}`,
      };
    }
    if (batchResult.plan) {
      return {
        success: true,
        isBatch: true,
        batchPlan: batchResult.plan,
        aspectRatio: batchResult.plan.aspectRatio,
        sourceUrl: validUrl,
        platform,
        urlType,
        parserUsed: 'batch',
      };
    }
  }

  // 4. Check for Highlight / Hype Detection Mode
  const highlightInfo = detectHighlightRequest(aspectCheck.cleanedText);
  if (highlightInfo.isHighlight) {
    if (urlType === 'live') {
      return {
        success: false,
        error:
          '❌ Highlight detection scans recorded VODs. For an ongoing live stream, try clipping the last 30s directly (e.g. "last 30s").',
      };
    }
    return {
      success: true,
      isHighlight: true,
      highlightCount: highlightInfo.requestedCount,
      autoClip: highlightInfo.autoClip,
      aspectRatio: requestedAspectRatio,
      sourceUrl: validUrl,
      platform,
      urlType,
      parserUsed: 'highlight',
    };
  }

  // 5. Try deterministic parser first (fast-path)
  const deterministicCandidate = parseDeterministic(text, validUrl, platform);
  let rawRequest: ClipRequest | null = deterministicCandidate;
  let parserUsed: 'deterministic' | 'llm' | 'default' | 'batch' = deterministicCandidate
    ? 'deterministic'
    : 'default';

  // 5. If deterministic parser did not match structured tokens and LLM is available, use LLM
  if (!deterministicCandidate && remainingText && geminiApiKey) {
    const llmCandidate = await parseWithLLM(text, validUrl, platform, geminiApiKey);
    if (llmCandidate) {
      rawRequest = llmCandidate;
      parserUsed = 'llm';
    }
  }

  // 6. If still no candidate, fallback to standard defaults
  if (!rawRequest) {
    rawRequest = {
      sourceUrl: validUrl,
      platform,
      startTimeSeconds: 0,
      durationSeconds: 30,
      quality: '720p',
      aspectRatio: requestedAspectRatio,
    };
    parserUsed = 'default';
  }

  // 6. Hard validation through Zod schema (never trust LLM or regex blindly)
  const validationResult = ClipRequestSchema.safeParse(rawRequest);
  if (!validationResult.success) {
    const firstIssue = validationResult.error.issues[0]?.message || 'Invalid parameters.';
    return {
      success: false,
      error: `❌ ${firstIssue}`,
    };
  }

  return {
    success: true,
    request: validationResult.data,
    sourceUrl: validUrl,
    platform,
    urlType,
    parserUsed,
  };
}
