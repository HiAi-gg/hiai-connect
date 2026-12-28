import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { GATE_SCHEMA } from "../../src/index.js";
import type { Database } from "../../src/server/db/client.js";
import { insertGrant, insertProject } from "../../src/server/db/repo.js";
import type { AppDeps } from "../../src/server/deps.js";
import type { ActionGroups } from "../../src/server/gate/service-actions.js";
import gateSql from "../../src/server/migrations/0003_gate.sql" with { type: "text" };
import { serviceToken, testConfig } from "./fixtures.js";
import { dataOf, emptySchema, makeDeps, openSchema, send, testApp } from "./helpers.js";

const SCHEMA = "test_gate";
const CONTROL = ["control.read", "control.write", "approvals.decide"];
let database: Database;
let config: AppDeps["config"];
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
let calls: number;
let provider: () => Promise<Response>;
let alpha: string;
let beta: string;

beforeAll(async () => {
  database = await openSchema(SCHEMA);
});
afterAll(() => database.sql.end({ timeout: 1 }));

beforeEach(async () => {
  await emptySchema(database, SCHEMA);
  config = testConfig({ allowLiveWrites: true });
  for (const entry of config.trust) {
    if (entry.serviceId === "admin") entry.scopes = [...entry.scopes, ...CONTROL, "actions.submit"];
    else entry.scopes = [...entry.scopes, "actions.submit", "connections.write"];
  }
  calls = 0;
  provider = async () => Response.json({ ok: true, result: { message_id: 7 }, data: [] });
  deps = makeDeps(database, {
    config,
    fetchImpl: async () => {
      calls += 1;
      return provider();
    },
  });
  app = testApp(deps);
  const project = async (name: string) => {
    const row = await insertProject(database, {
      sourceService: "post",
      sourceTenant: name,
      displayName: name,
    });
    for (const serviceId of ["post", "admin", "marketing"]) {
      await insertGrant(database, {
        serviceId,
        projectId: row.id,
        scopes: [
          "actions.submit",
          "operations.execute",
          "operations.execute:publish",
          "connections.read",
          "connections.write",
        ],
      });
    }
    return row.id;
  };
  alpha = await project("alpha");
  beta = await project("beta");
});

type Service = "admin" | "post" | "marketing" | "kit";
const as = (service: Service, scopes: string[], actor?: string) =>
  serviceToken(service, { scopes, ...(actor ? { actor } : {}) });
const owner = () => as("admin", CONTROL, "owner-1");
const call = (path: string, body?: unknown, token = owner(), method?: string) =>
  send(app, `/api/v1/${path}`, {
    token,
    ...(body === undefined ? {} : { body }),
    ...(method ? { method } : {}),
  });
const errorOf = (response: { json: unknown }) =>
  (response.json as { error: { code: string; classification?: string } }).error;
const rules = async (list: unknown[], projectId = alpha) => {
  const { version } = dataOf((await call(`control/policies?projectId=${projectId}`)).json);
  const saved = await call(
    "control/policies",
    { projectId, rules: list, expectedVersion: version },
    owner(),
    "PUT",
  );
  expect(saved.status).toBe(200);
};
const post = (n: number, extra: Record<string, unknown> = {}) => ({
  projectId: alpha,
  action: "publish.post",
  accountId: "account-1",
  subject: `post-${n}`,
  content: `v1-${n}`,
  attachments: [{ name: "photo.png", digest: `file-${n}` }],
  batch: "series",
  idempotencyKey: `post-${n}`,
  ...extra,
});
const submit = (body: unknown, service: Service = "post") =>
  call("actions/begin", body, as(service, ["actions.submit"]));
const pendingIds = async () =>
  (
    dataOf((await call("control/approvals?status=pending")).json).approvals as Array<{ id: string }>
  ).map((item) => item.id);
const decide = (ids: string[], verdict = "approve") =>
  call("control/approvals/decide", { ids, verdict });

