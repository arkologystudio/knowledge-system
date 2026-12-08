import { describe, expect, test } from 'bun:test';
import { isExactTitleMatch, titleNameVariants } from '../../src/core/search/title-match.ts';
import { applyExactTitlePin } from '../../src/core/search/hybrid.ts';
import { classifyEvidence } from '../../src/core/search/evidence.ts';
import type { SearchResult } from '../../src/core/types.ts';

function r(slug: string, title: string, score: number, extra: Partial<SearchResult> = {}): SearchResult {
  return { slug, title, score, base_score: score, page_id: 1, type: 'concept', chunk_text: '', chunk_index: 0, chunk_id: 0, ...extra } as SearchResult;
}

describe('isExactTitleMatch', () => {
  test('full title, case/punctuation-insensitive', () => {
    expect(isExactTitleMatch('will ruddick', 'Will Ruddick')).toBe(true);
    expect(isExactTitleMatch('cosmo local credit', 'Cosmo-Local Credit')).toBe(true);
  });
  test('long form and initialism of a "Long Name (LN)" title', () => {
    const t = 'Commitment Pooling Protocol (CPP)';
    expect(isExactTitleMatch('commitment pooling protocol', t)).toBe(true);
    expect(isExactTitleMatch('CPP', t)).toBe(true);
    expect(isExactTitleMatch('Commitment Pooling Protocol (CPP)', t)).toBe(true);
  });
  test('a phrase inside a longer title is not exact', () => {
    expect(isExactTitleMatch('commitment pooling', 'Commitment Pooling Protocol (CPP)')).toBe(false);
    expect(isExactTitleMatch('cosmo-local credit', 'Cosmo-Local Credit (CLC) White Paper v0.6')).toBe(false);
    expect(isExactTitleMatch('regenerative economics', 'Regenerative Economics — Index')).toBe(false);
  });
  test('a non-initialism parenthetical is not a name', () => {
    expect(titleNameVariants('Flow Funding (draft)')).toHaveLength(1);
    expect(isExactTitleMatch('draft', 'Flow Funding (draft)')).toBe(false);
    expect(isExactTitleMatch('flow funding', 'Flow Funding (draft)')).toBe(false);
  });
  test('initialism may skip stopwords', () => {
    expect(isExactTitleMatch('TCO', 'Theory of Change Outline (TCO)')).toBe(true);
    expect(isExactTitleMatch('TOCO', 'Theory of Change Outline (TOCO)')).toBe(true);
  });
  test('empty inputs', () => {
    expect(isExactTitleMatch('', 'X')).toBe(false);
    expect(isExactTitleMatch('x', '')).toBe(false);
  });
});

describe('applyExactTitlePin', () => {
  test('lifts the exactly-named page from rank 9 to rank 1, base_score untouched', () => {
    const rows = [
      r('a', 'Guilds & Mweria', 1.02), r('b', 'Sarafu Network', 0.94), r('c', 'On Guilds', 0.9),
      r('d', 'Cosmo-Local Credit', 0.86), r('cpp', 'Commitment Pooling Protocol (CPP)', 0.84, { base_score: 0.53 }),
    ];
    const out = applyExactTitlePin(rows, 'commitment pooling protocol');
    expect(out[0].slug).toBe('cpp');
    expect(out[0].exact_title_pin).toBe(true);
    expect(out[0].base_score).toBe(0.53);
    expect(out.slice(1).map(x => x.slug)).toEqual(['a', 'b', 'c', 'd']);
    expect(classifyEvidence(out[0])).toBe('exact_title_match');
  });
  test('no exact match -> same array, nothing stamped', () => {
    const rows = [r('a', 'Guilds & Mweria', 1.0), r('b', 'Commitment Pooling Protocol (CPP)', 0.8)];
    const out = applyExactTitlePin(rows, 'pooling protocol');
    expect(out).toBe(rows);
    expect(rows.some(x => x.exact_title_pin)).toBe(false);
  });
  test('several pages share the name: all pinned, existing order kept, capped at 3', () => {
    const rows = [
      r('x', 'Other', 1.0), r('z1', 'ZOA', 0.9), r('z2', 'ZOA', 0.8), r('z3', 'ZOA', 0.7), r('z4', 'ZOA', 0.6),
    ];
    const out = applyExactTitlePin(rows, 'zoa');
    expect(out.map(x => x.slug)).toEqual(['z1', 'z2', 'z3', 'x', 'z4']);
    expect(out[4].exact_title_pin).toBeUndefined();
  });
  test('only the best chunk of a pinned page is lifted', () => {
    const rows = [r('x', 'Other', 1.0), r('p', 'Flow Funding', 0.8), r('y', 'Else', 0.7), r('p', 'Flow Funding', 0.5, { chunk_id: 2 })];
    const out = applyExactTitlePin(rows, 'Flow Funding');
    expect(out.map(x => x.slug)).toEqual(['p', 'x', 'y', 'p']);
  });
  test('same slug in two sources is two pages', () => {
    const rows = [r('x', 'Other', 1.0), r('p', 'Name', 0.8, { source_id: 's1' }), r('p', 'Name', 0.7, { source_id: 's2' })];
    const out = applyExactTitlePin(rows, 'name');
    expect(out.map(x => x.source_id)).toEqual(['s1', 's2', undefined]);
  });
  test('long prose queries are skipped', () => {
    const title = 'one two three four five six seven';
    const rows = [r('x', 'Other', 1.0), r('p', title, 0.5)];
    expect(applyExactTitlePin(rows, title)).toBe(rows);
  });
  test('already rank 1 stays rank 1', () => {
    const rows = [r('p', 'Bio-VaR', 1.0), r('x', 'Other', 0.9)];
    expect(applyExactTitlePin(rows, 'bio var')[0].slug).toBe('p');
  });
});
