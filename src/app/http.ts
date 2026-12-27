import { describeRule, draftRules } from "../core/draft.js";
import type { ApprovalStatus } from "../core/engine.js";
import { type HistoryEvent, simulate } from "../core/simulate.js";
import { ConnectError, validateRequest, validateRules } from "../core/validate.js";
import type { Principal, RunInput, Service } from "./service.js";

const MAX_BODY = 1_000_000;

type Body = Record<string, unknown>;
type Route = {
  method: string;
  path: RegExp;
  owner?: boolean;
  run(context: {
    service: Service;
    who: Principal;
    body: Body;
    url: URL;
    id: string;
    /** The address the owner uses for this server. */
    origin: string;
  }): Promise<unknown>;
};

function text(body: Body, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || !value)
    throw new ConnectError("invalid_input", `${key} is required`);
  return value;
}

function optional(body: Body, key: string): string | undefined {
  return body[key] === undefined ? undefined : text(body, key);
}

function list(body: Body, key: string): string[] {
  const value = body[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new ConnectError("invalid_input", `${key} must be a list`);
  }
  return value as string[];
}

function runInput(body: Body): RunInput {
  for (const key of Object.keys(body)) {
    if (!["connectionId", "operation", "input", "batch", "idempotencyKey"].includes(key)) {
      throw new ConnectError("invalid_input", `Unknown field "${key}"`);
    }
  }
  const batch = optional(body, "batch");
  const idempotencyKey = optional(body, "idempotencyKey");
  return {
    connectionId: text(body, "connectionId"),
    operation: text(body, "operation"),
    input: (body.input ?? {}) as Record<string, unknown>,
    ...(batch ? { batch } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}

export function history(value: unknown): HistoryEvent[] {
  if (!Array.isArray(value) || value.length > 20_000) {
    throw new ConnectError("invalid_input", "history must be a list of up to 20000 events");
  }
  return value.map((item) => {
    const event = item as HistoryEvent;
    if (!Number.isFinite(Date.parse(event?.at)) || !event.facts?.authority) {
      throw new ConnectError("invalid_input", "Every event needs `at` and `facts`");
    }
    return { ...event, request: validateRequest(event.request) };
  });
}

const ROUTES: Route[] = [
  { method: "GET", path: /^\/v1\/me$/, run: async ({ who }) => who },
  {
    method: "GET",
    path: /^\/v1\/projects$/,
    run: async ({ service, who }) => ({ projects: await service.projects(who) }),
  },
  {
    method: "POST",
    path: /^\/v1\/projects$/,
    owner: true,
    async run({ service, who, body }) {
      await service.createProject(text(body, "id"));
      return { projects: await service.projects(who) };
    },
  },
  {
    method: "GET",
    path: /^\/v1\/adapters$/,
    owner: true,
    run: async ({ service }) => ({
      adapters: [...service.adapters.values()].map((item) => ({
        id: item.id,
        title: item.title,
        offline: item.offline,
        needsCredential: item.needsCredential,
        resource: item.resource
          ? { name: item.resource.name, hint: item.resource.hint }
          : (item.resource ?? undefined),
        signIn: item.signIn
          ? { developerToken: item.signIn.developerToken, findsAccount: item.signIn.findsAccount }
          : undefined,
        operations: service.operations(item.id),
      })),
    }),
  },
  {
    method: "GET",
    path: /^\/v1\/connections$/,
    run: async ({ service, who }) => ({ connections: await service.connections(who) }),
  },
  {
    method: "GET",
    path: /^\/v1\/connections\/([^/]+)\/operations$/,
    async run({ service, who, id }) {
      const connection = (await service.connections(who)).find((item) => item.id === id);
      if (!connection) throw new ConnectError("connection_not_found", undefined, 404);
      return {
        operations: service
          .operations(connection.adapter)
          .filter((item) => connection.operations.includes(item.name)),
        resources: connection.resources,
      };
    },
  },
  {
    method: "POST",
    path: /^\/v1\/connections$/,
    owner: true,
    run: ({ service, body }) =>
      service.addConnection({
        project: text(body, "project"),
        adapter: text(body, "adapter"),
        label: text(body, "label"),
        resources: list(body, "resources"),
        ...(body.operations === undefined ? {} : { operations: list(body, "operations") }),
        ...(body.credential === undefined ? {} : { credential: text(body, "credential") }),
        ...(body.expiresAt === undefined ? {} : { expiresAt: text(body, "expiresAt") }),
      }),
  },
  {
    method: "POST",
    path: /^\/v1\/sign-in$/,
    owner: true,
    run({ service, body, origin }) {
      const project = optional(body, "project");
      const adapter = optional(body, "adapter");
      const label = optional(body, "label");
      const connectionId = optional(body, "connectionId");
      const developerToken = optional(body, "developerToken");
      return service.startSignIn(
        {
          resources: body.resources === undefined ? [] : list(body, "resources"),
          clientId: text(body, "clientId"),
          clientSecret: text(body, "clientSecret"),
          ...(project ? { project } : {}),
          ...(adapter ? { adapter } : {}),
          ...(label ? { label } : {}),
          ...(connectionId ? { connectionId } : {}),
          ...(developerToken ? { developerToken } : {}),
          ...(body.operations === undefined ? {} : { operations: list(body, "operations") }),
        },
        origin,
      );
    },
  },
  {
    method: "POST",
    path: /^\/v1\/connections\/([^/]+)\/check$/,
    owner: true,
    run: ({ service, id }) => service.checkConnection(id),
  },
  {
    method: "POST",
    path: /^\/v1\/connections\/([^/]+)\/rotate$/,
    owner: true,
    run: ({ service, id, body }) =>
      service.rotateConnection(id, text(body, "credential"), optional(body, "expiresAt")),
  },
  {
    method: "POST",
    path: /^\/v1\/connections\/([^/]+)\/revoke$/,
    owner: true,
    run: ({ service, id }) => service.revokeConnection(id),
  },
  {
    method: "POST",
    path: /^\/v1\/actions$/,
    run: ({ service, who, body }) => service.run(who, runInput(body)),
  },
  {
    method: "POST",
    path: /^\/v1\/actions\/explain$/,
    run: ({ service, who, body }) => service.explain(who, runInput(body)),
  },
  {
    method: "GET",
    path: /^\/v1\/actions$/,
    run: async ({ service, who }) => ({
      actions: await service.engine.executions(scoped(service, who)),
    }),
  },
  {
    method: "POST",
    path: /^\/v1\/actions\/([^/]+)\/reconcile$/,
    owner: true,
    async run({ service, who, id, body }) {
      const state = text(body, "state");
      if (state !== "succeeded" && state !== "failed")
        throw new ConnectError("invalid_input", "state");
      return service.engine.reconcile(id, { state, receipt: body.receipt }, who.name);
    },
  },
  {
    method: "GET",
    path: /^\/v1\/approvals$/,
    run: async ({ service, who, url }) => ({
      approvals: await service.engine.approvals({
        ...scoped(service, who),
        ...(url.searchParams.has("status")
          ? { status: url.searchParams.get("status") as ApprovalStatus }
          : {}),
      }),
    }),
  },
  {
    method: "POST",
    path: /^\/v1\/approvals\/decide$/,
    owner: true,
    async run({ service, who, body }) {
      const verdict = text(body, "verdict");
      if (verdict !== "approve" && verdict !== "reject") {
        throw new ConnectError("invalid_input", "verdict must be approve or reject");
      }
      const note = optional(body, "note");
      const expiresAt = optional(body, "expiresAt");
      return {
        approvals: await service.engine.decide(list(body, "ids"), verdict, who.name, {
          ...(note ? { note } : {}),
          ...(expiresAt ? { expiresAt } : {}),
        }),
      };
    },
  },
  {
    method: "POST",
    path: /^\/v1\/approvals\/([^/]+)\/revoke$/,
    owner: true,
    run: ({ service, who, id }) => service.engine.revokeApproval(id, who.name),
  },
  {
    method: "GET",
    path: /^\/v1\/decisions$/,
    run: async ({ service, who }) => ({
      decisions: await service.engine.decisions(scoped(service, who)),
    }),
  },
  {
    method: "GET",
    path: /^\/v1\/limits$/,
    run: async ({ service, who }) => ({ limits: await service.engine.limits(service.scope(who)) }),
  },
  {
    method: "GET",
    path: /^\/v1\/policies\/([^/]+)$/,
    owner: true,
    async run({ service, id }) {
      const policy = await service.engine.policy(id);
      return { ...policy, preview: policy.rules.map(describeRule) };
    },
  },
  {
    method: "PUT",
    path: /^\/v1\/policies\/([^/]+)$/,
    owner: true,
    run: ({ service, who, id, body }) =>
      service.engine.savePolicy(
        id,
        body.rules,
        who.name,
        Number(body.expectedVersion),
        optional(body, "note"),
      ),
  },
  {
    method: "POST",
    path: /^\/v1\/policies\/draft$/,
    owner: true,
    run: async ({ body }) => draftRules(text(body, "text")),
  },
  {
    method: "POST",
    path: /^\/v1\/policies\/([^/]+)\/forecast$/,
    owner: true,
    run: async ({ service, who, id, body }) => {
      const rules = validateRules(body.rules);
      return {
        preview: rules.map(describeRule),
        operations: await service.forecast(who, id, rules),
      };
    },
  },
  {
    method: "POST",
    path: /^\/v1\/policies\/simulate$/,
    owner: true,
    run: async ({ body }) =>
      simulate(
        [{ project: "*", version: 0, rules: validateRules(body.rules) }],
        history(body.history),
      ),
  },
  {
    method: "GET",
    path: /^\/v1\/pauses$/,
    owner: true,
    run: async ({ service }) => ({ pauses: await service.engine.pauses() }),
  },
  {
    method: "POST",
    path: /^\/v1\/pauses$/,
    owner: true,
    async run({ service, who, body }) {
      await service.engine.pause(
        text(body, "project"),
        text(body, "action"),
        text(body, "reason"),
        who.name,
      );
      return { pauses: await service.engine.pauses() };
    },
  },
  {
    method: "POST",
    path: /^\/v1\/pauses\/resume$/,
    owner: true,
    run: async ({ service, who, body }) => ({
      resumed: await service.engine.resume(text(body, "project"), text(body, "action"), who.name),
    }),
  },
];

function scoped(service: Service, who: Principal) {
  const projects = service.scope(who);
  return projects ? { projects } : {};
}

export type HandlerOptions = {
  /** Serves files that need no token, for example the console. Returns null for other paths. */
  assets?: (path: string) => Promise<Response | null>;
  /** Public address, when a proxy stands in front of the server. */
  publicUrl?: string;
};

/** A plain fetch handler. Serve it with Bun, or mount it in an existing server. */
export function createHandler(service: Service, options: HandlerOptions = {}) {
  return async (request: Request): Promise<Response> => {
    try {
      const url = new URL(request.url);
      if (url.pathname === "/health") return Response.json({ status: "ok" });
      const origin = options.publicUrl?.replace(/\/$/, "") ?? url.origin;
      if (request.method === "GET" && url.pathname === "/oauth/callback") {
        return await signedIn(service, url);
      }
      if (request.method === "GET" && !url.pathname.startsWith("/v1/")) {
        const asset = await options.assets?.(url.pathname);
        if (asset) return asset;
      }
      const token = /^Bearer (hct_[A-Za-z0-9_-]{43})$/.exec(
        request.headers.get("authorization") ?? "",
      );
      if (!token?.[1]) throw new ConnectError("unauthorized", "Send a bearer token", 401);
      const who = await service.authenticate(token[1]);
      for (const route of ROUTES) {
        const match = route.method === request.method ? route.path.exec(url.pathname) : null;
        if (!match) continue;
        if (route.owner) service.requireOwner(who);
        const body = request.method === "GET" ? {} : await readBody(request);
        const id = match[1] ? decodeURIComponent(match[1]) : "";
        return Response.json(await route.run({ service, who, body, url, id, origin }));
      }
      throw new ConnectError("not_found", undefined, 404);
    } catch (error) {
      if (error instanceof ConnectError) {
        return Response.json(
          { error: { code: error.code, message: error.message } },
          { status: error.status },
        );
      }
      // Unknown errors can carry input or provider data, so only the type is reported.
      console.error(`hiai-connect: ${error instanceof Error ? error.name : "error"}`);
      return Response.json({ error: { code: "internal_error" } }, { status: 500 });
    }
  };
}

/** The page that the provider sends the owner back to. It holds no data from the address. */
async function signedIn(service: Service, url: URL): Promise<Response> {
  let title = "Connected";
  let detail = "You can close this page and return to the console.";
  let status = 200;
  try {
    const connection = await service.finishSignIn(
      url.searchParams.get("state") ?? "",
      url.searchParams.get("error") ? "" : (url.searchParams.get("code") ?? ""),
    );
    if (connection.status !== "active") {
      title = "Signed in, but the account needs attention";
      detail = connection.fix ?? detail;
    }
  } catch (error) {
    if (!(error instanceof ConnectError)) throw error;
    title = "Not connected";
    detail = error.message;
    status = error.status;
  }
  const safe = (value: string) =>
    value.replace(/[&<>"]/g, (character) => `&#${character.charCodeAt(0)};`);
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${safe(title)}</title><body style="font:1rem/1.5 system-ui;max-width:32rem;margin:20vh auto;padding:0 1rem"><h1>${safe(title)}</h1><p>${safe(detail)}</p></body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    },
  );
}

async function readBody(request: Request): Promise<Body> {
  const raw = await request.text();
  if (Buffer.byteLength(raw) > MAX_BODY) throw new ConnectError("body_too_large", undefined, 413);
  if (!raw) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ConnectError("invalid_json");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new ConnectError("invalid_json");
  return value as Body;
}
