import type { TransactionSql } from "postgres";
import type { VerifiedActor } from "../auth/jwt.js";
import { openCredential } from "../credentials/store.js";
import {
  lockEffectiveScopes,
  openGrantFence,
  releaseGrantFence,
  scopeDenial,
} from "../db/authority.js";
import { withConnectionLock } from "../db/lock.js";
import { findConnection, requireActorProject, requireScope } from "../db/repo.js";
import type { CredentialBlob } from "../db/types.js";
import type { AppDeps } from "../deps.js";
import { HttpError } from "../errors.js";
import { rejectUnknown } from "../http/body.js";
import type { AttemptFence } from "../http/transport.js";
import { googleAnalyticsOnly } from "../oauth/flow.js";
import { socialProductOwnerDenial } from "../policy/product-boundary.js";
import { GA4_PORTFOLIO_DISCOVER_SCOPE } from "../providers/catalog.js";
import { refreshConnection } from "../refresh/refresh.js";
import { executeChatGpt, isChatGptOperation } from "./chatgpt.js";
import { executeFixedSequence, fixedProvider, isFixedOperation, writeScopeFor } from "./fixed.js";
import { discoverGa4, discoveryInput, portfolioBinding } from "./ga4-portfolio.js";
import { ADS_SCOPE, intelligenceBinding, intelligenceOnly, SEARCH_SCOPE } from "./intelligence.js";

const PAYLOAD_KEYS = ["limit", "adAccountId"] as const;
const ANALYTICS_READONLY = "https://www.googleapis.com/auth/analytics.readonly";

