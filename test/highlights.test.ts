import { describe, it, expect } from 'vitest';
import {
  detectHighlightRequest,
  analyzeChatVelocity,
  analyzeAudioEnergy,
  fuseAndRankCandidates,
  ChatComment,
  AudioEnergyBucket,
} from '../src/highlights.js';

describe('Highlight Detection Trigger Parser (detectHighlightRequest)', () => {
  it('detects natural language highlight triggers', () => {
    expect(detectHighlightRequest('highlights').isHighlight).toBe(true);
    expect(detectHighlightRequest('find hype').isHighlight).toBe(true);
    expect(detectHighlightRequest('best moments').isHighlight).toBe(true);
    expect(detectHighlightRequest('clip the hype parts').isHighlight).toBe(true);
    expect(detectHighlightRequest('top 3 highlights').isHighlight).toBe(true);
    expect(detectHighlightRequest('top 3 highlights').requestedCount).toBe(3);
  });

  it('detects auto-clip flag', () => {
    expect(detectHighlightRequest('auto highlights').autoClip).toBe(true);
    expect(detectHighlightRequest('clip all hype').autoClip).toBe(true);
  });

  it('ignores standard manual timestamp requests', () => {
    expect(detectHighlightRequest('10secs').isHighlight).toBe(false);
    expect(detectHighlightRequest('0:30 15s').isHighlight).toBe(false);
    expect(detectHighlightRequest('3 parts 10s').isHighlight).toBe(false);
  });
});

describe('Golden Evaluation Dataset — Chat Velocity Analysis', () => {
  // Golden Fixture 1: Quiet stream with a massive clutch moment at t=120s
  const goldenComments: ChatComment[] = [
    // Baseline quiet chat (t = 10s to 50s)
    { offsetSeconds: 12, text: 'hello streamer' },
    { offsetSeconds: 15, text: 'what game is this' },
    { offsetSeconds: 32, text: 'nice stream' },
    { offsetSeconds: 45, text: 'gg' },

    // Explosive clutch moment at t = 120s - 128s (15 messages with hype keywords)
    { offsetSeconds: 121, text: 'POG' },
    { offsetSeconds: 121, text: 'POGGERS NO WAY' },
    { offsetSeconds: 122, text: 'HOLY SHIT CLUTCH' },
    { offsetSeconds: 122, text: 'POG' },
    { offsetSeconds: 123, text: 'CLIP IT LETS GOOO' },
    { offsetSeconds: 123, text: 'W' },
    { offsetSeconds: 124, text: 'INSANE' },
    { offsetSeconds: 124, text: 'POGU' },
    { offsetSeconds: 125, text: 'NO WAY HE HIT THAT' },
    { offsetSeconds: 125, text: 'CLUTCH GOD' },
    { offsetSeconds: 126, text: 'LETS GO' },
    { offsetSeconds: 127, text: 'W W W' },
    { offsetSeconds: 128, text: 'CLIP IT' },

    // Return to quiet chat at t = 200s
    { offsetSeconds: 201, text: 'that was crazy' },
    { offsetSeconds: 210, text: 'lol' },
  ];

  it('accurately pinpoints the clutch peak at 120s with highest score', () => {
    const analysis = analyzeChatVelocity(goldenComments, 10);
    expect(analysis.length).toBeGreaterThan(0);

    const peak = analysis.reduce((max, curr) => (curr.hypeScore > max.hypeScore ? curr : max));
    expect(peak.offsetSeconds).toBe(120);
    expect(peak.messageCount).toBe(13);
    expect(peak.hypeScore).toBeGreaterThanOrEqual(80);
    expect(peak.topKeywords).toContain('POG');
  });
});

