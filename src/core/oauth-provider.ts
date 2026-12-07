/**
 * GBrain OAuth 2.1 Provider — implements MCP SDK's OAuthServerProvider.
 *
 * Backed by raw SQL (PGLite or Postgres), not the BrainEngine interface.
 * OAuth is infrastructure, not brain operations.
 *
 * Supports:
 * - Client registration (manual via CLI or Dynamic Client Registration)
 * - Authorization code flow with PKCE (for ChatGPT, browser-based clients)
 * - Client credentials flow (for machine-to-machine: Perplexity, Claude)
 * - Token refresh with rotation
 * - Token revocation
 * - Legacy access_tokens fallback for backward compat
 */

import type { Response } from 'express';
import type {
  OAuthClientInformationFull,
  OAuthTokens,
  OAuthTokenRevocationRequest,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { OAuthServerProvider, AuthorizationParams } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo as SdkAuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidTokenError, InvalidClientMetadataError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { hashToken, generateToken, isUndefinedColumnError } from './utils.ts';
import { hasScope, assertAllowedScopes, parseScopeString, InvalidScopeError, dcrScopeViolation } from './scope.ts';
import type { AuthInfo as CoreAuthInfo } from './operations.ts';
import { parseLegacyTokenScope } from './legacy-token-scope.ts';
import {
  resolvePrincipalGrants,
  resolvePrincipalBySubject,
  intersectSources,
  scopesForGrants,
  type PrincipalKind,
} from './principal-grants.ts';
import type { SqlQuery, SqlValue } from './sql-query.ts';
export type { SqlQuery, SqlValue };

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Convert a JS array to a PostgreSQL array literal for PGLite compat.
 *
 * PGLite's `db.query(sql, params)` rejects JS arrays bound directly to TEXT[]
 * columns ("insufficient data left in message"), so we hand-build the array
 * literal `{...}` and let Postgres parse it on insert.
 *
 * SECURITY: every element is wrapped in double quotes with `"` and `\`
 * escaped. Without this, an element containing a comma (e.g., a malicious
 * `redirect_uri` containing `,`) would be parsed by Postgres as MULTIPLE
 * array elements, smuggling values past validation. See CSO finding #5.
 */
export function pgArray(arr: string[]): string {
  if (!arr || arr.length === 0) return '{}';
  const escaped = arr.map(s => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  return `{${escaped.join(',')}}`;
}

/**
 * Allow-list of RFC 7591 §2 `token_endpoint_auth_method` values gbrain
 * accepts at registration. Three values, chosen because the SDK's
 * `mcpAuthRouter` advertises exactly these three in
 * `token_endpoint_auth_methods_supported`:
 *
 * - `client_secret_post` — confidential client; secret in body (default)
 * - `client_secret_basic` — confidential client; secret in Authorization header
 * - `none` — public PKCE-only client (Claude Code, Cursor, ChatGPT custom connector)
 *
 * Three call sites enforce this set:
 *   1. CLI `gbrain auth register-client` (src/commands/auth.ts)
 *   2. Admin `POST /admin/api/register-client` (src/commands/serve-http.ts)
 *   3. DCR `POST /register` (this file, GBrainClientsStore.registerClient)
 *
 * **Read-tolerant by design.** `getClient` returns whatever is stored
 * verbatim — legacy rows with non-allowlist values (e.g. pre-v0.41.3
 * direct UPDATEs) continue to function. The validator gates new writes
 * ONLY; we don't break operators with hand-edited rows on upgrade.
 */
export type TokenEndpointAuthMethod = 'client_secret_post' | 'client_secret_basic' | 'none';

export const ALLOWED_TOKEN_ENDPOINT_AUTH_METHODS = new Set<TokenEndpointAuthMethod>([
  'client_secret_post',
  'client_secret_basic',
  'none',
]);

export class InvalidTokenEndpointAuthMethodError extends Error {
  readonly code = 'invalid_token_endpoint_auth_method';
  constructor(value: unknown) {
    super(
      `Invalid token_endpoint_auth_method: ${JSON.stringify(value)}. ` +
      `Expected one of: ${Array.from(ALLOWED_TOKEN_ENDPOINT_AUTH_METHODS).join(', ')}. ` +
      `RFC 7591 §2 — see https://datatracker.ietf.org/doc/html/rfc7591#section-2.`,
    );
    this.name = 'InvalidTokenEndpointAuthMethodError';
  }
}

/**
 * Validate a token_endpoint_auth_method value at the registration boundary.
 * Throws `InvalidTokenEndpointAuthMethodError` on rejection; returns the
 * typed value on success. Returns `'client_secret_post'` for undefined input
 * (RFC 7591 default).
 *
 * Apply at every registration entry point (CLI, admin endpoint, DCR). Do
 * NOT apply on read — legacy oauth_clients rows with non-allowlist values
 * must continue to function unchanged.
 */
export function validateTokenEndpointAuthMethod(value: unknown): TokenEndpointAuthMethod {
  if (value === undefined || value === null || value === '') return 'client_secret_post';
  if (typeof value !== 'string') throw new InvalidTokenEndpointAuthMethodError(value);
  if (!ALLOWED_TOKEN_ENDPOINT_AUTH_METHODS.has(value as TokenEndpointAuthMethod)) {
    throw new InvalidTokenEndpointAuthMethodError(value);
  }
  return value as TokenEndpointAuthMethod;
}

/**
 * Validate a redirect_uri per RFC 6749 §3.1.2.1.
 *
 * Production redirect_uris MUST be HTTPS. The only allowed plaintext
 * exceptions are loopback (127.0.0.1, ::1, localhost) which are unreachable
 * from the network. Throws a descriptive error on rejection.
 *
 * Used by the DCR (Dynamic Client Registration) path; the CLI registration
 * path trusts the operator and bypasses this gate.
 */
function validateRedirectUri(uri: string): void {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    throw new Error(`Invalid redirect_uri: not a parseable URL: ${uri}`);
  }
  const isLoopback = parsed.hostname === 'localhost'
    || parsed.hostname === '127.0.0.1'
    || parsed.hostname === '[::1]'
    || parsed.hostname === '::1';
  if (parsed.protocol === 'https:') return;
  if (parsed.protocol === 'http:' && isLoopback) return;
  throw new Error(
    `redirect_uri must use https:// (or http://localhost for loopback): ${uri}`,
  );
}

/**
 * Coerce an OAuth timestamp column (Unix epoch seconds, BIGINT) into a JS
 * number, or undefined for SQL NULL.
 *
 * Why this exists: postgres.js with `prepare: false` (the auto-detected setting
 * on Supabase PgBouncer / port 6543; see src/core/db.ts:resolvePrepare) returns
 * BIGINT columns as strings. Two surfaces break on that: (1) the MCP SDK's
 * bearerAuth middleware checks `typeof authInfo.expiresAt === 'number'` and
 * rejects strings; (2) RFC 7591 §3.2.1 requires `client_id_issued_at` and
 * `client_secret_expires_at` to be JSON numbers in DCR responses, not strings.
 *
 * Throws `InvalidTokenError` on non-finite (NaN/Infinity) so corrupt rows fail
 * loud at the boundary instead of letting `expiresAt: NaN` flow through to the
 * SDK as a fake-valid token. `InvalidTokenError` (not a plain `Error`) is the
 * canonical deny shape: it is caught by the SDK's bearerAuth middleware as a
 * 401 invalid_token rather than surfacing as a 500. This matters at the one
 * call site that runs OUTSIDE a try/catch — the governance introspection
 * expiry re-check (`introspectGovernanceToken` step 4) — where an already-
 * `active:true` response bearing a non-finite `expires_at` must still DENY
 * through the canonical path.
 * Returns undefined for SQL NULL so callers decide NULL semantics
 * explicitly. For OAuth, the comparison sites treat NULL as "expired"
 * (fail-closed); the DCR response sites preserve undefined per RFC 7591
 * (the `client_secret_expires_at` field is optional, undefined means
 * "did not expire").
 */
export function coerceTimestamp(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new InvalidTokenError(`coerceTimestamp: non-finite timestamp value ${JSON.stringify(value)}`);
  }
  return n;
}

