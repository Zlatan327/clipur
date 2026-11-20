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
  ClipRequest,
  ClipRequestSchema,
  UrlType,
  Platform,
  validateMediaUrl,
  QualityPreset,
} from './schema.js';
import { logger } from './logger.js';

export interface ParseResult {
  success: boolean;
  request?: ClipRequest;
  platform?: Platform;
  urlType?: UrlType;
  error?: string;
  parserUsed?: 'deterministic' | 'llm' | 'default';
}

/** Parses timestamp strings into total seconds. Supports "01:23:45", "12:34", "1h2m3s", "45s", "120". */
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

  // Format: 1h20m30s / 2m15s / 45s
  const hmsRegex = /^(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?$/;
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

  // Remove the URL from the text to isolate instructions
  const textWithoutUrl = text.replace(validatedUrl, '').trim();
  const quality = extractQuality(textWithoutUrl);

  // If there are no additional instructions, use defaults
  if (!textWithoutUrl) {
    return {
      sourceUrl: validatedUrl,
      platform,
      startTimeSeconds: urlTimestampSeconds,
      durationSeconds: 30,
      quality,
    };
  }

  // Pattern: "from <start> for <duration>"
  const fromForMatch = textWithoutUrl.match(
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
      };
    }
  }

  // Pattern: "<start> <duration>" e.g. "0:30 15s" or "10 20"
  const tokens = textWithoutUrl.split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length >= 1) {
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

  // 3. Try deterministic parser first (fast-path)
  const deterministicCandidate = parseDeterministic(text, validUrl, platform);
  let rawRequest: ClipRequest | null = deterministicCandidate;
  let parserUsed: 'deterministic' | 'llm' | 'default' = deterministicCandidate
    ? 'deterministic'
    : 'default';

  // 4. If deterministic parser did not match structured tokens and LLM is available, use LLM
  const remainingText = text.replace(validUrl, '').trim();
  if (!deterministicCandidate && remainingText && geminiApiKey) {
    const llmCandidate = await parseWithLLM(text, validUrl, platform, geminiApiKey);
    if (llmCandidate) {
      rawRequest = llmCandidate;
      parserUsed = 'llm';
    }
  }

  // 5. If still no candidate, fallback to standard defaults
  if (!rawRequest) {
    rawRequest = {
      sourceUrl: validUrl,
      platform,
      startTimeSeconds: 0,
      durationSeconds: 30,
      quality: '720p',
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
    platform,
    urlType,
    parserUsed,
  };
}