describe('Golden Evaluation Dataset — Audio Energy Spikes', () => {
  // Golden Fixture 2: Jumpscare / Scream at t=240s
  const goldenAudio: AudioEnergyBucket[] = [
    { offsetSeconds: 100, rms: 0.12 },
    { offsetSeconds: 150, rms: 0.14 },
    { offsetSeconds: 200, rms: 0.11 },
    // Loudness explosion at 240s (RMS 0.78, > 6x baseline)
    { offsetSeconds: 240, rms: 0.78 },
    { offsetSeconds: 250, rms: 0.13 },
    { offsetSeconds: 300, rms: 0.1 },
  ];

  it('detects audio explosion and calculates spike ratio', () => {
    const spikes = analyzeAudioEnergy(goldenAudio, 2.5);
    expect(spikes).toHaveLength(1);
    expect(spikes[0]?.offsetSeconds).toBe(240);
    expect(spikes[0]?.spikeRatio).toBeGreaterThan(3.0);
    expect(spikes[0]?.audioScore).toBeGreaterThanOrEqual(70);
  });
});

describe('Multi-Signal Fusion & Temporal Deduplication', () => {
  it('fuses chat and audio, deduplicates overlapping peaks, and ranks top candidates', () => {
    const chatSpikes = [
      { offsetSeconds: 120, hypeScore: 92, topKeywords: ['POG', 'CLUTCH'] },
      { offsetSeconds: 125, hypeScore: 75, topKeywords: ['W'] }, // overlapping with 120s
      { offsetSeconds: 400, hypeScore: 80, topKeywords: ['KEKW'] },
    ];

    const audioSpikes = [
      { offsetSeconds: 123, audioScore: 85 }, // overlaps with chat at 120s -> should form hybrid!
      { offsetSeconds: 250, audioScore: 78 },
    ];

    const candidates = fuseAndRankCandidates(chatSpikes, audioSpikes, 3, 20);

    // Should produce at most 3 candidates
    expect(candidates.length).toBeLessThanOrEqual(3);

    // #1 should be the hybrid peak around 120s (chat + audio)
    expect(candidates[0]?.signalType).toBe('hybrid');
    expect(candidates[0]?.startTimeSeconds).toBe(117); // 120 - 3s buildup
    expect(candidates[0]?.score).toBeGreaterThanOrEqual(90);

    // Overlapping 125s peak should be deduplicated
    const hasDuplicate = candidates.filter((c) => Math.abs(c.startTimeSeconds - 117) < 25);
    expect(hasDuplicate).toHaveLength(1);

    // Next candidates should be the 400s chat peak and 250s audio peak
    const candidateOffsets = candidates.map((c) => Math.round(c.startTimeSeconds));
    expect(candidateOffsets).toContain(117);
  });

  it('does not falsely match single-letter keywords ("w", "l") inside ordinary words', () => {
    const normalChat: ChatComment[] = [
      { offsetSeconds: 10, text: 'hello streamer welcome back' },
      { offsetSeconds: 11, text: 'what level are we playing' },
      { offsetSeconds: 12, text: 'cool musicplaylist' },
      { offsetSeconds: 13, text: 'will this work later' },
      { offsetSeconds: 14, text: 'always watching live' },
    ];

    const buckets = analyzeChatVelocity(normalChat, 10);
    expect(buckets).toHaveLength(1);
    expect(buckets[0]?.hypeKeywordCount).toBe(0);
    expect(buckets[0]?.topKeywords).toEqual([]);
  });

  it('does not score a lone single-message hype keyword as a velocity surge', () => {
    const lonelyMessage: ChatComment[] = [{ offsetSeconds: 50, text: 'gg' }];
    const buckets = analyzeChatVelocity(lonelyMessage, 10);
    expect(buckets[0]?.hypeScore).toBeLessThan(35);

    const candidates = fuseAndRankCandidates(buckets, [], 3, 20);
    expect(candidates).toHaveLength(0);
  });

  it('handles empty comment and audio arrays safely', () => {
    expect(analyzeChatVelocity([])).toEqual([]);
    expect(analyzeAudioEnergy([])).toEqual([]);
    expect(fuseAndRankCandidates([], [], 3, 20)).toEqual([]);
  });
});
