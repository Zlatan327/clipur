/**
 * Electrifying-Moment & Highlight Detection Engine for Clipur (Phase 11 Two-Stage Pipeline).
 *
 * Stage 1 — Cheap Objective Shortlist Generation:
 * - Bounded multi-offset Twitch VOD GQL sampling (capped at MAX_CHAT_PAGES = 12).
 * - Measures per-window message velocity (msgs/sec) relative to the VOD's own median baseline.
 * - Filters out intros, command spam, and flat windows below baseline percentiles.
 * - Produces Top 8-12 non-overlapping candidate windows (15-25s each).
 *
 * Stage 2 — Strict Gemini Shortlist Re-Ranking:
 * - Evaluates only the <=12 shortlist windows with multi-dimension 1-10 rubric.
 * - Heavily penalizes intros, greetings, calm talking, waiting, and low-energy moments.
 * - Combines objective signals + LLM dimensions with transparent weighted scoring & full logs.
 */

import { GoogleGenAI, Type } from '@google/genai';
import { logger } from './logger.js';

export const HYPE_KEYWORDS = [
  'pog',
  'poggers',
  'pogu',
  'kekw',
  'omegalul',
  'lul',
  'lmao',
  'lmfao',
  'oooo',
  'clip it',
  'no way',
  'wtf',
  'holy',
  'sheesh',
  'clutch',
  'lets go',
  "let's go",
  'w',
  'l',
  'gg',
  'omg',
  'insane',
  'god',
] as const;

// Precompiled word-boundary matchers prevent single-letter keywords ("w", "l")
// from falsely matching inside ordinary words like "what" or "hello".
const HYPE_KEYWORD_PATTERNS = HYPE_KEYWORDS.map((kw) => ({
  kw,
  regex: new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i'),
}));

// Automated Twitch sub/gift notices so Stage 1 distinguishes real viewer hype
const SYSTEM_SUB_NOTICE_REGEX =
  /\b(?:subscribed (?:at Tier|with Prime)|gifted a Tier \d+ sub|gifting \d+ community subs|resub hype)\b/i;

export interface ChatComment {
  offsetSeconds: number;
  text: string;
  author?: string;
}

export interface AudioEnergyBucket {
  offsetSeconds: number;
  rms: number;
}

export interface HighlightCandidate {
  candidateIndex: number; // 1, 2, 3
  startTimeSeconds: number;
  durationSeconds: number;
  endTimeSeconds: number;
  score: number; // 0 - 100
  reason: string;
  signalType: 'chat' | 'audio' | 'hybrid';
}

export interface HighlightDetectionResult {
  vodId?: string;
  candidates: HighlightCandidate[];
  totalAnalyzedSeconds: number;
  detectionStrategy: string;
}

/**
 * Detects whether a user message is requesting highlight / hype detection mode.
 */
export function detectHighlightRequest(textWithoutUrl: string): {
  isHighlight: boolean;
  autoClip: boolean;
  requestedCount: number;
} {
  const lower = textWithoutUrl.toLowerCase().trim();
  if (!lower) return { isHighlight: false, autoClip: false, requestedCount: 1 };

  const highlightTriggers = [
    'highlight',
    'highlights',
    'hype',
    'best moment',
    'best moments',
    'best part',
    'best parts',
    'clutch',
    'find hype',
    'clip hype',
    'clip best',
  ];

  const matched = highlightTriggers.some((trigger) => lower.includes(trigger));
  if (!matched) {
    return { isHighlight: false, autoClip: false, requestedCount: 1 };
  }

  const autoClip = lower.includes('auto') || lower.includes('all');

  // Check requested count (e.g. "top 2 highlights" or "3 highlights")
  const countMatch = lower.match(/(?:top\s*)?(\d+)\s*(?:highlights?|moments?|clips?|parts?)/);
  let requestedCount = 2; // default
  if (countMatch && countMatch[1]) {
    const num = parseInt(countMatch[1], 10);
    if (num >= 1 && num <= 3) requestedCount = num;
  }

  return { isHighlight: true, autoClip, requestedCount };
}

/**
 * Analyzes chat messages in 10-second sliding buckets for velocity and hype keyword density.
 */
