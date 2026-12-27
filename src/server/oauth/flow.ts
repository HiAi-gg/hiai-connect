import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { TransactionSql } from "postgres";
import type { VerifiedActor } from "../auth/jwt.js";
import type { OAuthClient } from "../config.js";
import { openPkce, sealCredential, sealPkce } from "../credentials/store.js";
import { lockEffectiveScopes, scopeDenial } from "../db/authority.js";
import { jsonText } from "../db/json.js";
import { withConnectionLock } from "../db/lock.js";
import {
  findConnection,
  insertAudit,
  insertConnection,
  requireActorProject,
  requireScope,
} from "../db/repo.js";
import { oauthStates } from "../db/schema.js";
import type { BoundResources, CredentialBlob, RawConnection } from "../db/types.js";
import type { AppDeps } from "../deps.js";
import { HttpError, isUniqueViolation } from "../errors.js";
import { optionalString, rejectUnknown, requireString } from "../http/body.js";
import { classifyHttpStatus, sendWithRetry } from "../http/transport.js";
import { operationsForProvider } from "../operations/fixed.js";
import { ADS_SCOPE, intelligenceOnly, SEARCH_SCOPE } from "../operations/intelligence.js";
import {
  GOOGLE_AUTHORIZE_URL,
  GOOGLE_SCOPE_ALLOWLIST,
  GOOGLE_TOKEN_URL,
  isOauthProvider,
  type OauthProvider,
  X_AUTHORIZE_URL,
  X_SCOPE_ALLOWLIST,
  X_TOKEN_URL,
} from "../providers/catalog.js";
import {
  isSocialOauthProvider,
  SOCIAL_PLATFORMS,
  socialScopeAllowlist,
} from "../providers/social.js";
import { basicAuthorization } from "./client-auth.js";
import { longLived } from "./long-lived.js";
import { registeredCallback, resolveRedirectUri, storedCallbackPath } from "./registry.js";

const START_KEYS = [
  "projectId",
  "provider",
  "returnUrl",
  "scopes",
  "boundResources",
  "displayName",
  "connectionId",
  "legacyExternalId",
  "legacyPostizId",
  "sourceAccountId",
  "sourceTenant",
  "externalAccountId",
] as const;

type CallbackDenial = "unknown_caller" | "project_not_granted" | "insufficient_scope";

type ConsumedState = {
  id: string;
  project_id: string;
  connection_id: string | null;
  actor_service: string;
  provider: string;
  return_url: string;
  redirect_uri: string;
  pkce_ciphertext: string | null;
  pkce_iv: string | null;
  pkce_wrapped_dek: string | null;
  pkce_wrap_iv: string | null;
  pkce_key_version: number | null;
  connection_generation: number;
  actor_id: string | null;
  expires_at: Date | string;
  consumed_at: Date | string | null;
};

