import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { syntheticRuntimeEnv } from "../fixtures.js";
import { requireDatabaseUrl } from "../helpers.js";

const entry = fileURLToPath(new URL("../../../src/server/index.ts", import.meta.url));

function childEnv(patch: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") env[key] = value;
  }
  Object.assign(env, syntheticRuntimeEnv(requireDatabaseUrl()), patch);
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete env[key];
  }
  return env;
}

describe("process startup", () => {
  test("refuses a fixture transport switch before opening the database", async () => {
    const child = Bun.spawn({
      cmd: ["bun", entry],
      cwd: tmpdir(),
      env: {
        ...process.env,
        CONNECT_TRANSPORT: "fixture",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await child.exited;
    const stdout = await new Response(child.stdout).text();
    const stderr = await new Response(child.stderr).text();
    const combined = `${stdout}\n${stderr}`;
    const databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl && combined.includes(databaseUrl)) {
      throw new Error("startup output contains database url");
    }
    expect(code).not.toBe(0);
    expect(combined.includes("refusing environment CONNECT_TRANSPORT")).toBe(true);
    expect(combined.includes("postgres://")).toBe(false);
  });

  test("refuses to boot when the KEK ring is missing", async () => {
    const env = childEnv({ CONNECT_KEK_RING: undefined });
    const child = Bun.spawn({
      cmd: ["bun", entry],
      cwd: tmpdir(),
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await child.exited;
    const stdout = await new Response(child.stdout).text();
    const stderr = await new Response(child.stderr).text();
    const combined = `${stdout}\n${stderr}`;
    expect(code).not.toBe(0);
    expect(combined.includes("missing configuration: CONNECT_KEK_RING")).toBe(true);
    expect(combined.includes("postgres://")).toBe(false);
  });
});
