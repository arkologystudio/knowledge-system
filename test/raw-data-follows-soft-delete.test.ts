/**
 * Raw data follows its page's soft delete (ported from upstream gbrain
 * v0.50.5.0, 668b9bac30): get_raw_data on a soft-deleted page returns []
 * like a missing page; engine-migration and export opt back in.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await importFromContent(engine, 'notes/raw-follow', '---\ntype: note\n---\nbody text', { noEmbed: true, remote: false });
  await engine.putRawData('notes/raw-follow', 'session', { meta: 'x' });
});

afterAll(async () => {
  await engine.disconnect();
});

describe('getRawData soft-delete follow', () => {
  test('live page returns its rows; soft-deleted page returns [] unless includeDeleted', async () => {
    expect(await engine.getRawData('notes/raw-follow')).toHaveLength(1);
    await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'notes/raw-follow'`);
    expect(await engine.getRawData('notes/raw-follow')).toHaveLength(0);
    expect(await engine.getRawData('notes/raw-follow', 'session')).toHaveLength(0);
    expect(await engine.getRawData('notes/raw-follow', undefined, { includeDeleted: true })).toHaveLength(1);
    await engine.executeRaw(`UPDATE pages SET deleted_at = NULL WHERE slug = 'notes/raw-follow'`);
    expect(await engine.getRawData('notes/raw-follow')).toHaveLength(1);
  });
});
