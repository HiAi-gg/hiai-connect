import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import type { Database } from "../../../src/server/db/client.js";
import type { AppDeps } from "../../../src/server/deps.js";
import { IMPLEMENTED_OPERATIONS } from "../../../src/server/providers/catalog.js";
import { executableOperations, pendingOperations } from "../../../src/server/providers/registry.js";
import { serviceToken } from "../fixtures.js";
import {
  asRecord,
  assertSecretFree,
  dataOf,
  emptySchema,
  makeDeps,
  openSchema,
  send,
  testApp,
} from "../helpers.js";

const schema = "test_chatgpt";
const apiKey = "sk-chatgpt-fixture-key";
const upstreamMarker = "upstream-secret-body";

let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
const logs: Record<string, unknown>[] = [];
let calls: Array<{ url: string; authorization: string }> = [];
let responder: (url: string, init?: RequestInit) => Promise<Response> = async () =>
  Response.json({ id: "acct_1", name: "Account" });

beforeAll(async () => {
  database = await openSchema(schema);
});

beforeEach(async () => {
  logs.length = 0;
  calls = [];
  responder = async () => Response.json({ id: "acct_1", name: "Account" });
  await emptySchema(database, schema);
  deps = makeDeps(database, {
    log: (entry) => logs.push(entry),
    fetchImpl: async (input, init) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), authorization: headers.get("authorization") ?? "" });
      return responder(String(input), init);
    },
  });
  app = testApp(deps);
});

afterAll(async () => {
  await database.sql.end({ timeout: 1 });
});

async function project(grantScopes?: string[]): Promise<{ token: string; projectId: string }> {
  const token = serviceToken("marketing");
  const created = await send(app, "/api/v1/projects", {
    token,
    body: {
      sourceTenant: `tenant-${crypto.randomUUID()}`,
      displayName: "Ads",
      ...(grantScopes ? { grantScopes } : {}),
    },
  });
  expect(created.status).toBe(200);
  return { token, projectId: String(dataOf(created.json).id) };
}

async function connection(token: string, projectId: string): Promise<string> {
  const created = await send(app, "/api/v1/connections", {
    token,
    body: {
      projectId,
      provider: "chatgpt_ads",
      authKind: "api_key",
      boundResources: { adAccountId: "act_fixed" },
      credentials: { apiKey },
    },
  });
  expect(created.status).toBe(200);
  assertSecretFree(created.text, [apiKey]);
  return String(dataOf(created.json).id);
}

function operate(
  token: string,
  projectId: string,
  connectionId: string,
  operation: string,
  payload: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
) {
  return send(app, "/api/v1/operations", {
    token,
    headers: { "x-project-id": "spoofed-project", "x-actor-id": "admin", "x-service-id": "admin" },
    body: { projectId, connectionId, operation, payload, ...extra },
  });
}

