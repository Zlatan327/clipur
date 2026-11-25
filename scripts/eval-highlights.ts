/**
 * Offline Evaluation Harness for Phase 11 Highlight Detection.
 *
 * Compares:
 * - Legacy v1 detector (single offset-0 chat fetch + no baseline + mock fallback)
 * - Phase 11 Stage 1 (bounded multi-offset sampling + VOD-relative baseline scoring)
 * - Phase 11 Stage 2 (strict Gemini shortlist re-ranking)
 *
 * Usage: npx tsx scripts/eval-highlights.ts
 */

import dotenv from 'dotenv';
dotenv.config({ path: '.env.local' });
dotenv.config();

import {
  fetchTwitchVodMetadata,
  fetchTwitchVodComments,
  analyzeChatVelocity,
  fuseAndRankCandidates,
  sampleTwitchVodComments,
  generateObjectiveShortlist,
  rerankShortlistWithGemini,
  HighlightModeSensitivity,
} from '../src/highlights.js';

interface EvalVod {
  vodId: string;
  streamer: string;
  label: string;
}

const EVAL_VODS: EvalVod[] = [
  { vodId: '2938555281', streamer: 'tarik', label: 'tarik - memes n dreams' },
  { vodId: '2928456534', streamer: 'caedrel', label: 'caedrel - Worlds Finals' },
  { vodId: '2938912970', streamer: 'jasontheween', label: 'jasontheween - Friendsgiving' },
  { vodId: '2939866533', streamer: 'summit1g', label: 'summit1g - WoW Forever' },
  { vodId: '2939600059', streamer: 'shroud', label: 'shroud - Vibing' },
];

function fmt(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return h > 0
    ? `${h}:${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`
    : `${m}:${s.toString().padStart(2, '0')}`;
}

async function evaluateVod(
  vod: EvalVod,
  sensitivity: HighlightModeSensitivity,
  geminiKey?: string,
): Promise<void> {
  console.log('\n============================================================');
  console.log(`VOD: ${vod.label} (${vod.vodId}) | mode=${sensitivity}`);
  console.log('============================================================');

  // 1. Legacy v1 behavior (offset 0 only + mock fallback simulation)
  const legacyComments = await fetchTwitchVodComments(vod.vodId, 0);
  const legacySpikes = analyzeChatVelocity(legacyComments, 10);
  const legacyRanked = fuseAndRankCandidates(legacySpikes, [], 3, 20);
  const legacyUsedMock = legacyRanked.length === 0;

  console.log(
    `\n[OLD v1] offset=0 comments=${legacyComments.length}, mockFallback=${legacyUsedMock}`,
  );
  if (legacyUsedMock) {
    console.log('  -> #1 0:15-0:35 (93/100) [MOCK SAMPLE: Opening hype]');
    console.log('  -> #2 1:15-1:35 (87/100) [MOCK SAMPLE: Mid-stream action]');
  } else {
    for (const c of legacyRanked) {
      console.log(
        `  -> #${c.candidateIndex} ${fmt(c.startTimeSeconds)}-${fmt(c.endTimeSeconds)} (${c.score}/100) ${c.reason}`,
      );
    }
  }

  // 2. Phase 11 Stage 1 + Stage 2
  const meta = await fetchTwitchVodMetadata(vod.vodId);
  const len = meta?.lengthSeconds ?? 3600;
  const title = meta?.title ?? vod.label;
  const sampled = await sampleTwitchVodComments(vod.vodId, len, 12);

  const stage1 = generateObjectiveShortlist(sampled.pages, {
    vodLengthSeconds: len,
    shortlistLimit: 10,
    clipDurationSeconds: 20,
    sensitivity,
  });

  console.log(
    `\n[NEW Stage 1] vodLen=${fmt(len)} pages=${sampled.pages.length}/${sampled.pagesFetched} baseline=${stage1.baselineMessagesPerSecond} msg/s shortlist=${stage1.shortlist.length}`,
  );
  for (const s of stage1.shortlist.slice(0, 6)) {
    console.log(
      `  • cand#${s.candidateId} @ ${fmt(s.startTimeSeconds)} | rate=${s.messagesPerSecond} msg/s (${s.relativeRatio}x) | kw=${s.topKeywords.join(',') || '-'} | chatNorm=${s.normalizedChatScore} | sample="${s.sampleMessages.slice(0, 3).join(' / ')}"`,
    );
  }

  const stage2 = await rerankShortlistWithGemini(stage1.shortlist, title, geminiKey, 3);
  console.log(`\n[NEW Stage 2] usedLlm=${stage2.usedLlm} finalCount=${stage2.ranked.length}`);
  if (stage2.ranked.length === 0) {
    console.log('  -> (No candidates passed threshold — honest empty return, ZERO mocks)');
  } else {
    for (const r of stage2.ranked) {
      const b = r.breakdown;
      console.log(
        `  => #${r.candidateIndex} ${fmt(r.startTimeSeconds)}-${fmt(r.endTimeSeconds)} | final=${r.score}/100 (chat=${b.normalizedChatScore}, exc=${b.llmExcitementScore ?? '-'}, clip=${b.llmClipWorthinessScore ?? '-'}) | ${r.reason}`,
      );
    }
  }
}

async function main() {
  const geminiKey = process.env['GEMINI_API_KEY']?.trim() || undefined;
  console.log(`Gemini API key configured locally: ${Boolean(geminiKey)}`);

  for (const vod of EVAL_VODS) {
    await evaluateVod(vod, 'strict', geminiKey);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
