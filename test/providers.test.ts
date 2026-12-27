import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { PROVIDER_IDS, providerAdapter, providerAdapters } from "../src/adapters/providers.js";
import { createHandler } from "../src/app/http.js";
import { type Principal, Service } from "../src/app/service.js";
import type { Db } from "../src/db/sql.js";
import { openSqlite } from "../src/db/sqlite.js";
import { fixedProvider, isFixedOperation } from "../src/server/operations/fixed.js";

type Call = { url: URL; method: string; headers: Headers; body: string };
const owner: Principal = { name: "owner", role: "owner", projects: [] };
const APP = { clientId: "own-app", clientSecret: "own-app-secret" };
let db: Db;
let service: Service;
let calls: Call[];
let answer: (call: Call) => Response | Promise<Response>;

beforeEach(async () => {
  calls = [];
  answer = () => Response.json({ id: "1" });
  db = openSqlite(":memory:");
  service = await Service.open(db, {
    key: randomBytes(32),
    adapters: providerAdapters({
      sleep: async () => {},
      mediaLookup: async () => [{ address: "93.184.215.14", family: 4 }],
      fetchImpl: async (input, init) => {
        const call = {
          url: new URL(String(input)),
          method: init?.method ?? "GET",
          headers: new Headers(init?.headers),
          body: String(init?.body ?? ""),
        };
        calls.push(call);
        return answer(call);
      },
    }),
  });
  await service.createProject("garden");
  await service.engine.savePolicy(
    "garden",
    [{ id: "all", effect: "allow", actions: ["*"] }],
    "owner",
    0,
  );
});
afterEach(() => service.close());

const add = (adapter: string, resources: string[], credential = "synthetic-key-value") =>
  service.addConnection({ project: "garden", adapter, label: adapter, resources, credential });
const run = (connectionId: string, operation: string, input: Record<string, unknown> = {}) =>
  service.run(owner, { connectionId, operation, input });

async function signIn(adapter: string, resources: string[], extra = {}) {
  const { url } = await service.startSignIn(
    { project: "garden", adapter, label: adapter, resources, ...APP, ...extra },
    "https://connect.example",
  );
  const target = new URL(url);
  return { target, state: target.searchParams.get("state") ?? "" };
}

test("every service describes operations that the shared provider code knows", () => {
  for (const id of PROVIDER_IDS) {
    const adapter = providerAdapter(id);
    expect(Object.keys(adapter.operations).length).toBeGreaterThan(0);
    for (const name of Object.keys(adapter.operations)) {
      const known = isFixedOperation(name) || name.startsWith("chatgpt_ads.");
      expect([name, known]).toEqual([name, true]);
      if (isFixedOperation(name) && id !== "search_console") {
        const provider = fixedProvider(name) ?? "";
        expect([id, "google"]).toContain(provider);
      }
    }
  }
});

test("a key works only for the named resource and never appears in the output", async () => {
  const connection = await add("github", ["octo/garden"]);
  expect(connection.status).toBe("active");
  answer = () => Response.json({ token: "synthetic-key-value", name: "garden" });
  const read = await run(connection.id, "github.repository.read", { repository: "octo/garden" });
  expect(read.status).toBe("succeeded");
  expect(JSON.stringify(read)).not.toContain("synthetic-key-value");
  calls = [];
  const other = await run(connection.id, "github.repository.read", { repository: "octo/other" });
  expect(other).toMatchObject({ status: "denied", code: "resource_not_granted" });
  expect(calls).toHaveLength(0);
});

test("a whole-account key needs no resource, and an unproven one says so", async () => {
  expect(await add("firecrawl", [])).toMatchObject({ status: "active", resources: ["account"] });
  const exa = await add("exa", []);
  expect(exa).toMatchObject({ status: "active", checkCode: "not_proven" });
  expect(exa.fix).toContain("no free check");
  await expect(add("cloudflare", ["not-a-zone"])).rejects.toThrow("zone id");
});

test("a refused write may be repeated, a lost answer may not", async () => {
  const { id } = await add("github", ["octo/garden"]);
  const issue = { repository: "octo/garden", title: "Water the plants" };
  answer = () => new Response("", { status: 403 });
  expect(await run(id, "github.issue.create", issue)).toMatchObject({
    status: "failed",
    code: "provider_forbidden",
  });
  answer = () => Promise.reject(new Error("socket closed"));
  expect(await run(id, "github.issue.create", issue)).toMatchObject({ status: "unknown" });
  calls = [];
  expect(await run(id, "github.issue.create", issue)).toMatchObject({ code: "reconcile_required" });
  expect(calls).toHaveLength(0);
});

test("Telegram proves the chat without sending a message", async () => {
  expect((await add("telegram", ["-1001"], "123456:synthetic_token")).status).toBe("active");
  expect(calls.map((call) => call.url.pathname.split("/").pop())).toEqual(["getChat"]);
});

