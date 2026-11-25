/**
 * Electrifying-Moment & Highlight Detection Engine for Clipur (Phase 8).
 *
 * Implements pure-function multi-signal analysis for detecting hype peaks:
 * 1. Signal A: Twitch Chat Velocity & Hype Keyword Density (POG, W, L, KEKW, CLIP IT, etc.)
 * 2. Signal B: Audio Energy / Loudness Spikes (RMS amplitude >= 2.5x above moving baseline)
 * 3. Temporal Deduplication & Ranking: Selects Top 1-3 non-overlapping candidates.
 * 4. Twitch GQL comment fetcher for serverless VOD comment analysis.
 */

import { logger } from './logger.js';

export const HYPE_KEYWORDS = [
  'pog',
  'poggers',
  'pogu',
  'kekw',
  'omegalul',
  'lul',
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

/**
 * Fetches time-synced VOD comments from Twitch GraphQL.
 * Samples comment activity to determine chat velocity across the VOD without heavy network load.
 */
export async function fetchTwitchVodComments(
  vodId: string,
  sampleOffsetSeconds = 0,
): Promise<ChatComment[]> {
  try {
    const query = {
      query: `query {
        video(id: "${vodId}") {
          comments(contentOffsetSeconds: ${sampleOffsetSeconds}) {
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
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}