export function analyzeChatVelocity(
  comments: ChatComment[],
  bucketSizeSeconds = 10,
): Array<{
  offsetSeconds: number;
  messageCount: number;
  hypeKeywordCount: number;
  hypeScore: number;
  topKeywords: string[];
}> {
  if (comments.length === 0) return [];

  const buckets = new Map<
    number,
    { count: number; hypeCount: number; keywords: Map<string, number> }
  >();

  for (const c of comments) {
    const bucketIdx = Math.floor(c.offsetSeconds / bucketSizeSeconds) * bucketSizeSeconds;
    let b = buckets.get(bucketIdx);
    if (!b) {
      b = { count: 0, hypeCount: 0, keywords: new Map() };
      buckets.set(bucketIdx, b);
    }
    b.count++;

    for (const { kw, regex } of HYPE_KEYWORD_PATTERNS) {
      if (regex.test(c.text)) {
        b.hypeCount++;
        b.keywords.set(kw, (b.keywords.get(kw) || 0) + 1);
      }
    }
  }

  const results: Array<{
    offsetSeconds: number;
    messageCount: number;
    hypeKeywordCount: number;
    hypeScore: number;
    topKeywords: string[];
  }> = [];

  for (const [offsetSeconds, b] of buckets.entries()) {
    const velocityFactor = Math.min(b.count * 6, 60); // up to 60 pts
    const hypeRatio = b.count > 0 ? Math.min(1, b.hypeCount / b.count) : 0;
    // Scale hype ratio by message volume confidence so a lone "gg" cannot score as a surge
    const volumeConfidence = Math.min(1, b.count / 5);
    const hypeFactor = Math.min(hypeRatio * volumeConfidence * 40, 40); // up to 40 pts
    const score = Math.round(velocityFactor + hypeFactor);

    const sortedKeywords = Array.from(b.keywords.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([k]) => k.toUpperCase())
      .slice(0, 3);

    results.push({
      offsetSeconds,
      messageCount: b.count,
      hypeKeywordCount: b.hypeCount,
      hypeScore: Math.min(100, Math.max(0, score)),
      topKeywords: sortedKeywords,
    });
  }

  return results.sort((a, b) => a.offsetSeconds - b.offsetSeconds);
}

/**
 * Analyzes audio energy buckets to detect loudness explosions above a moving baseline.
 */
export function analyzeAudioEnergy(
  buckets: AudioEnergyBucket[],
  spikeThresholdMultiplier = 2.0,
): Array<{
  offsetSeconds: number;
  spikeRatio: number;
  audioScore: number;
}> {
  if (buckets.length === 0) return [];

  // Calculate baseline average RMS
  const totalRms = buckets.reduce((acc, b) => acc + b.rms, 0);
  const baseline = Math.max(0.01, totalRms / buckets.length);

  const results: Array<{
    offsetSeconds: number;
    spikeRatio: number;
    audioScore: number;
  }> = [];

  for (const b of buckets) {
    const spikeRatio = b.rms / baseline;
    if (spikeRatio >= spikeThresholdMultiplier) {
      const score = Math.round(Math.min(100, (spikeRatio - 1) * 35));
      results.push({
        offsetSeconds: b.offsetSeconds,
        spikeRatio: parseFloat(spikeRatio.toFixed(2)),
        audioScore: Math.min(100, Math.max(0, score)),
      });
    }
  }

  return results;
}

/**
 * Fuses chat velocity spikes and audio energy spikes, applies temporal deduplication,
 * and produces the top N ranked highlight candidates.
 */
export function fuseAndRankCandidates(
  chatSpikes: Array<{ offsetSeconds: number; hypeScore: number; topKeywords: string[] }>,
  audioSpikes: Array<{ offsetSeconds: number; audioScore: number }>,
  maxCandidates = 3,
  clipDurationSeconds = 20,
): HighlightCandidate[] {
  interface RawPeak {
    offset: number;
    score: number;
    reason: string;
    type: 'chat' | 'audio' | 'hybrid';
  }

  const combinedPeaks: RawPeak[] = [];

  // Process chat peaks
  for (const cs of chatSpikes) {
    if (cs.hypeScore >= 35) {
      const kwStr = cs.topKeywords.length > 0 ? ` ("${cs.topKeywords.join(', ')}")` : '';
      combinedPeaks.push({
        offset: cs.offsetSeconds,
        score: cs.hypeScore,
        reason: `Chat velocity surge${kwStr}`,
        type: 'chat',
      });
    }
  }

  // Merge audio peaks
  for (const as of audioSpikes) {
    if (as.audioScore >= 40) {
      // Check if near an existing chat peak within 15 seconds -> form a hybrid peak
      const nearby = combinedPeaks.find((p) => Math.abs(p.offset - as.offsetSeconds) <= 15);
      if (nearby) {
        nearby.score = Math.min(100, Math.round(nearby.score * 0.6 + as.audioScore * 0.5));
        nearby.reason += ' + Audio loudness spike';
        nearby.type = 'hybrid';
      } else {
        combinedPeaks.push({
          offset: as.offsetSeconds,
          score: as.audioScore,
          reason: 'Loudness / screaming audio explosion',
          type: 'audio',
        });
      }
    }
  }

  // Sort descending by score
  combinedPeaks.sort((a, b) => b.score - a.score);

  // Temporal deduplication: Candidate peaks must be separated by at least 30 seconds
  const selected: HighlightCandidate[] = [];

  for (const peak of combinedPeaks) {
    // Pad start slightly (3s before peak) to capture the buildup
    const candidateStart = Math.max(0, peak.offset - 3);
    const isOverlapping = selected.some((s) => Math.abs(s.startTimeSeconds - candidateStart) < 30);
    if (!isOverlapping) {
      selected.push({
        candidateIndex: selected.length + 1,
        startTimeSeconds: candidateStart,
        durationSeconds: clipDurationSeconds,
        endTimeSeconds: candidateStart + clipDurationSeconds,
        score: peak.score,
        reason: peak.reason,
        signalType: peak.type,
      });

      if (selected.length >= maxCandidates) {
        break;
      }
    }
  }

  return selected;
}