interface GBrainOAuthProviderOptions {
  sql: SqlQuery;
  /** Default token TTL in seconds (default: 3600 = 1 hour) */
  tokenTtl?: number;
  /** Default refresh token TTL in seconds (default: 30 days) */
  refreshTtl?: number;
  /**
   * Disable Dynamic Client Registration (RFC 7591) while keeping the rest of
   * the OAuth surface intact. When true, `clientsStore.registerClient` is not
   * surfaced to the SDK router, so POST `/register` returns 404 even though
   * the underlying provider can still register clients programmatically via
   * `registerClientManual`. Replaces the previous monkey-patching pattern in
   * serve-http.ts (cleanup, not a security fix — DCR was never reachable
   * before mcpAuthRouter ran).
   */
  dcrDisabled?: boolean;
  /**
   * Allow the consent-bypassing `client_credentials` grant on the unauthenticated
   * Dynamic Client Registration path. Default false (#1353): a self-registered
   * DCR client defaults to `authorization_code` (which goes through /authorize
   * consent), and an explicit `client_credentials` request is rejected. Operators
   * who genuinely need machine-to-machine DCR clients opt in via
   * `--enable-dcr-insecure`. Manual CLI / admin registration is unaffected
   * (operator-trusted, registers grants directly).
   */
  allowClientCredentialsDcr?: boolean;

  // --- GOV-2: governance token introspection (RFC 7662) -------------------
  //
  // When `governanceIntrospectUrl` is set, `verifyAccessToken` routes a token
  // that carries a governance prefix (see `governanceTokenPrefixes`) to the
  // governance service's introspection endpoint instead of the local DB. The
  // introspection response's `allowed_sources` becomes `AuthInfo.allowedSources`
  // — the seam that lets the co-located governance service own identity/grants
  // while the KS remains the authority-free consumer. All fields are optional;
  // when the URL is unset governance introspection is OFF and a governance-
  // prefixed token DENIES (fail-closed on misconfiguration).
  /** Governance introspection endpoint (RFC 7662), e.g. `https://governance.internal/v1/introspect`. */
  governanceIntrospectUrl?: string;
  /** Confidential-client id KS presents to governance (HTTP Basic). */
  governanceClientId?: string;
  /** Confidential-client secret KS presents to governance (HTTP Basic). Never logged. */
  governanceClientSecret?: string;
  /**
   * Bounded introspection cache TTL in ms. Default 0 (disabled) → every read
   * re-introspects → revocation is truly instant. Hard-capped at
   * `GOVERNANCE_CACHE_TTL_HARD_CAP_MS` so worst-case revocation staleness stays
   * small. `active:false` results are never cached.
   */
  governanceCacheTtlMs?: number;
  /**
   * Routable token prefixes that mark a token as governance-minted. Defaults to
   * `['hab_at_', 'hab_pat_']` (short-TTL access + revocable-immortal PAT),
   * mirroring the `generateToken` prefix convention. Governance owns the prefix
   * (it is part of the contract).
   */
  governanceTokenPrefixes?: string[];
  /**
   * Bounded timeout (ms) for the introspection `fetch`. Without it a hung
   * governance endpoint would block the live-brain auth path indefinitely.
   * Default `DEFAULT_GOVERNANCE_INTROSPECT_TIMEOUT_MS` (5000). NaN/≤0 → the
   * default. On timeout the `fetch` aborts and the call fails CLOSED (deny,
   * `InvalidTokenError`) exactly like any other transport fault — it never falls
   * through to the local path or the scalar `default` source.
   */
  governanceIntrospectTimeoutMs?: number;
}

/** Default governance token prefixes (part of the GOV-2 introspection contract). */
export const DEFAULT_GOVERNANCE_TOKEN_PREFIXES = ['hab_at_', 'hab_pat_'] as const;

/**
 * Hard cap on the governance introspection cache TTL (ms). Even when an operator
 * opts into caching, worst-case revocation staleness is bounded to this. The
 * co-located introspection call is a cheap loopback round-trip, so caching is a
 * micro-opt, not a necessity — the cap keeps "instant revocation" nearly true.
 */
export const GOVERNANCE_CACHE_TTL_HARD_CAP_MS = 5000;

/**
 * Default bound (ms) on the governance introspection `fetch`. The introspection
 * call sits on the live-brain auth path; without a timeout a hung governance
 * endpoint blocks every governance-token verification indefinitely (an
 * availability/DoS gap — it never returns valid auth, but it never returns at
 * all). 5s is generous for a co-located loopback round-trip yet still bounds the
 * worst case. Override per-provider via `governanceIntrospectTimeoutMs`
 * (env `GBRAIN_GOVERNANCE_INTROSPECT_TIMEOUT_MS`).
 */
export const DEFAULT_GOVERNANCE_INTROSPECT_TIMEOUT_MS = 5000;

/**
 * Shape of the governance introspection response KS consumes (RFC 7662 §2.2).
 * The canonical fixture (`test/fixtures/governance-introspection.contract.json`)
 * is the byte-identical shared contract artifact both repos pin to.
 */
interface GovernanceIntrospectionResponse {
  active: boolean;
  principal?: string;
  principal_kind?: string;
  allowed_sources?: unknown;
  scopes?: unknown;
  expires_at?: number | null;
  client_name?: string;
  token_id?: string;
}

// ---------------------------------------------------------------------------
// Clients Store
// ---------------------------------------------------------------------------

