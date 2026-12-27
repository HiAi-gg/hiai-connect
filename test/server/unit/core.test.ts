import { describe, expect, test } from "bun:test";

import { verifyServiceJwt } from "../../../src/server/auth/jwt.js";
import { assertSafeDatabaseUrl, loadConfig } from "../../../src/server/config.js";
import { openString, rewrapString, sealString } from "../../../src/server/crypto/envelope.js";
import { HttpError } from "../../../src/server/errors.js";
import { classifyHttpStatus, sendWithRetry } from "../../../src/server/http/transport.js";
import { createLogger } from "../../../src/server/log.js";
import { executeChatGpt } from "../../../src/server/operations/chatgpt.js";
import { redact, sanitizePublic } from "../../../src/server/redact.js";
import { serviceToken, testConfig } from "../fixtures.js";

describe("config", () => {
  test("refuses fixture transport switches before using the database", () => {
    expect(() =>
      loadConfig({
        CONNECT_TRANSPORT: "fixture",
        DATABASE_URL: "postgres://connect_test:ignored@127.0.0.1:5432/connect_test",
      }),
    ).toThrow("refusing environment CONNECT_TRANSPORT");
  });

  test("refuses the postgres role and the system database", () => {
    expect(() =>
      assertSafeDatabaseUrl("postgres://postgres:ignored@127.0.0.1:5432/connect_test"),
    ).toThrow("refusing database role");
    expect(() =>
      assertSafeDatabaseUrl("postgres://connect_test:ignored@127.0.0.1:5432/postgres"),
    ).toThrow("refusing database name");
  });
});

describe("service jwt", () => {
  const config = testConfig();

  test("accepts a trusted marketing token and rejects audience, expiry, and extra scopes", () => {
    const actor = verifyServiceJwt(
      serviceToken("marketing"),
      config,
      Math.floor(Date.now() / 1000),
    );
    expect(actor.serviceId).toBe("marketing");
    expect(() =>
      verifyServiceJwt(
        serviceToken("marketing", { audience: "other-service" }),
        config,
        Math.floor(Date.now() / 1000),
      ),
    ).toThrow(HttpError);
    expect(() =>
      verifyServiceJwt(
        serviceToken("marketing", { exp: Math.floor(Date.now() / 1000) - 10 }),
        config,
        Math.floor(Date.now() / 1000),
      ),
    ).toThrow(HttpError);
    expect(() =>
      verifyServiceJwt(
        serviceToken("marketing", {
          scopes: ["operations.execute", "operations.execute:ads.write"],
        }),
        config,
        Math.floor(Date.now() / 1000),
      ),
    ).toThrow(HttpError);
    expect(() =>
      verifyServiceJwt(
        serviceToken("marketing", { secret: "not-the-trust-secret" }),
        config,
        Math.floor(Date.now() / 1000),
      ),
    ).toThrow(HttpError);
  });
});

describe("envelope", () => {
  const kekA = Buffer.alloc(32, 4);
  const kekB = Buffer.alloc(32, 8);
  const binding = {
    keyVersion: 1,
    projectId: "project-a",
    connectionId: "connection-a",
    purpose: "credential",
  };

  test("binds ciphertext to the owner, project, connection, and key version", () => {
    const envelope = sealString("refresh-token-value", kekA, binding);
    expect(envelope.ciphertext.includes("refresh-token-value")).toBe(false);
    expect(openString(envelope, kekA, binding)).toBe("refresh-token-value");
    expect(() => openString(envelope, kekA, { ...binding, projectId: "project-b" })).toThrow(
      HttpError,
    );
    expect(() => openString(envelope, kekA, { ...binding, connectionId: "connection-b" })).toThrow(
      HttpError,
    );
    expect(() => openString(envelope, kekA, { ...binding, keyVersion: 2 })).toThrow(HttpError);
    const moved = rewrapString(envelope, kekA, binding, kekB, { ...binding, keyVersion: 2 });
    expect(openString(moved, kekB, { ...binding, keyVersion: 2 })).toBe("refresh-token-value");
    expect(() => openString(moved, kekA, { ...binding, keyVersion: 2 })).toThrow(HttpError);
  });
});

