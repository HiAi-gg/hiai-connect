import { HttpError, isAbortError } from "../errors.js";
import type { LogFn } from "../log.js";

export type OutboundRequest = {
  url: string;
  method: "GET" | "POST" | "PUT";
  headers: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs: number;
  allowedHosts: readonly string[];
  logPath?: string;
};

export type UpstreamResponse = {
  status: number;
  bodyText: string;
  location?: string;
  restliId?: string;
};

export type FetchImpl = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type TransportDeps = {
  fetchImpl: FetchImpl;
  sleep: (ms: number) => Promise<void>;
  log: LogFn;
};

// prepare runs before a fresh attempt and may deny it. release runs after that
// attempt has started and before its response or a retry sleep is awaited.
export type AttemptFence = {
  prepare: () => Promise<void>;
  release: () => Promise<void>;
};

export async function sendOutbound(
  request: OutboundRequest,
  deps: TransportDeps,
): Promise<UpstreamResponse> {
  const url = new URL(request.url);
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new HttpError(400, "upstream_host_rejected");
  }
  if (!request.allowedHosts.includes(url.host)) {
    throw new HttpError(400, "upstream_host_rejected");
  }
  try {
    const response = await deps.fetchImpl(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body as BodyInit | undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(request.timeoutMs),
    });
    if (response.status >= 300 && response.status < 400) {
      deps.log({
        level: "warn",
        classification: "upstream_redirect_rejected",
        host: url.host,
        path: request.logPath ?? url.pathname,
        status: response.status,
      });
      throw new HttpError(502, "upstream_redirect_rejected", "upstream_redirect_rejected");
    }
    const bodyText = await response.text();
    const location = response.headers.get("location") ?? undefined;
    const restliId = response.headers.get("x-restli-id") ?? undefined;
    return {
      status: response.status,
      bodyText,
      ...(location ? { location } : {}),
      ...(restliId ? { restliId } : {}),
    };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (isAbortError(error)) {
      deps.log({
        level: "warn",
        classification: "upstream_timeout",
        host: url.host,
        path: request.logPath ?? url.pathname,
      });
      throw new HttpError(504, "upstream_timeout", "upstream_timeout");
    }
    deps.log({
      level: "warn",
      classification: "upstream_unreachable",
      host: url.host,
      path: request.logPath ?? url.pathname,
    });
    throw new HttpError(502, "upstream_unreachable", "upstream_unreachable");
  }
}

export async function sendWithRetry(
  request: OutboundRequest,
  deps: TransportDeps,
  retryOn: Array<"timeout" | "rate_limit">,
  fence?: AttemptFence,
): Promise<UpstreamResponse> {
  let timeoutError: HttpError | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (fence) await fence.prepare();
    const pending = capture(sendOutbound(request, deps));
    if (fence) {
      try {
        await fence.release();
      } catch (error) {
        await pending;
        throw error;
      }
    }
    const settled = await pending;
    if (!settled.ok) {
      const error = settled.error;
      if (
        error instanceof HttpError &&
        error.code === "upstream_timeout" &&
        retryOn.includes("timeout") &&
        attempt < 2
      ) {
        timeoutError = error;
        await deps.sleep(50 * (attempt + 1));
        continue;
      }
      throw error;
    }
    const result = settled.value;
    if (result.status === 429 && retryOn.includes("rate_limit") && attempt < 2) {
      await deps.sleep(50 * (attempt + 1));
      continue;
    }
    return result;
  }
  throw timeoutError ?? new HttpError(429, "upstream_rate_limited", "upstream_rate_limited");
}

function capture<T>(
  promise: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

export function isAmbiguousTransport(error: unknown): boolean {
  return (
    error instanceof HttpError &&
    (error.code === "upstream_timeout" || error.code === "upstream_unreachable")
  );
}

export function classifyHttpStatus(status: number): HttpError {
  if (status === 401) return new HttpError(401, "upstream_unauthorized", "upstream_unauthorized");
  if (status === 403) return new HttpError(403, "upstream_forbidden", "upstream_forbidden");
  if (status === 429) return new HttpError(429, "upstream_rate_limited", "upstream_rate_limited");
  return new HttpError(502, "upstream_status", "upstream_status");
}
