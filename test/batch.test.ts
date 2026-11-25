import { describe, it, expect } from 'vitest';
import {
  parseSingleRange,
  planSequentialSplit,
  planExplicitRanges,
  validateBatchPlan,
  parseBatchInstructions,
  MAX_BATCH_PARTS,
  MAX_TOTAL_BATCH_DURATION_SECONDS,
} from '../src/batch.js';

describe('Batch Pure Functions (parseSingleRange)', () => {
  it('parses mm:ss range correctly', () => {
    const res = parseSingleRange('0:10-0:25');
    expect(res).not.toBeNull();
    expect(res?.start).toBe(10);
    expect(res?.end).toBe(25);
    expect(res?.duration).toBe(15);
  });

  it('parses "to" syntax and bracketed ranges', () => {
    const res1 = parseSingleRange('1:00 to 1:30');
    expect(res1?.start).toBe(60);
    expect(res1?.end).toBe(90);
    expect(res1?.duration).toBe(30);

    const res2 = parseSingleRange('[0:15 - 0:45]');
    expect(res2?.start).toBe(15);
    expect(res2?.end).toBe(45);
    expect(res2?.duration).toBe(30);
  });

  it('rejects inverted or zero-length ranges', () => {
    expect(parseSingleRange('0:30-0:10')).toBeNull();
    expect(parseSingleRange('0:15-0:15')).toBeNull();
    expect(parseSingleRange('invalid-range')).toBeNull();
  });
});

describe('Batch Planner (planSequentialSplit)', () => {
  it('creates ordered, contiguous slices from 0s', () => {
    const plan = planSequentialSplit(3, 15, 0, '720p');
    expect(plan.type).toBe('split');
    expect(plan.totalParts).toBe(3);
    expect(plan.totalDurationSeconds).toBe(45);
    expect(plan.parts).toHaveLength(3);

    expect(plan.parts[0]).toEqual({
      partIndex: 1,
      startTimeSeconds: 0,
      durationSeconds: 15,
      endTimeSeconds: 15,
    });
    expect(plan.parts[1]).toEqual({
      partIndex: 2,
      startTimeSeconds: 15,
      durationSeconds: 15,
      endTimeSeconds: 30,
    });
    expect(plan.parts[2]).toEqual({
      partIndex: 3,
      startTimeSeconds: 30,
      durationSeconds: 15,
      endTimeSeconds: 45,
    });
  });

  it('respects non-zero start offset', () => {
    const plan = planSequentialSplit(2, 20, 60, '1080p' as any);
    expect(plan.parts[0]?.startTimeSeconds).toBe(60);
    expect(plan.parts[0]?.endTimeSeconds).toBe(80);
    expect(plan.parts[1]?.startTimeSeconds).toBe(80);
    expect(plan.parts[1]?.endTimeSeconds).toBe(100);
  });
});

describe('Batch Planner (planExplicitRanges)', () => {
  it('creates non-contiguous ordered slices', () => {
    const plan = planExplicitRanges(['0:10-0:25', '0:40-0:55'], '720p');
    expect(plan).not.toBeNull();
    expect(plan?.totalParts).toBe(2);
    expect(plan?.totalDurationSeconds).toBe(30);

    expect(plan?.parts[0]).toEqual({
      partIndex: 1,
      startTimeSeconds: 10,
      durationSeconds: 15,
      endTimeSeconds: 25,
    });
    expect(plan?.parts[1]).toEqual({
      partIndex: 2,
      startTimeSeconds: 40,
      durationSeconds: 15,
      endTimeSeconds: 55,
    });
  });

  it('returns null if any range token is invalid', () => {
    const plan = planExplicitRanges(['0:10-0:25', 'bad-token']);
    expect(plan).toBeNull();
  });
});

describe('Batch Constraints & Resource Gates (validateBatchPlan)', () => {
  it('accepts compliant batch plans', () => {
    const validPlan = planSequentialSplit(3, 20, 0);
    expect(validateBatchPlan(validPlan).valid).toBe(true);
  });

  it('rejects plans with more than MAX_BATCH_PARTS (5 parts)', () => {
    const plan = planSequentialSplit(6, 10, 0);
    const result = validateBatchPlan(plan);
    expect(result.valid).toBe(false);
    expect(result.error).toContain(`Maximum allowed is ${MAX_BATCH_PARTS} parts`);
  });

  it('rejects plans exceeding total batch duration (180s)', () => {
    // 4 parts * 50s = 200s (> 180s)
    const plan = planSequentialSplit(4, 50, 0);
    const result = validateBatchPlan(plan);
    expect(result.valid).toBe(false);
    expect(result.error).toContain(
      `exceeds the maximum allowed ${MAX_TOTAL_BATCH_DURATION_SECONDS}s`,
    );
  });
});