export const MAX_CHAT_PAGES = 12;
export const MAX_ANALYSIS_WINDOW_SECONDS = 6 * 3600; // cap span at 6h
export const DEFAULT_SHORTLIST_LIMIT = 10;

export type HighlightModeSensitivity = 'strict' | 'relaxed';

export interface VodMetadata {
  id: string;
  title: string;
  lengthSeconds: number;
}

export interface ChatPageSample {
  sampledOffsetSeconds: number;
  comments: ChatComment[];
  spanSeconds: number;
  messagesPerSecond: number;
}

export interface ShortlistCandidate {
  candidateId: number;
  startTimeSeconds: number;
  endTimeSeconds: number;
  durationSeconds: number;
  messageCount: number;
  effectiveDurationSeconds: number;
  messagesPerSecond: number;
  baselineMessagesPerSecond: number;
  relativeRatio: number;
  hypeKeywordCount: number;
  topKeywords: string[];
  normalizedChatScore: number; // 0-100
  normalizedAudioScore?: number; // 0-100 optional
  sampleMessages: string[];
  isIntroWindow: boolean;
}

export interface LlmCandidateDimensions {
  reactionShock: number; // 1-10
  skillClutch: number; // 1-10
  crowdEnergy: number; // 1-10
  comedyUnexpected: number; // 1-10
  clipWorthiness: number; // 1-10
  isBoringOrIntro: boolean;
  reason: string;
}

export interface HighlightScoreBreakdown {
  normalizedChatScore: number;
  normalizedAudioScore?: number;
  llmExcitementScore?: number;
  llmClipWorthinessScore?: number;
  finalScore: number;
  relativeRatio: number;
  messagesPerSecond: number;
  baselineMessagesPerSecond: number;
  llmDimensions?: LlmCandidateDimensions;
}

export interface RankedHighlightCandidate extends HighlightCandidate {
  breakdown: HighlightScoreBreakdown;
  sampleMessages: string[];
}