/** A Telegram connection: the only provider whose live write needs no OAuth exchange. */
async function telegram() {
  const created = await call(
    "connections",
    {
      projectId: alpha,
      provider: "telegram",
      displayName: "Fixture channel",
      authKind: "api_key",
      credentials: { apiKey: "synthetic-telegram-key" },
      boundResources: { accountId: "-1001" },
    },
    as("post", ["connections.write"]),
  );
  if (created.status !== 200) throw new Error(created.text);
  return dataOf(created.json).id as string;
}
const message = (connectionId: string, extra: Record<string, unknown> = {}) => ({
  projectId: alpha,
  connectionId,
  operation: "telegram.send_message",
  payload: { text: "Fixture" },
  ...extra,
});
const run = (body: unknown) =>
  call("operations", body, as("post", ["operations.execute", "operations.execute:publish"]));

test("the migration carries exactly the schema of the shared core", () => {
  expect(gateSql).toContain(GATE_SCHEMA.trim());
});

test("the panel needs Admin, the scope and a signed-in person", async () => {
  const codes = await Promise.all([
    call("control/overview", undefined, as("post", ["connections.read"])),
    call("control/overview", undefined, as("admin", ["connections.read"], "owner-1")),
    call("control/overview", undefined, as("admin", ["control.read"])),
    call("control/pauses", {}, as("admin", ["control.read"], "owner-1")),
  ]);
  expect(codes.map((item) => [item.status, errorOf(item).code])).toEqual([
    [403, "insufficient_scope"],
    [403, "insufficient_scope"],
    [403, "actor_required"],
    [403, "insufficient_scope"],
  ]);
});

test("five publications: one changed attachment returns only that one to review", async () => {
  await rules([{ id: "review", effect: "review", actions: ["publish.*"], batch: { maxItems: 5 } }]);
  for (let n = 1; n <= 5; n++) {
    expect(dataOf((await submit(post(n))).json).status).toBe("waiting");
  }
  const ids = await pendingIds();
  expect(ids).toHaveLength(5);
  expect((await decide(ids)).status).toBe(200);
  const statuses: unknown[] = [];
  for (let n = 1; n <= 5; n++) {
    const changed = n === 3 ? { attachments: [{ name: "photo.png", digest: "new" }] } : {};
    const result = dataOf((await submit(post(n, changed))).json);
    statuses.push(result.status);
    if (result.status === "permitted") {
      const { id } = result.execution as { id: string };
      const done = await call(
        "actions/complete",
        { id, state: "succeeded", receipt: { simulated: n } },
        as("post", ["actions.submit"]),
      );
      expect(done.status).toBe(200);
    }
  }
  expect(statuses).toEqual(["permitted", "permitted", "waiting", "permitted", "permitted"]);
  expect(dataOf((await submit(post(1))).json)).toMatchObject({
    status: "done",
    execution: { receipt: { simulated: 1 } },
  });
});

test("CRM mailing: consent withdrawn after approval removes that recipient", async () => {
  await rules([{ id: "mail", effect: "review", actions: ["email.*"] }]);
  const campaign = {
    projectId: alpha,
    action: "email.campaign",
    subject: "campaign-1",
    content: "v1",
    recipients: ["r1", "r2", "r3"],
    idempotencyKey: "campaign-1",
  };
  expect(dataOf((await submit(campaign, "admin")).json).status).toBe("waiting");
  await decide(await pendingIds());
  const crm = as("admin", ["actions.submit"]);
  await call(
    "actions/suppress",
    { projectId: alpha, recipient: "r2", reason: "unsubscribed" },
    crm,
  );
  expect(dataOf((await submit(campaign, "admin")).json)).toMatchObject({
    status: "permitted",
    recipients: ["r1", "r3"],
    excluded: ["r2"],
  });
  const address = await submit({ ...campaign, recipients: ["a@example.test"] }, "admin");
  expect(address.status).toBe(400);
});