export async function startOAuth(
  deps: AppDeps,
  actor: VerifiedActor,
  body: Record<string, unknown>,
  correlationId: string,
): Promise<{ authorizationUrl: string; connectionId: string; expiresAt: string }> {
  rejectUnknown(body, START_KEYS);
  const projectId = requireString(body, "projectId", 80);
  const provider = requireString(body, "provider", 64);
  const returnUrl = requireString(body, "returnUrl", 500);
  if (!isOauthProvider(provider)) throw new HttpError(409, "provider_pending");
  assertReturnUrl(returnUrl, deps.config.returnUrlAllowlist);
  const client = oauthClient(deps, provider);
  const access = await requireActorProject(deps.database, actor, projectId);
  requireScope(access.scopes, "oauth.start");
  const scopes = resolveScopes(provider, body.scopes);
  const boundResources = readBound(body);
  const stateId = randomUUID();
  const redirectUri = resolveRedirectUri(deps.config, actor.serviceId, projectId, provider);
  const opaqueState = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const pkce = sealPkce(deps.config, { projectId, stateId }, { verifier, redirectUri });
  const expiresAt = new Date(deps.now().getTime() + 10 * 60 * 1000);
  const requestedConnection = optionalString(body, "connectionId", 80);
  let connectionId: string;
  let connectionGeneration = 0;
  if (requestedConnection) {
    const existing = await findConnection(deps.database, requestedConnection);
    if (!existing || existing.projectId !== projectId || existing.provider !== provider) {
      throw new HttpError(404, "connection_not_found");
    }
    if (existing.authKind !== "oauth") throw new HttpError(400, "auth_kind_not_supported");
    if (provider === "google") {
      const mi = deps.config.intelligenceBindings?.find((b) => b.connectionId === existing.id);
      if (
        (mi && !intelligenceOnly(scopes, "hostname" in mi ? SEARCH_SCOPE : ADS_SCOPE)) ||
        (deps.config.ga4Portfolio?.connectionId === existing.id && !googleAnalyticsOnly(scopes))
      )
        throw new HttpError(403, "insufficient_scope");
    }
    connectionId = existing.id;
    const nextGeneration = existing.refreshGeneration + (provider === "google" ? 1 : 0);
    const updated = await deps.database.sql`
      UPDATE connections
      SET scopes = ${scopes},
          refresh_generation = ${nextGeneration},
          callback_path = ${storedCallbackPath(deps.config.publicUrl, provider, redirectUri)},
          updated_at = ${deps.now().toISOString()}
      WHERE id = ${connectionId} AND refresh_generation = ${existing.refreshGeneration}
    `;
    if (updated.count !== 1) throw new HttpError(409, "authorization_stale");
    connectionGeneration = nextGeneration;
  } else {
    connectionId = randomUUID();
    await insertConnection(deps.database, {
      id: connectionId,
      projectId,
      provider,
      authKind: "oauth",
      status: "pending",
      displayName: optionalString(body, "displayName") ?? null,
      externalAccountId: optionalString(body, "externalAccountId", 200) ?? null,
      scopes,
      capabilities: oauthCapabilities(provider),
      health: "unknown",
      tokenExpiresAt: null,
      keyVersion: null,
      legacyExternalId: optionalString(body, "legacyExternalId", 200) ?? null,
      legacyPostizId: optionalString(body, "legacyPostizId", 200) ?? null,
      sourceAccountId: optionalString(body, "sourceAccountId", 200) ?? null,
      sourceService: actor.serviceId,
      sourceTenant: optionalString(body, "sourceTenant", 200) ?? null,
      callbackPath: storedCallbackPath(deps.config.publicUrl, provider, redirectUri),
      boundResources,
      ciphertext: null,
      iv: null,
      wrappedDek: null,
      wrapIv: null,
      dekAlgorithm: null,
      credentialPurpose: null,
    });
  }
  await deps.database.db.insert(oauthStates).values({
    id: stateId,
    stateHash: sha256(opaqueState),
    projectId,
    connectionId,
    actorService: actor.serviceId,
    actorId: actor.actorId,
    provider,
    returnUrl,
    redirectUri,
    pkceCiphertext: pkce.ciphertext,
    pkceIv: pkce.iv,
    pkceWrappedDek: pkce.wrappedDek,
    pkceWrapIv: pkce.wrapIv,
    pkceKeyVersion: pkce.keyVersion,
    connectionGeneration,
    expiresAt,
  });
  const authorizationUrl = authorizeUrl({
    provider,
    clientId: client.clientId,
    redirectUri,
    scopes,
    state: opaqueState,
    ...(usesPkce(provider) ? { challenge } : {}),
  });
  await insertAudit(deps.database, {
    actorService: actor.serviceId,
    actorId: actor.actorId,
    projectId,
    connectionId,
    action: "oauth.start",
    correlationId,
  });
  return { authorizationUrl, connectionId, expiresAt: expiresAt.toISOString() };
}

const IMPORT_KEYS = [
  "projectId",
  "provider",
  "state",
  "returnUrl",
  "generation",
  "connectionId",
  "expiresAt",
  "pkceVerifier",
  "owner",
] as const;