/** Format seconds into mm:ss or h:mm:ss for readable LLM prompts & logs. */
function formatOffsetTimestamp(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) {
    return `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
  }
  return `${m}:${s.toString().padStart(2, '0')}`;
}

/**
 * Fetches Twitch VOD metadata (id, title, lengthSeconds) via GraphQL.
 */
export async function fetchTwitchVodMetadata(vodId: string): Promise<VodMetadata | null> {
  try {
    const query = {
      query: `query {
        video(id: "${vodId}") {
          id
          title
          lengthSeconds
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
      signal: AbortSignal.timeout(6000),
    });

    if (!res.ok) return null;

    const data = (await res.json()) as {
      data?: { video?: { id?: string; title?: string; lengthSeconds?: number } };
    };
    const v = data.data?.video;
    if (!v || typeof v.lengthSeconds !== 'number') return null;

    return {
      id: v.id || vodId,
      title: v.title || 'Twitch Broadcast',
      lengthSeconds: v.lengthSeconds,
    };
  } catch (error) {
    logger.warn('Failed to fetch Twitch VOD metadata', {
      vodId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Fetches time-synced VOD comments from Twitch GraphQL at a single offset.
 */
export async function fetchTwitchVodComments(
  vodId: string,
  sampleOffsetSeconds = 0,
): Promise<ChatComment[]> {
  try {
    const query = {
      query: `query {
        video(id: "${vodId}") {
          comments(contentOffsetSeconds: ${Math.max(0, Math.floor(sampleOffsetSeconds))}) {
            edges {
              node {
                contentOffsetSeconds
                message {
                  fragments {
                    text
                  }
                }
                commenter {
                  displayName
                }
              }
            }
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
      signal: AbortSignal.timeout(6000),
    });

    if (!res.ok) {
      logger.warn('Twitch GQL comment fetch failed', { status: res.status });
      return [];
    }

    const data = (await res.json()) as {
      data?: {
        video?: {
          comments?: {
            edges?: Array<{
              node?: {
                contentOffsetSeconds: number;
                message?: { fragments?: Array<{ text?: string }> };
                commenter?: { displayName?: string };
              };
            }>;
          };
        };
      };
    };

    const edges = data.data?.video?.comments?.edges || [];
    const comments: ChatComment[] = [];

    for (const e of edges) {
      if (e.node) {
        const text = e.node.message?.fragments?.map((f) => f.text || '').join(' ') || '';
        comments.push({
          offsetSeconds: e.node.contentOffsetSeconds,
          text,
          author: e.node.commenter?.displayName,
        });
      }
    }

    return comments;
  } catch (error) {
    logger.warn('Error fetching Twitch VOD comments', {
      vodId,
      sampleOffsetSeconds,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

/**
 * Bounded multi-offset sampling across a Twitch VOD (hard-capped at MAX_CHAT_PAGES).
 */
export async function sampleTwitchVodComments(
  vodId: string,
  vodLengthSeconds: number,
  maxPages = MAX_CHAT_PAGES,
): Promise<{ pages: ChatPageSample[]; allComments: ChatComment[]; pagesFetched: number }> {
  const safeMaxPages = Math.min(Math.max(1, maxPages), MAX_CHAT_PAGES);
  const cappedDuration = Math.min(Math.max(60, vodLengthSeconds), MAX_ANALYSIS_WINDOW_SECONDS);

  // Skip the first 90s ("Starting Soon" intro) for VODs >= 10 minutes
  const startOffset = cappedDuration >= 600 ? 90 : 0;
  const endOffset = Math.max(startOffset + 30, cappedDuration - 30);
  const span = Math.max(1, endOffset - startOffset);

  const sampleOffsets: number[] = [];
  if (safeMaxPages === 1) {
    sampleOffsets.push(Math.floor(startOffset + span / 2));
  } else {
    for (let i = 0; i < safeMaxPages; i++) {
      // Sample evenly with slight inward margin
      const ratio = (i + 0.5) / safeMaxPages;
      sampleOffsets.push(Math.floor(startOffset + ratio * span));
    }
  }

  const pageResults = await Promise.all(
    sampleOffsets.map(async (offset): Promise<ChatPageSample> => {
      const comments = await fetchTwitchVodComments(vodId, offset);
      if (comments.length === 0) {
        return { sampledOffsetSeconds: offset, comments: [], spanSeconds: 0, messagesPerSecond: 0 };
      }
      const minT = comments[0]!.offsetSeconds;
      const maxT = comments[comments.length - 1]!.offsetSeconds;
      const spanSec = Math.max(4, maxT - minT);
      return {
        sampledOffsetSeconds: offset,
        comments,
        spanSeconds: spanSec,
        messagesPerSecond: Number((comments.length / spanSec).toFixed(3)),
      };
    }),
  );

  const nonEmptyPages = pageResults.filter((p) => p.comments.length > 0);
  const allComments = nonEmptyPages.flatMap((p) => p.comments);

  return {
    pages: nonEmptyPages,
    allComments,
    pagesFetched: sampleOffsets.length,
  };
}

/**
 * Computes median value of a numeric array.
 */
function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Stage 1: Generates a clean, objective shortlist of 8-12 candidate windows
 * using relative velocity against the VOD's own median chat rate.
 */
export function generateObjectiveShortlist(
  pages: ChatPageSample[],
  options: {
    vodLengthSeconds?: number;
    shortlistLimit?: number;
    clipDurationSeconds?: number;
    sensitivity?: HighlightModeSensitivity;
    bucketSizeSeconds?: number;
  } = {},
): {
  shortlist: ShortlistCandidate[];
  baselineMessagesPerSecond: number;
  totalBucketsEvaluated: number;
} {
  const shortlistLimit = Math.min(
    Math.max(1, options.shortlistLimit ?? DEFAULT_SHORTLIST_LIMIT),
    12,
  );
  const clipDuration = Math.min(Math.max(12, options.clipDurationSeconds ?? 20), 30);
  const bucketSize = options.bucketSizeSeconds ?? 15;
  const sensitivity = options.sensitivity ?? 'strict';
  const vodLength = options.vodLengthSeconds ?? 3600;

  if (pages.length === 0) {
    return { shortlist: [], baselineMessagesPerSecond: 0, totalBucketsEvaluated: 0 };
  }

  interface SubWindow {
    startOffset: number;
    effectiveDuration: number;
    messageCount: number;
    messagesPerSecond: number;
    hypeKeywordCount: number;
    topKeywords: string[];
    sampleMessages: string[];
  }

  const subWindows: SubWindow[] = [];

  for (const page of pages) {
    if (page.comments.length === 0) continue;
    const pageMin = page.comments[0]!.offsetSeconds;
    const pageMax = page.comments[page.comments.length - 1]!.offsetSeconds;

    // Group comments inside this page into bucketSize windows
    const bucketMap = new Map<
      number,
      { count: number; hypeCount: number; keywords: Map<string, number>; msgs: string[] }
    >();

    for (const c of page.comments) {
      const trimmed = c.text.trim();
      // Ignore pure bot command queries (!rank, !uptime) and automated resub notices
      if (!trimmed || trimmed.startsWith('!') || SYSTEM_SUB_NOTICE_REGEX.test(trimmed)) continue;

      const bucketStart = Math.floor(c.offsetSeconds / bucketSize) * bucketSize;
      let b = bucketMap.get(bucketStart);
      if (!b) {
        b = { count: 0, hypeCount: 0, keywords: new Map(), msgs: [] };
        bucketMap.set(bucketStart, b);
      }

      b.count++;
      if (trimmed && b.msgs.length < 10) {
        b.msgs.push(trimmed.slice(0, 75));
      }

      for (const { kw, regex } of HYPE_KEYWORD_PATTERNS) {
        if (regex.test(trimmed)) {
          b.hypeCount++;
          b.keywords.set(kw, (b.keywords.get(kw) || 0) + 1);
        }
      }
    }

    for (const [bucketStart, b] of bucketMap.entries()) {
      const bucketEnd = bucketStart + bucketSize;
      const overlapStart = Math.max(bucketStart, pageMin);
      const overlapEnd = Math.min(bucketEnd, pageMax);
      const rawOverlap = overlapEnd - overlapStart;

      // Discard tiny trailing page-edge fragments (< 4s) unless the whole page burst in < 8s
      const pageTotalSpan = pageMax - pageMin;
      const effectiveDuration =
        pageTotalSpan <= 8 ? Math.max(4, pageTotalSpan) : Math.max(0, rawOverlap);

      if (effectiveDuration < 4 || b.count < 2) continue;

      const rate = b.count / effectiveDuration;
      const topKeywords = Array.from(b.keywords.entries())
        .sort((x, y) => y[1] - x[1])
        .map(([k]) => k.toUpperCase())
        .slice(0, 4);

      subWindows.push({
        startOffset: bucketStart,
        effectiveDuration,
        messageCount: b.count,
        messagesPerSecond: Number(rate.toFixed(3)),
        hypeKeywordCount: b.hypeCount,
        topKeywords,
        sampleMessages: b.msgs,
      });
    }
  }

  if (subWindows.length === 0) {
    return { shortlist: [], baselineMessagesPerSecond: 0, totalBucketsEvaluated: 0 };
  }

  // Establish the VOD's own baseline chat rate (median across sampled windows & pages)
  const pageRates = pages.map((p) => p.messagesPerSecond).filter((r) => r > 0);
  const windowRates = subWindows.map((w) => w.messagesPerSecond);
  const baseline = Math.max(0.08, computeMedian(windowRates.length >= 6 ? windowRates : pageRates));

  const minRatio = sensitivity === 'strict' ? 1.35 : 1.15;
  const minHypeHits = sensitivity === 'strict' ? 2 : 1;

  interface ScoredWindow extends SubWindow {
    relativeRatio: number;
    normalizedChatScore: number;
    isIntroWindow: boolean;
  }

  const scored: ScoredWindow[] = [];

  for (const w of subWindows) {
    const relativeRatio = w.messagesPerSecond / baseline;
    const isIntroWindow = vodLength >= 600 && w.startOffset < 90;

    // Hard objective rejection gate: suppress flat / baseline chatter
    const passesVelocityGate = relativeRatio >= minRatio;
    const passesComboGate =
      relativeRatio >= (sensitivity === 'strict' ? 1.15 : 1.0) &&
      w.hypeKeywordCount >= minHypeHits + 1;

    if (!passesVelocityGate && !passesComboGate) {
      continue;
    }

    // Smooth logarithmic curve relative to the VOD's own baseline (avoids early saturation at ~3x):
    // 1.35x -> ~11 pts, 2.0x -> 25 pts, 3.0x -> 40 pts, 5.0x -> 58 pts, 8.0x+ -> 75 pts
    const ratioPoints = Math.min(75, Math.max(0, Math.log2(Math.max(1, relativeRatio)) * 25));
    const hypeDensity = w.hypeKeywordCount / Math.max(1, w.messageCount);
    const volumeConfidence = Math.min(1, w.messageCount / 6);
    const keywordPoints = Math.min(25, hypeDensity * volumeConfidence * 35);

    let normalizedChatScore = Math.min(100, Math.round(ratioPoints + keywordPoints));
    if (isIntroWindow) {
      normalizedChatScore = Math.max(0, normalizedChatScore - 25);
    }

    if (normalizedChatScore >= 22) {
      scored.push({
        ...w,
        relativeRatio: Number(relativeRatio.toFixed(2)),
        normalizedChatScore,
        isIntroWindow,
      });
    }
  }

  // Sort descending by objective relative score
  scored.sort((a, b) => b.normalizedChatScore - a.normalizedChatScore);

  // Temporal deduplication: keep non-overlapping windows >= 30s apart
  const shortlist: ShortlistCandidate[] = [];
  for (const w of scored) {
    const start = Math.max(0, w.startOffset - 4); // 4s pre-peak buildup
    const overlaps = shortlist.some((s) => Math.abs(s.startTimeSeconds - start) < 30);
    if (overlaps) continue;

    shortlist.push({
      candidateId: shortlist.length + 1,
      startTimeSeconds: start,
      endTimeSeconds: start + clipDuration,
      durationSeconds: clipDuration,
      messageCount: w.messageCount,
      effectiveDurationSeconds: Number(w.effectiveDuration.toFixed(1)),
      messagesPerSecond: w.messagesPerSecond,
      baselineMessagesPerSecond: Number(baseline.toFixed(3)),
      relativeRatio: w.relativeRatio,
      hypeKeywordCount: w.hypeKeywordCount,
      topKeywords: w.topKeywords,
      normalizedChatScore: w.normalizedChatScore,
      sampleMessages: w.sampleMessages,
      isIntroWindow: w.isIntroWindow,
    });

    if (shortlist.length >= shortlistLimit) break;
  }

  return {
    shortlist,
    baselineMessagesPerSecond: Number(baseline.toFixed(3)),
    totalBucketsEvaluated: subWindows.length,
  };
}

/**
 * Pure weighted formula combining objective signals and LLM dimensions.
 * Never lets a single noisy signal dominate; enforces hard baseline gate.
 */
export function computeFinalHighlightScore(params: {
  normalizedChatScore: number;
  normalizedAudioScore?: number;
  llmDimensions?: LlmCandidateDimensions;
  isIntroWindow?: boolean;
}): HighlightScoreBreakdown & { totalBeforeClamp: number } {
  const chatNorm = Math.min(100, Math.max(0, params.normalizedChatScore));

  // Hard gate: failed baseline velocity threshold => score 0
  if (chatNorm <= 0) {
    return {
      normalizedChatScore: 0,
      normalizedAudioScore: params.normalizedAudioScore,
      finalScore: 0,
      relativeRatio: 0,
      messagesPerSecond: 0,
      baselineMessagesPerSecond: 0,
      totalBeforeClamp: 0,
    };
  }

  const audioNorm =
    params.normalizedAudioScore !== undefined
      ? Math.min(100, Math.max(0, params.normalizedAudioScore))
      : undefined;

  if (!params.llmDimensions) {
    // Objective-only scoring when Gemini is absent
    const base = audioNorm !== undefined ? 0.62 * chatNorm + 0.38 * audioNorm : chatNorm;
    const finalScore = Math.min(100, Math.max(0, Math.round(base)));
    return {
      normalizedChatScore: chatNorm,
      normalizedAudioScore: audioNorm,
      finalScore,
      relativeRatio: 0,
      messagesPerSecond: 0,
      baselineMessagesPerSecond: 0,
      totalBeforeClamp: base,
    };
  }

  const d = params.llmDimensions;
  const clamp10 = (v: number) => Math.min(10, Math.max(1, v));
  const avgExcitement10 =
    (clamp10(d.reactionShock) +
      clamp10(d.skillClutch) +
      clamp10(d.crowdEnergy) +
      clamp10(d.comedyUnexpected)) /
    4;
  const llmExcitement = Math.round(avgExcitement10 * 10);
  const llmClipWorthiness = Math.round(clamp10(d.clipWorthiness) * 10);

  // Weighted fusion matching Phase 11 spec
  let weighted =
    audioNorm !== undefined
      ? 0.4 * chatNorm + 0.25 * audioNorm + 0.25 * llmExcitement + 0.1 * llmClipWorthiness
      : 0.55 * chatNorm + 0.3 * llmExcitement + 0.15 * llmClipWorthiness;

  // Punish boring/intro flags explicitly
  if (d.isBoringOrIntro || params.isIntroWindow) {
    weighted -= 25;
  }

  const finalScore = Math.min(100, Math.max(0, Math.round(weighted)));

  return {
    normalizedChatScore: chatNorm,
    normalizedAudioScore: audioNorm,
    llmExcitementScore: llmExcitement,
    llmClipWorthinessScore: llmClipWorthiness,
    finalScore,
    relativeRatio: 0,
    messagesPerSecond: 0,
    baselineMessagesPerSecond: 0,
    llmDimensions: d,
    totalBeforeClamp: weighted,
  };
}

/**
 * Stage 2: Strict Gemini Shortlist Re-Ranker.
 * Evaluates ONLY the <=12 objective shortlist candidates using structured JSON output.
 */
export async function rerankShortlistWithGemini(
  shortlist: ShortlistCandidate[],
  vodTitle: string,
  apiKey?: string,
  maxFinalResults = 3,
): Promise<{
  ranked: RankedHighlightCandidate[];
  usedLlm: boolean;
}> {
  if (shortlist.length === 0) {
    return { ranked: [], usedLlm: false };
  }

  let llmScoresById = new Map<number, LlmCandidateDimensions>();
  let usedLlm = false;

  if (apiKey) {
    try {
      const ai = new GoogleGenAI({ vertexai: false, apiKey });

      const candidatePayloads = shortlist.slice(0, 12).map((c) => ({
        candidateId: c.candidateId,
        timestamp: formatOffsetTimestamp(c.startTimeSeconds),
        chatRatePerSec: c.messagesPerSecond,
        baselineRatePerSec: c.baselineMessagesPerSecond,
        spikeMultiplier: `${c.relativeRatio}x VOD median`,
        topHypeKeywords: c.topKeywords,
        isEarlyIntro: c.isIntroWindow,
        chatSnippet: c.sampleMessages.slice(0, 10),
      }));

      const prompt = `You are a strict Twitch highlight editor filtering candidate moments for viral short-form clips.
Broadcast Title: "${vodTitle.slice(0, 120)}"

Evaluate ONLY the shortlisted candidate windows below using a strict 1-10 scale on each dimension:
- reactionShock (1-10): Sudden shock, screaming disbelief, or unexpected pop-off.
- skillClutch (1-10): High-skill play, clutch moment, or intense game turning point.
- crowdEnergy (1-10): Explosive emote/hype chat reaction vs scattered messages.
- comedyUnexpected (1-10): Hilarious fail, comedic timing, or unexpected twist.
- clipWorthiness (1-10): Overall viral short-clip potential for standalone viewers.

STRICT PENALTY RULES (score 1-3 and set isBoringOrIntro=true):
- Stream intros, "Starting Soon", or "hi chat / first" greetings
- Calm talking, Q&A reacting to chat without high action or comedy
- Waiting in lobby, queueing, looting, or travelling with low energy
- Bot commands or generic chat small-talk

Require a concise "reason" (<120 chars) referencing concrete evidence from chatSnippet or metrics.

Shortlist JSON:
${JSON.stringify(candidatePayloads)}`;

      const response = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: prompt,
        config: {
          maxOutputTokens: 1800,
          temperature: 0.2,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              evaluations: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    candidateId: { type: Type.INTEGER },
                    reactionShock: { type: Type.INTEGER },
                    skillClutch: { type: Type.INTEGER },
                    crowdEnergy: { type: Type.INTEGER },
                    comedyUnexpected: { type: Type.INTEGER },
                    clipWorthiness: { type: Type.INTEGER },
                    isBoringOrIntro: { type: Type.BOOLEAN },
                    reason: { type: Type.STRING },
                  },
                  required: [
                    'candidateId',
                    'reactionShock',
                    'skillClutch',
                    'crowdEnergy',
                    'comedyUnexpected',
                    'clipWorthiness',
                    'isBoringOrIntro',
                    'reason',
                  ],
                },
              },
            },
            required: ['evaluations'],
          },
        },
      });

      const rawText = response.text;
      if (rawText) {
        const parsed = JSON.parse(rawText) as {
          evaluations?: Array<LlmCandidateDimensions & { candidateId: number }>;
        };
        if (Array.isArray(parsed.evaluations)) {
          for (const item of parsed.evaluations) {
            if (typeof item.candidateId === 'number') {
              llmScoresById.set(item.candidateId, {
                reactionShock: item.reactionShock,
                skillClutch: item.skillClutch,
                crowdEnergy: item.crowdEnergy,
                comedyUnexpected: item.comedyUnexpected,
                clipWorthiness: item.clipWorthiness,
                isBoringOrIntro: Boolean(item.isBoringOrIntro),
                reason: String(item.reason || '').slice(0, 140),
              });
            }
          }
          usedLlm = llmScoresById.size > 0;
        }
      }
    } catch (error) {
      logger.warn('Stage 2 Gemini re-ranking failed, falling back to Stage 1 objective scores', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const evaluated: RankedHighlightCandidate[] = shortlist.map((c) => {
    const llmDims = llmScoresById.get(c.candidateId);
    const calc = computeFinalHighlightScore({
      normalizedChatScore: c.normalizedChatScore,
      normalizedAudioScore: c.normalizedAudioScore,
      llmDimensions: llmDims,
      isIntroWindow: c.isIntroWindow,
    });

    const breakdown: HighlightScoreBreakdown = {
      normalizedChatScore: c.normalizedChatScore,
      normalizedAudioScore: c.normalizedAudioScore,
      llmExcitementScore: calc.llmExcitementScore,
      llmClipWorthinessScore: calc.llmClipWorthinessScore,
      finalScore: calc.finalScore,
      relativeRatio: c.relativeRatio,
      messagesPerSecond: c.messagesPerSecond,
      baselineMessagesPerSecond: c.baselineMessagesPerSecond,
      llmDimensions: llmDims,
    };

    const kwLabel = c.topKeywords.length > 0 ? ` [${c.topKeywords.join(', ')}]` : '';
    const fallbackReason = `${c.relativeRatio}x chat velocity vs VOD baseline (${c.messagesPerSecond} msg/s)${kwLabel}`;
    const reason = llmDims?.reason ? llmDims.reason : fallbackReason;

    logger.info('Highlight candidate evaluated', {
      candidateId: c.candidateId,
      timestamp: formatOffsetTimestamp(c.startTimeSeconds),
      startTimeSeconds: c.startTimeSeconds,
      chatRate: c.messagesPerSecond,
      baselineRate: c.baselineMessagesPerSecond,
      relativeRatio: c.relativeRatio,
      chatNorm: breakdown.normalizedChatScore,
      llmExcitement: breakdown.llmExcitementScore,
      llmClipWorthiness: breakdown.llmClipWorthinessScore,
      finalScore: breakdown.finalScore,
      isBoringOrIntro: llmDims?.isBoringOrIntro ?? c.isIntroWindow,
      reason,
      sampleChat: c.sampleMessages.slice(0, 3),
    });

    return {
      candidateIndex: c.candidateId,
      startTimeSeconds: c.startTimeSeconds,
      durationSeconds: c.durationSeconds,
      endTimeSeconds: c.endTimeSeconds,
      score: breakdown.finalScore,
      reason,
      signalType: c.normalizedAudioScore !== undefined ? 'hybrid' : 'chat',
      breakdown,
      sampleMessages: c.sampleMessages,
    };
  });

  // Sort by finalScore descending, suppress items below minimum quality threshold (< 35)
  const filtered = evaluated
    .filter((c) => c.score >= 35)
    .sort((a, b) => b.score - a.score)
    .slice(0, maxFinalResults)
    .map((c, idx) => ({
      ...c,
      candidateIndex: idx + 1,
    }));

  return { ranked: filtered, usedLlm };
}

/**
 * Full Two-Stage Highlight Pipeline orchestrator for Twitch VODs (Phase 11).
 */
export async function detectTwitchVodHighlightsV2(
  vodId: string,
  options: {
    requestedCount?: number;
    geminiApiKey?: string;
    sensitivity?: HighlightModeSensitivity;
    maxPages?: number;
  } = {},
): Promise<{
  candidates: RankedHighlightCandidate[];
  shortlistCount: number;
  pagesFetched: number;
  baselineMessagesPerSecond: number;
  vodTitle: string;
  usedLlm: boolean;
}> {
  const requestedCount = Math.min(Math.max(1, options.requestedCount ?? 3), 3);

  const meta = await fetchTwitchVodMetadata(vodId);
  const vodLength = meta?.lengthSeconds ?? 3600;
  const vodTitle = meta?.title ?? 'Twitch Broadcast';

  const { pages, pagesFetched } = await sampleTwitchVodComments(
    vodId,
    vodLength,
    options.maxPages ?? MAX_CHAT_PAGES,
  );

  const { shortlist, baselineMessagesPerSecond, totalBucketsEvaluated } =
    generateObjectiveShortlist(pages, {
      vodLengthSeconds: vodLength,
      shortlistLimit: 10,
      clipDurationSeconds: 20,
      sensitivity: options.sensitivity ?? 'strict',
    });

  logger.info('Stage 1 highlight shortlist generated', {
    vodId,
    vodLength,
    pagesFetched,
    totalBucketsEvaluated,
    baselineMessagesPerSecond,
    shortlistCount: shortlist.length,
  });

  const { ranked, usedLlm } = await rerankShortlistWithGemini(
    shortlist,
    vodTitle,
    options.geminiApiKey,
    requestedCount,
  );

  return {
    candidates: ranked,
    shortlistCount: shortlist.length,
    pagesFetched,
    baselineMessagesPerSecond,
    vodTitle,
    usedLlm,
  };
}
