import type { Access } from "../../core/types.js";
import type { VerifiedActor } from "../auth/jwt.js";
import { openCredential } from "../credentials/store.js";
import { scopeDenial } from "../db/authority.js";
import { findConnection, requireActorProject, requireScope } from "../db/repo.js";
import type { CredentialBlob } from "../db/types.js";
import type { AppDeps } from "../deps.js";
import { HttpError, isAbortError } from "../errors.js";
import { type OperationInput, runGated } from "../gate/gate.js";
import type { RequestIds } from "../http/body.js";
import { ROLES } from "../providers/catalog.js";
import { refreshConnection } from "../refresh/refresh.js";

/**
 * Forwards a request that a service has already built, and adds the credential here. The service
 * keeps its own delivery logic and never sees the secret. Only the hosts below can be reached.
 */
type Target = { host: string; path: RegExp };
type Forward = {
  targets: Target[];
  /** Social networks accept writes only from the publishing service. */
  publish?: true;
  /** What a request that is not a GET means. */
  access: Extract<Access, "write" | "internal">;
  name: (method: string, path: string) => string | undefined;
  headers: (secret: string) => Record<string, string>;
};

const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });
const social = (
  targets: Target[],
  names: Array<[method: string, path: RegExp, operation: string]>,
): Forward => ({
  targets,
  publish: true,
  access: "write",
  headers: bearer,
  name: (method, path) => names.find((item) => item[0] === method && item[1].test(path))?.[2],
});

/** Token endpoints are reached only by the refresh and sign-in code. */
const TOKEN_PATH = /oauth|access_token|debug_token|introspect/i;