test("ads cannot be launched, even when a rule allows everything", async () => {
  await rules([{ id: "all", effect: "allow", actions: ["*"] }]);
  for (const action of ["ads.launch", "ads.budget.change"]) {
    const body = { projectId: alpha, action, subject: "ad-1", idempotencyKey: action };
    expect(dataOf((await submit(body, "marketing")).json)).toMatchObject({
      status: "denied",
      code: "action_not_available",
    });
  }
});

test("a service cannot use a project without a grant or finish another service's action", async () => {
  await rules([{ id: "all", effect: "allow", actions: ["*"] }]);
  await database.sql`
    DELETE FROM service_grants WHERE service_id = 'post' AND project_id = ${beta}`;
  expect(errorOf(await submit(post(1, { projectId: beta }))).code).toBe("project_not_granted");
  const { execution } = dataOf((await submit(post(1))).json) as { execution: { id: string } };
  const foreign = await call(
    "actions/complete",
    { id: execution.id, state: "succeeded" },
    as("marketing", ["actions.submit"]),
  );
  expect(errorOf(foreign).code).toBe("execution_not_found");
  const smuggled = await submit(post(2, { approved: true }));
  expect(smuggled.status).toBe(400);
});

test("shadow mode records the policy result and changes nothing", async () => {
  await rules([{ id: "no", effect: "deny", actions: ["telegram.*"] }]);
  const id = await telegram();
  expect((await run(message(id))).status).toBe(200);
  expect(calls).toBe(1);
  const { rows } = dataOf((await call("control/comparison")).json);
  expect(rows).toMatchObject([
    { action: "telegram.send_message", observed: "executed", effect: "deny", count: 1 },
  ]);
});

test("a broken shadow check does not break the operation", async () => {
  const id = await telegram();
  await database.sql`ALTER TABLE gate_decisions RENAME TO gate_decisions_away`;
  try {
    expect((await run(message(id))).status).toBe(200);
  } finally {
    await database.sql`ALTER TABLE gate_decisions_away RENAME TO gate_decisions`;
  }
});

test("refusals are in the activity log", async () => {
  const id = await telegram();
  const refused = await call("operations", message(id), as("post", ["operations.execute"], "u-9"));
  expect(refused.status).toBe(403);
  const { events } = dataOf((await call(`control/activity?projectId=${alpha}`)).json);
  expect(events).toContainEqual(
    expect.objectContaining({ action: "operation.denied", service: "post", actorId: "u-9" }),
  );
  const { rows } = dataOf((await call("control/comparison")).json);
  expect(rows).toMatchObject([{ observed: "denied", effect: "deny" }]);
});

test("a switched route asks first, sends once and can be switched back", async () => {
  await rules([{ id: "ask", effect: "review", actions: ["telegram.*"] }]);
  const id = await telegram();
  const route = (enforced: boolean) =>
    call("control/routes", {
      projectId: alpha,
      connectionId: id,
      operation: "telegram.send_message",
      enforced,
    });
  expect((await route(true)).status).toBe(200);
  expect(errorOf(await run(message(id))).code).toBe("idempotency_key_required");
  const body = message(id, { idempotencyKey: "m-1" });
  expect(errorOf(await run(body)).code).toBe("approval_required");
  expect(calls).toBe(0);
  await decide(await pendingIds());
  const results = await Promise.all([run(body), run(body), run(body)]);
  expect(results.some((item) => item.status === 200)).toBe(true);
  expect((await run(body)).status).toBe(200);
  expect(calls).toBe(1);
  await route(false);
  expect((await run(message(id))).status).toBe(200);
  expect(calls).toBe(2);
});

