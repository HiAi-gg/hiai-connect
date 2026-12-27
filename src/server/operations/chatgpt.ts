import type { AppConfig } from "../config.js";
import type { CredentialBlob } from "../db/types.js";
import { HttpError } from "../errors.js";
import {
  type AttemptFence,
  classifyHttpStatus,
  sendWithRetry,
  type TransportDeps,
} from "../http/transport.js";
import {
  CHATGPT_ADS_BASE,
  CHATGPT_ADS_ORIGIN,
  CHATGPT_OPERATIONS,
  type ChatGptOperationName,
} from "../providers/catalog.js";
import { sanitizePublic } from "../redact.js";

export function isChatGptOperation(name: string): name is ChatGptOperationName {
  return Object.hasOwn(CHATGPT_OPERATIONS, name);
}

export async function executeChatGpt(input: {
  operation: ChatGptOperationName;
  payload: Record<string, unknown>;
  boundAdAccountId: string | undefined;
  credential: CredentialBlob;
  config: AppConfig;
  transport: TransportDeps;
  fence?: AttemptFence;
}): Promise<Record<string, unknown>> {
  if (input.credential.kind !== "api_key" || input.credential.apiKey.length === 0) {
    throw new HttpError(409, "credential_missing");
  }
  const spec = CHATGPT_OPERATIONS[input.operation];
  const limit = resolveLimit(spec.limit, input.payload);
  const requestedAccount = input.payload.adAccountId;
  if (requestedAccount !== undefined) {
    if (typeof requestedAccount !== "string" || requestedAccount !== input.boundAdAccountId) {
      throw new HttpError(403, "resource_not_granted");
    }
  }
  if (!input.boundAdAccountId) throw new HttpError(409, "resource_not_bound");
  const url = new URL(`${CHATGPT_ADS_BASE}${spec.path}`);
  if (limit !== undefined) url.searchParams.set("limit", String(limit));
  const response = await sendWithRetry(
    {
      url: url.toString(),
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${input.credential.apiKey}`,
      },
      timeoutMs: input.config.chatgptTimeoutMs,
      allowedHosts: [new URL(CHATGPT_ADS_ORIGIN).host],
    },
    input.transport,
    ["timeout", "rate_limit"],
    input.fence,
  );
  if (response.status !== 200) throw classifyHttpStatus(response.status);
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.bodyText);
  } catch {
    throw new HttpError(502, "upstream_invalid_json", "upstream_invalid_json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  const body = sanitizePublic(parsed, [input.credential.apiKey]);
  return {
    provider: "chatgpt_ads",
    operation: input.operation,
    endpoint: spec.path,
    body,
  };
}

function resolveLimit(allowsLimit: boolean, payload: Record<string, unknown>): number | undefined {
  const present = "limit" in payload && payload.limit !== undefined;
  if (!allowsLimit) {
    if (present) throw new HttpError(400, "invalid_payload");
    return undefined;
  }
  if (!present) return 100;
  const limit = payload.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new HttpError(400, "invalid_payload");
  }
  return limit;
}
