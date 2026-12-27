import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { providerAdapter } from "../src/adapters/providers.js";
import { sandboxAdapter } from "../src/adapters/sandbox.js";
import { consoleAssets } from "../src/app/console.js";
import { runDemo } from "../src/app/demo.js";
import { createHandler } from "../src/app/http.js";
import { open, seal } from "../src/app/secrets.js";
import { type Principal, type RunInput, Service } from "../src/app/service.js";
import type { Db } from "../src/db/sql.js";
import { openSqlite } from "../src/db/sqlite.js";
import { connectClient } from "../src/sdk/client.js";
import { clock } from "./helpers.js";

const SECRET = "synthetic-credential-value";
const time = clock();
let db: Db;
let service: Service;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
let github: Fetch;
let calls = 0;
const owner: Principal = { name: "owner", role: "owner", projects: [] };

beforeEach(async () => {
  db = openSqlite(":memory:");
  calls = 0;
  github = async () => Response.json({ full_name: "octo/demo", stargazers_count: 3 });
  service = await Service.open(db, {
    key: randomBytes(32),
    now: time.now,
    adapters: [
      sandboxAdapter(db),
      providerAdapter("github", {
        fetchImpl: (url, init) => {
          calls += 1;
          return github(String(url), init);
        },
      }),
    ],
  });
  for (const project of ["alpha", "beta"]) await service.createProject(project);
});
afterEach(() => service.close());

const agentFor = async (project: string) =>
  service.authenticate(await service.createToken(`agent-${project}`, "agent", [project]));
const sandbox = (project = "alpha") =>
  service.addConnection({ project, adapter: "sandbox", label: "s", resources: ["site:a"] });
const allowAll = (project = "alpha") =>
  service.engine.savePolicy(project, [{ id: "all", effect: "allow", actions: ["*"] }], "owner", 0);
const publish = (connectionId: string, extra: Record<string, unknown> = {}): RunInput => ({
  connectionId,
  operation: "publish.post",
  input: { channel: "site:a", slug: "one", text: "Hello", ...extra },
});

describe("connections", () => {
  const add = (extra = {}) =>
    service.addConnection({
      project: "alpha",
      adapter: "github",
      label: "g",
      resources: ["octo/demo"],
      credential: SECRET,
      ...extra,
    });

  test("stores the credential encrypted and never returns it", async () => {
    const connection = await add();
    expect(connection.status).toBe("active");
    const rows = await db.tx((tx) => tx.query("SELECT * FROM app_connections"));
    expect(JSON.stringify([rows, connection, await service.exportData()])).not.toContain(SECRET);
  });

  test("a sealed credential cannot be moved to another connection", () => {
    const key = randomBytes(32);
    const sealed = seal(key, "one", SECRET);
    expect(open(key, "one", sealed)).toBe(SECRET);
    expect(() => open(key, "two", sealed)).toThrow();
  });

  test("a rejected credential explains the repair, and a bad rotation keeps the old one", async () => {
    const connection = await add();
    github = async () => new Response("{}", { status: 401 });
    await expect(service.rotateConnection(connection.id, "bad")).rejects.toThrow(
      "Create a new one",
    );
    expect((await service.connections(owner))[0]?.status).toBe("active");
    const checked = await service.checkConnection(connection.id);
    expect(checked).toMatchObject({ status: "needs_attention", checkCode: "credential_rejected" });
    expect(checked.fix).toContain("rotate");
  });

  test("expired and revoked connections cannot run", async () => {
    await allowAll();
    const agent = await agentFor("alpha");
    const read = (id: string) =>
      service.run(agent, {
        connectionId: id,
        operation: "github.repository.read",
        input: { repository: "octo/demo" },
      });
    const connection = await add({
      expiresAt: new Date(time.now().getTime() + 1000).toISOString(),
    });
    expect((await read(connection.id)).status).toBe("succeeded");
    time.forward(5000);
    calls = 0;
    expect(await read(connection.id)).toMatchObject({ code: "credential_expired" });
    await service.revokeConnection(connection.id);
    expect(await read(connection.id)).toMatchObject({ code: "connection_revoked" });
    expect(calls).toBe(0);
  });

  test("a connection reaches only its own resources and project", async () => {
    await allowAll();
    const agent = await agentFor("alpha");
    const mine = await add();
    const result = await service.run(agent, {
      connectionId: mine.id,
      operation: "github.repository.read",
      input: { repository: "octo/other" },
    });
    expect(result).toMatchObject({ status: "denied", code: "resource_not_granted" });
    const foreign = await sandbox("beta");
    await expect(service.run(agent, publish(foreign.id))).rejects.toThrow("No such connection");
    expect(await service.connections(agent)).toHaveLength(1);
  });

  test("the GitHub adapter is confined to the API host and rejects path tricks", async () => {
    let seen = "";
    github = async (url) => {
      seen = url;
      return Response.json({});
    };
    await add();
    expect(new URL(seen).origin).toBe("https://api.github.com");
    const { operations } = providerAdapter("github");
    for (const repository of ["octo/..", "a/b/c", "https://x.test/a", "a/b?x=1"]) {
      expect(() => operations["github.repository.read"]?.describe({ repository })).toThrow();
    }
  });
});