test("a lost provider answer on a switched route is never repeated", async () => {
  await rules([{ id: "ok", effect: "allow", actions: ["telegram.*"] }]);
  const id = await telegram();
  await call("control/routes", {
    projectId: alpha,
    connectionId: id,
    operation: "telegram.send_message",
    enforced: true,
  });
  provider = async () => {
    throw new Error("socket closed");
  };
  const body = message(id, { idempotencyKey: "m-2" });
  expect((await run(body)).status).toBeGreaterThanOrEqual(400);
  const before = calls;
  provider = async () => Response.json({ ok: true, result: { message_id: 8 } });
  expect(errorOf(await run(body)).code).toBe("reconcile_required");
  expect(calls).toBe(before);
});

test("the overview shows state, repair and no secret", async () => {
  deps.config.external.items = [{ service: "site", provider: "stripe" }];
  const id = await telegram();
  await run(message(id));
  const response = await call("control/overview");
  const data = dataOf(response.json) as {
    connections: Array<Record<string, unknown>>;
    external: { items: unknown[] };
  };
  expect(data.connections).toMatchObject([
    { id, provider: "telegram", consumers: ["admin", "marketing", "post"], failures7d: 0 },
  ]);
  expect(data.external.items).toEqual([{ service: "site", provider: "stripe" }]);
  expect(response.text).not.toContain("synthetic-telegram-key");
  expect(response.text).not.toContain("test-secret");
});

test("simulation replays real operations without side effects", async () => {
  const id = await telegram();
  await run(message(id));
  const report = dataOf(
    (
      await call("control/policies/simulate", {
        projectId: alpha,
        rules: [{ id: "no", effect: "deny", actions: ["telegram.*"] }],
      })
    ).json,
  );
  expect(report).toMatchObject({ events: 1, byEffect: { deny: 1 } });
  expect(report.newlyDenied).toHaveLength(1);
  expect(calls).toBe(1);
  expect(dataOf((await call(`control/policies?projectId=${alpha}`)).json).version).toBe(0);
});

test("pause stops submitted work until it is resumed", async () => {
  await rules([{ id: "all", effect: "allow", actions: ["*"] }]);
  await call("control/pauses", { projectId: alpha, action: "publish.*", reason: "incident" });
  expect(dataOf((await submit(post(1))).json)).toMatchObject({ status: "denied", code: "paused" });
  await call("control/pauses", { projectId: alpha, action: "publish.*", paused: false });
  expect(dataOf((await submit(post(1))).json).status).toBe("permitted");
});

test("a plain sentence about analytics covers the real Google operations", async () => {
  const reply = await call("control/policies/draft", { text: "Разреши аналитику" });
  const draft = (reply.json as { data: { rules: unknown[]; unclear: string[] } }).data;
  expect(draft.unclear).toEqual([]);
  expect(draft.rules).toMatchObject([
    { actions: ["analytics.*", "ga4.*", "search_console.*"], access: ["read"] },
  ]);
});

const shopActions = (): ActionGroups => ({
  shop: {
    actions: { item_get: "read", item_update: "write" },
    exact: true,
    writers: [{ project: alpha, account: "shop", resource: "demo", actors: ["owner", "editor"] }],
  },
});

test("a role follows the name in the settings", async () => {
  config.roles = { ...config.roles, manage: "marketing" };
  expect((await call("control/overview")).status).toBe(403);
  const manager = as("marketing", CONTROL, "owner-1");
  config.trust = config.trust.map((entry) =>
    entry.serviceId === "marketing" ? { ...entry, scopes: [...entry.scopes, ...CONTROL] } : entry,
  );
  expect((await call("control/overview", undefined, manager)).status).toBe(200);
});

test("an own action without the exact rules works like a built-in one", async () => {
  const input = { projectId: alpha, action: "lab.sample_order", observed: "executed" };
  const token = as("post", ["actions.submit"]);
  expect((await call("actions/check", input, token)).status).toBe(404);
  config.serviceActions = {
    lab: { actions: { sample_order: "write" }, exact: false, writers: [] },
  };
  expect(dataOf((await call("actions/check", input, token)).json).effect).toBe("review");
  await rules([{ id: "lab", effect: "allow", actions: ["lab.*"] }]);
  expect(dataOf((await call("actions/check", input, token)).json).effect).toBe("allow");
});