class GBrainClientsStore implements OAuthRegisteredClientsStore {
  constructor(private sql: SqlQuery, private allowClientCredentialsDcr = false) {}

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const rows = await this.sql`
      SELECT client_id, client_secret_hash, client_name, redirect_uris,
             grant_types, scope, token_endpoint_auth_method,
             client_id_issued_at, client_secret_expires_at
      FROM oauth_clients WHERE client_id = ${clientId}
    `;
    if (rows.length === 0) return undefined;
    const r = rows[0];
    // v0.34.1 (#909): public clients (token_endpoint_auth_method='none')
    // have client_secret_hash = NULL. Normalize SQL NULL to JS undefined
    // so SDK middleware that checks `client.client_secret === undefined`
    // (not `=== null`) correctly identifies the client as public and
    // skips the secret-comparison branch on /token.
    const rawSecret = r.client_secret_hash;
    return {
      client_id: r.client_id as string,
      client_secret: rawSecret == null ? undefined : (rawSecret as string),
      client_name: r.client_name as string,
      redirect_uris: (r.redirect_uris as string[]) || [],
      grant_types: (r.grant_types as string[]) || ['client_credentials'],
      scope: r.scope as string | undefined,
      token_endpoint_auth_method: r.token_endpoint_auth_method as string | undefined,
      client_id_issued_at: coerceTimestamp(r.client_id_issued_at),
      client_secret_expires_at: coerceTimestamp(r.client_secret_expires_at),
    };
  }

  async registerClient(
    client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>,
  ): Promise<OAuthClientInformationFull> {
    // Enforce HTTPS for all redirect_uris on the DCR path (RFC 6749 §3.1.2.1).
    // Without this, an attacker could register a non-loopback http:// URI and
    // exfiltrate auth codes over plaintext. CLI registrations bypass this gate
    // (operators are trusted; they can register http:// for testing).
    for (const uri of client.redirect_uris || []) {
      validateRedirectUri(String(uri));
    }

    // v0.42 (#1353): the DCR path is the unauthenticated network entry point.
    // `client_credentials` skips /authorize entirely, so a self-registered DCR
    // client must NOT get it by default. Default the grant to
    // `authorization_code` when unspecified, and reject an explicit
    // `client_credentials` request unless the operator opted in via
    // `--enable-dcr-insecure`. Gated BEFORE the scope ceiling: when the grant
    // is not on offer at all the reply must say so, not "limited to read".
    // Manual CLI/admin registration bypasses this store method.
    const grantTypes = (client.grant_types && client.grant_types.length > 0)
      ? client.grant_types
      : ['authorization_code'];
    if (!this.allowClientCredentialsDcr && grantTypes.includes('client_credentials')) {
      throw new InvalidClientMetadataError(
        'client_credentials grant is not permitted via dynamic client registration; ' +
        'restart the server with --enable-dcr-insecure to allow it, or register the ' +
        'client via the gbrain CLI / admin API.',
      );
    }

    // DCR scope ceiling (upstream v0.50.5.0): anonymous registration may hold
    // at most `read write` (`read` for an allowed client_credentials
    // registration). Privileged scopes (admin, sources_admin, users_admin,
    // agent) are REJECTED with 400 invalid_client_metadata, never silently
    // granted — /authorize has no owner-approval step in this build, so the
    // ceiling is the only thing between a self-registered client and admin.
    const requestedScopes = parseScopeString(client.scope);
    const ceilingViolation = dcrScopeViolation(requestedScopes, grantTypes);
    if (ceilingViolation) throw new InvalidClientMetadataError(ceilingViolation);

    // v0.28: ALLOWED_SCOPES allowlist. RFC 6749 §5.2 invalid_scope. The DCR
    // path is reachable by any unauthenticated network caller when --enable-dcr
    // is on, so this is the security-relevant gate (manual CLI registration
    // is operator-trusted).
    assertAllowedScopes(requestedScopes);

    // v0.41.3 (T5): validate token_endpoint_auth_method on the DCR path so
    // `--enable-dcr` is not the looser entry point. CLI and admin paths gate
    // through the same `validateTokenEndpointAuthMethod` helper — all three
    // registration entry points share one allow-list.
    const authMethod = validateTokenEndpointAuthMethod(client.token_endpoint_auth_method);

    const clientId = generateToken('gbrain_cl_');
    // v0.34.1 (#909): RFC 7591 §2 — clients that authenticate at the token
    // endpoint via PKCE alone declare `token_endpoint_auth_method: "none"`.
    // For those clients the authorization server MUST NOT issue a client
    // secret. Pre-fix, unconditional secret generation made the MCP SDK's
    // clientAuth middleware check `client.client_secret` on every request,
    // rejecting valid public-client (Claude Code, Cursor) flows.
    //
    // We persist secret_hash = NULL for public clients so `getClient` and
    // the SDK's clientAuth path can detect them via `client_secret_hash IS
    // NULL` and skip the secret comparison. Confidential clients (default
    // `client_secret_post` and explicit `client_secret_basic`) still mint
    // a secret as before.
    const isPublicClient = authMethod === 'none';
    const clientSecret = isPublicClient ? undefined : generateToken('gbrain_cs_');
    const secretHash = clientSecret ? hashToken(clientSecret) : null;
    const now = Math.floor(Date.now() / 1000);

    // v0.34.1 (#861, D2 + D13 + #876): DCR clients get source_id='default'
    // (matches legacy fallback) and federated_read=['default'] (read scope
    // == write scope). Operators who need narrower / wider scope rescope
    // via the CLI later. Pre-v60/v61 brain falls through to the legacy
    // projection (no source_id / federated_read column yet).
    try {
      await this.sql`
        INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris,
                                    grant_types, scope, token_endpoint_auth_method,
                                    client_id_issued_at, source_id, federated_read)
        VALUES (${clientId}, ${secretHash}, ${client.client_name || 'unnamed'},
                ${pgArray((client.redirect_uris || []).map(String))},
                ${pgArray(grantTypes)},
                ${client.scope || ''}, ${authMethod},
                ${now}, ${'default'}, ${pgArray(['default'])})
      `;
    } catch (err) {
      if (isUndefinedColumnError(err, 'federated_read')) {
        try {
          await this.sql`
            INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris,
                                        grant_types, scope, token_endpoint_auth_method,
                                        client_id_issued_at, source_id)
            VALUES (${clientId}, ${secretHash}, ${client.client_name || 'unnamed'},
                    ${pgArray((client.redirect_uris || []).map(String))},
                    ${pgArray(grantTypes)},
                    ${client.scope || ''}, ${authMethod},
                    ${now}, ${'default'})
          `;
        } catch (err2) {
          if (isUndefinedColumnError(err2, 'source_id')) {
            await this.sql`
              INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris,
                                          grant_types, scope, token_endpoint_auth_method,
                                          client_id_issued_at)
              VALUES (${clientId}, ${secretHash}, ${client.client_name || 'unnamed'},
                      ${pgArray((client.redirect_uris || []).map(String))},
                      ${pgArray(grantTypes)},
                      ${client.scope || ''}, ${authMethod},
                      ${now})
            `;
          } else {
            throw err2;
          }
        }
      } else if (isUndefinedColumnError(err, 'source_id')) {
        await this.sql`
          INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris,
                                      grant_types, scope, token_endpoint_auth_method,
                                      client_id_issued_at)
          VALUES (${clientId}, ${secretHash}, ${client.client_name || 'unnamed'},
                  ${pgArray((client.redirect_uris || []).map(String))},
                  ${pgArray(grantTypes)},
                  ${client.scope || ''}, ${authMethod},
                  ${now})
        `;
      } else {
        throw err;
      }
    }

    // Public clients: omit `client_secret` entirely from the response so
    // the wire payload matches RFC 7591 §3.2.1 ("if the client is a
    // public client, the authorization server MUST NOT issue a client
    // secret"). Confidential clients return the freshly-generated secret
    // exactly once — same shape as before.
    const response: OAuthClientInformationFull = {
      ...client,
      client_id: clientId,
      client_id_issued_at: now,
    };
    if (clientSecret) response.client_secret = clientSecret;
    return response;
  }
}

// ---------------------------------------------------------------------------
// OAuth Provider
// ---------------------------------------------------------------------------

export class GBrainOAuthProvider implements OAuthServerProvider {
  private sql: SqlQuery;
  private _clientsStore: GBrainClientsStore;
  private readonly dcrDisabled: boolean;
  private tokenTtl: number;
  private refreshTtl: number;

  // --- GOV-2 governance introspection config (frozen at construction) ------
  private readonly governanceIntrospectUrl?: string;
  private readonly governanceClientId?: string;
  private readonly governanceClientSecret?: string;
  private readonly governanceCacheTtlMs: number;
  private readonly governanceTokenPrefixes: string[];
  private readonly governanceIntrospectTimeoutMs: number;
  /**
   * Bounded introspection cache, keyed on `hashToken(token)` (never the raw
   * token). Only `active:true` results are ever stored; `active:false` is never
   * cached so a revoked token can't be re-served. Empty when TTL=0 (default).
   */
  private readonly governanceCache = new Map<string, { authInfo: SdkAuthInfo; expiresAtMs: number }>();

  constructor(options: GBrainOAuthProviderOptions) {
    this.sql = options.sql;
    this._clientsStore = new GBrainClientsStore(this.sql, options.allowClientCredentialsDcr === true);
    this.dcrDisabled = options.dcrDisabled === true;
    this.tokenTtl = options.tokenTtl || 3600;
    this.refreshTtl = options.refreshTtl || 30 * 24 * 3600;

    // GOV-2: governance introspection is OFF unless an endpoint is configured.
    // Trim so an empty/whitespace env var reads as unset (fail-closed).
    const introUrl = options.governanceIntrospectUrl?.trim();
    this.governanceIntrospectUrl = introUrl ? introUrl : undefined;
    this.governanceClientId = options.governanceClientId;
    this.governanceClientSecret = options.governanceClientSecret;
    // Clamp the cache TTL into [0, hard cap]. NaN/negative → 0 (disabled).
    const rawTtl = Number(options.governanceCacheTtlMs);
    this.governanceCacheTtlMs = Number.isFinite(rawTtl) && rawTtl > 0
      ? Math.min(rawTtl, GOVERNANCE_CACHE_TTL_HARD_CAP_MS)
      : 0;
    const prefixes = options.governanceTokenPrefixes?.filter(p => typeof p === 'string' && p.length > 0);
    this.governanceTokenPrefixes = prefixes && prefixes.length > 0
      ? prefixes
      : [...DEFAULT_GOVERNANCE_TOKEN_PREFIXES];
    // Bound the introspection fetch. NaN/≤0 → the default (a hung endpoint must
    // never block the auth path forever; there is no "unbounded" opt-out).
    const rawTimeout = Number(options.governanceIntrospectTimeoutMs);
    this.governanceIntrospectTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
      ? rawTimeout
      : DEFAULT_GOVERNANCE_INTROSPECT_TIMEOUT_MS;
  }

  /** True when the token carries a governance-minted prefix (contract-routable). */
  private isGovernanceToken(token: string): boolean {
    return this.governanceTokenPrefixes.some(p => token.startsWith(p));
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    if (this.dcrDisabled) {
      // Surface getClient only — without registerClient the SDK's mcpAuthRouter
      // does not wire up the /register DCR endpoint. Replaces the prior
      // monkey-patch in serve-http.ts; the outcome is identical (DCR off-by-
      // default), but the API expresses intent on the constructor instead of
      // requiring callers to mutate `_clientsStore` after construction.
      return {
        getClient: this._clientsStore.getClient.bind(this._clientsStore),
      } as OAuthRegisteredClientsStore;
    }
    return this._clientsStore;
  }

