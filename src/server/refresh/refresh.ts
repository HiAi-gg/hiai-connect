import type { TransactionSql } from "postgres";
import type { VerifiedActor } from "../auth/jwt.js";
import { openCredential, sealCredential } from "../credentials/store.js";
import {
  lockEffectiveScopes,
  openGrantFence,
  releaseGrantFence,
  scopeDenial,
} from "../db/authority.js";
import { withConnectionLock } from "../db/lock.js";
import type { CredentialBlob, RawConnection } from "../db/types.js";
import type { AppDeps } from "../deps.js";
import { HttpError } from "../errors.js";
import {
  classifyHttpStatus,
  isAmbiguousTransport,
  type OutboundRequest,
  sendWithRetry,
} from "../http/transport.js";
import { basicAuthorization } from "../oauth/client-auth.js";
import {
  dedicatedGoogleScope,
  parseTokenResponse,
  rawScopes,
  unwrapInstagramToken,
  verifiedScopesFromToken,
} from "../oauth/flow.js";
import {
  type GA4_PORTFOLIO_DISCOVER_SCOPE,
  GOOGLE_TOKEN_URL,
  type OauthProvider,
  X_TOKEN_URL,
} from "../providers/catalog.js";
import {
  FACEBOOK_GRAPH_VERSION,
  isSocialOauthProvider,
  SOCIAL_PLATFORMS,
} from "../providers/social.js";

export type RefreshResult = {
  connectionId: string;
  status: string;
  outcome: "rotated" | "fresh";
  refreshGeneration: number;
  tokenExpiresAt: string | null;
};