export async function importPendingOAuthState(
  deps: AppDeps,
  actor: VerifiedActor,
  body: Record<string, unknown>,
  correlationId: string,
): Promise<{
  connectionId: string;
  expiresAt: string;
  provider: string;
  projectId: string;
  callbackUrl: string;
}> {
  rejectUnknown(body, IMPORT_KEYS);
  const projectId = requireString(body, "projectId", 80);
  const provider = requireString(body, "provider", 64);
  const state = requireString(body, "state", 512);
  const returnUrl = requireString(body, "returnUrl", 500);
  const generation = requireGeneration(body.generation);
  const requestedConnection = optionalString(body, "connectionId", 80);
  const suppliedVerifier = optionalString(body, "pkceVerifier", 128);
  const owner = optionalString(body, "owner", 200);
  if (!isOauthProvider(provider)) throw new HttpError(409, "provider_pending");
  if (!isSafeOpaque(state)) throw new HttpError(400, "invalid_payload");
  assertReturnUrl(returnUrl, deps.config.returnUrlAllowlist);
  requireScope(actor.scopes, "oauth.start");
  if (!actor.actorId) throw new HttpError(400, "owner_required");
  if (owner && owner !== actor.actorId) throw new HttpError(403, "owner_mismatch");
  if (usesPkce(provider)) {
    if (!suppliedVerifier || !isPkceVerifier(suppliedVerifier)) {
      throw new HttpError(400, "invalid_payload");
    }
  } else if (suppliedVerifier && !isPkceVerifier(suppliedVerifier)) {
    throw new HttpError(400, "invalid_payload");
  }
  const now = deps.now();
  const expiresAt = readImportExpiry(body, now);
  const verifier = suppliedVerifier ?? randomBytes(32).toString("base64url");
  const saved = await deps.database.sql.begin(async (tx) => {
    // Lock the connection row before the grant. Revoke takes the advisory
    // lock and then the row, so taking the advisory lock here can deadlock.
    // A new connection has no row yet: lock the grant, then insert.
    const locked = requestedConnection
      ? (
          await tx<RawConnection[]>`
            SELECT * FROM connections WHERE id = ${requestedConnection} FOR UPDATE
          `
        )[0]
      : undefined;
    const denied = scopeDenial(await lockEffectiveScopes(tx, actor, projectId), "oauth.start");
    if (denied) throw new HttpError(403, denied);
    const redirectUri = registeredCallback(deps.config, actor.serviceId, projectId, provider);
    if (!redirectUri) throw new HttpError(409, "callback_not_registered");
    let connectionId: string;
    let connectionGeneration: number;
    if (requestedConnection) {
      if (!locked || locked.project_id !== projectId || locked.provider !== provider) {
        throw new HttpError(404, "connection_not_found");
      }
      if (locked.auth_kind !== "oauth") throw new HttpError(400, "auth_kind_not_supported");
      if (locked.refresh_generation !== generation) throw new HttpError(409, "authorization_stale");
      if (locked.status !== "pending") throw new HttpError(409, "connection_not_pending");
      connectionId = locked.id;
      connectionGeneration = locked.refresh_generation;
      await tx`
        UPDATE connections
        SET callback_path = ${storedCallbackPath(deps.config.publicUrl, provider, redirectUri)},
            updated_at = ${now.toISOString()}
        WHERE id = ${connectionId}
      `;
    } else {
      if (generation !== 0) throw new HttpError(409, "authorization_stale");
      connectionId = randomUUID();
      connectionGeneration = 0;
      await tx`
        INSERT INTO connections (
          id, project_id, provider, auth_kind, status, display_name, external_account_id,
          scopes, capabilities, health, legacy_external_id, legacy_postiz_id, source_account_id,
          source_service, source_tenant, callback_path, bound_resources, refresh_generation,
          verified_scopes, created_at, updated_at
        ) VALUES (
          ${connectionId}, ${projectId}, ${provider}, ${"oauth"}, ${"pending"},
          ${null}, ${null}, ${[] as string[]},
          ${oauthCapabilities(provider)}, ${"unknown"},
          ${null}, ${null}, ${null},
          ${actor.serviceId}, ${null},
          ${storedCallbackPath(deps.config.publicUrl, provider, redirectUri)},
          ${jsonText({})}::jsonb, ${0}, ${[] as string[]},
          ${now.toISOString()}, ${now.toISOString()}
        )
      `;
    }
    const hash = sha256(state);
    const existing = await tx<{ id: string }[]>`
      SELECT id FROM oauth_states WHERE state_hash = ${hash} FOR UPDATE
    `;
    if (existing[0]) throw new HttpError(409, "state_replayed");
    const stateId = randomUUID();
    const pkce = sealPkce(deps.config, { projectId, stateId }, { verifier, redirectUri });
    try {
      await tx`
        INSERT INTO oauth_states (
          id, state_hash, project_id, connection_id, actor_service, actor_id, provider,
          return_url, redirect_uri, pkce_ciphertext, pkce_iv, pkce_wrapped_dek, pkce_wrap_iv,
          pkce_key_version, connection_generation, expires_at
        ) VALUES (
          ${stateId}, ${hash}, ${projectId}, ${connectionId}, ${actor.serviceId}, ${actor.actorId},
          ${provider}, ${returnUrl}, ${redirectUri}, ${pkce.ciphertext}, ${pkce.iv},
          ${pkce.wrappedDek}, ${pkce.wrapIv}, ${pkce.keyVersion}, ${connectionGeneration},
          ${expiresAt.toISOString()}
        )
      `;
    } catch (error) {
      if (isUniqueViolation(error)) throw new HttpError(409, "state_replayed");
      throw error;
    }
    return {
      connectionId,
      expiresAt: expiresAt.toISOString(),
      provider,
      projectId,
      callbackUrl: redirectUri,
    };
  });
  await insertAudit(deps.database, {
    actorService: actor.serviceId,
    actorId: actor.actorId,
    projectId: saved.projectId,
    connectionId: saved.connectionId,
    action: "oauth.state_import",
    correlationId,
  });
  return saved;
}