  // -------------------------------------------------------------------------
  // Authorization Code Flow
  // -------------------------------------------------------------------------

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    const code = generateToken('gbrain_code_');
    const codeHash = hashToken(code);
    const expiresAt = Math.floor(Date.now() / 1000) + 600; // 10 minute TTL

    // Scope clamp (RFC 6749 §3.3): the SDK's authorize handler splits
    // `?scope=...` verbatim and forwards the raw list to the provider, so
    // the provider MUST clamp against the client's registered grant. Without
    // this, a `read`-registered client requesting `?scope=admin` would have
    // `['admin']` stored in oauth_codes and returned by exchangeAuthorizationCode
    // as a fully-admin access token. Mirrors the filter pattern already used
    // by exchangeClientCredentials (this file) and exchangeRefreshToken's F3
    // subset enforcement (RFC 6749 §6) so all three grant entry points clamp
    // consistently. When the client requests NO scope, RFC 6749 §3.3 lets the
    // server fall back to a default — we default to the client's full
    // registered scope (matching exchangeClientCredentials, which already does
    // `requestedScope ? ... : allowedScopes`). Previously an omitted request
    // granted the empty set, which then propagated into the access+refresh
    // tokens and never self-healed: every op failed `insufficient_scope` even
    // though the client was registered with `read write`. Clients that omit
    // `scope` on /authorize (e.g. some MCP connectors) hit this. Still clamped
    // to the allowed set, so an explicit over-broad request can't escalate.
    const allowedScopes = parseScopeString(client.scope);
    const requestedScopes = (params.scopes && params.scopes.length) ? params.scopes : allowedScopes;
    const grantedScopes = requestedScopes.filter(s => hasScope(allowedScopes, s));

    await this.sql`
      INSERT INTO oauth_codes (code_hash, client_id, scopes, code_challenge,
                                code_challenge_method, redirect_uri, state, resource, expires_at)
      VALUES (${codeHash}, ${client.client_id},
              ${pgArray(grantedScopes)},
              ${params.codeChallenge}, ${'S256'},
              ${params.redirectUri}, ${params.state || null},
              ${params.resource?.toString() || null}, ${expiresAt})
    `;

    // Redirect back with the code
    const redirectUrl = new URL(params.redirectUri);
    redirectUrl.searchParams.set('code', code);
    if (params.state) redirectUrl.searchParams.set('state', params.state);
    res.redirect(redirectUrl.toString());
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const codeHash = hashToken(authorizationCode);
    // F1 hardening: bind client_id atomically so a wrong client cannot read
    // another client's PKCE challenge. Pre-fix the SELECT didn't filter on
    // client_id at all.
    const rows = await this.sql`
      SELECT code_challenge FROM oauth_codes
      WHERE code_hash = ${codeHash}
        AND client_id = ${client.client_id}
        AND expires_at > ${Math.floor(Date.now() / 1000)}
    `;
    if (rows.length === 0) throw new Error('Authorization code not found or expired');
    return rows[0].code_challenge as string;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const codeHash = hashToken(authorizationCode);
    const now = Math.floor(Date.now() / 1000);

    // F1 + F7c hardening: bind client_id AND redirect_uri atomically into the
    // DELETE WHERE clause. RFC 6749 §10.5 requires auth codes be single-use;
    // RFC 6749 §4.1.3 requires the token endpoint validate redirect_uri
    // matches the value sent at /authorize. The previous SELECT-then-compare
    // pattern (a) burned the code on the wrong-client path so the legitimate
    // client could not retry, and (b) ignored redirect_uri on exchange
    // entirely. With RETURNING, the second request — or any wrong-client /
    // wrong-redirect-uri attempt — gets zero rows back and fails cleanly.
    // The legitimate client's code stays available for one valid redemption.
    //
    // Use `redirectUri !== undefined` rather than truthy — an attacker
    // submitting `redirect_uri=""` (empty string) at /token would otherwise
    // hit the falsy branch and bypass the binding entirely.
    const rows = redirectUri !== undefined
      ? await this.sql`
          DELETE FROM oauth_codes
          WHERE code_hash = ${codeHash}
            AND client_id = ${client.client_id}
            AND redirect_uri = ${redirectUri}
            AND expires_at > ${now}
          RETURNING client_id, scopes, resource
        `
      : await this.sql`
          DELETE FROM oauth_codes
          WHERE code_hash = ${codeHash}
            AND client_id = ${client.client_id}
            AND expires_at > ${now}
          RETURNING client_id, scopes, resource
        `;
    if (rows.length === 0) throw new Error('Authorization code not found or expired');

    const codeRow = rows[0];