const FORWARDS: Record<string, Forward> = {
  x: social(
    [{ host: "api.x.com", path: /^\/2\/(?:tweets|users|media)(?:\/|$)/ }],
    [
      ["POST", /^\/2\/tweets$/, "x.publish_tweet"],
      ["POST", /^\/2\/media\/upload/, "x.upload_media"],
      ["GET", /^\/2\/tweets/, "x.tweet_metrics"],
    ],
  ),
  linkedin: social(
    [
      { host: "api.linkedin.com", path: /^\/(?:rest|v2)\// },
      { host: "www.linkedin.com", path: /^\/dms-uploads\// },
    ],
    [
      ["POST", /^\/rest\/posts$/, "linkedin.ugc_post"],
      ["GET", /^\/v2\/userinfo$/, "linkedin.profile"],
    ],
  ),
  instagram: social(
    [
      { host: "graph.instagram.com", path: /^\// },
      { host: "graph.facebook.com", path: /^\// },
    ],
    [
      ["POST", /\/media(?:_publish)?$/, "instagram.publish"],
      ["GET", /\/insights$/, "instagram.media_insights"],
    ],
  ),
  threads: social(
    [{ host: "graph.threads.net", path: /^\// }],
    [["POST", /\/threads(?:_publish)?$/, "threads.publish"]],
  ),
  youtube: social(
    [{ host: "www.googleapis.com", path: /^\/(?:upload\/)?youtube\/v3\// }],
    [
      ["POST", /^\/upload\/youtube\/v3\/videos$/, "youtube.upload"],
      ["POST", /^\/upload\/youtube\/v3\/thumbnails\/set$/, "youtube.set_thumbnail"],
    ],
  ),
  pinterest: social(
    [{ host: "api.pinterest.com", path: /^\/v5\/(?:user_account|boards|pins|media)(?:\/|$)/ }],
    [
      ["POST", /^\/v5\/pins$/, "pinterest.create_pin"],
      ["GET", /^\/v5\/user_account$/, "pinterest.profile"],
      ["GET", /^\/v5\/boards$/, "pinterest.list_boards"],
    ],
  ),
  exa: {
    targets: [{ host: "api.exa.ai", path: /^\/(?:search|contents|answer|findSimilar)$/ }],
    access: "internal",
    headers: (secret) => ({ "x-api-key": secret }),
    name: (_method, path) => (path === "/search" ? "exa.search" : undefined),
  },
  firecrawl: {
    targets: [{ host: "api.firecrawl.dev", path: /^\/v\d+\// }],
    access: "internal",
    headers: bearer,
    name: (_method, path) => /\/(search|scrape)$/.exec(path)?.[1]?.replace(/^/, "firecrawl."),
  },
};

const METHODS = ["GET", "POST", "PUT", "DELETE", "PATCH"];
const REQUEST_HEADER =
  /^(?:accept|content-type|linkedin-version|x-restli-[a-z-]+|x-upload-content-(?:length|type)|x-goog-[a-z-]+)$/;
const RESPONSE_HEADER = /^(?:content-type|location|retry-after|x-restli-id|x-rate-limit-[a-z-]+)$/;
const LIMIT = 32 * 1024 * 1024;
const MAX_TIMEOUT_MS = 120_000;

/** Marks an answer of the provider, so a refusal of this server cannot be mistaken for one. */
export const FORWARDED = "x-connect-forwarded";

export function canForward(provider: string): boolean {
  return Object.hasOwn(FORWARDS, provider);
}

function targetOf(provider: string, raw: string | null): { url: URL; forward: Forward } {
  const forward = Object.hasOwn(FORWARDS, provider) ? FORWARDS[provider] : undefined;
  if (!forward) throw new HttpError(409, "forward_not_supported");
  let url: URL;
  try {
    url = new URL(raw ?? "");
  } catch {
    throw new HttpError(400, "invalid_payload");
  }
  const path = decoded(url.pathname);
  const known = forward.targets.some((item) => item.host === url.host && item.path.test(path));
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    !known ||
    TOKEN_PATH.test(path) ||
    path.split("/").includes("..") ||
    /access_token/i.test(decoded(url.search)) ||
    [...url.searchParams.keys()].some((key) => /token|secret|api_?key|^key$/i.test(key))
  ) {
    throw new HttpError(403, "upstream_host_rejected");
  }
  return { url, forward };
}

function decoded(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    throw new HttpError(400, "invalid_payload");
  }
}

function secretOf(credential: CredentialBlob): string {
  const secret = credential.kind === "api_key" ? credential.apiKey : credential.accessToken;
  if (!secret) throw new HttpError(409, "credential_missing");
  return secret;
}

export async function forwardRequest(
  deps: AppDeps,
  actor: VerifiedActor,
  connectionId: string,
  request: Request,
  ids: RequestIds,
): Promise<Response> {
  const connection = await findConnection(deps.database, connectionId);
  if (!connection) throw new HttpError(404, "connection_not_found");
  const method = (request.headers.get("x-connect-method") ?? "GET").toUpperCase();
  if (!METHODS.includes(method)) throw new HttpError(400, "invalid_payload");
  const { url, forward } = targetOf(connection.provider, request.headers.get("x-connect-url"));
  const path = decoded(url.pathname);
  const read = method === "GET";
  const operation = forward.name(method, path) ?? `${connection.provider}.request`;
  const length = Number(request.headers.get("content-length") ?? 0);
  if (length > LIMIT) throw new HttpError(413, "payload_too_large");
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > LIMIT) throw new HttpError(413, "payload_too_large");
  if (read && body.byteLength > 0) throw new HttpError(400, "invalid_payload");

  const authorize = async () => {
    const access = await requireActorProject(deps.database, actor, connection.projectId);
    requireScope(access.scopes, "operations.execute");
    if (read || !forward.publish) return;
    const denial = scopeDenial(access.scopes, "operations.execute:publish");
    if (denial) throw new HttpError(403, denial);
    if (actor.serviceId !== ROLES.publish) throw new HttpError(403, "product_owner_denied");
    if (!deps.config.allowLiveWrites) throw new HttpError(403, "policy_write_disabled");
  };
  await authorize();

  const input: OperationInput = {
    projectId: connection.projectId,
    connectionId,
    operation,
    payload: {
      method,
      url: `${url.origin}${url.pathname}`,
      query: url.search,
      body: new Bun.CryptoHasher("sha256").update(body).digest("hex"),
    },
  };
  const key = request.headers.get("x-connect-key");
  if (key) {
    if (!/^[A-Za-z0-9._:-]{1,120}$/.test(key)) throw new HttpError(400, "invalid_payload");
    input.idempotencyKey = key;
  }

  let answer: Response | undefined;
  await runGated(deps, actor, input, ids, {
    access: read ? "read" : forward.access,
    run: async (watched) => {
      if (connection.authKind !== "api_key") await refreshConnection(deps, connectionId);
      // Read again: a revoked grant or credential must stop a request that waited for a refresh.
      await authorize();
      const [row] = await deps.database.sql`SELECT * FROM connections WHERE id = ${connectionId}`;
      if (row?.status !== "active" || !row.ciphertext) {
        throw new HttpError(409, "credential_missing");
      }
      const secret = secretOf(openCredential(deps.config, row as never));
      answer = await send(watched, { url, method, body, secret, forward, request });
      if (answer.ok) {
        // The provider accepted the credential, so the connection is known to work.
        await deps.database.sql`
          UPDATE connections SET health = ${"healthy"}
          WHERE id = ${connectionId} AND health = ${"unknown"} AND status = ${"active"}`;
      }
      return { status: answer.status };
    },
  });
  // A finished action is not sent twice, and its answer was not kept.
  if (!answer) throw new HttpError(409, "already_executed");
  return answer;
}

async function send(
  deps: AppDeps,
  input: {
    url: URL;
    method: string;
    body: Uint8Array;
    secret: string;
    forward: Forward;
    request: Request;
  },
): Promise<Response> {
  const headers: Record<string, string> = {};
  input.request.headers.forEach((value, name) => {
    if (REQUEST_HEADER.test(name)) headers[name] = value;
  });
  const asked = Number(input.request.headers.get("x-connect-timeout-ms") ?? 0);
  const timeout =
    Number.isInteger(asked) && asked > 0
      ? Math.min(asked, MAX_TIMEOUT_MS)
      : deps.config.upstreamTimeoutMs;
  try {
    const response = await deps.fetchImpl(input.url.toString(), {
      method: input.method,
      headers: { ...headers, ...input.forward.headers(input.secret) },
      ...(input.body.byteLength > 0 ? { body: input.body as BodyInit } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    });
    if (response.status >= 300 && response.status < 400) {
      throw new HttpError(502, "upstream_redirect_rejected", "upstream_redirect_rejected");
    }
    let bytes: Uint8Array = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > LIMIT) throw new HttpError(502, "upstream_invalid_response");
    const text = Buffer.from(bytes);
    if (text.includes(input.secret)) {
      bytes = Buffer.from(text.toString("utf8").replaceAll(input.secret, "[removed]"));
    }
    const kept = new Headers({ [FORWARDED]: "1" });
    response.headers.forEach((value, name) => {
      if (RESPONSE_HEADER.test(name) && !value.includes(input.secret)) kept.set(name, value);
    });
    const empty = response.status === 204 || response.status === 205;
    return new Response(empty ? null : (bytes as BodyInit), {
      status: response.status,
      headers: kept,
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    const code = isAbortError(error) ? "upstream_timeout" : "upstream_unreachable";
    deps.log({ level: "warn", classification: code, host: input.url.host });
    throw new HttpError(code === "upstream_timeout" ? 504 : 502, code, code);
  }
}