describe("actions", () => {
  test("swapping file bytes under the same name asks again", async () => {
    await service.engine.savePolicy(
      "alpha",
      [{ id: "r", effect: "review", actions: ["publish.*"] }],
      "owner",
      0,
    );
    const agent = await agentFor("alpha");
    const { id } = await sandbox();
    const file = (data: string) => publish(id, { files: [{ name: "a.png", data }] });
    const first = await service.run(agent, file("1"));
    if (first.status !== "waiting") throw new Error(first.status);
    await service.engine.decide([first.approvalId], "approve", "owner");
    expect((await service.run(agent, file("2"))).status).toBe("waiting");
  });

  test("a lost answer is not sent twice; a refusal may be retried", async () => {
    await allowAll();
    const agent = await agentFor("alpha");
    const { id } = await sandbox();
    const lost = publish(id, { simulate: "timeout" });
    expect((await service.run(agent, lost)).status).toBe("unknown");
    expect(await service.run(agent, lost)).toMatchObject({ code: "reconcile_required" });
    const posts = await db.tx((tx) => tx.query("SELECT id FROM sandbox_items"));
    expect(posts).toHaveLength(1);
    const refused = publish(id, { simulate: "refused" });
    expect((await service.run(agent, refused)).status).toBe("failed");
    expect((await service.run(agent, refused)).status).toBe("failed");
  });
});

describe("http and sdk", () => {
  const over = (token: string) => {
    const handle = createHandler(service);
    return connectClient({
      url: "http://localhost",
      token,
      fetch: ((url: URL, init: RequestInit) => handle(new Request(url, init))) as typeof fetch,
    });
  };

  test("an agent cannot decide, change rules or see other projects", async () => {
    const agent = over(await service.createToken("a", "agent", ["alpha"]));
    await sandbox("beta");
    expect((await agent.connections()).connections).toEqual([]);
    await expect(agent.decide(["apr_x"], "approve")).rejects.toThrow("Only the owner");
    await expect(agent.savePolicy("alpha", [], 0)).rejects.toThrow("Only the owner");
  });

  test("the full path works through the client", async () => {
    const agent = over(await service.createToken("a", "agent", ["alpha"]));
    const boss = over(await service.createToken("b", "owner", []));
    const { id } = await sandbox();
    expect(await agent.explain(publish(id))).toMatchObject({ effect: "review" });
    const asked = await agent.run(publish(id));
    if (asked.status !== "waiting") throw new Error(asked.status);
    await boss.decide([asked.approvalId], "approve");
    expect(await agent.run(publish(id))).toMatchObject({ status: "succeeded", repeated: false });
    expect(await agent.run(publish(id))).toMatchObject({ status: "succeeded", repeated: true });
  });

  test("a wrong or revoked token gets 401", async () => {
    const token = await service.createToken("a", "agent", ["alpha"]);
    await service.revokeToken("a");
    await expect(over(token).connections()).rejects.toMatchObject({ status: 401 });
    await expect(over("x").connections()).rejects.toMatchObject({ status: 401 });
  });
});

test("the demo runs offline and shows the promised story", async () => {
  const lines: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (() => {
    throw new Error("network used");
  }) as unknown as typeof fetch;
  try {
    await runDemo((line) => lines.push(line));
  } finally {
    globalThis.fetch = original;
  }
  const text = lines.join("\n");
  expect(text).toContain("Drafts prepared: 5");
  expect(text).toContain("One request with 5 posts");
  expect(text).toContain("tip-3: back to review");
  expect(text.match(/tip-\d: succeeded/g)).toHaveLength(4);
  expect(text).toContain("not published twice");
});

