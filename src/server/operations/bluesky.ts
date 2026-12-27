import type { BoundResources, CredentialBlob } from "../db/types.js";
import { HttpError } from "../errors.js";
import {
  type AttemptFence,
  classifyHttpStatus,
  sendWithRetry,
  type TransportDeps,
} from "../http/transport.js";

const ORIGIN = "https://bsky.social";
export const BLUESKY_HANDLE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const BLUESKY_OPERATIONS = ["bluesky.profile", "bluesky.publish"] as const;

export function isBlueskyOperation(name: string): boolean {
  return (BLUESKY_OPERATIONS as readonly string[]).includes(name);
}

/** Signs in with an app password for each call. The short session is never stored. */
export async function executeBluesky(input: {
  operation: string;
  payload: Record<string, unknown>;
  bound: BoundResources;
  credential: CredentialBlob;
  config: { upstreamTimeoutMs: number };
  transport: TransportDeps;
  fence: AttemptFence;
}): Promise<Record<string, unknown>> {
  const { operation, payload, bound, credential, config, transport, fence } = input;
  const handle = bound.accountId ?? "";
  if (!BLUESKY_HANDLE.test(handle)) throw new HttpError(409, "resource_not_bound");
  if (credential.kind !== "api_key") throw new HttpError(409, "credential_missing");
  const publish = operation === "bluesky.publish";
  const allowed = publish ? ["text", "link"] : [];
  if (Object.keys(payload).some((key) => !allowed.includes(key))) {
    throw new HttpError(400, "invalid_payload");
  }
  const { text, link } = payload;
  if (publish) {
    const size = typeof text === "string" ? [...new Intl.Segmenter().segment(text)].length : 0;
    if (size === 0 || size > 300) throw new HttpError(400, "invalid_payload");
    if (link !== undefined && (typeof link !== "string" || !/^https:\/\/\S{1,2000}$/.test(link))) {
      throw new HttpError(400, "invalid_payload");
    }
  }
  const call = async (path: string, token: string | null, body?: unknown) => {
    const response = await sendWithRetry(
      {
        url: `${ORIGIN}/xrpc/${path}`,
        method: body ? "POST" : "GET",
        headers: {
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        timeoutMs: config.upstreamTimeoutMs,
        allowedHosts: ["bsky.social"],
      },
      transport,
      [],
      fence,
    );
    if (response.status !== 200) throw classifyHttpStatus(response.status);
    try {
      const value = JSON.parse(response.bodyText) as unknown;
      if (value && typeof value === "object") return value as Record<string, unknown>;
    } catch {
      // Reported below.
    }
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  };
  const session = await call("com.atproto.server.createSession", null, {
    identifier: handle,
    password: credential.apiKey,
  });
  const token = session.accessJwt;
  const did = session.did;
  if (typeof token !== "string" || typeof did !== "string") {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  if (session.handle !== handle) throw new HttpError(403, "resource_not_granted");
  if (!publish) {
    return { provider: "bluesky", operation, measured: true, body: { handle, did } };
  }
  const full = link ? `${text}\n${link}` : String(text);
  const start = Buffer.byteLength(`${text}\n`);
  const created = await call("com.atproto.repo.createRecord", token, {
    repo: did,
    collection: "app.bsky.feed.post",
    record: {
      $type: "app.bsky.feed.post",
      text: full,
      createdAt: new Date().toISOString(),
      ...(link
        ? {
            facets: [
              {
                index: { byteStart: start, byteEnd: start + Buffer.byteLength(String(link)) },
                features: [{ $type: "app.bsky.richtext.facet#link", uri: link }],
              },
            ],
          }
        : {}),
    },
  });
  if (typeof created.uri !== "string") {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  return { provider: "bluesky", operation, measured: true, body: { postId: created.uri } };
}