test("signing in finds the account, and the token is renewed once for parallel calls", async () => {
  let issued = 0;
  answer = ({ url }) => {
    if (url.pathname.endsWith("/oauth2/token")) {
      issued += 1;
      return Response.json({
        access_token: `access-${issued}`,
        refresh_token: `refresh-${issued}`,
        expires_in: issued === 1 ? 60 : 7200,
      });
    }
    return Response.json({ data: { id: "42", public_metrics: { followers_count: 3 } } });
  };
  const { target, state } = await signIn("x", []);
  expect(target.searchParams.get("redirect_uri")).toBe("https://connect.example/oauth/callback");
  expect(target.searchParams.get("code_challenge_method")).toBe("S256");
  expect(target.href).not.toContain(APP.clientSecret);
  const connection = await service.finishSignIn(state, "provider-code");
  expect(connection).toMatchObject({ status: "active", resources: ["42"] });
  await expect(service.finishSignIn(state, "provider-code")).rejects.toThrow("Start the sign-in");
  // The first token ends within a minute, so the check already renewed it.
  expect(issued).toBe(2);

  await db.tx((tx) => tx.query("SELECT 1"));
  const results = await Promise.all(
    [1, 2, 3].map(() => run(connection.id, "x.public_metrics", { account: "42" })),
  );
  expect(results.map((item) => item.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
  expect(issued).toBe(2);
  expect(calls.at(-1)?.headers.get("authorization")).toBe("Bearer access-2");
  expect(JSON.stringify(await service.exportData())).not.toMatch(/access-|refresh-|own-app-secret/);
});

test("parallel calls share one renewal", async () => {
  let issued = 0;
  const stale = JSON.stringify({ ...APP, refreshToken: "refresh-0" });
  answer = async ({ url }) => {
    if (!url.pathname.endsWith("/token")) return Response.json({ name: "properties/7" });
    issued += 1;
    await Bun.sleep(20);
    return Response.json({ access_token: "fresh", expires_in: 3600 });
  };
  const { id } = await add("ga4", ["7"], stale);
  expect(issued).toBe(1);
  await db.tx((tx) => tx.query("UPDATE app_connections SET status = status"));
  await Promise.all([1, 2, 3].map(() => run(id, "ga4.get_property_details", { property: "7" })));
  expect(issued).toBe(1);
});

test("an ended access asks the owner to sign in again", async () => {
  answer = ({ url }) =>
    url.pathname.endsWith("/token")
      ? Response.json({ error: "invalid_grant" }, { status: 400 })
      : Response.json({});
  const connection = await add("ga4", ["7"], JSON.stringify({ ...APP, refreshToken: "ended" }));
  expect(connection).toMatchObject({ status: "needs_attention", checkCode: "sign_in_again" });
  answer = ({ url }) =>
    Response.json(
      url.pathname.endsWith("/token")
        ? { access_token: "again", refresh_token: "next", expires_in: 3600 }
        : {},
    );
  const { url } = await service.startSignIn(
    { connectionId: connection.id, resources: [], ...APP },
    "http://127.0.0.1:4310",
  );
  const state = new URL(url).searchParams.get("state") ?? "";
  expect(await service.finishSignIn(state, "provider-code")).toMatchObject({
    id: connection.id,
    status: "active",
  });
});

test("the return page accepts only a started sign-in and repeats nothing from the address", async () => {
  const handler = createHandler(service);
  const get = (path: string) => handler(new Request(`http://127.0.0.1:4310${path}`));
  const bad = await get("/oauth/callback?state=%3Cscript%3E&code=%3Cscript%3E");
  expect(bad.status).toBe(409);
  expect(await bad.text()).not.toContain("<script>");
  const { state } = await signIn("x", ["42"]);
  const refused = await get(`/oauth/callback?state=${state}&error=access_denied`);
  expect(refused.status).toBe(409);
  expect(calls).toHaveLength(0);
  const agent = await service.createToken("agent", "agent", ["garden"]);
  const denied = await handler(
    new Request("http://127.0.0.1:4310/v1/sign-in", {
      method: "POST",
      headers: { authorization: `Bearer ${agent}` },
      body: JSON.stringify({ project: "garden", adapter: "x", label: "x", ...APP }),
    }),
  );
  expect(denied.status).toBe(403);
});

test("Search Console and Google Ads get their exact resource from the connection", async () => {
  const secret = JSON.stringify({
    ...APP,
    accessToken: "token",
    refreshToken: "refresh",
    developerToken: "developer",
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  answer = () => Response.json({ rows: [], results: [] });
  const search = await add("search_console", ["sc-domain:garden.example"], secret);
  expect(search.status).toBe("active");
  expect(decodeURIComponent(calls[0]?.url.pathname ?? "")).toContain("sc-domain:garden.example");
  calls = [];
  const ads = await add("google_ads", ["1234567890/9876543210"], secret);
  expect(ads.status).toBe("active");
  expect(calls[0]?.url.pathname).toContain("/customers/1234567890/");
  expect(calls[0]?.headers.get("login-customer-id")).toBe("9876543210");
  expect(calls[0]?.headers.get("developer-token")).toBe("developer");
});