    // Issue tokens
    const scopes = (codeRow.scopes as string[]) || [];
    return this.issueTokens(client.client_id, scopes, resource, true);
  }

  // -------------------------------------------------------------------------
  // Refresh Token
  // -------------------------------------------------------------------------

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const tokenHash = hashToken(refreshToken);
    const now = Math.floor(Date.now() / 1000);

    // F2 hardening: bind client_id atomically into the DELETE WHERE clause.
    // RFC 6749 §10.4 detection of stolen refresh tokens depends on second-use
    // failure. The previous SELECT-then-DELETE pattern + post-hoc client
    // compare let an attacker who guessed/stole a refresh token burn it on
    // the wrong-client path, defeating the stolen-token signal for the
    // legitimate client. With the predicate in the DELETE, wrong-client
    // attempts get zero rows back; the legitimate client retains the row
    // for one valid rotation.
    const rows = await this.sql`
      DELETE FROM oauth_tokens
      WHERE token_hash = ${tokenHash}
        AND token_type = 'refresh'
        AND client_id = ${client.client_id}
      RETURNING client_id, scopes, expires_at
    `;
    if (rows.length === 0) throw new Error('Refresh token not found');

    const row = rows[0];
    // NULL expires_at is treated as expired (fail-closed). Schema permits NULL
    // even though issueTokens always sets it, so a corrupt or hand-modified row
    // can't ride past validation.
    const expiresAt = coerceTimestamp(row.expires_at);
    if (expiresAt === undefined || expiresAt < now) throw new Error('Refresh token expired');

    // F3 hardening: requested scopes on refresh MUST be a subset of the
    // original grant on this refresh token's row. RFC 6749 §6: "the scope of
    // the access token … MUST NOT include any scope not originally granted by
    // the resource owner." Scope is checked against the row's scopes (the
    // grant), NOT against the client's currently-allowed scopes (which can
    // expand later). Omitted scope (`undefined`) inherits the original grant
    // verbatim and stays distinct from an explicit empty array.
    //
    // v0.28: hasScope replaces exact-string-match so an `admin` grant CAN
    // refresh down to `sources_admin` (admin implies all). Without this,
    // gstack /setup-gbrain Path 4 — which mints a sources_admin-scoped
    // refresh — would fail when the brain admin's bootstrap token was
    // issued at the `admin` tier.
    const grantedScopes = (row.scopes as string[]) || [];
    if (scopes && scopes.some(s => !hasScope(grantedScopes, s))) {
      throw new Error('Requested scope exceeds refresh token grant');
    }
    const tokenScopes = scopes ?? grantedScopes;
    return this.issueTokens(client.client_id, tokenScopes, resource, true);
  }

  // -------------------------------------------------------------------------
  // Token Verification
  // -------------------------------------------------------------------------

  async verifyAccessToken(token: string): Promise<SdkAuthInfo> {
    const tokenHash = hashToken(token);
    const now = Math.floor(Date.now() / 1000);

    // GOV-2: governance-introspection branch (runs BEFORE the local DB lookup).
    // A token carrying a governance prefix is NEVER a local DB token — its
    // authority is the governance service's introspection endpoint. This branch
    // is fail-closed at every exit: prefix-but-not-configured, inactive,
    // empty/missing allowed_sources, unreachable/timeout/non-200/malformed all
    // THROW (deny). It NEVER falls through to the local path or the scalar
    // `default` source — that is the exact cross-scope leak class the ctx.auth
    // fix sealed. Non-governance tokens (the transitional bootstrap/legacy admin
    // token) skip this entirely and take the local path below.
    if (this.isGovernanceToken(token)) {
      return this.introspectGovernanceToken(token, tokenHash, now);
    }

    // Try OAuth tokens first. JOIN oauth_clients in the same query so
    // verifyAccessToken returns client_name AND source_id in AuthInfo —
    // eliminates the separate per-request lookup at serve-http.ts that
    // was the N+1 hot path (see PR #586 review D14=B; v0.34.1 #861 D2
    // adds the source_id thread on the same JOIN).
    //
    // v0.34.1 (#861): the JOIN guards on a c.source_id column that
    // migration v60 adds. Pre-v60 brains throw a "column does not exist"
    // error here — caught at the boundary via isUndefinedColumnError so
    // unmigrated brains degrade to "no source scope" rather than refusing
    // every token verification.
    let oauthRows: Record<string, unknown>[];
    try {
      oauthRows = await this.sql`
        SELECT t.client_id, t.scopes, t.expires_at, t.resource, c.client_name,
               c.source_id, c.federated_read
        FROM oauth_tokens t
        LEFT JOIN oauth_clients c ON c.client_id = t.client_id
        WHERE t.token_hash = ${tokenHash} AND t.token_type = 'access'
      `;
    } catch (err) {
      // v0.34.1: pre-v60 brain → source_id column missing. Pre-v61 brain →
      // federated_read column missing. Both classes degrade to legacy
      // projection so auth keeps working until the operator runs
      // apply-migrations. Probe both column names so partial-upgrade brains
      // (v60 applied but v61 didn't yet) also fall through cleanly.
      if (isUndefinedColumnError(err, 'source_id') || isUndefinedColumnError(err, 'federated_read')) {
        // Try the v60-only projection first (source_id but no federated_read).
        try {
          oauthRows = await this.sql`
            SELECT t.client_id, t.scopes, t.expires_at, t.resource, c.client_name, c.source_id
            FROM oauth_tokens t
            LEFT JOIN oauth_clients c ON c.client_id = t.client_id
            WHERE t.token_hash = ${tokenHash} AND t.token_type = 'access'
          `;
        } catch (err2) {
          if (isUndefinedColumnError(err2, 'source_id')) {
            // Truly pre-v60: no source_id either. Pre-v0.34 projection.
            oauthRows = await this.sql`
              SELECT t.client_id, t.scopes, t.expires_at, t.resource, c.client_name
              FROM oauth_tokens t
              LEFT JOIN oauth_clients c ON c.client_id = t.client_id
              WHERE t.token_hash = ${tokenHash} AND t.token_type = 'access'
            `;
          } else {
            throw err2;
          }
        }
      } else {
        throw err;
      }
    }

    if (oauthRows.length > 0) {
      const row = oauthRows[0];
      // NULL expires_at is treated as expired (fail-closed). Schema permits NULL,
      // and the SDK's bearerAuth requires `typeof expiresAt === 'number'` — we
      // throw here rather than return an undefined-bearing AuthInfo.
      const expiresAt = coerceTimestamp(row.expires_at);
      if (expiresAt === undefined || expiresAt < now) {
        throw new InvalidTokenError('Token expired');
      }
      // v0.34.1 (#876): federated_read normalization. SELECT returns
      // either a JS array (Postgres / PGLite text[] driver mapping) or
      // undefined when the legacy projection ran (pre-v61 brain). Empty
      // array vs undefined matters: empty array = explicit no-federated-
      // read; undefined = column missing on this brain.
      const federatedRaw = row.federated_read;
      const allowedSources = Array.isArray(federatedRaw)
        ? (federatedRaw as string[])
        : undefined;
      return {
        token,
        clientId: row.client_id as string,
        clientName: (row.client_name as string | null) ?? undefined,
        scopes: (row.scopes as string[]) || [],
        expiresAt,
        resource: row.resource ? new URL(row.resource as string) : undefined,
        // v0.34.1 (#861, D2): source-isolation scope from oauth_clients.
        // Undefined when the row predates v60 or when the brain itself
        // predates v60 (fell through to the legacy projection above).
        sourceId: (row.source_id as string | null) ?? undefined,
        // v0.34.1 (#876): federated read scope. sourceScopeOpts in
        // operations.ts prefers this array over scalar sourceId when set
        // and non-empty.
        allowedSources,
      } as CoreAuthInfo as SdkAuthInfo;
    }

    // Fallback: legacy access_tokens table (backward compat + KS-A principal
    // tokens). Modern legacy rows may carry permissions.source_id from the
    // pre-OAuth bearer-token path; OAuth transport must preserve that same
    // source grant instead of pinning every legacy token to `default`.
    //
    // KS-A: this same table now also backs principal-scoped tokens — a scoped
    // PAT or a minted short-TTL token is an access_tokens row carrying
    // principal_id + allowed_sources (+ expires_at). `SELECT *` (rather than the
    // named-column projection with per-column fallback) keeps this path
    // forward/backward compatible across a rolling deploy: pre-v124 brains
    // simply don't return the new keys (→ undefined → the legacy branch below),
    // post-v124 brains do — no isUndefinedColumnError ladder required.
    const legacyRows = await this.sql`
      SELECT * FROM access_tokens
      WHERE token_hash = ${tokenHash} AND revoked_at IS NULL
    `;

    if (legacyRows.length > 0) {
      const row = legacyRows[0];
      const name = row.name as string;

      // KS-A: enforce a real expiry when the row carries one (minted short-TTL
      // token). Legacy grandfather rows (expires_at NULL/absent) skip this and
      // keep their historical never-expire semantics below. Fail-closed on a
      // present-but-past expiry.
      const rowExpiry = coerceTimestamp(row.expires_at);
      if (rowExpiry !== undefined && rowExpiry < now) {
        throw new InvalidTokenError('Token expired');
      }

      // Update last_used_at (single-identifier: name = clientId = clientName).
      await this.sql`
        UPDATE access_tokens SET last_used_at = now() WHERE token_hash = ${tokenHash}
      `;

      // KS-A principal-scoped token branch. A row bound to a principal (or
      // carrying an explicit allowed_sources) is NOT a full-admin grandfather
      // token — it is scoped to its stored sources + scopes. FAIL-CLOSED: a
      // principal row that resolves to ZERO allowed sources is DENIED, never
      // defaulted (an empty allowedSources would fall through sourceScopeOpts to
      // the scalar `default` source — the exact leak class the ctx.auth fix
      // sealed). Mint/pat-issue never persist an empty allowed_sources, so this
      // is defense-in-depth.
      const rawAllowed = row.allowed_sources;
      if (row.principal_id != null || Array.isArray(rawAllowed)) {
        const allowedSources = Array.isArray(rawAllowed)
          ? (rawAllowed as unknown[]).filter((s): s is string => typeof s === 'string' && s.length > 0)
          : [];
        if (allowedSources.length === 0) {
          throw new InvalidTokenError('Invalid token');
        }
        const storedScopes = Array.isArray(row.scopes)
          ? (row.scopes as unknown[]).filter((s): s is string => typeof s === 'string' && s.length > 0)
          : [];
        const scopes = storedScopes.length > 0 ? storedScopes : ['read'];
        return {
          token,
          clientId: name,
          clientName: name,
          // The bound human, for write attribution (see git-identity.ts).
          ...(typeof row.principal_id === 'number' ? { principalId: row.principal_id } : {}),
          scopes,
          // A minted token carries its real short expiry; a PAT (expires_at
          // NULL) is revocable-immortal, surfaced as a 1yr-forward marker to
          // satisfy the SDK's `typeof expiresAt === 'number'` requirement.
          expiresAt: rowExpiry ?? (Math.floor(Date.now() / 1000) + 365 * 24 * 3600),
          // Scalar write floor = the first allowed source; the federated array
          // is what the enforcement ladder actually reads.
          sourceId: allowedSources[0],
          allowedSources,
        } as CoreAuthInfo as SdkAuthInfo;
      }

      // Legacy tokens get full admin access (grandfather in).
      const permissionsRaw = row.permissions;
      let permissions: unknown = permissionsRaw;
      if (typeof permissionsRaw === 'string') {
        try {
          permissions = JSON.parse(permissionsRaw);
        } catch {
          permissions = undefined;
        }
      }
      const sourceGrant = permissions && typeof permissions === 'object'
        ? (permissions as Record<string, unknown>).source_id
        : undefined;
      const { sourceId, allowedSources } = parseLegacyTokenScope(sourceGrant);
      return {
        token,
        clientId: name,
        clientName: name,
        scopes: ['read', 'write', 'admin'],
        expiresAt: Math.floor(Date.now() / 1000) + 365 * 24 * 3600, // Legacy tokens never expire — set 1yr future
        // Legacy tokens without an explicit permissions.source_id grant keep
        // the historical 'default' source floor. Array grants become
        // allowedSources for federated reads, matching legacy HTTP transport.
        sourceId,
        allowedSources,
      } as CoreAuthInfo as SdkAuthInfo;
    }

    throw new InvalidTokenError('Invalid token');
  }

  // -------------------------------------------------------------------------
  // GOV-2: Governance token introspection (RFC 7662 consumer half)
  // -------------------------------------------------------------------------

  /**
   * Resolve a governance-minted opaque reference token by introspecting it
   * against the co-located governance service (RFC 7662). Returns an `AuthInfo`
   * whose `allowedSources` comes from the introspection response — the seam that
   * moves grant authority out of the KS engine.
   *
   * FAIL-CLOSED at every branch — a governance-prefixed token that can't be
   * positively affirmed as active + scoped is DENIED (`InvalidTokenError`). It
   * never falls back to the local DB path or the scalar `default` source.
   *
   *   1. introspection not configured        → deny (misconfig fails closed)
   *   2. active:false / unknown / revoked     → deny (zero access)
   *   3. active:true, empty/missing scope     → deny (never unscoped/`default`)
   *   4. active:true, expires_at < now        → deny (defensive clock-skew re-check)
   *   5. unreachable/timeout/non-200/bad JSON → deny (never the local path)
   *   6. active:true + non-empty scope        → AuthInfo{ allowedSources }
   *
   * The bounded cache (default TTL=0) is consulted first; only `active:true`
   * results are ever cached, keyed on the token HASH (never the raw token).
   */
  private async introspectGovernanceToken(
    token: string,
    tokenHash: string,
    now: number,
  ): Promise<SdkAuthInfo> {
    // (1) Prefix matched but introspection is not configured → fail closed.
    // A governance token can only be honored by the authority; without it,
    // deny rather than risk falling through to any local interpretation.
    if (!this.governanceIntrospectUrl || !this.governanceClientId || !this.governanceClientSecret) {
      throw new InvalidTokenError('Governance introspection not configured');
    }

    // Bounded cache lookup (only active results are ever stored here).
    if (this.governanceCacheTtlMs > 0) {
      const cached = this.governanceCache.get(tokenHash);
      if (cached) {
        if (cached.expiresAtMs > Date.now()) return cached.authInfo;
        this.governanceCache.delete(tokenHash);
      }
    }

    // Call the introspection endpoint. The URL is taken verbatim from config
    // (an exact-value, operator-trusted allowlist) — no user/token-derived URL
    // ever reaches fetch — so it is DELIBERATELY not run through
    // fetchWithSSRFGuard, which rejects the private/co-located governance host.
    let response: GovernanceIntrospectionResponse;
    try {
      const basic = Buffer.from(`${this.governanceClientId}:${this.governanceClientSecret}`).toString('base64');
      const body = new URLSearchParams({ token, token_type_hint: 'access_token' }).toString();
      const res = await fetch(this.governanceIntrospectUrl, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body,
        // Bound the call so a hung governance endpoint can't block the auth path
        // forever. On expiry fetch rejects with a TimeoutError → the catch below
        // fails closed (deny), never a fall-through.
        signal: AbortSignal.timeout(this.governanceIntrospectTimeoutMs),
      });
      // (5a) Non-200 → deny. Never leak the status into a fall-through.
      if (!res.ok) {
        throw new InvalidTokenError('Governance introspection failed');
      }
      response = (await res.json()) as GovernanceIntrospectionResponse;
    } catch (err) {
      // (5b) Unreachable / timeout / malformed JSON / any transport fault →
      // fail closed. Re-throw an already-shaped InvalidTokenError as-is;
      // wrap everything else so we NEVER leak a non-deny outcome.
      if (err instanceof InvalidTokenError) throw err;
      // AbortSignal.timeout(...) fired → the endpoint hung past the bound. Same
      // fail-closed outcome as any transport fault; distinct message for logs.
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        throw new InvalidTokenError('Governance introspection timed out');
      }
      throw new InvalidTokenError('Governance introspection unreachable');
    }

    // (2) Inactive / unknown / revoked / expired → deny. active:false is the
    // ONLY negative shape (RFC 7662 §2.2); it is never cached.
    if (!response || response.active !== true) {
      throw new InvalidTokenError('Token inactive');
    }

    // (3) Active but no scope → deny. An empty allowed_sources MUST NOT widen to
    // "all sources" or fall to the scalar `default` — mirrors the
    // sourceScopeOpts "[] is not all" rule. Defense-in-depth: the mint proves
    // it never issues an empty scope, but we re-enforce here.
    const allowedSources = Array.isArray(response.allowed_sources)
      ? (response.allowed_sources as unknown[]).filter(
          (s): s is string => typeof s === 'string' && s.length > 0,
        )
      : [];
    if (allowedSources.length === 0) {
      throw new InvalidTokenError('Token carries no allowed sources');
    }

    // (4) Defensive expiry re-check on top of trusting `active`. `expires_at` is
    // epoch seconds; null (a PAT) → no wall-clock expiry, surfaced as a
    // 1yr-forward marker to satisfy the SDK's `typeof expiresAt === 'number'`.
    const rawExpiry = response.expires_at;
    const expiresAt = coerceTimestamp(rawExpiry ?? undefined);
    if (expiresAt !== undefined && expiresAt < now) {
      throw new InvalidTokenError('Token expired');
    }

    const scopes = Array.isArray(response.scopes)
      ? (response.scopes as unknown[]).filter((s): s is string => typeof s === 'string' && s.length > 0)
      : [];

    const authInfo = {
      token,
      // token_id is the opaque governance token id → AuthInfo.clientId (KS
      // read-audit key). Fall back to the token hash if governance omits it.
      clientId: (typeof response.token_id === 'string' && response.token_id) || tokenHash,
      clientName: typeof response.client_name === 'string' ? response.client_name : undefined,
      scopes: scopes.length > 0 ? scopes : ['read'],
      // PAT (expires_at NULL) → revocable-immortal; SDK requires a number.
      expiresAt: expiresAt ?? (now + 365 * 24 * 3600),
      issuer: 'governance',
      // allowedSources is the scope driver; leave sourceId undefined so
      // sourceScopeOpts prefers the federated array (operations.ts:435-443).
      allowedSources,
    } as CoreAuthInfo as SdkAuthInfo;

    // Cache ONLY active results, and only when caching is enabled. active:false
    // is never stored (a revoked token must not be re-served from cache).
    if (this.governanceCacheTtlMs > 0) {
      this.governanceCache.set(tokenHash, {
        authInfo,
        expiresAtMs: Date.now() + this.governanceCacheTtlMs,
      });
    }

    return authInfo;
  }

  // -------------------------------------------------------------------------
  // Token Revocation
  // -------------------------------------------------------------------------

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    const tokenHash = hashToken(request.token);
    // F4 hardening: bind client_id so a client can only revoke its own
    // tokens. RFC 7009 §2.1: "The authorization server first validates the
    // client credentials … and then verifies whether the token was issued
    // to the client making the revocation request." Pre-fix, any
    // authenticated client that knew (or guessed) another client's token
    // hash could revoke it.
    await this.sql`
      DELETE FROM oauth_tokens
      WHERE token_hash = ${tokenHash}
        AND client_id = ${client.client_id}
    `;
  }

  // -------------------------------------------------------------------------
  // Client Credentials (called by custom handler, not SDK)
  // -------------------------------------------------------------------------

  /**
   * v0.37.7.0 #1166 — verify a confidential client's secret without
   * spending it. Returns the validated client info on success, throws
   * with an opaque "Invalid client" message on failure (mirrors RFC 6749
   * §5.2 invalid_client semantics). Used by the serve-http custom
   * /token handler for `authorization_code` + `refresh_token` grants on
   * confidential clients, since the SDK's plaintext compare in
   * clientAuth.js can't see our hash-only storage.
   *
   * Public clients (token_endpoint_auth_method === 'none') return
   * `client_secret_hash = NULL` from getClient; this method refuses
   * them so the SDK's PKCE path stays the canonical surface.
   */
  async verifyConfidentialClientSecret(
    clientId: string,
    presentedSecret: string,
  ): Promise<OAuthClientInformationFull> {
    const client = await this._clientsStore.getClient(clientId);
    if (!client) throw new Error('Invalid client');
    // Public client — refuse to use this hash-compare path.
    if (client.client_secret === undefined) {
      throw new Error('Invalid client');
    }
    const presentedHash = hashToken(presentedSecret);
    // client.client_secret is the stored SHA-256 hash (getClient returns
    // it as the `client_secret` field per the v0.34.1.0 normalization).
    // Compare via SHA-256-then-equals; constant-time compare a follow-up.
    if (client.client_secret !== presentedHash) {
      throw new Error('Invalid client');
    }
    // Soft-delete probe — same shape as exchangeClientCredentials.
    try {
      const [revoked] = await this.sql`SELECT deleted_at FROM oauth_clients WHERE client_id = ${clientId} AND deleted_at IS NOT NULL`;
      if (revoked) throw new Error('Client has been revoked');
    } catch (e) {
      if (e instanceof Error && e.message === 'Client has been revoked') throw e;
      if (!isUndefinedColumnError(e, 'deleted_at')) throw e;
    }
    return client;
  }

  async exchangeClientCredentials(
    clientId: string,
    clientSecret: string,
    requestedScope?: string,
  ): Promise<OAuthTokens> {
    const client = await this._clientsStore.getClient(clientId);
    if (!client) throw new Error('Client not found');

    // Check if client has been revoked (soft-deleted). The deleted_at column
    // is recent — pre-migration brains don't have it, so the probe must
    // tolerate that one specific failure mode without swallowing real errors
    // (lock timeouts, network blips, auth failures).
    try {
      const [revoked] = await this.sql`SELECT deleted_at FROM oauth_clients WHERE client_id = ${clientId} AND deleted_at IS NOT NULL`;
      if (revoked) throw new Error('Client has been revoked');
    } catch (e) {
      // F5 hardening: surface anything that ISN'T a missing-column error.
      // Bare `catch {}` masked DB outages as "client not revoked" — fail-open
      // posture in a security-sensitive code path.
      if (e instanceof Error && e.message === 'Client has been revoked') throw e;
      if (!isUndefinedColumnError(e, 'deleted_at')) throw e;
    }

    // Check grant type first (before verifying secret)
    const grants = (client.grant_types as string[]) || [];
    if (!grants.includes('client_credentials')) {
      throw new Error('Client credentials grant not authorized for this client');
    }

    // Verify secret
    const secretHash = hashToken(clientSecret);
    if (client.client_secret !== secretHash) throw new Error('Invalid client secret');

    // Determine scopes. v0.28 swaps exact-string-match for hasScope so a
    // client whose grant is `admin` can mint tokens that include implied
    // scopes like `sources_admin` (admin implies all). Tokens are still
    // capped by what the client was registered for — this only changes how
    // the cap is computed.
    const allowedScopes = parseScopeString(client.scope);
    const requestedScopes = requestedScope ? parseScopeString(requestedScope) : allowedScopes;
    const grantedScopes = requestedScopes.filter(s => hasScope(allowedScopes, s));

    // Per-client TTL override (stored in oauth_clients.token_ttl)
    // Column may not exist on PGLite/older schemas — graceful fallback
    let clientTtl: number | undefined;
    try {
      const ttlRows = await this.sql`SELECT token_ttl FROM oauth_clients WHERE client_id = ${clientId}`;
      if (ttlRows.length > 0 && ttlRows[0].token_ttl) clientTtl = Number(ttlRows[0].token_ttl);
    } catch (e) {
      // F5 hardening: same posture as the deleted_at probe above. Only the
      // "column doesn't exist" path is a non-fatal fall-through.
      if (!isUndefinedColumnError(e, 'token_ttl')) throw e;
    }

    // Client credentials: access token only, NO refresh token (RFC 6749 4.4.3)
    return this.issueTokens(clientId, grantedScopes, undefined, false, clientTtl);
  }

  // -------------------------------------------------------------------------
  // Maintenance
  // -------------------------------------------------------------------------

  async sweepExpiredTokens(): Promise<number> {
    const now = Math.floor(Date.now() / 1000);
    // F6 hardening: postgres.js and PGLite expose deleted-row count on
    // different shapes; `(result as any).count` returned 0 on at least one
    // engine even when rows were deleted, and codes were never counted at
    // all. RETURNING 1 + array length is portable across both engines.
    const result = await this.sql`
      DELETE FROM oauth_tokens WHERE expires_at < ${now} RETURNING 1
    `;
    const deletedCodes = await this.sql`
      DELETE FROM oauth_codes WHERE expires_at < ${now} RETURNING 1
    `;
    return result.length + deletedCodes.length;
  }

  // -------------------------------------------------------------------------
  // CLI Registration Helper
  // -------------------------------------------------------------------------

  async registerClientManual(
    name: string,
    grantTypes: string[],
    scopes: string,
    redirectUris: string[] = [],
    sourceId: string = 'default',
    federatedRead?: string[],
    tokenEndpointAuthMethod?: string,
  ): Promise<{ clientId: string; clientSecret?: string }> {
    // v0.28: ALLOWED_SCOPES allowlist. Reject `--scopes "read flying-unicorn"`
    // at registration so meaningless scope strings can't pile up in the DB.
    // Pre-allowlist clients keep working (allowlist is registration-time;
    // existing rows aren't re-validated).
    assertAllowedScopes(parseScopeString(scopes));

    // v0.41.3 (T1+T2): validate token_endpoint_auth_method at the registration
    // boundary. Throws InvalidTokenEndpointAuthMethodError on bad input.
    // Default is `client_secret_post` (RFC 7591 §2).
    const authMethod = validateTokenEndpointAuthMethod(tokenEndpointAuthMethod);

    const clientId = generateToken('gbrain_cl_');
    // v0.41.3 (T2): atomic public-client INSERT. When the caller declares
    // `tokenEndpointAuthMethod: 'none'` we mint NO secret and INSERT with
    // client_secret_hash = NULL in a single statement. Pre-fix, the admin
    // endpoint did INSERT-then-UPDATE which left a confidential row stranded
    // if the UPDATE failed mid-flight (codex F4). Confidential clients
    // (`client_secret_post` / `client_secret_basic`) get the secret minted
    // and hashed as before.
    const isPublicClient = authMethod === 'none';
    const clientSecret = isPublicClient ? undefined : generateToken('gbrain_cs_');
    const secretHash = clientSecret ? hashToken(clientSecret) : null;
    const now = Math.floor(Date.now() / 1000);

    // v0.34.1 (#861 + #876): persist source_id AND federated_read so
    // verifyAccessToken can populate both AuthInfo fields. Defaults:
    //   source_id = 'default' (matches v60 backfill)
    //   federated_read = [source_id] when omitted (a non-federated client
    //                    has read scope == write scope, the v0.33 default)
    const federated = federatedRead && federatedRead.length > 0 ? federatedRead : [sourceId];
    try {
      await this.sql`
        INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris,
                                    grant_types, scope, token_endpoint_auth_method,
                                    client_id_issued_at,
                                    source_id, federated_read)
        VALUES (${clientId}, ${secretHash}, ${name},
                ${pgArray(redirectUris)}, ${pgArray(grantTypes)}, ${scopes}, ${authMethod}, ${now},
                ${sourceId}, ${pgArray(federated)})
      `;
    } catch (err) {
      // Pre-v60 / pre-v61 brain: column missing. Fall back through both
      // projections so registration still works until apply-migrations.
      if (isUndefinedColumnError(err, 'federated_read')) {
        // v60-only brain: source_id but no federated_read.
        try {
          await this.sql`
            INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris,
                                        grant_types, scope, token_endpoint_auth_method,
                                        client_id_issued_at, source_id)
            VALUES (${clientId}, ${secretHash}, ${name},
                    ${pgArray(redirectUris)}, ${pgArray(grantTypes)}, ${scopes}, ${authMethod}, ${now}, ${sourceId})
          `;
        } catch (err2) {
          if (isUndefinedColumnError(err2, 'source_id')) {
            await this.sql`
              INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris,
                                          grant_types, scope, token_endpoint_auth_method,
                                          client_id_issued_at)
              VALUES (${clientId}, ${secretHash}, ${name},
                      ${pgArray(redirectUris)}, ${pgArray(grantTypes)}, ${scopes}, ${authMethod}, ${now})
            `;
          } else {
            throw err2;
          }
        }
      } else if (isUndefinedColumnError(err, 'source_id')) {
        await this.sql`
          INSERT INTO oauth_clients (client_id, client_secret_hash, client_name, redirect_uris,
                                      grant_types, scope, token_endpoint_auth_method,
                                      client_id_issued_at)
          VALUES (${clientId}, ${secretHash}, ${name},
                  ${pgArray(redirectUris)}, ${pgArray(grantTypes)}, ${scopes}, ${authMethod}, ${now})
        `;
      } else {
        throw err;
      }
    }

    return { clientId, clientSecret };
  }

  // -------------------------------------------------------------------------
  // Internal: Issue access + optional refresh tokens
  // -------------------------------------------------------------------------

  private async issueTokens(
    clientId: string,
    scopes: string[],
    resource: URL | undefined,
    includeRefresh: boolean,
    ttlOverride?: number,
  ): Promise<OAuthTokens> {
    const accessToken = generateToken('gbrain_at_');
    const accessHash = hashToken(accessToken);
    const now = Math.floor(Date.now() / 1000);
    const effectiveTtl = ttlOverride || this.tokenTtl;
    const accessExpiry = now + effectiveTtl;

    await this.sql`
      INSERT INTO oauth_tokens (token_hash, token_type, client_id, scopes, expires_at, resource)
      VALUES (${accessHash}, ${'access'}, ${clientId},
              ${pgArray(scopes)}, ${accessExpiry}, ${resource?.toString() || null})
    `;

    const result: OAuthTokens = {
      access_token: accessToken,
      token_type: 'bearer',
      expires_in: effectiveTtl,
      scope: scopes.join(' '),
    };

    if (includeRefresh) {
      const refreshToken = generateToken('gbrain_rt_');
      const refreshHash = hashToken(refreshToken);
      const refreshExpiry = now + this.refreshTtl;

      await this.sql`
        INSERT INTO oauth_tokens (token_hash, token_type, client_id, scopes, expires_at, resource)
        VALUES (${refreshHash}, ${'refresh'}, ${clientId},
                ${pgArray(scopes)}, ${refreshExpiry}, ${resource?.toString() || null})
      `;

      result.refresh_token = refreshToken;
    }

    return result;
  }

  // -------------------------------------------------------------------------
  // KS-A: principal-scoped token issuance (mint + PAT)
  // -------------------------------------------------------------------------
  //
  // Both a minted short-TTL token and a long-lived scoped PAT are rows in
  // `access_tokens` carrying `principal_id` + an explicit `allowed_sources`
  // subset of the principal's grants, read back through the legacy-fallback
  // path in verifyAccessToken. They differ ONLY in expiry: mint sets a short
  // `expires_at`; a PAT leaves it NULL (revocable-immortal). This keeps the one
  // new trust-bearing surface (`/auth/mint`) minimal — no second token store,
  // no change to the oauth_tokens/issueTokens path, no new read path.

  /**
   * Persist a principal-scoped access_tokens row and return the raw token.
   * Shared by mint + PAT. `expiresEpoch` NULL = never-expire (PAT).
   *
   * FAIL-CLOSED: refuses to write a row with an empty `allowedSources` — a
   * zero-source token would fall through sourceScopeOpts to the scalar
   * `default` source (the ctx.auth leak class). Callers resolve the grant
   * intersection and MUST reject empties BEFORE calling; this is the last gate.
   */
  private async persistPrincipalToken(args: {
    name: string;
    principalId: number | string | bigint;
    allowedSources: string[];
    scopes: string[];
    expiresEpoch: number | null;
  }): Promise<string> {
    const allowed = args.allowedSources.filter((s) => typeof s === 'string' && s.length > 0);
    if (allowed.length === 0) {
      throw new Error('refusing to issue a principal token with no allowed sources (zero-grant deny)');
    }
    const token = generateToken('gbrain_at_');
    const tokenHash = hashToken(token);
    await this.sql`
      INSERT INTO access_tokens (name, token_hash, scopes, principal_id, allowed_sources, expires_at)
      VALUES (${args.name}, ${tokenHash}, ${pgArray(args.scopes)},
              ${args.principalId}, ${pgArray(allowed)},
              ${args.expiresEpoch})
    `;
    return token;
  }

  /**
   * Mint a short-TTL token for a principal (resolved by subject, optionally by
   * kind). `allowedSources = grants(principal) ∩ requestedSources` (all grants
   * when requestedSources omitted). The token's flat scope = the highest role
   * among the included grants (least privilege over the intersected set).
   *
   * Throws (caller maps to 403) when: the principal is unknown, the subject is
   * ambiguous across kinds, the principal has zero grants, or the requested
   * intersection is empty. NEVER mints an unscoped token.
   *
   * This is the engine primitive behind the confidential-client-vouched
   * `POST /auth/mint` endpoint. `subject` + `kind` identify the end user; the
   * CALLING confidential client (the portal) is authenticated separately at the
   * HTTP boundary.
   */
  async mintPrincipalToken(args: {
    subject: string;
    kind?: PrincipalKind;
    requestedSources?: string[];
    ttlSeconds?: number;
  }): Promise<{ access_token: string; expires_at: number; allowed_sources: string[] }> {
    const principal = await resolvePrincipalBySubject(this.sql, args.subject, args.kind);
    if (principal === null) {
      throw new Error('unknown principal');
    }
    if (principal === 'ambiguous') {
      throw new Error('ambiguous principal subject — specify kind (human|agent|service)');
    }
    const grants = await resolvePrincipalGrants(this.sql, principal.id);
    if (grants.length === 0) {
      throw new Error('principal has no source grants');
    }
    const grantedSources = grants.map((g) => g.source_id);
    const allowed = intersectSources(grantedSources, args.requestedSources);
    if (allowed.length === 0) {
      throw new Error('no granted sources match the requested scope');
    }
    const includedGrants = grants.filter((g) => allowed.includes(g.source_id));
    const scopes = scopesForGrants(includedGrants);
    const ttl = args.ttlSeconds && args.ttlSeconds > 0 ? args.ttlSeconds : this.tokenTtl;
    const expiresEpoch = Math.floor(Date.now() / 1000) + ttl;
    const name = `mint:${principal.kind}:${principal.subject}:${expiresEpoch}`;
    const token = await this.persistPrincipalToken({
      name,
      principalId: principal.id,
      allowedSources: allowed,
      scopes,
      expiresEpoch,
    });
    return { access_token: token, expires_at: expiresEpoch, allowed_sources: allowed };
  }

  /**
   * Issue a long-lived scoped Personal Access Token for a principal (resolved
   * by id). The agent-onboarding unlock: paste once into an MCP config, never
   * re-auth, revoke via `pat_revoke`. Scope = grants(principal) ∩
   * requestedSources (all grants when omitted); least-privilege capability from
   * the included grants. `label` is the human-facing token name (must be unique
   * — the access_tokens.name UNIQUE-by-hash + explicit collision check).
   *
   * A PAT is `expires_at = NULL` (revocable-immortal). Agents act at ≤ their
   * owner's access because the caller passes a requestedSources subset.
   */
  async issuePersonalAccessToken(args: {
    principalId: number | string | bigint;
    label: string;
    requestedSources?: string[];
  }): Promise<{ access_token: string; allowed_sources: string[]; scopes: string[] }> {
    const grants = await resolvePrincipalGrants(this.sql, args.principalId);
    if (grants.length === 0) {
      throw new Error('principal has no source grants');
    }
    const grantedSources = grants.map((g) => g.source_id);
    const allowed = intersectSources(grantedSources, args.requestedSources);
    if (allowed.length === 0) {
      throw new Error('no granted sources match the requested scope');
    }
    const includedGrants = grants.filter((g) => allowed.includes(g.source_id));
    const scopes = scopesForGrants(includedGrants);
    const token = await this.persistPrincipalToken({
      name: args.label,
      principalId: args.principalId,
      allowedSources: allowed,
      scopes,
      expiresEpoch: null,
    });
    return { access_token: token, allowed_sources: allowed, scopes };
  }
}
