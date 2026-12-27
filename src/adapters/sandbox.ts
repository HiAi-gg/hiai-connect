import { sha256 } from "../core/canonical.js";
import { ConnectError } from "../core/validate.js";
import type { Db } from "../db/sql.js";
import type { Adapter } from "./types.js";
import { AdapterError } from "./types.js";

export const SANDBOX_SCHEMA = `CREATE TABLE IF NOT EXISTS sandbox_items (
  id text PRIMARY KEY,
  kind text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  body text NOT NULL
)`;

function text(input: Record<string, unknown>, key: string, max = 2000): string {
  const value = input[key];
  if (typeof value !== "string" || !value.trim() || value.length > max) {
    throw new ConnectError("invalid_input", `${key} must be text of up to ${max} characters`);
  }
  return value;
}

function only(input: Record<string, unknown>, keys: readonly string[]): void {
  for (const key of Object.keys(input)) {
    if (!keys.includes(key)) throw new ConnectError("invalid_input", `Unknown field "${key}"`);
  }
}

function files(input: Record<string, unknown>) {
  if (input.files === undefined) return [];
  if (!Array.isArray(input.files) || input.files.length > 10) {
    throw new ConnectError("invalid_input", "files must be a list of up to 10 files");
  }
  return input.files.map((file) => {
    const record = (file ?? {}) as Record<string, unknown>;
    only(record, ["name", "data"]);
    // The digest comes from the bytes, so swapping a file under the same name is noticed.
    return { name: text(record, "name", 200), digest: sha256(text(record, "data", 100_000)) };
  });
}

const page = { type: "string", description: "Bound resource, for example `site:garden`" };
const post = {
  type: "object",
  required: ["channel", "slug", "text"],
  additionalProperties: false,
  properties: {
    channel: page,
    slug: { type: "string" },
    text: { type: "string" },
    files: {
      type: "array",
      items: {
        type: "object",
        required: ["name", "data"],
        properties: { name: { type: "string" }, data: { type: "string" } },
      },
    },
    simulate: { type: "string", enum: ["timeout", "refused"] },
  },
};

function describePost(input: Record<string, unknown>) {
  only(input, ["channel", "slug", "text", "files", "simulate"]);
  text(input, "text");
  const channel = text(input, "channel", 200);
  return {
    resource: channel,
    destination: channel,
    subject: text(input, "slug", 100),
    attachments: files(input),
  };
}

/** A stand-in provider that works without a network. It keeps its items in the local database. */
export function sandboxAdapter(db: Db): Adapter {
  const store = async (kind: string, key: string, body: unknown) =>
    db.tx(async (tx) => {
      const id = `sandbox_${sha256(key).slice(0, 12)}`;
      await tx.query(
        `INSERT INTO sandbox_items (id, kind, idempotency_key, body) VALUES ($1, $2, $3, $4)`,
        [id, kind, key, JSON.stringify(body)],
      );
      return id;
    });
  return {
    id: "sandbox",
    title: "Local sandbox (simulated)",
    offline: true,
    needsCredential: false,
    async check() {},
    operations: {
      "analytics.report": {
        access: "read",
        description: "Read a made-up traffic report",
        input: {
          type: "object",
          required: ["site"],
          additionalProperties: false,
          properties: { site: page },
        },
        describe(input) {
          only(input, ["site"]);
          return { resource: text(input, "site", 200) };
        },
        async execute(input) {
          return {
            simulated: true,
            site: input.site,
            topPages: [
              { path: "/watering-guide", visits: 412 },
              { path: "/seed-calendar", visits: 268 },
            ],
          };
        },
      },
      "publish.draft": {
        access: "draft",
        description: "Prepare a post without publishing it",
        input: post,
        describe: describePost,
        async execute(input, context) {
          return { simulated: true, id: await store("draft", context.idempotencyKey, input) };
        },
      },
      "publish.post": {
        access: "write",
        description: "Publish a post to the simulated channel",
        input: post,
        describe: describePost,
        async execute(input, context) {
          if (input.simulate === "refused") throw new AdapterError("provider_refused", true);
          const id = await store("post", context.idempotencyKey, input);
          if (input.simulate === "timeout") throw new AdapterError("provider_timeout", false);
          return { simulated: true, id };
        },
      },
    },
  };
}