export async function finishOAuth(
  deps: AppDeps,
  requestUrl: URL,
  pathProvider: string | null,
): Promise<Response> {
  const state = requestUrl.searchParams.get("state") ?? "";
  const code = requestUrl.searchParams.get("code") ?? "";
  if (requestUrl.searchParams.get("error")) throw new HttpError(400, "oauth_denied");
  if (!isSafeOpaque(state) || !isProviderCode(code)) throw new HttpError(400, "invalid_payload");
  if (pathProvider && !isOauthProvider(pathProvider)) throw new HttpError(409, "provider_pending");
  const consumed = await consumeState(deps, state, pathProvider);
  const connectionId = consumed.connection_id;
  if (!connectionId) throw new HttpError(409, "state_mismatch");
  const connection = await assertCallbackConnection(deps, consumed, connectionId);
  if (!isOauthProvider(consumed.provider)) throw new HttpError(409, "provider_pending");
  const client = oauthClient(deps, consumed.provider);
  const trust = deps.config.trust.find((entry) => entry.serviceId === consumed.actor_service);
  if (!trust) throw new HttpError(403, "unknown_caller");
  let settled: Promise<Settled<Awaited<ReturnType<typeof exchangeCode>>>> | undefined;
  const preDenial = await deps.database.sql.begin(async (tx) => {
    const blocked = await callbackDenial(deps, tx, consumed.actor_service, consumed.project_id);
    if (blocked) return blocked;
    const sealed = openPkce(deps.config, consumed);
    if (sealed.redirectUri !== consumed.redirect_uri) {
      throw new HttpError(409, "state_mismatch");
    }
    // Commit this grant lock before awaiting the response. An in-flight exchange
    // can then revoke the connection or change the grant without deadlock.
    settled = capture(
      exchangeCode(deps, {
        provider: consumed.provider as OauthProvider,
        code,
        redirectUri: sealed.redirectUri,
        verifier: sealed.verifier,
        clientId: client.clientId,
        clientSecret: client.clientSecret,
      }),
    );
    return null;
  });
  if (preDenial) throw new HttpError(403, preDenial);
  if (!settled) throw new HttpError(500, "internal_error");
  const exchanged = await settled;
  if (!exchanged.ok) throw exchanged.error;
  const tokens = await longLived(
    consumed.provider,
    exchanged.value,
    client,
    connection.boundResources.accountId,
    { fetchImpl: deps.fetchImpl, sleep: deps.sleep, log: deps.log },
    deps.config.upstreamTimeoutMs,
  );
  if (
    consumed.provider === "google" &&
    dedicatedGoogleScope(connection.scopes) &&
    dedicatedGoogleScope(connection.scopes) !== dedicatedGoogleScope(rawScopes(tokens.scope))
  ) {
    throw new HttpError(403, "insufficient_scope");
  }
  const blob: CredentialBlob = {
    kind: "oauth",
    accessToken: tokens.accessToken,
    ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
  };
  const envelope = sealCredential(
    deps.config,
    { projectId: consumed.project_id, connectionId, purpose: "credential" },
    blob,
  );
  const expiresAt = new Date(deps.now().getTime() + tokens.expiresIn * 1000);
  const verifiedScopes = verifiedScopesFromToken(consumed.provider as OauthProvider, tokens.scope);
  const denial = await withConnectionLock(deps.database, connectionId, async (tx, row) => {
    if (row.project_id !== consumed.project_id) throw new HttpError(409, "state_mismatch");
    if (row.refresh_generation !== consumed.connection_generation) {
      throw new HttpError(409, "authorization_stale");
    }
    const blocked = await callbackDenial(deps, tx, consumed.actor_service, row.project_id);
    if (blocked) return blocked;
    const saved = await tx`
      UPDATE connections
      SET ciphertext = ${envelope.ciphertext},
          iv = ${envelope.iv},
          wrapped_dek = ${envelope.wrappedDek},
          wrap_iv = ${envelope.wrapIv},
          dek_algorithm = ${envelope.algorithm},
          credential_purpose = ${"credential"},
          key_version = ${envelope.keyVersion},
          status = ${"active"},
          health = ${"unknown"},
          token_expires_at = ${expiresAt.toISOString()},
          verified_scopes = ${verifiedScopes},
          refresh_generation = ${row.refresh_generation + 1},
          updated_at = ${deps.now().toISOString()}
      WHERE id = ${row.id}
        AND refresh_generation = ${row.refresh_generation}
    `;
    if (saved.count !== 1) throw new HttpError(409, "authorization_stale");
    return null;
  });
  if (denial) throw new HttpError(403, denial);
  await insertAudit(deps.database, {
    actorService: consumed.actor_service,
    actorId: consumed.actor_id,
    projectId: consumed.project_id,
    connectionId,
    action: "oauth.callback",
  });
  const location = new URL(consumed.return_url);
  location.searchParams.set("connectionId", connectionId);
  location.searchParams.set("status", "connected");
  return new Response(null, { status: 302, headers: { location: location.toString() } });
}

