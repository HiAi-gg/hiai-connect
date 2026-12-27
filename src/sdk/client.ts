import type { Connection, RunInput, RunResult } from "../app/service.js";
import type { Approval, Execution } from "../core/engine.js";
import type { Policy, Rule } from "../core/types.js";

export class ConnectApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type ClientOptions = {
  url: string;
  token: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

/** Typed client for the HTTP API. Types only are shared with the server, so it stays small. */
export function connectClient(options: ClientOptions) {
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await (options.fetch ?? fetch)(new URL(path, options.url), {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
      headers: {
        authorization: `Bearer ${options.token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const value = (await response.json().catch(() => ({}))) as {
      error?: { code?: string; message?: string };
    };
    if (!response.ok) {
      const code = value.error?.code ?? "request_failed";
      throw new ConnectApiError(response.status, code, value.error?.message ?? code);
    }
    return value as T;
  };
  const id = encodeURIComponent;
  return {
    connections: () => call<{ connections: Connection[] }>("GET", "/v1/connections"),
    run: (input: RunInput) => call<RunResult>("POST", "/v1/actions", input),
    explain: (input: RunInput) =>
      call<{ effect: string; code: string; explanation: string }>(
        "POST",
        "/v1/actions/explain",
        input,
      ),
    actions: () => call<{ actions: Execution[] }>("GET", "/v1/actions"),
    approvals: () => call<{ approvals: Approval[] }>("GET", "/v1/approvals"),
    decide: (ids: string[], verdict: "approve" | "reject", note?: string) =>
      call<{ approvals: Approval[] }>("POST", "/v1/approvals/decide", {
        ids,
        verdict,
        ...(note ? { note } : {}),
      }),
    policy: (project: string) =>
      call<Policy & { preview: string[] }>("GET", `/v1/policies/${id(project)}`),
    savePolicy: (project: string, rules: Rule[], expectedVersion: number) =>
      call<Policy>("PUT", `/v1/policies/${id(project)}`, { rules, expectedVersion }),
  };
}
