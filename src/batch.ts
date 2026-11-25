/**
 * Batch & Series Clipper Planner for Clipur (Phase 7).
 *
 * Implements pure-function parsing, range planning, and constraint validation:
 * 1. Style A: Explicit ranges (e.g. "0:10-0:25, 0:40-0:55")
 * 2. Style B: Split into N equal parts (e.g. "3 parts 15s", "split 4 parts of 10s")
 * 3. Enforces strict bounds: max 5 parts, 5s-60s per part, max 180s total batch duration.
 */

import { parseTimestampToSeconds, extractQuality, extractAspectRatio } from './parser.js';
import { AspectRatio, QualityPreset } from './schema.js';

export const MAX_BATCH_PARTS = 5;
export const MAX_TOTAL_BATCH_DURATION_SECONDS = 180;
export const MIN_PART_DURATION_SECONDS = 5;
export const MAX_PART_DURATION_SECONDS = 60;

export interface BatchPartPlan {
  partIndex: number; // 1-based index
  startTimeSeconds: number;
  durationSeconds: number;
  endTimeSeconds: number;
}

export interface BatchPlan {
  type: 'split' | 'ranges';
  totalParts: number;
  totalDurationSeconds: number;
  parts: BatchPartPlan[];
  quality: QualityPreset;
  aspectRatio: AspectRatio;
}

export interface BatchParseResult {
  isBatch: boolean;
  plan?: BatchPlan;
  error?: string;
}

/**
 * Parses a single timestamp range string (e.g. "0:10-0:25", "1:20 to 1:40", "10s-25s").
 */
export function parseSingleRange(
  rangeStr: string,
): { start: number; end: number; duration: number } | null {
  const cleaned = rangeStr.replace(/[\[\]()]/g, '').trim();
  const match = cleaned.match(/^([\d:hms]+)\s*(?:-|to)\s*([\d:hms]+)$/i);
  if (!match || !match[1] || !match[2]) {
    return null;
  }

  const start = parseTimestampToSeconds(match[1]);
  const end = parseTimestampToSeconds(match[2]);

  if (start === null || end === null || end <= start) {
    return null;
  }

  const duration = end - start;
  return { start, end, duration };
}

/**
 * Plans a sequential split into N equal parts.
 */
export function planSequentialSplit(
  count: number,
  partDuration: number,
  startOffset = 0,
  quality: QualityPreset = '720p',
  aspectRatio: AspectRatio = '16:9',
): BatchPlan {
  const parts: BatchPartPlan[] = [];
  const clampedDuration = Math.min(
    Math.max(partDuration, MIN_PART_DURATION_SECONDS),
    MAX_PART_DURATION_SECONDS,
  );

  for (let i = 0; i < count; i++) {
    const start = startOffset + i * clampedDuration;
    const end = start + clampedDuration;
    parts.push({
      partIndex: i + 1,
      startTimeSeconds: start,
      durationSeconds: clampedDuration,
      endTimeSeconds: end,
    });
  }

  return {
    type: 'split',
    totalParts: count,
    totalDurationSeconds: count * clampedDuration,
    parts,
    quality,
    aspectRatio,
  };
}

/**
 * Plans a batch job from explicit comma-separated time ranges.
 */
export function planExplicitRanges(
  rawRanges: string[],
  quality: QualityPreset = '720p',
  aspectRatio: AspectRatio = '16:9',
): BatchPlan | null {
  const parts: BatchPartPlan[] = [];

  for (let i = 0; i < rawRanges.length; i++) {
    const parsed = parseSingleRange(rawRanges[i]!);
    if (!parsed) {
      return null;
    }

    const clampedDuration = Math.min(
      Math.max(parsed.duration, MIN_PART_DURATION_SECONDS),
      MAX_PART_DURATION_SECONDS,
    );
    parts.push({
      partIndex: i + 1,
      startTimeSeconds: parsed.start,
      durationSeconds: clampedDuration,
      endTimeSeconds: parsed.start + clampedDuration,
    });
  }

  if (parts.length === 0) return null;

  const totalDurationSeconds = parts.reduce((acc, p) => acc + p.durationSeconds, 0);

  return {
    type: 'ranges',
    totalParts: parts.length,
    totalDurationSeconds,
    parts,
    quality,
    aspectRatio,
  };
}

/**
 * Validates that a planned batch meets all production resource constraints.
 */
