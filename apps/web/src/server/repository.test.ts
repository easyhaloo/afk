import { describe, expect, it } from 'vitest';
import { bucketWeeklyCommits, normalizeRemotePath, summarizeLanguageCounts } from './repository.js';

describe('repository metadata helpers', () => {
  it('normalizes SSH and HTTPS remote urls into host/path keys', () => {
    expect(normalizeRemotePath('git@github.com:easyhaloo/afk.git')).toBe('github.com/easyhaloo/afk');
    expect(normalizeRemotePath('https://w.src.corp.qihoo.net/fang/services/llm-wiki.git')).toBe('w.src.corp.qihoo.net/fang/services/llm-wiki');
    expect(normalizeRemotePath('https://github.com/EasyHaloo/AFK')).toBe('github.com/easyhaloo/afk');
    expect(normalizeRemotePath('')).toBeUndefined();
    expect(normalizeRemotePath('not-a-url')).toBeUndefined();
  });

  it('buckets commit timestamps across 52 weeks and ignores out-of-window timestamps', () => {
    const now = Date.parse('2026-12-23T08:00:00Z');
    const sec = (daysAgo: number) => Math.floor((now - daysAgo * 24 * 60 * 60 * 1000) / 1000);
    const buckets = bucketWeeklyCommits([sec(1), sec(2), sec(10), sec(400)], now, 52);
    expect(buckets).toHaveLength(52);
    expect(buckets[51]).toBe(2);
    expect(buckets[50]).toBe(1);
    expect(buckets.reduce((sum, n) => sum + n, 0)).toBe(3);
  });

  it('summarizes language counts into sorted percentages with optional Other bucket', () => {
    const counts = new Map([
      ['TypeScript', 70],
      ['CSS', 20],
      ['Python', 10],
    ]);
    expect(summarizeLanguageCounts(counts, 2)).toEqual([
      { name: 'TypeScript', bytes: 70, percent: 70 },
      { name: 'CSS', bytes: 20, percent: 20 },
      { name: 'Other', bytes: 10, percent: 10 },
    ]);
    expect(summarizeLanguageCounts(new Map())).toEqual([]);
  });
});