test("an exact command requires the exact approval and actor, then reconciles a lost response", async () => {
  const token = as("admin", ["actions.submit"], "editor");
  const key = "shop:" + "b".repeat(64),
    content = "a".repeat(64);
  const input = {
    projectId: alpha,
    action: "shop.item_update",
    accountId: "shop",
    resource: "demo",
    subject: key,
    idempotencyKey: key,
    content,
  };
  const begin = async () => dataOf((await call("actions/begin", input, token)).json);
  // Without the setting the server does not know the action at all.
  expect((await call("actions/begin", input, token)).status).toBe(404);
  config.allowLiveWrites = false;
  config.serviceActions = shopActions();
  for (const delta of [{ projectId: beta }, { accountId: "other" }, { resource: "other" }])
    expect((await call("actions/begin", { ...input, ...delta }, token)).status).toBe(403);
  expect(
    (await call("actions/begin", input, as("admin", ["actions.submit"], "other"))).status,
  ).toBe(403);
  const first = await begin();
  expect(first.status).toBe("waiting");
  expect((await begin()).approvalId).toBe(first.approvalId);
  expect(await pendingIds()).toHaveLength(1);
  expect(
    (
      await call(
        "control/approvals/decide",
        { ids: await pendingIds(), verdict: "approve" },
        as("admin", CONTROL, "editor"),
      )
    ).status,
  ).toBe(403);
  expect((await decide(await pendingIds())).status).toBe(200);
  const result = await begin();
  expect(result.status).toBe("permitted");
  const id = (result.execution as { id: string }).id;
  expect((await call("actions/begin", { ...input, content: "c".repeat(64) }, token)).status).toBe(
    409,
  );
  expect(dataOf((await call("actions/check", input, token)).json).authorizedExecution).toBe(id);
  expect(
    dataOf((await call("actions/check", { ...input, content: "d".repeat(64) }, token)).json)
      .authorizedExecution,
  ).toBeNull();
  const done = { id, state: "succeeded", receipt: { digest: content, status: "succeeded" } };
  expect(
    (await call("actions/complete", done, as("admin", ["actions.submit"], "other"))).status,
  ).toBe(404);
  expect(
    (
      await call(
        "actions/complete",
        { ...done, receipt: { ...done.receipt, digest: "bad" } },
        token,
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await call(
        "actions/complete",
        { id, state: "unknown", receipt: { digest: content, status: "unknown" } },
        token,
      )
    ).status,
  ).toBe(200);
  expect((await call("control/executions/reconcile", { id, state: "succeeded" })).status).toBe(403);
  expect((await begin()).status).toBe("reconcile");
  expect((await call("actions/complete", done, token)).status).toBe(200);
  expect((await begin()).status).toBe("done");
});

test("rejections, rules and the list of writers stop the command", async () => {
  config.serviceActions = shopActions();
  const token = as("admin", ["actions.submit"], "editor");
  const key = `shop:${"f".repeat(64)}`;
  const input = {
    projectId: alpha,
    action: "shop.item_update",
    accountId: "shop",
    resource: "demo",
    subject: key,
    idempotencyKey: key,
    content: "a".repeat(64),
  };
  const begin = async () => call("actions/begin", input, token);
  expect(dataOf((await begin()).json).status).toBe("waiting");
  await decide(await pendingIds(), "reject");
  expect(dataOf((await begin()).json).status).toBe("denied");
  await rules([{ id: "pause", effect: "deny", actions: ["shop.*"] }]);
  expect(dataOf((await begin()).json).status).toBe("denied");
  config.serviceActions = { shop: { ...shopActions().shop, writers: [] } } as ActionGroups;
  expect((await begin()).status).toBe(403);
  expect(
    (await call("actions/begin", input, as("post", ["actions.submit"], "editor"))).status,
  ).toBe(403);
  expect((await database.sql`select id from gate_executions`).length).toBe(0);
});