export function validateBatchPlan(plan: BatchPlan): { valid: boolean; error?: string } {
  if (plan.totalParts < 1) {
    return { valid: false, error: 'A batch must contain at least 1 part.' };
  }

  if (plan.totalParts > MAX_BATCH_PARTS) {
    return {
      valid: false,
      error: `Too many parts requested (${plan.totalParts}). Maximum allowed is ${MAX_BATCH_PARTS} parts per batch.`,
    };
  }

  if (plan.totalDurationSeconds > MAX_TOTAL_BATCH_DURATION_SECONDS) {
    return {
      valid: false,
      error: `Total batch duration (${plan.totalDurationSeconds}s) exceeds the maximum allowed ${MAX_TOTAL_BATCH_DURATION_SECONDS}s (3 minutes).`,
    };
  }

  for (const part of plan.parts) {
    if (part.durationSeconds < MIN_PART_DURATION_SECONDS) {
      return {
        valid: false,
        error: `Part ${part.partIndex} duration (${part.durationSeconds}s) is shorter than minimum ${MIN_PART_DURATION_SECONDS}s.`,
      };
    }
    if (part.durationSeconds > MAX_PART_DURATION_SECONDS) {
      return {
        valid: false,
        error: `Part ${part.partIndex} duration (${part.durationSeconds}s) exceeds maximum ${MAX_PART_DURATION_SECONDS}s.`,
      };
    }
  }

  return { valid: true };
}

/**
 * Detects whether instruction text contains a batch request and generates a validated BatchPlan.
 */
export function parseBatchInstructions(
  textWithoutUrl: string,
  urlTimestampSeconds = 0,
): BatchParseResult {
  const trimmed = textWithoutUrl.trim();
  if (!trimmed) {
    return { isBatch: false };
  }

  const { aspectRatio, cleanedText: withoutRatio } = extractAspectRatio(trimmed);
  const quality = extractQuality(withoutRatio);

  // Remove quality tokens
  const textCleaned = withoutRatio
    .replace(/\b(?:best|1080p|720p|480p|360p|max|highest)\b/gi, '')
    .trim();

  // ── Style 1 (High Precedence): Explicit Ranges ─────────────────────
  // Look for patterns like "0:05-0:15", "0:05 to 0:15", "0:05 - 0:15", "[0:05-0:15]"
  // Handles requests like:
  // "0:05-0:15, 0:25-0:35"
  // "2 parts 0:05-0:15, 0:25-0:35"
  // "2 parts: 0:05-0:15, 0:25-0:35"
  // "[0:10-0:20] [0:30-0:40]"
  const rangePattern = /([\d:hms]+)\s*(?:-|to)\s*([\d:hms]+)/gi;
  const foundRanges: string[] = [];
  let rm: RegExpExecArray | null;
  while ((rm = rangePattern.exec(textCleaned)) !== null) {
    if (rm[1] && rm[2]) {
      foundRanges.push(`${rm[1]}-${rm[2]}`);
    }
  }

  if (
    foundRanges.length >= 2 ||
    (foundRanges.length === 1 &&
      (textCleaned.includes(',') || textCleaned.toLowerCase().includes('part')))
  ) {
    const plan = planExplicitRanges(foundRanges, quality, aspectRatio);
    if (plan) {
      const validation = validateBatchPlan(plan);
      if (!validation.valid) {
        return { isBatch: true, error: validation.error };
      }
      return { isBatch: true, plan };
    }
  }

  // ── Style 2: Split into N equal parts ───────────────────────────────
  // Examples:
  // "3 parts 15s", "split 4 parts of 10secs", "from 1:00 split 3 parts 15s"
  // "every 20s for 3 parts"
  const splitMatch = textCleaned.match(
    /(?:from\s*([\d:hms]+)\s*)?(?:split\s*(?:into)?\s*)?(\d+)\s*(?:parts?|clips?|pieces?)\s*(?:of\s*)?([\d:hms]+)/i,
  );
  if (splitMatch && splitMatch[2] && splitMatch[3]) {
    const startStr = splitMatch[1];
    const count = parseInt(splitMatch[2], 10);
    const duration = parseTimestampToSeconds(splitMatch[3]);

    if (count > 0 && duration !== null) {
      const startOffset = startStr
        ? (parseTimestampToSeconds(startStr) ?? urlTimestampSeconds)
        : urlTimestampSeconds;
      const plan = planSequentialSplit(count, duration, startOffset, quality, aspectRatio);
      const validation = validateBatchPlan(plan);
      if (!validation.valid) {
        return { isBatch: true, error: validation.error };
      }
      return { isBatch: true, plan };
    }
  }

  // Alternative split phrasing: "every 15s for 3 parts"
  const everyMatch = textCleaned.match(
    /(?:from\s*([\d:hms]+)\s*)?every\s*([\d:hms]+)\s*(?:for\s*)?(\d+)\s*parts?/i,
  );
  if (everyMatch && everyMatch[2] && everyMatch[3]) {
    const startStr = everyMatch[1];
    const duration = parseTimestampToSeconds(everyMatch[2]);
    const count = parseInt(everyMatch[3], 10);

    if (count > 0 && duration !== null) {
      const startOffset = startStr
        ? (parseTimestampToSeconds(startStr) ?? urlTimestampSeconds)
        : urlTimestampSeconds;
      const plan = planSequentialSplit(count, duration, startOffset, quality, aspectRatio);
      const validation = validateBatchPlan(plan);
      if (!validation.valid) {
        return { isBatch: true, error: validation.error };
      }
      return { isBatch: true, plan };
    }
  }

  return { isBatch: false };
}