export async function executeOperation(
  deps: AppDeps,
  actor: VerifiedActor,
  input: {
    projectId: string;
    connectionId: string;
    operation: string;
    payload: Record<string, unknown>;
  },
): Promise<Record<string, unknown>> {
  const operation = input.operation;
  const fixed = isFixedOperation(operation);
  const discovery = operation === "ga4.discover_portfolio";
  const executionScope = discovery ? GA4_PORTFOLIO_DISCOVER_SCOPE : "operations.execute";
  if (discovery) discoveryInput(input.payload);
  else if (!fixed) rejectUnknown(input.payload, PAYLOAD_KEYS);
  const access = await requireActorProject(deps.database, actor, input.projectId);
  requireScope(access.scopes, executionScope);
  const portfolio = deps.config.ga4Portfolio;
  const isReporter = actor.serviceId === deps.config.roles.report;
  if (
    discovery &&
    (!portfolio ||
      portfolio.connectionId !== input.connectionId ||
      actor.serviceId !== deps.config.roles.manage ||
      actor.actorId !== portfolio.ownerId)
  ) {
    throw new HttpError(403, "resource_not_granted");
  }
  const mi = intelligenceBinding(
    deps.config.intelligenceBindings ?? [],
    isReporter,
    input,
    portfolio,
  );
  const scope = mi ? (mi.searchProperty ? SEARCH_SCOPE : ADS_SCOPE) : ANALYTICS_READONLY;
  const binding = discovery ? undefined : portfolioBinding(portfolio, isReporter, input);
  const connection = await findConnection(deps.database, input.connectionId);
  if (!connection) throw new HttpError(404, "connection_not_found");
  if (!mi && !binding && connection.projectId !== input.projectId)
    throw new HttpError(403, "project_mismatch");
  if (connection.status === "revoked") throw new HttpError(409, "connection_revoked");
  const googleGa4 =
    connection.provider === "google" && (operation === "ga4.run_report" || discovery);
  if (isChatGptOperation(operation)) {
    if (connection.provider !== "chatgpt_ads") throw new HttpError(403, "provider_mismatch");
  } else if (
    !discovery &&
    (!fixed || (!googleGa4 && connection.provider !== fixedProvider(operation)))
  ) {
    throw new HttpError(404, "unknown_operation");
  }
  if (mi || binding || discovery) {
    if (
      connection.provider !== "google" ||
      connection.authKind !== "oauth" ||
      !intelligenceOnly(connection.scopes, scope) ||
      !intelligenceOnly(connection.verifiedScopes, scope)
    ) {
      throw new HttpError(403, "insufficient_scope");
    }
    await refreshConnection(deps, connection.id, {
      portfolioActor: {
        googleScope: scope,
        actor,
        projectId: input.projectId,
        scope: executionScope,
      },
    });
  }
  const outcome = await withConnectionLock(deps.database, connection.id, async (tx, row) => {
    if (!mi && !binding && row.project_id !== input.projectId)
      throw new HttpError(403, "project_mismatch");
    await openGrantFence(tx);
    if (row.status === "revoked" || !row.ciphertext) {
      throw new HttpError(
        409,
        row.status === "revoked" ? "connection_revoked" : "credential_missing",
      );
    }
    if (
      mi &&
      (row.provider !== "google" ||
        row.auth_kind !== "oauth" ||
        !intelligenceOnly(row.scopes, scope) ||
        !intelligenceOnly(row.verified_scopes, scope))
    ) {
      throw new HttpError(403, "insufficient_scope");
    }
    if (googleGa4) {
      if (
        row.provider !== "google" ||
        row.auth_kind !== "oauth" ||
        (binding || discovery
          ? !googleAnalyticsOnly(row.scopes) || !googleAnalyticsOnly(row.verified_scopes)
          : !row.verified_scopes.includes(ANALYTICS_READONLY))
      ) {
        throw new HttpError(403, "insufficient_scope");
      }
      const { propertyId, hostFilter } = binding
        ? { propertyId: binding.propertyId, hostFilter: binding.hostname }
        : row.bound_resources;
      if (
        !discovery &&
        (!propertyId ||
          !hostFilter ||
          input.payload.propertyId !== propertyId ||
          input.payload.expectedHostname !== hostFilter)
      ) {
        throw new HttpError(403, "resource_not_granted");
      }
    }
    const credential = openCredential(deps.config, row);
    const transport = {
      fetchImpl: deps.fetchImpl,
      sleep: deps.sleep,
      log: deps.log,
      ...(deps.mediaLookup ? { mediaLookup: deps.mediaLookup } : {}),
      ...(deps.mediaRequest ? { mediaRequest: deps.mediaRequest } : {}),
    };
    const fence = operationFence(
      tx,
      actor,
      input.projectId,
      operation,
      executionScope,
      deps.config,
    );
    if (discovery) {
      if (credential.kind !== "oauth") throw new HttpError(409, "credential_missing");
      return {
        body: await discoverGa4(
          deps.fetchImpl,
          credential.accessToken,
          input.payload,
          fence,
          deps.config.upstreamTimeoutMs,
        ),
      };
    }
    if (isChatGptOperation(operation)) {
      return executeChatGpt({
        operation,
        payload: input.payload,
        boundAdAccountId: row.bound_resources.adAccountId,
        credential,
        config: deps.config,
        transport,
        fence,
      });
    }
    return executeFixedSequence({
      operation,
      payload: input.payload,
      bound:
        mi ??
        (binding
          ? {
              propertyId: binding.propertyId,
              hostFilter: binding.hostname,
              hostAliases: binding.aliases,
            }
          : row.bound_resources),
      credential,
      config: deps.config,
      transport,
      fence,
    });
  });
  return outcome;
}

function operationFence(
  tx: TransactionSql,
  actor: VerifiedActor,
  projectId: string,
  operation: string,
  executionScope: typeof GA4_PORTFOLIO_DISCOVER_SCOPE | "operations.execute",
  config: Pick<AppDeps["config"], "allowLiveWrites" | "roles">,
): AttemptFence {
  return {
    prepare: async () => {
      const scopes = await lockEffectiveScopes(tx, actor, projectId);
      const denial = scopeDenial(scopes, executionScope);
      if (denial) throw new HttpError(403, denial);
      const writeScope = writeScopeFor(operation);
      if (!writeScope) return;
      const writeDenial = scopeDenial(scopes, writeScope);
      if (writeDenial) throw new HttpError(403, writeDenial);
      const ownerDenial = socialProductOwnerDenial(
        actor.serviceId === config.roles.publish,
        operation,
      );
      if (ownerDenial) throw new HttpError(403, ownerDenial);
      if (!config.allowLiveWrites) throw new HttpError(403, "policy_write_disabled");
    },
    release: () => releaseGrantFence(tx),
  };
}

export function assertCredentialKind(blob: CredentialBlob, kind: CredentialBlob["kind"]): void {
  if (blob.kind !== kind) throw new HttpError(409, "credential_missing");
}
