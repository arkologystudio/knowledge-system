/**
 * DCR scope ceiling (ported from upstream gbrain v0.50.5.0, 668b9bac30).
 * Anonymous Dynamic Client Registration may register at most `read write`;
 * a `client_credentials` registration (only under --enable-dcr-insecure) is
 * capped at `read`. Privileged scopes are REJECTED with
 * invalid_client_metadata (HTTP 400). Operator registration is unaffected.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { InvalidClientMetadataError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dcrScopeViolation, scopesSupportedForDiscovery, DCR_REGISTRABLE_SCOPES } from '../src/core/scope.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

function provider(opts: { allowClientCredentialsDcr?: boolean } = {}) {
  return new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), ...opts });
}

function authCode(scope?: string) {
  return {
    client_name: 'dcr-ceiling-test',
    redirect_uris: ['https://client.example/cb'],
    grant_types: ['authorization_code'],
    token_endpoint_auth_method: 'none',
    ...(scope === undefined ? {} : { scope }),
  } as any;
}

function machine(scope: string) {
  return {
    client_name: 'dcr-ceiling-m2m',
    redirect_uris: [],
    grant_types: ['client_credentials'],
    token_endpoint_auth_method: 'client_secret_post',
    scope,
  } as any;
}

async function expectRejected(p: unknown, naming: RegExp) {
  let err: unknown;
  try { await p; } catch (e) { err = e; }
  expect(err).toBeInstanceOf(InvalidClientMetadataError);
  expect((err as Error).message).toMatch(naming);
}

describe('dcrScopeViolation', () => {
  test('read/write fit; privileged scopes and agent are named', () => {
    expect(dcrScopeViolation(['read', 'write'], ['authorization_code'])).toBeNull();
    expect(dcrScopeViolation([], ['authorization_code'])).toBeNull();
    expect(dcrScopeViolation(['read', 'admin'], ['authorization_code'])).toMatch(/"admin"/);
    expect(dcrScopeViolation(['sources_admin', 'users_admin'], ['authorization_code'])).toMatch(/sources_admin users_admin/);
    expect(dcrScopeViolation(['agent'], ['authorization_code'])).toMatch(/delegation bindings/);
    expect(dcrScopeViolation(['read'], ['client_credentials'])).toBeNull();
    expect(dcrScopeViolation(['write'], ['client_credentials'])).toMatch(/limited to `read`/);
  });

  test('discovery advertises the ceiling when DCR is on, everything but agent when off', () => {
    expect(scopesSupportedForDiscovery({ enableDcr: true })).toEqual(['read', 'write']);
    expect([...DCR_REGISTRABLE_SCOPES].sort()).toEqual(['read', 'write']);
    const off = scopesSupportedForDiscovery({ enableDcr: false });
    expect(off).toContain('admin');
    expect(off).not.toContain('agent');
  });
});

describe('registerClient (DCR path)', () => {
  test('authorization_code client may self-register read write', async () => {
    const c = await provider().clientsStore.registerClient!(authCode('read write'));
    expect(c.client_id).toMatch(/^gbrain_cl_/);
  });

  for (const scope of ['admin', 'read sources_admin', 'users_admin write', 'agent']) {
    test(`self-registration requesting "${scope}" is rejected with 400`, async () => {
      await expectRejected(provider().clientsStore.registerClient!(authCode(scope)), /dynamic client registration|delegation bindings/);
      const rows = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM oauth_clients WHERE client_name = 'dcr-ceiling-test' AND scope LIKE '%admin%'`);
      expect(rows[0].n).toBe(0);
    });
  }

  test('client_credentials without --enable-dcr-insecure: grant refused before any ceiling talk', async () => {
    await expectRejected(provider().clientsStore.registerClient!(machine('read')), /not permitted via dynamic client registration/);
  });

  test('client_credentials under --enable-dcr-insecure is read-only', async () => {
    const p = provider({ allowClientCredentialsDcr: true });
    const ok = await p.clientsStore.registerClient!(machine('read'));
    expect(ok.client_id).toBeTruthy();
    await expectRejected(p.clientsStore.registerClient!(machine('read write')), /limited to `read`/);
  });

  test('operator registration is unaffected', async () => {
    const reg = await provider().registerClientManual('operator-admin', ['client_credentials'], 'read write admin', []);
    expect(reg.clientId).toBeTruthy();
  });
});