test("cli and mcp work together in a new folder", async () => {
  const home = mkdtempSync(join(tmpdir(), "hiai-connect-"));
  const cli = join(import.meta.dir, "../src/app/cli.ts");
  const env = { PATH: process.env.PATH ?? "", HIAI_CONNECT_HOME: join(home, "data") };
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, cli, ...args], { env, stderr: "pipe" });
    const [out, code] = [await new Response(child.stdout).text(), await child.exited];
    if (code !== 0) throw new Error(await new Response(child.stderr).text());
    return out;
  };
  const client = new Client({ name: "test", version: "1.0.0" });
  try {
    await expect(run("connection", "list")).rejects.toThrow("init first");
    await run("init");
    await run("project", "add", "alpha");
    const token =
      (await run("token", "add", "agent-one", "--project", "alpha")).split("\n")[0] ?? "";
    const added = await run(
      ...["connection", "add", "--project", "alpha", "--adapter", "sandbox"],
      ...["--label", "demo", "--resource", "site:a"],
    );
    const { id } = JSON.parse(added) as { id: string };
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, "mcp"],
        env: { ...env, HIAI_CONNECT_TOKEN: token },
      }),
    );
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      "list_connections",
      "explain_action",
      "run_action",
      "list_requests",
      "get_receipt",
    ]);
    const act = async () => {
      const result = await client.callTool({ name: "run_action", arguments: publish(id) });
      return JSON.parse((result.content as Array<{ text: string }>)[0]?.text ?? "{}") as Record<
        string,
        string
      >;
    };
    const asked = await act();
    expect(asked.status).toBe("waiting");
    await run("approve", asked.approvalId ?? "");
    expect((await act()).status).toBe("succeeded");
    expect(await run("export")).toContain("hiai-connect-export/1");
  } finally {
    await client.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);

describe("console", () => {
  const get = async (path: string, token?: string, body?: unknown, assets?: string) => {
    const files = assets ? consoleAssets(assets) : undefined;
    const response = await createHandler(
      service,
      files ? { assets: files } : {},
    )(
      new Request(`http://localhost${path}`, {
        method: body ? "POST" : "GET",
        headers: token ? { authorization: `Bearer ${token}` } : {},
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    );
    return { status: response.status, headers: response.headers, text: await response.text() };
  };

  test("an agent sees its own projects and none of the owner screens", async () => {
    const agent = await service.createToken("a", "agent", ["alpha"]);
    expect(JSON.parse((await get("/v1/projects", agent)).text)).toEqual({ projects: ["alpha"] });
    expect(JSON.parse((await get("/v1/me", agent)).text).role).toBe("agent");
    for (const path of ["/v1/adapters", "/v1/pauses"]) {
      expect((await get(path, agent)).status).toBe(403);
    }
    for (const path of ["/v1/projects", "/v1/policies/alpha/forecast"]) {
      expect((await get(path, agent, { id: "new", rules: [] })).status).toBe(403);
    }
  });

  test("a forecast shows every operation and saves nothing", async () => {
    const boss = await service.createToken("b", "owner", []);
    await sandbox();
    const rules = [
      { id: "read", effect: "allow", actions: ["*"], access: ["read"] },
      { id: "no-posts", effect: "deny", actions: ["publish.post"] },
    ];
    const before = await service.engine.policy("alpha");
    const { status, text } = await get("/v1/policies/alpha/forecast", boss, { rules });
    expect(status).toBe(200);
    const effects = JSON.parse(text).operations.map((item: Record<string, string>) => [
      item.operation,
      item.effect,
    ]);
    expect(effects).toEqual([
      ["analytics.report", "allow"],
      ["publish.draft", "review"],
      ["publish.post", "deny"],
    ]);
    expect(await service.engine.policy("alpha")).toEqual(before);
    expect(await service.engine.decisions()).toEqual([]);
  });

  test("only listed files are served, and the API still needs a token", async () => {
    const folder = mkdtempSync(join(tmpdir(), "console-"));
    writeFileSync(join(folder, "index.html"), "<p>console</p>");
    const page = await get("/", undefined, undefined, folder);
    expect(page.text).toBe("<p>console</p>");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    for (const path of ["/key", "/%2e%2e/key", "/..%2fkey", "/v1/connections"]) {
      expect((await get(path, undefined, undefined, folder)).status).toBe(401);
    }
    expect(consoleAssets(join(folder, "missing"))).toBeUndefined();
    rmSync(folder, { recursive: true });
  });
});
