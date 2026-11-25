import { ChatPageSample, ChatComment, LlmCandidateDimensions } from '../../src/highlights.js';

export interface LabeledEvalVodFixture {
  id: string;
  label: string;
  vodLengthSeconds: number;
  pages: ChatPageSample[];
  realHypeOffsets: number[];
  boringOffsets: number[];
  simulatedLlmByOffset?: Record<number, LlmCandidateDimensions>;
}

function makeComments(startOffset: number, durationSec: number, texts: string[]): ChatPageSample {
  const comments: ChatComment[] = texts.map((text, idx) => ({
    offsetSeconds:
      startOffset + Math.floor((idx / Math.max(1, texts.length - 1)) * Math.max(1, durationSec)),
    text,
  }));
  return {
    sampledOffsetSeconds: startOffset,
    comments,
    spanSeconds: Math.max(4, durationSec),
    messagesPerSecond: Number((comments.length / Math.max(4, durationSec)).toFixed(3)),
  };
}

/**
 * Curated 6-VOD labeled benchmark dataset derived from real Twitch VOD dynamics:
 * covers intros, resub/command spam, calm talking, moderate streamers, and high-velocity events.
 */
export const LABELED_EVAL_VODS: LabeledEvalVodFixture[] = [
  {
    id: 'eval-vod-1-clutch-midgame',
    label: 'FPS Ranked VOD — Intro spam vs 1v5 clutch at 45:00',
    vodLengthSeconds: 7200,
    realHypeOffsets: [2700, 5400],
    boringOffsets: [15, 900],
    pages: [
      // t=15: Intro greeting spam (boring)
      makeComments(15, 25, [
        'hi',
        'first',
        'hello',
        'yo',
        'w stream',
        'first',
        'hi chat',
        'yo',
        'early',
      ]),
      // t=900: Quiet baseline
      makeComments(900, 120, [
        'what sens?',
        'crosshair?',
        'nice song',
        'cool',
        'good round',
        'nice',
        'glhf',
        'lol',
        'nice',
        'chill',
      ]),
      // t=1800: Quiet baseline + bot command spam
      makeComments(1800, 100, [
        '!rank',
        '!crosshair',
        '!sens',
        '!uptime',
        'good round',
        'nice',
        '!res',
        'chill',
        'nice',
        '!discord',
      ]),
      // t=2700: Real 1v5 clutch spike (4.5s tight burst!)
      makeComments(2700, 5, [
        'POG',
        'NO WAY',
        'CLUTCH GOD',
        'CLIP IT',
        'WTF',
        'INSANE',
        'POGGERS',
        'HOLY',
        'OOOO',
        'LETS GO',
        'W',
        'POGU',
        'SHEESH',
      ]),
      // t=4000: Calm baseline
      makeComments(4000, 110, [
        'how long stream',
        'dinner soon',
        'what map next',
        'nice try',
        'close',
        'all good',
        'gg',
        'nice',
        'chill',
        'ok',
      ]),
      // t=5400: Real funny fail / comedy burst (6s burst)
      makeComments(5400, 6, [
        'KEKW',
        'LMAO',
        'OMEGALUL',
        'HAHAHA',
        'WTF WAS THAT',
        'CLIP IT',
        'LMAO',
        'L',
        'KEKW',
        'NO WAY',
      ]),
    ],
  },
  {
    id: 'eval-vod-2-high-velocity-baseline',
    label: 'Major Esports Co-Stream — High 2.5 msg/s baseline vs 10 msg/s pentakill',
    vodLengthSeconds: 14400,
    realHypeOffsets: [6200],
    boringOffsets: [1200, 3600],
    pages: [
      makeComments(
        1200,
        16,
        Array.from({ length: 40 }, (_, i) => `normal analysis msg ${i}`),
      ),
      makeComments(
        2400,
        16,
        Array.from({ length: 38 }, (_, i) => `draft talk ${i}`),
      ),
      makeComments(
        3600,
        18,
        Array.from({ length: 42 }, (_, i) => `calm waiting ${i}`),
      ),
      makeComments(
        4800,
        17,
        Array.from({ length: 40 }, (_, i) => `macro discussion ${i}`),
      ),
      // Real pentakill explosion at t=6200 (10+ msg/s!)
      makeComments(
        6200,
        5,
        Array.from({ length: 50 }, (_, i) =>
          i % 2 === 0 ? 'HOLY POG NO WAY' : 'WTF INSANE CLUTCH',
        ),
      ),
      makeComments(
        7800,
        18,
        Array.from({ length: 41 }, (_, i) => `post game chat ${i}`),
      ),
    ],
  },
  {
    id: 'eval-vod-3-resub-trap',
    label: 'MMO Grind VOD — Sub train boilerplate vs real boss wipe at 1:10:00',
    vodLengthSeconds: 10800,
    realHypeOffsets: [4200],
    boringOffsets: [2100],
    pages: [
      makeComments(600, 90, [
        'grinding',
        'nice',
        'cool',
        'good luck',
        'hi',
        'chill',
        'nice',
        'what level',
      ]),
      // t=2100: Automated Twitch sub announcements (not real chat hype)
      makeComments(2100, 20, [
        'viewer1 subscribed with Prime. They subscribed for 5 months!',
        'viewer2 subscribed at Tier 1.',
        'viewer3 gifted a Tier 1 sub to viewer4!',
        'sumBuhblam RESUB HYPE! viewer5 stayed',
        'viewer6 subscribed with Prime.',
        'viewer7 subscribed with Prime.',
        'nice',
      ]),
      makeComments(3200, 95, ['almost', 'mana', 'pot', 'nice', 'careful', 'nice', 'good', 'cool']),
      // t=4200: Real boss wipe comedy
      makeComments(4200, 5, [
        'OMEGALUL',
        'KEKW',
        'NO WAY',
        'LMAO',
        'RIP BOZO',
        'CLUTCH FAIL',
        'WTF',
        'L',
        'CLIP IT',
        'HAHAHA',
        'OMG',
      ]),
      makeComments(5800, 100, [
        'back to town',
        'repair',
        'food buff',
        'nice',
        'chill',
        'good',
        'ok',
        'yup',
      ]),
    ],
  },
  {
    id: 'eval-vod-4-flat-boring-vod',
    label: 'Quiet Chill Studying/Coding VOD — Zero real spikes should yield zero false highlights',
    vodLengthSeconds: 5400,
    realHypeOffsets: [],
    boringOffsets: [30, 900, 1800, 2700, 3600],
    pages: [
      makeComments(30, 120, [
        'hi',
        'good morning',
        'nice',
        'cool',
        'coffee?',
        'chill',
        'hi',
        'nice',
      ]),
      makeComments(900, 120, [
        'what font',
        'nice code',
        'clean',
        'cool',
        'looks good',
        'nice',
        'yeah',
        'ok',
      ]),
      makeComments(1800, 120, [
        'agreed',
        'makes sense',
        'cool',
        'nice',
        'thank you',
        'yep',
        'nice',
        'true',
      ]),
      makeComments(2700, 120, [
        'got it',
        'nice',
        'awesome',
        'cool',
        'good stuff',
        'yep',
        'nice',
        'thanks',
      ]),
      makeComments(3600, 120, [
        'bye',
        'good stream',
        'cya',
        'nice',
        'thanks',
        'peace',
        'cool',
        'gl',
      ]),
    ],
  },
  {
    id: 'eval-vod-5-late-vod-comeback',
    label: '5-Hour Tournament VOD — Real comeback at 4:10:00 (missed by offset-0 detectors)',
    vodLengthSeconds: 18000,
    realHypeOffsets: [15000],
    boringOffsets: [45, 3000],
    pages: [
      makeComments(45, 25, ['yo', 'w stream', 'lets go', 'hype', 'hi', 'first', 'yo', 'gl']),
      makeComments(3000, 80, [
        'loading',
        'waiting',
        'queue',
        'nice',
        'chill',
        'ok',
        'still loading',
        'yep',
      ]),
      makeComments(7000, 75, ['map 1', 'ok', 'nice', 'cool', 'round 3', 'nice', 'good', 'chill']),
      makeComments(11000, 80, ['halftime', 'break', 'brb', 'food', 'nice', 'chill', 'ok', 'yep']),
      // t=15000 (4h10m): Massive comeback burst
      makeComments(15000, 5, [
        'CLUTCH',
        'NO WAY',
        'POGGERS',
        'INSANE',
        'WTF',
        'OOOO',
        'LETS GO',
        'W',
        'CLIP IT',
        'HOLY GOD',
        'OMG',
        'SHEESH',
      ]),
    ],
  },
];