async function assertCallbackConnection(
  deps: AppDeps,
  consumed: ConsumedState,
  connectionId: string,
) {
  const connection = await findConnection(deps.database, connectionId);
  if (!connection || connection.projectId !== consumed.project_id) {
    throw new HttpError(409, "state_mismatch");
  }
  if (connection.refreshGeneration !== consumed.connection_generation) {
    throw new HttpError(409, "authorization_stale");
  }
  return connection;
}

async function callbackDenial(
  deps: AppDeps,
  sql: TransactionSql,
  actorService: string,
  projectId: string,
): Promise<CallbackDenial | null> {
  const trust = deps.config.trust.find((entry) => entry.serviceId === actorService);
  if (!trust) return "unknown_caller";
  const effective = await lockEffectiveScopes(
    sql,
    { serviceId: actorService, scopes: trust.scopes },
    projectId,
  );
  return scopeDenial(effective, "oauth.start");
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

function capture<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

async function consumeState(
  deps: AppDeps,
  opaqueState: string,
  pathProvider: string | null,
): Promise<ConsumedState> {
  const now = deps.now();
  const outcome = await deps.database.sql.begin(async (tx) => {
    const rows = await tx<ConsumedState[]>`
      SELECT id, project_id, connection_id, actor_service, provider, return_url, redirect_uri,
             pkce_ciphertext, pkce_iv, pkce_wrapped_dek, pkce_wrap_iv, pkce_key_version,
             connection_generation, actor_id, expires_at, consumed_at
      FROM oauth_states
      WHERE state_hash = ${sha256(opaqueState)}
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) return { type: "invalid" as const };
    if (row.consumed_at) return { type: "replayed" as const };
    if (new Date(row.expires_at).getTime() <= now.getTime()) return { type: "expired" as const };
    if (pathProvider && pathProvider !== row.provider) {
      await tx`UPDATE oauth_states SET consumed_at = ${now.toISOString()} WHERE id = ${row.id}`;
      return { type: "mismatch" as const };
    }
    await tx`UPDATE oauth_states SET consumed_at = ${now.toISOString()} WHERE id = ${row.id} AND consumed_at IS NULL`;
    return { type: "ok" as const, row };
  });
  if (outcome.type === "invalid") throw new HttpError(400, "state_invalid");
  if (outcome.type === "replayed") throw new HttpError(409, "state_replayed");
  if (outcome.type === "expired") throw new HttpError(400, "state_expired");
  if (outcome.type === "mismatch") throw new HttpError(400, "state_mismatch");
  return outcome.row;
}

export async function exchangeCode(
  deps: Pick<AppDeps, "config" | "fetchImpl" | "sleep" | "log">,
  input: {
    provider: OauthProvider;
    code: string;
    redirectUri: string;
    verifier: string;
    clientId: string;
    clientSecret: string;
  },
): Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
  scope: string | null;
}> {
  const fields: Record<string, string> = {
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: input.redirectUri,
  };
  if (usesPkce(input.provider)) fields.code_verifier = input.verifier;
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
  };
  const platform = isSocialOauthProvider(input.provider) ? SOCIAL_PLATFORMS[input.provider] : null;
  const tokenAuth = input.provider === "x" || platform?.tokenAuth === "basic" ? "basic" : "body";
  if (tokenAuth === "basic") {
    headers.authorization = basicAuthorization(input.clientId, input.clientSecret);
  } else if (input.provider === "tiktok") {
    fields.client_key = input.clientId;
    fields.client_secret = input.clientSecret;
  } else {
    fields.client_id = input.clientId;
    fields.client_secret = input.clientSecret;
  }
  const tokenUrl =
    platform?.tokenUrl ?? (input.provider === "google" ? GOOGLE_TOKEN_URL : X_TOKEN_URL);
  const response = await sendWithRetry(
    {
      url: tokenUrl,
      method: "POST",
      headers,
      body: new URLSearchParams(fields).toString(),
      timeoutMs: deps.config.upstreamTimeoutMs,
      allowedHosts: [new URL(tokenUrl).host],
    },
    { fetchImpl: deps.fetchImpl, sleep: deps.sleep, log: deps.log },
    [],
  );
  if (response.status !== 200) throw classifyHttpStatus(response.status);
  const tokens = parseTokenResponse(unwrapInstagramToken(input.provider, response.bodyText));
  if (tokens.invalidGrant)
    throw new HttpError(502, "oauth_exchange_failed", "oauth_exchange_failed");
  return tokens;
}

export function parseTokenResponse(bodyText: string): {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
  invalidGrant: boolean;
  scope: string | null;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new HttpError(502, "upstream_invalid_json", "upstream_invalid_json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  const record = parsed as Record<string, unknown>;
  if (record.error === "invalid_grant") {
    return { accessToken: "", expiresIn: 0, invalidGrant: true, scope: null };
  }
  if (typeof record.access_token !== "string" || record.access_token.length === 0) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  const expiresIn = typeof record.expires_in === "number" ? record.expires_in : 3600;
  const refreshToken = typeof record.refresh_token === "string" ? record.refresh_token : undefined;
  const scope = typeof record.scope === "string" ? record.scope : null;
  return {
    accessToken: record.access_token,
    expiresIn,
    invalidGrant: false,
    scope,
    ...(refreshToken ? { refreshToken } : {}),
  };
}

export function authorizeUrl(input: {
  provider: OauthProvider;
  clientId: string;
  redirectUri: string;
  scopes: string[];
  state: string;
  challenge?: string;
}): string {
  const platform = isSocialOauthProvider(input.provider) ? SOCIAL_PLATFORMS[input.provider] : null;
  const url = new URL(
    platform?.authUrl ?? (input.provider === "google" ? GOOGLE_AUTHORIZE_URL : X_AUTHORIZE_URL),
  );
  url.searchParams.set(platform?.clientParam ?? "client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", input.scopes.join(platform?.scopeJoin ?? " "));
  url.searchParams.set("state", input.state);
  if (input.challenge && usesPkce(input.provider)) {
    url.searchParams.set("code_challenge", input.challenge);
    url.searchParams.set("code_challenge_method", "S256");
  }
  if (input.provider === "google") {
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set(
      "include_granted_scopes",
      dedicatedGoogleScope(input.scopes) ? "false" : "true",
    );
  }
  if (input.provider === "youtube") {
    url.searchParams.set("access_type", "offline");
    url.searchParams.set("prompt", "consent");
    url.searchParams.set("include_granted_scopes", "true");
  }
  if (input.provider === "instagram") {
    url.searchParams.set("enable_fb_login", "0");
    url.searchParams.set("force_authentication", "1");
  }
  return url.toString();
}

function resolveScopes(provider: OauthProvider, value: unknown): string[] {
  const allowlist = scopeAllowlist(provider);
  const scopes =
    value === undefined
      ? provider === "google"
        ? [
            "https://www.googleapis.com/auth/adwords",
            "https://www.googleapis.com/auth/analytics.readonly",
          ]
        : [...(isSocialOauthProvider(provider) ? SOCIAL_PLATFORMS[provider].scopes : allowlist)]
      : value;
  if (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== "string")) {
    throw new HttpError(400, "invalid_payload");
  }
  const typed = scopes as string[];
  if (typed.some((scope) => !(allowlist as readonly string[]).includes(scope))) {
    throw new HttpError(400, "invalid_payload");
  }
  if (provider === "x" && !typed.includes("offline.access"))
    throw new HttpError(400, "invalid_payload");
  if (
    provider === "google" &&
    typed.includes(SEARCH_SCOPE) &&
    !intelligenceOnly(typed, SEARCH_SCOPE)
  )
    throw new HttpError(400, "invalid_payload");
  return typed;
}

export function assertReturnUrl(value: string, allowlist: readonly string[]): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new HttpError(400, "return_url_not_allowed");
  }
  if (parsed.username || parsed.password || parsed.hash) {
    throw new HttpError(400, "return_url_not_allowed");
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) {
    throw new HttpError(400, "return_url_not_allowed");
  }
  if (!allowlist.includes(value)) throw new HttpError(400, "return_url_not_allowed");
}

function readBound(body: Record<string, unknown>): BoundResources {
  if (body.boundResources === undefined) return {};
  const value = body.boundResources;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_payload");
  }
  const allowed = [
    "adAccountId",
    "customerId",
    "propertyId",
    "hostFilter",
    "accountId",
    "containerId",
    "externalAccountId",
    "loginCustomerId",
  ] as const;
  rejectUnknown(value as Record<string, unknown>, allowed);
  const bound: BoundResources = {};
  for (const key of allowed) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry === undefined) continue;
    if (typeof entry !== "string" || entry.length === 0 || entry.length > 200) {
      throw new HttpError(400, "invalid_payload");
    }
    bound[key] = entry;
  }
  return bound;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isSafeOpaque(value: string): boolean {
  return value.length >= 8 && value.length <= 512 && /^[A-Za-z0-9._~-]+$/.test(value);
}

function isPkceVerifier(value: string): boolean {
  return value.length >= 43 && value.length <= 128 && /^[A-Za-z0-9._~-]+$/.test(value);
}

function requireGeneration(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000) {
    throw new HttpError(400, "invalid_payload");
  }
  return value;
}

function readImportExpiry(body: Record<string, unknown>, now: Date): Date {
  const max = now.getTime() + 10 * 60 * 1000;
  if (!("expiresAt" in body) || body.expiresAt === undefined) {
    return new Date(max);
  }
  if (typeof body.expiresAt !== "string") throw new HttpError(400, "invalid_payload");
  const parsed = new Date(body.expiresAt);
  if (Number.isNaN(parsed.getTime())) throw new HttpError(400, "invalid_payload");
  if (parsed.getTime() <= now.getTime()) throw new HttpError(400, "state_expired");
  if (parsed.getTime() > max) throw new HttpError(400, "invalid_payload");
  return parsed;
}

function isProviderCode(value: string): boolean {
  return value.length >= 8 && value.length <= 2048 && /^[A-Za-z0-9._~+/:%=-]+$/.test(value);
}

export function dedicatedGoogleScope(scopes: readonly string[]) {
  return googleAnalyticsOnly(scopes) ||
    intelligenceOnly(scopes, SEARCH_SCOPE) ||
    intelligenceOnly(scopes, ADS_SCOPE)
    ? scopes[0]
    : undefined;
}
export function googleAnalyticsOnly(scopes: readonly string[]): boolean {
  return scopes.length === 1 && scopes[0] === "https://www.googleapis.com/auth/analytics.readonly";
}

export function rawScopes(scope: string | null): string[] {
  return scope?.split(/[\s,]+/).filter(Boolean) ?? [];
}

export function verifiedScopesFromToken(provider: OauthProvider, scope: string | null): string[] {
  if (!scope) return [];
  const allowlist = scopeAllowlist(provider);
  const parts = rawScopes(scope);
  return parts.filter((part) => (allowlist as readonly string[]).includes(part));
}

export function scopeAllowlist(provider: OauthProvider): readonly string[] {
  if (provider === "google") return GOOGLE_SCOPE_ALLOWLIST;
  if (provider === "x") return X_SCOPE_ALLOWLIST;
  return socialScopeAllowlist(provider);
}

function usesPkce(provider: OauthProvider): boolean {
  return provider === "google" || provider === "x";
}

function oauthClient(deps: AppDeps, provider: OauthProvider): OAuthClient {
  const direct = deps.config.appCredentials[provider];
  const client = provider === "threads" ? (direct ?? deps.config.appCredentials.instagram) : direct;
  if (!client) throw new HttpError(409, "provider_not_configured");
  return client;
}

function oauthCapabilities(provider: OauthProvider): string[] {
  if (provider === "google" || provider === "x") return ["oauth.exchange", "oauth.refresh"];
  return [...new Set([...operationsForProvider(provider), "oauth.exchange", "oauth.refresh"])];
}

export function unwrapInstagramToken(provider: string, bodyText: string): string {
  if (provider !== "instagram") return bodyText;
  try {
    const parsed = JSON.parse(bodyText) as { data?: unknown };
    if (Array.isArray(parsed.data) && parsed.data[0] && typeof parsed.data[0] === "object") {
      return JSON.stringify(parsed.data[0]);
    }
  } catch {
    return bodyText;
  }
  return bodyText;
}