describe("chatgpt ads fixed transports", () => {
  test("calls only the five fixed GET routes and keeps the api key out of the response", async () => {
    const { token, projectId } = await project();
    const connectionId = await connection(token, projectId);
    const registry = await send(app, "/api/v1/operations", { method: "GET", token });
    const body = dataOf(registry.json);
    expect(body.executable).toEqual(executableOperations());
    for (const name of IMPLEMENTED_OPERATIONS) expect(body.executable).toContain(name);
    const pending = body.pending as string[];
    expect(pending).toEqual(pendingOperations());
    expect(pending).toContain("gtm.publish_version");
    expect(pending).not.toContain("instagram.publish");
    expect(IMPLEMENTED_OPERATIONS.some((name) => pending.includes(name))).toBe(false);

    const cases: Array<{
      operation: string;
      path: string;
      payload?: Record<string, unknown>;
      query: string;
    }> = [
      { operation: "chatgpt_ads.ad_account", path: "/ad_account", query: "" },
      { operation: "chatgpt_ads.campaigns", path: "/campaigns", query: "?limit=100" },
      {
        operation: "chatgpt_ads.campaigns",
        path: "/campaigns",
        payload: { limit: 7 },
        query: "?limit=7",
      },
      { operation: "chatgpt_ads.conversions_pixels", path: "/conversions/pixels", query: "" },
      {
        operation: "chatgpt_ads.conversions_event_settings",
        path: "/conversions/event_settings",
        payload: { limit: 3 },
        query: "?limit=3",
      },
      {
        operation: "chatgpt_ads.ad_account_spend_limit_windows",
        path: "/ad_account/spend_limit_windows",
        query: "",
      },
    ];
    for (const entry of cases) {
      calls = [];
      responder = async () =>
        Response.json({
          id: "acct_1",
          name: "Account",
          apiKey,
          note: `${upstreamMarker} ${apiKey}`,
        });
      const response = await operate(
        token,
        projectId,
        connectionId,
        entry.operation,
        entry.payload,
      );
      expect(response.status).toBe(200);
      const data = dataOf(response.json);
      expect(data.endpoint).toBe(entry.path);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe(`https://api.ads.openai.com/v1${entry.path}${entry.query}`);
      expect(calls[0]?.authorization).toBe(`Bearer ${apiKey}`);
      const body = asRecord(data.body);
      expect(body.name).toBe("Account");
      expect("apiKey" in body).toBe(false);
      expect("note" in body).toBe(false);
      assertSecretFree(response.text + JSON.stringify(logs), [apiKey, upstreamMarker]);
    }
  });

  test("rejects bad limits, redirects, and arbitrary proxy fields before a second hop", async () => {
    const { token, projectId } = await project();
    const connectionId = await connection(token, projectId);
    for (const limit of [0, 101, 1.5, true]) {
      calls = [];
      const response = await operate(token, projectId, connectionId, "chatgpt_ads.campaigns", {
        limit,
      });
      expect(response.status).toBe(400);
      expect(asRecord(asRecord(response.json).error).code).toBe("invalid_payload");
      expect(calls).toHaveLength(0);
    }
    const pixels = await operate(token, projectId, connectionId, "chatgpt_ads.conversions_pixels", {
      limit: 10,
    });
    expect(asRecord(asRecord(pixels.json).error).code).toBe("invalid_payload");
    expect(calls).toHaveLength(0);

    responder = async () =>
      new Response(null, { status: 302, headers: { location: "https://evil.example/hop" } });
    const redirected = await operate(token, projectId, connectionId, "chatgpt_ads.ad_account");
    expect(redirected.status).toBe(502);
    expect(asRecord(asRecord(redirected.json).error).code).toBe("upstream_redirect_rejected");
    expect(calls).toHaveLength(1);
    assertSecretFree(redirected.text + JSON.stringify(logs), [apiKey, "https://evil.example/hop"]);

    calls = [];
    const proxied = await operate(
      token,
      projectId,
      connectionId,
      "chatgpt_ads.ad_account",
      {},
      {
        url: "https://example.test/steal",
        method: "POST",
        headers: { authorization: "Bearer injected" },
        credentialId: "cred-1",
      },
    );
    expect(proxied.status).toBe(400);
    expect(asRecord(asRecord(proxied.json).error).code).toBe("invalid_payload");
    expect(calls).toHaveLength(0);
    const nested = await operate(token, projectId, connectionId, "chatgpt_ads.ad_account", {
      endpoint: "https://example.test/steal",
    });
    expect(asRecord(asRecord(nested.json).error).code).toBe("invalid_payload");
    expect(calls).toHaveLength(0);
  });

  test("maps 401, 403, 429, timeout, and invalid JSON without echoing the upstream body", async () => {
    const { token, projectId } = await project();
    const connectionId = await connection(token, projectId);

    responder = async () =>
      new Response(JSON.stringify({ error: upstreamMarker, apiKey }), { status: 401 });
    const unauthorized = await operate(token, projectId, connectionId, "chatgpt_ads.ad_account");
    expect(unauthorized.status).toBe(401);
    expect(asRecord(asRecord(unauthorized.json).error).code).toBe("upstream_unauthorized");
    expect(calls).toHaveLength(1);
    assertSecretFree(unauthorized.text + JSON.stringify(logs), [apiKey, upstreamMarker]);

    calls = [];
    responder = async () =>
      new Response(JSON.stringify({ error: upstreamMarker }), { status: 403 });
    const forbidden = await operate(
      token,
      projectId,
      connectionId,
      "chatgpt_ads.ad_account_spend_limit_windows",
    );
    expect(forbidden.status).toBe(403);
    expect(asRecord(asRecord(forbidden.json).error).code).toBe("upstream_forbidden");
    expect(calls).toHaveLength(1);
    assertSecretFree(forbidden.text, [upstreamMarker, apiKey]);

    calls = [];
    responder = async () => new Response(upstreamMarker, { status: 429 });
    const limited = await operate(token, projectId, connectionId, "chatgpt_ads.campaigns");
    expect(limited.status).toBe(429);
    expect(asRecord(asRecord(limited.json).error).code).toBe("upstream_rate_limited");
    expect(calls).toHaveLength(3);
    assertSecretFree(limited.text, [upstreamMarker, apiKey]);

    calls = [];
    responder = (_url, init) =>
      new Promise((_, reject) => {
        const fail = () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        };
        if (init?.signal?.aborted) fail();
        else init?.signal?.addEventListener("abort", fail, { once: true });
      });
    const timedOut = await operate(token, projectId, connectionId, "chatgpt_ads.ad_account");
    expect(timedOut.status).toBe(504);
    expect(asRecord(asRecord(timedOut.json).error).code).toBe("upstream_timeout");
    expect(calls).toHaveLength(3);

    calls = [];
    responder = async () => new Response(`not-json ${upstreamMarker} ${apiKey}`, { status: 200 });
    const invalid = await operate(token, projectId, connectionId, "chatgpt_ads.ad_account");
    expect(invalid.status).toBe(502);
    expect(asRecord(asRecord(invalid.json).error).code).toBe("upstream_invalid_json");
    assertSecretFree(invalid.text + JSON.stringify(logs), [apiKey, upstreamMarker]);

    responder = async () => Response.json([upstreamMarker]);
    const arrayBody = await operate(token, projectId, connectionId, "chatgpt_ads.ad_account");
    expect(asRecord(asRecord(arrayBody.json).error).code).toBe("upstream_invalid_response");
    assertSecretFree(arrayBody.text, [upstreamMarker]);
  });

  test("enforces project scope and the bound ad account, and does not run pending operations", async () => {
    const limited = await project(["connections.read", "connections.write"]);
    const limitedConnection = await connection(limited.token, limited.projectId);
    calls = [];
    const denied = await operate(
      limited.token,
      limited.projectId,
      limitedConnection,
      "chatgpt_ads.ad_account",
    );
    expect(denied.status).toBe(403);
    expect(asRecord(asRecord(denied.json).error).code).toBe("insufficient_scope");
    expect(calls).toHaveLength(0);

    const { token, projectId } = await project();
    const connectionId = await connection(token, projectId);
    const other = await send(app, "/api/v1/projects", {
      token,
      body: { sourceTenant: `other-${crypto.randomUUID()}`, displayName: "Other" },
    });
    const otherId = String(dataOf(other.json).id);
    const mismatch = await operate(token, otherId, connectionId, "chatgpt_ads.ad_account");
    expect(mismatch.status).toBe(403);
    expect(asRecord(asRecord(mismatch.json).error).code).toBe("project_mismatch");
    expect(calls).toHaveLength(0);

    const kit = await send(app, "/api/v1/operations", {
      token: serviceToken("kit"),
      headers: { "x-project-id": projectId },
      body: { projectId, connectionId, operation: "chatgpt_ads.ad_account", payload: {} },
    });
    expect(asRecord(asRecord(kit.json).error).code).toBe("project_not_granted");

    const wrongAccount = await operate(token, projectId, connectionId, "chatgpt_ads.campaigns", {
      adAccountId: "act_other",
    });
    expect(wrongAccount.status).toBe(403);
    expect(asRecord(asRecord(wrongAccount.json).error).code).toBe("resource_not_granted");
    expect(calls).toHaveLength(0);

    const unknown = await operate(
      token,
      projectId,
      connectionId,
      "google_ads.update_campaign_status",
    );
    expect(unknown.status).toBe(404);
    expect(asRecord(asRecord(unknown.json).error).code).toBe("unknown_operation");
    expect(calls).toHaveLength(0);

    const matched = await operate(token, projectId, connectionId, "chatgpt_ads.ad_account", {
      adAccountId: "act_fixed",
    });
    expect(matched.status).toBe(200);
    expect(calls).toHaveLength(1);
  });
});