export async function refreshConnection(
  deps: AppDeps,
  connectionId: string,
  options?: {
    force?: boolean;
    actor?: VerifiedActor;
    portfolioActor?: {
      googleScope: string;
      actor: VerifiedActor;
      projectId: string;
      scope: typeof GA4_PORTFOLIO_DISCOVER_SCOPE | "operations.execute";
    };
  },
): Promise<RefreshResult> {
  const force = options?.force === true;
  const actor = options?.actor;
  const outcome = await withConnectionLock(deps.database, connectionId, async (tx, row) => {
    const portfolioActor = options?.portfolioActor;
    const grantActor = portfolioActor?.actor ?? actor;
    if (grantActor) {
      await openGrantFence(tx);
      const denial = scopeDenial(
        await lockEffectiveScopes(tx, grantActor, portfolioActor?.projectId ?? row.project_id),
        portfolioActor?.scope ?? "connections.write",
      );
      if (denial) throw new HttpError(403, denial);
    }
    if (row.status === "revoked" || row.status === "expired" || !row.ciphertext) {
      return {
        type: "closed" as const,
        status: row.status === "active" ? "credential_missing" : row.status,
        generation: row.refresh_generation,
      };
    }
    if (
      portfolioActor &&
      (row.provider !== "google" ||
        dedicatedGoogleScope(row.scopes) !== portfolioActor.googleScope ||
        dedicatedGoogleScope(row.verified_scopes) !== portfolioActor.googleScope)
    ) {
      throw new HttpError(403, "insufficient_scope");
    }
    if (row.health === "refresh_uncertain") {
      return { type: "uncertain" as const };
    }
    if (!isRefreshable(row.provider)) throw new HttpError(409, "not_refreshable");
    if (!force && row.token_expires_at) {
      const expiry = new Date(row.token_expires_at).getTime();
      if (Number.isFinite(expiry) && expiry > deps.now().getTime() + 5 * 60 * 1000) {
        return {
          type: "fresh" as const,
          generation: row.refresh_generation,
          expiresAt: new Date(row.token_expires_at).toISOString(),
        };
      }
    }
    const credential = openCredential(deps.config, row);
    const request = buildRefreshRequest(deps, row, credential);
    const pending = capture(
      sendWithRetry(request, { fetchImpl: deps.fetchImpl, sleep: deps.sleep, log: deps.log }, []),
    );
    if (grantActor) await releaseGrantFence(tx);
    const settled = await pending;
    if (!settled.ok) {
      if (isAmbiguousTransport(settled.error)) {
        const marked = await markUncertain(tx, row, deps.now());
        if (!marked) {
          return { type: "closed" as const, status: "revoked", generation: row.refresh_generation };
        }
        return { type: "uncertain" as const };
      }
      throw settled.error;
    }
    const response = settled.value;
    if (response.status === 401 || response.status === 400) {
      if (tokenError(response.bodyText) === "invalid_grant") {
        await clearSecrets(tx, row, deps.now(), "expired");
        return { type: "expired" as const, generation: row.refresh_generation + 1 };
      }
      if (response.status === 401) {
        throw new HttpError(401, "upstream_unauthorized", "upstream_unauthorized");
      }
    }
    if (response.status !== 200) throw classifyHttpStatus(response.status);
    let tokens: ReturnType<typeof parseTokenResponse>;
    try {
      tokens = parseTokenResponse(unwrapInstagramToken(row.provider, response.bodyText));
    } catch {
      const marked = await markUncertain(tx, row, deps.now());
      if (!marked) {
        return { type: "closed" as const, status: "revoked", generation: row.refresh_generation };
      }
      return { type: "uncertain" as const };
    }
    if (tokens.invalidGrant) {
      await clearSecrets(tx, row, deps.now(), "expired");
      return { type: "expired" as const, generation: row.refresh_generation + 1 };
    }
    if (
      row.provider === "google" &&
      dedicatedGoogleScope(row.scopes) &&
      tokens.scope !== null &&
      dedicatedGoogleScope(rawScopes(tokens.scope)) !== dedicatedGoogleScope(row.scopes)
    ) {
      throw new HttpError(403, "insufficient_scope");
    }
    const nextRefresh =
      row.provider === "instagram" || row.provider === "threads"
        ? tokens.accessToken
        : (tokens.refreshToken ?? currentRefresh(credential));
    if (!nextRefresh) throw new HttpError(409, "credential_missing");
    const blob = nextBlob(credential, tokens.accessToken, nextRefresh);
    const envelope = sealCredential(
      deps.config,
      { projectId: row.project_id, connectionId: row.id, purpose: "credential" },
      blob,
    );
    const expiresAt = new Date(deps.now().getTime() + tokens.expiresIn * 1000);
    const verified =
      tokens.scope === null
        ? null
        : verifiedScopesFromToken(refreshScopeProvider(row.provider), tokens.scope);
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
          health = ${"healthy"},
          token_expires_at = ${expiresAt.toISOString()},
          verified_scopes = COALESCE(${verified}::text[], verified_scopes),
          refresh_generation = ${row.refresh_generation + 1},
          updated_at = ${deps.now().toISOString()}
      WHERE id = ${row.id}
        AND refresh_generation = ${row.refresh_generation}
        AND status <> 'revoked'
    `;
    if (saved.count !== 1) {
      return { type: "closed" as const, status: "revoked", generation: row.refresh_generation };
    }
    return {
      type: "ok" as const,
      generation: row.refresh_generation + 1,
      expiresAt: expiresAt.toISOString(),
    };
  });
  if (outcome.type === "closed") {
    const code =
      outcome.status === "revoked"
        ? "connection_revoked"
        : outcome.status === "expired"
          ? "token_rejected"
          : "credential_missing";
    throw new HttpError(409, code);
  }
  if (outcome.type === "expired") {
    throw new HttpError(409, "token_rejected", "token_rejected");
  }
  if (outcome.type === "uncertain") {
    throw new HttpError(504, "refresh_uncertain", "refresh_uncertain");
  }
  if (outcome.type === "fresh") {
    return {
      connectionId,
      status: "active",
      outcome: "fresh",
      refreshGeneration: outcome.generation,
      tokenExpiresAt: outcome.expiresAt,
    };
  }
  return {
    connectionId,
    status: "active",
    outcome: "rotated",
    refreshGeneration: outcome.generation,
    tokenExpiresAt: outcome.expiresAt,
  };
}

function isRefreshable(provider: string): boolean {
  return (
    provider === "google" ||
    provider === "x" ||
    provider === "google_ads" ||
    provider === "ga4" ||
    (isSocialOauthProvider(provider) && SOCIAL_PLATFORMS[provider].refreshable)
  );
}

function refreshScopeProvider(provider: string): OauthProvider {
  if (provider === "google" || provider === "google_ads" || provider === "ga4") return "google";
  if (provider === "x" || isSocialOauthProvider(provider)) return provider;
  return "google";
}

export function buildRefreshRequest(
  deps: Pick<AppDeps, "config">,
  row: Pick<RawConnection, "provider">,
  credential: CredentialBlob,
): OutboundRequest {
  if (isSocialOauthProvider(row.provider)) return socialRefreshRequest(deps, row, credential);
  if (row.provider === "google" || row.provider === "google_ads" || row.provider === "ga4") {
    const material = googleMaterial(deps, credential);
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: material.refreshToken,
      client_id: material.clientId,
      client_secret: material.clientSecret,
    });
    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    };
    return {
      url: GOOGLE_TOKEN_URL,
      method: "POST" as const,
      headers,
      body: body.toString(),
      timeoutMs: deps.config.refreshTimeoutMs,
      allowedHosts: [new URL(GOOGLE_TOKEN_URL).host],
    };
  }
  const client = deps.config.appCredentials.x;
  if (!client) throw new HttpError(409, "provider_not_configured");
  if (credential.kind !== "oauth" || !credential.refreshToken) {
    throw new HttpError(409, "credential_missing");
  }
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: credential.refreshToken,
  });
  const headers: Record<string, string> = {
    "content-type": "application/x-www-form-urlencoded",
    accept: "application/json",
    authorization: basicAuthorization(client.clientId, client.clientSecret),
  };
  return {
    url: X_TOKEN_URL,
    method: "POST" as const,
    headers,
    body: body.toString(),
    timeoutMs: deps.config.refreshTimeoutMs,
    allowedHosts: [new URL(X_TOKEN_URL).host],
  };
}

function socialRefreshRequest(
  deps: Pick<AppDeps, "config">,
  row: Pick<RawConnection, "provider">,
  credential: CredentialBlob,
): OutboundRequest {
  if (credential.kind !== "oauth") throw new HttpError(409, "credential_missing");
  const provider = row.provider;
  if (!isSocialOauthProvider(provider)) throw new HttpError(409, "not_refreshable");
  if (provider === "instagram") {
    const url = new URL("https://graph.instagram.com/refresh_access_token");
    url.searchParams.set("grant_type", "ig_refresh_token");
    url.searchParams.set("access_token", credential.accessToken);
    return {
      url: url.toString(),
      method: "GET" as const,
      headers: { accept: "application/json" },
      timeoutMs: deps.config.refreshTimeoutMs,
      allowedHosts: [url.host],
      logPath: "/refresh_access_token",
    };
  }
  if (provider === "threads") {
    const url = new URL("https://graph.threads.net/refresh_access_token");
    url.searchParams.set("grant_type", "th_refresh_token");
    url.searchParams.set("access_token", credential.accessToken);
    return {
      url: url.toString(),
      method: "GET" as const,
      headers: { accept: "application/json" },
      timeoutMs: deps.config.refreshTimeoutMs,
      allowedHosts: [url.host],
      logPath: "/refresh_access_token",
    };
  }
  if (provider === "facebook") {
    const client = deps.config.appCredentials.facebook;
    if (!client) throw new HttpError(409, "provider_not_configured");
    const token = credential.refreshToken ?? credential.accessToken;
    const url = new URL(`https://graph.facebook.com/${FACEBOOK_GRAPH_VERSION}/oauth/access_token`);
    url.searchParams.set("grant_type", "fb_exchange_token");
    url.searchParams.set("client_id", client.clientId);
    url.searchParams.set("client_secret", client.clientSecret);
    url.searchParams.set("fb_exchange_token", token);
    return {
      url: url.toString(),
      method: "GET" as const,
      headers: { accept: "application/json" },
      timeoutMs: deps.config.refreshTimeoutMs,
      allowedHosts: [url.host],
      logPath: `/${FACEBOOK_GRAPH_VERSION}/oauth/access_token`,
    };
  }
  const client =
    provider === "youtube"
      ? deps.config.appCredentials.youtube
      : deps.config.appCredentials[provider];
  if (!client) throw new HttpError(409, "provider_not_configured");
  if (!credential.refreshToken) throw new HttpError(409, "credential_missing");
  const platform = SOCIAL_PLATFORMS[provider];
  const fields: Record<string, string> = {
    grant_type: "refresh_token",
    refresh_token: credential.refreshToken,
  };
  if (provider === "tiktok") {
    fields.client_key = client.clientId;
    fields.client_secret = client.clientSecret;
  } else if (platform.tokenAuth === "body") {
    fields.client_id = client.clientId;
    fields.client_secret = client.clientSecret;
  }
  return {
    url: platform.tokenUrl,
    method: "POST" as const,
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      ...(platform.tokenAuth === "basic"
        ? { authorization: basicAuthorization(client.clientId, client.clientSecret) }
        : {}),
    },
    body: new URLSearchParams(fields).toString(),
    timeoutMs: deps.config.refreshTimeoutMs,
    allowedHosts: [new URL(platform.tokenUrl).host],
    logPath: new URL(platform.tokenUrl).pathname,
  };
}