describe("transport", () => {
  test("does not follow redirects or retry unauthorized responses", async () => {
    let calls = 0;
    const deps = {
      sleep: async () => undefined,
      log: () => undefined,
      fetchImpl: async () => {
        calls += 1;
        return new Response(null, {
          status: calls === 1 ? 302 : 200,
          headers: { location: "https://evil.example/next" },
        });
      },
    };
    await expect(
      sendWithRetry(
        {
          url: "https://api.ads.openai.com/v1/ad_account",
          method: "GET",
          headers: { authorization: "Bearer secret-value" },
          timeoutMs: 1000,
          allowedHosts: ["api.ads.openai.com"],
        },
        deps,
        ["timeout", "rate_limit"],
      ),
    ).rejects.toMatchObject({ code: "upstream_redirect_rejected" });
    expect(calls).toBe(1);
    calls = 0;
    deps.fetchImpl = async () => {
      calls += 1;
      return new Response("nope", { status: 401 });
    };
    const unauthorized = await sendWithRetry(
      {
        url: "https://api.ads.openai.com/v1/ad_account",
        method: "GET",
        headers: {},
        timeoutMs: 1000,
        allowedHosts: ["api.ads.openai.com"],
      },
      deps,
      ["timeout", "rate_limit"],
    );
    expect(unauthorized.status).toBe(401);
    expect(calls).toBe(1);
    expect(classifyHttpStatus(403).code).toBe("upstream_forbidden");
  });

  test("retries rate limits and timeouts", async () => {
    let calls = 0;
    const result = await sendWithRetry(
      {
        url: "https://api.ads.openai.com/v1/campaigns",
        method: "GET",
        headers: {},
        timeoutMs: 1000,
        allowedHosts: ["api.ads.openai.com"],
      },
      {
        sleep: async () => undefined,
        log: () => undefined,
        fetchImpl: async () => {
          calls += 1;
          return new Response("{}", { status: calls < 3 ? 429 : 200 });
        },
      },
      ["rate_limit"],
    );
    expect(result.status).toBe(200);
    expect(calls).toBe(3);
  });
});

describe("redaction and coverage", () => {
  test("drops token fields and database urls", () => {
    expect(
      JSON.stringify(redact({ accessToken: "abc", note: "postgres://user:secret@localhost/db" })),
    ).not.toContain("abc");
    expect(JSON.stringify(redact({ note: "postgres://user:secret@localhost/db" }))).not.toContain(
      "postgres://",
    );
    const clean = sanitizePublic(
      { id: "1", access_token: "sek", nested: { refreshToken: "no", name: "ok" } },
      ["sek"],
    );
    expect(JSON.stringify(clean)).not.toContain("sek");
    expect(JSON.stringify(clean)).toContain("ok");
    const secret = "fixture-secret/+=";
    const encoded = encodeURIComponent(secret);
    const leaked = `https://provider.invalid/?access_token=${encoded}`;
    const lines: string[] = [];
    createLogger((line) => lines.push(line))({ url: leaked, impressions: 12, clicks: 0 });
    expect(lines[0]).not.toContain(secret);
    expect(lines[0]).not.toContain(encoded);
    expect(lines[0]).toContain("12");
    const body = sanitizePublic({ url: leaked, raw: secret, impressions: 12, clicks: 0 }, [secret]);
    expect(body).toEqual({ impressions: 12, clicks: 0 });
  });

  test("chatgpt replies drop encoded credentials and keep metrics", async () => {
    const secret = "fixture-secret/+=";
    const encoded = encodeURIComponent(secret);
    const result = await executeChatGpt({
      operation: "chatgpt_ads.ad_account",
      payload: {},
      boundAdAccountId: "act_fixed",
      credential: { kind: "api_key", apiKey: secret },
      config: testConfig(),
      transport: {
        sleep: async () => undefined,
        log: () => undefined,
        fetchImpl: async () =>
          Response.json({
            url: `https://provider.invalid/?access_token=${encoded}`,
            note: secret,
            impressions: 12,
            clicks: 0,
          }),
      },
    });
    const text = JSON.stringify(result);
    expect(text).not.toContain(secret);
    expect(text).not.toContain(encoded);
    expect(text).toContain("12");
    expect(result.body).toEqual({ impressions: 12, clicks: 0 });
  });
});
