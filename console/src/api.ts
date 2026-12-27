import { createHttpClient } from "@hiai-gg/hiai-sdk/client";
import type { Connection, ForecastRow, Principal } from "../../src/app/service.js";
import type { DraftResult } from "../../src/core/draft.js";
import type { Approval, Execution, LimitUsage } from "../../src/core/engine.js";
import type { Access, Effect, Pause, Policy, Rule } from "../../src/core/types.js";

export type {
  Approval,
  Connection,
  DraftResult,
  Effect,
  Execution,
  ForecastRow,
  LimitUsage,
  Pause,
  Rule,
};
export type SavedPolicy = Policy & { preview: string[] };
export type Forecast = { preview: string[]; operations: ForecastRow[] };
export type AdapterInfo = {
  id: string;
  title: string;
  offline: boolean;
  needsCredential: boolean;
  /** `null` means that the key covers the whole account. */
  resource?: { name: string; hint: string } | null;
  signIn?: { developerToken: boolean; findsAccount: boolean };
  operations: Array<{ name: string; access: Access; description: string }>;
};
export type DecisionRow = {
  id: string;
  project: string;
  actor: string;
  action: string;
  subject: string | null;
  effect: Effect;
  explanation: string;
  at: string;
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Requests go only to the server that delivered this page. */
export function openApi(token: string) {
  const http = createHttpClient({
    apiBase: location.origin,
    allowedOrigins: [location.origin],
    timeoutMs: 30_000,
    defaultHeaders: { authorization: `Bearer ${token}` },
  });
  const call = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    const response = await http.request(path, {
      method,
      redirect: "error",
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    const value = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = value.error?.message ?? value.error?.code ?? "The server did not answer";
      throw new ApiError(response.status, message);
    }
    return value as T;
  };
  const id = encodeURIComponent;
  return {
    me: () => call<Principal>("GET", "/v1/me"),
    projects: () => call<{ projects: string[] }>("GET", "/v1/projects"),
    addProject: (name: string) => call("POST", "/v1/projects", { id: name }),
    adapters: () => call<{ adapters: AdapterInfo[] }>("GET", "/v1/adapters"),
    connections: () => call<{ connections: Connection[] }>("GET", "/v1/connections"),
    addConnection: (input: Record<string, unknown>) =>
      call<Connection>("POST", "/v1/connections", input),
    signIn: (input: Record<string, unknown>) => call<{ url: string }>("POST", "/v1/sign-in", input),
    check: (item: string) => call<Connection>("POST", `/v1/connections/${id(item)}/check`, {}),
    revoke: (item: string) => call<Connection>("POST", `/v1/connections/${id(item)}/revoke`, {}),
    approvals: () => call<{ approvals: Approval[] }>("GET", "/v1/approvals"),
    decide: (ids: string[], verdict: "approve" | "reject") =>
      call("POST", "/v1/approvals/decide", { ids, verdict }),
    takeBack: (item: string) => call("POST", `/v1/approvals/${id(item)}/revoke`, {}),
    policy: (project: string) => call<SavedPolicy>("GET", `/v1/policies/${id(project)}`),
    draft: (text: string) => call<DraftResult>("POST", "/v1/policies/draft", { text }),
    forecast: (project: string, rules: Rule[]) =>
      call<Forecast>("POST", `/v1/policies/${id(project)}/forecast`, { rules }),
    savePolicy: (project: string, rules: Rule[], expectedVersion: number) =>
      call<Policy>("PUT", `/v1/policies/${id(project)}`, { rules, expectedVersion }),
    decisions: () => call<{ decisions: DecisionRow[] }>("GET", "/v1/decisions"),
    actions: () => call<{ actions: Execution[] }>("GET", "/v1/actions"),
    reconcile: (receipt: string, state: "succeeded" | "failed") =>
      call("POST", `/v1/actions/${id(receipt)}/reconcile`, { state }),
    limits: () => call<{ limits: LimitUsage[] }>("GET", "/v1/limits"),
    pauses: () => call<{ pauses: Pause[] }>("GET", "/v1/pauses"),
    pause: (project: string, reason: string) =>
      call("POST", "/v1/pauses", { project, action: "*", reason }),
    resume: (project: string, action: string) =>
      call("POST", "/v1/pauses/resume", { project, action }),
  };
}

export type Api = ReturnType<typeof openApi>;

export const message = (error: unknown) =>
  error instanceof Error ? error.message : "Something went wrong. Try again.";

export const when = (value: string | null) =>
  value
    ? new Date(value).toLocaleString("en", { dateStyle: "medium", timeStyle: "short" })
    : "Never";