function googleMaterial(
  deps: Pick<AppDeps, "config">,
  credential: CredentialBlob,
): { clientId: string; clientSecret: string; refreshToken: string } {
  if (credential.kind === "authorized_user") {
    return {
      clientId: credential.clientId,
      clientSecret: credential.clientSecret,
      refreshToken: credential.refreshToken,
    };
  }
  if (credential.kind === "oauth" && credential.refreshToken) {
    const client = deps.config.appCredentials.google;
    if (!client) throw new HttpError(409, "provider_not_configured");
    return {
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      refreshToken: credential.refreshToken,
    };
  }
  throw new HttpError(409, "credential_missing");
}

function currentRefresh(credential: CredentialBlob): string | undefined {
  if (credential.kind === "api_key") return undefined;
  return credential.refreshToken;
}

export function nextBlob(
  current: CredentialBlob,
  accessToken: string,
  refreshToken: string,
): CredentialBlob {
  if (current.kind === "authorized_user") {
    return { ...current, accessToken, refreshToken };
  }
  if (current.kind === "oauth") return { kind: "oauth", accessToken, refreshToken };
  throw new HttpError(409, "not_refreshable");
}

function capture<T>(
  promise: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

function tokenError(bodyText: string): string | undefined {
  try {
    const parsed = JSON.parse(bodyText) as { error?: unknown };
    return typeof parsed.error === "string" ? parsed.error : undefined;
  } catch {
    return undefined;
  }
}

async function markUncertain(tx: TransactionSql, row: RawConnection, now: Date): Promise<boolean> {
  const saved = await tx`
    UPDATE connections
    SET health = ${"refresh_uncertain"},
        updated_at = ${now.toISOString()}
    WHERE id = ${row.id}
      AND refresh_generation = ${row.refresh_generation}
      AND status <> 'revoked'
  `;
  return saved.count === 1;
}

async function clearSecrets(
  tx: TransactionSql,
  row: RawConnection,
  now: Date,
  status: "expired" | "revoked",
): Promise<void> {
  await tx`
    UPDATE connections
    SET ciphertext = NULL,
        iv = NULL,
        wrapped_dek = NULL,
        wrap_iv = NULL,
        dek_algorithm = NULL,
        credential_purpose = NULL,
        key_version = NULL,
        token_expires_at = NULL,
        status = ${status},
        health = ${status},
        refresh_generation = ${row.refresh_generation + 1},
        updated_at = ${now.toISOString()}
    WHERE id = ${row.id}
      AND refresh_generation = ${row.refresh_generation}
      AND status <> 'revoked'
  `;
}