describe('Natural Language Batch Instruction Parser (parseBatchInstructions)', () => {
  it('parses "3 parts 15s" split style', () => {
    const res = parseBatchInstructions('3 parts 15s');
    expect(res.isBatch).toBe(true);
    expect(res.plan?.totalParts).toBe(3);
    expect(res.plan?.parts[0]?.durationSeconds).toBe(15);
    expect(res.plan?.parts[2]?.endTimeSeconds).toBe(45);
  });

  it('parses "split 4 parts of 10secs 480p"', () => {
    const res = parseBatchInstructions('split 4 parts of 10secs 480p');
    expect(res.isBatch).toBe(true);
    expect(res.plan?.totalParts).toBe(4);
    expect(res.plan?.parts[0]?.durationSeconds).toBe(10);
    expect(res.plan?.quality).toBe('480p');
  });

  it('parses "from 1:20 split 3 parts 15s"', () => {
    const res = parseBatchInstructions('from 1:20 split 3 parts 15s');
    expect(res.isBatch).toBe(true);
    expect(res.plan?.parts[0]?.startTimeSeconds).toBe(80);
    expect(res.plan?.parts[0]?.endTimeSeconds).toBe(95);
    expect(res.plan?.parts[1]?.startTimeSeconds).toBe(95);
  });

  it('parses explicit comma-separated ranges: "0:10-0:20, 0:40-0:55"', () => {
    const res = parseBatchInstructions('0:10-0:20, 0:40-0:55');
    expect(res.isBatch).toBe(true);
    expect(res.plan?.type).toBe('ranges');
    expect(res.plan?.totalParts).toBe(2);
    expect(res.plan?.parts[0]?.startTimeSeconds).toBe(10);
    expect(res.plan?.parts[1]?.startTimeSeconds).toBe(40);
  });

  it('correctly prioritizes explicit ranges when prefixed with "2 parts" (e.g. "2 parts 0:05-0:15, 0:25-0:35")', () => {
    const res = parseBatchInstructions('2 parts 0:05-0:15, 0:25-0:35');
    expect(res.isBatch).toBe(true);
    expect(res.plan?.type).toBe('ranges');
    expect(res.plan?.totalParts).toBe(2);
    expect(res.plan?.parts[0]?.startTimeSeconds).toBe(5);
    expect(res.plan?.parts[0]?.durationSeconds).toBe(10);
    expect(res.plan?.parts[0]?.endTimeSeconds).toBe(15);
    expect(res.plan?.parts[1]?.startTimeSeconds).toBe(25);
    expect(res.plan?.parts[1]?.durationSeconds).toBe(10);
    expect(res.plan?.parts[1]?.endTimeSeconds).toBe(35);
  });

  it('enforces early rejection on excessive parts: "10 parts 15s"', () => {
    const res = parseBatchInstructions('10 parts 15s');
    expect(res.isBatch).toBe(true);
    expect(res.error).toContain('Maximum allowed is 5 parts');
  });

  it('ignores standard single-clip requests (returns isBatch: false)', () => {
    expect(parseBatchInstructions('10secs').isBatch).toBe(false);
    expect(parseBatchInstructions('0:30 15s').isBatch).toBe(false);
    expect(parseBatchInstructions('from 1:00 for 30s').isBatch).toBe(false);
    expect(parseBatchInstructions('').isBatch).toBe(false);
  });

  it('parses "every 15s for 3 parts" phrasing with URL start offset', () => {
    const res = parseBatchInstructions('every 15s for 3 parts', 120);
    expect(res.isBatch).toBe(true);
    expect(res.plan?.totalParts).toBe(3);
    expect(res.plan?.parts[0]?.startTimeSeconds).toBe(120);
    expect(res.plan?.parts[1]?.startTimeSeconds).toBe(135);
    expect(res.plan?.parts[2]?.startTimeSeconds).toBe(150);
  });

  it('clamps individual part durations within [5s, 60s]', () => {
    const shortSplit = planSequentialSplit(2, 2, 0);
    expect(shortSplit.parts[0]?.durationSeconds).toBe(5);

    const longSplit = planSequentialSplit(2, 90, 0);
    expect(longSplit.parts[0]?.durationSeconds).toBe(60);
  });
});
