import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

import type { Database } from "../../../src/server/db/client.js";
import type { AppDeps } from "../../../src/server/deps.js";
import { serviceToken, testConfig } from "../fixtures.js";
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

const schema = "test_r2_media";
const botToken = "telegram-bot-fixture";
const youtubeToken = "youtube-access-fixture";
const channelId = "chan-1";
const videoId = "vid-1";
const photoUrl = "https://8.8.8.8/photo.jpg";
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0x00, 0x01]);
const POST_SCOPES = ["connections.read", "operations.execute", "operations.execute:publish"];

let database: Database;
let deps: AppDeps;
let app: ReturnType<typeof testApp>;
let calls: Array<{ url: string; method: string; body: string; headers: Headers }> = [];
let downloads = 0;
const logs: unknown[] = [];

function writerConfig(allowLiveWrites: boolean) {
  const base = testConfig({ allowLiveWrites });
  return {
    ...base,
    trust: base.trust.map((entry) =>
      entry.serviceId === "marketing"
        ? { ...entry, scopes: [...entry.scopes, "operations.execute:publish"] }
        : entry,
    ),
  };
}

function writerToken(): string {
  const scopes = writerConfig(false).trust.find((entry) => entry.serviceId === "marketing")?.scopes;
  if (!scopes) throw new Error("missing marketing trust");
  return serviceToken("marketing", { scopes });
}

function postToken(): string {
  return serviceToken("post", { scopes: POST_SCOPES });
}

beforeAll(async () => {
  database = await openSchema(schema);
});

beforeEach(async () => {
  calls = [];
  downloads = 0;
  logs.length = 0;
  await emptySchema(database, schema);
  deps = makeDeps(database, {
    config: writerConfig(false),
    log: (entry) => logs.push(entry),
    fetchImpl: async (input, init) => {
      const body = init?.body;
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body:
          typeof body === "string"
            ? body
            : body instanceof Uint8Array
              ? `bytes:${body.byteLength}`
              : "",
        headers: new Headers(init?.headers),
      });
      const url = String(input);
      if (url.includes("/youtube/v3/videos")) {
        return Response.json({
          items: [{ id: videoId, snippet: { channelId } }],
        });
      }
      if (url.includes("/youtube/v3/thumbnails/set")) {
        return new Response("{}", {
          status: 200,
          headers: {
            location: "https://www.googleapis.com/upload/youtube/v3/thumbnails?upload_id=1",
          },
        });
      }
      return Response.json({ ok: true, result: { message_id: 7 } });
    },
  });
  deps.mediaRequest = async () => {
    downloads += 1;
    return { status: 200, mime: "image/jpeg", bytes: jpeg };
  };
  app = testApp(deps);
});

afterAll(async () => {
  await database.sql.end({ timeout: 1 });
});

async function project(): Promise<string> {
  const created = await send(app, "/api/v1/projects", {
    token: writerToken(),
    body: { sourceTenant: `media-${crypto.randomUUID()}`, displayName: "Media" },
  });
  expect(created.status).toBe(200);
  return String(dataOf(created.json).id);
}

async function connect(
  provider: "telegram" | "youtube",
): Promise<{ projectId: string; connectionId: string }> {
  const token = writerToken();
  const projectId = await project();
  const created = await send(app, "/api/v1/connections", {
    token,
    body: {
      projectId,
      provider,
      authKind: provider === "telegram" ? "api_key" : "oauth",
      boundResources: { accountId: provider === "telegram" ? "42" : channelId },
      credentials: provider === "telegram" ? { apiKey: botToken } : { accessToken: youtubeToken },
    },
  });
  expect(created.status).toBe(200);
  return { projectId, connectionId: String(dataOf(created.json).id) };
}

async function youtubeOwned(): Promise<{ projectId: string; connectionId: string }> {
  const admin = serviceToken("admin");
  const created = await send(app, "/api/v1/projects", {
    token: admin,
    body: { sourceTenant: `media-${crypto.randomUUID()}`, displayName: "Media" },
  });
  expect(created.status).toBe(200);
  const projectId = String(dataOf(created.json).id);
  const granted = await send(app, "/api/v1/grants", {
    token: admin,
    body: { projectId, serviceId: "post", scopes: POST_SCOPES },
  });
  expect(granted.status).toBe(200);
  const connection = await send(app, "/api/v1/connections", {
    token: admin,
    body: {
      projectId,
      provider: "youtube",
      authKind: "oauth",
      boundResources: { accountId: channelId },
      credentials: { accessToken: youtubeToken },
    },
  });
  expect(connection.status).toBe(200);
  return { projectId, connectionId: String(dataOf(connection.json).id) };
}

function operate(
  projectId: string,
  connectionId: string,
  operation: string,
  payload: Record<string, unknown>,
  token = writerToken(),
) {
  return send(app, "/api/v1/operations", {
    token,
    body: { projectId, connectionId, operation, payload },
  });
}

describe("source telegram and youtube media", () => {
  test("blocks telegram photo, media, and albums until the write grant and a public url", async () => {
    const telegram = await connect("telegram");
    const denied = await operate(telegram.projectId, telegram.connectionId, "telegram.send_photo", {
      photo: photoUrl,
    });
    expect(denied.status).toBe(403);
    expect(asRecord(asRecord(denied.json).error).code).toBe("policy_write_disabled");
    expect(calls).toHaveLength(0);
    expect(downloads).toBe(0);
    deps.config.allowLiveWrites = true;
    const local = await operate(telegram.projectId, telegram.connectionId, "telegram.send_photo", {
      photo: "https://127.0.0.1/private.jpg",
    });
    expect(local.status).toBe(400);
    expect(asRecord(asRecord(local.json).error).code).toBe("upstream_host_rejected");
    expect(calls).toHaveLength(0);
    assertSecretFree(local.text + JSON.stringify(logs), [botToken]);
    calls = [];
    const sent = await operate(telegram.projectId, telegram.connectionId, "telegram.send_photo", {
      photo: photoUrl,
      caption: "cap",
      parseMode: "HTML",
    });
    expect(sent.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url).toBe(
      `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendPhoto`,
    );
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      chat_id: "42",
      photo: photoUrl,
      caption: "cap",
      parse_mode: "HTML",
    });
    expect(JSON.stringify(logs)).not.toContain(botToken);
    expect(JSON.stringify(logs)).not.toContain("/bot");
    expect(downloads).toBe(0);
    assertSecretFree(sent.text, [botToken]);
    calls = [];
    logs.length = 0;
    const video = await operate(telegram.projectId, telegram.connectionId, "telegram.send_media", {
      mediaType: "video",
      mediaUrl: photoUrl,
    });
    expect(video.status).toBe(200);
    expect(calls[0]?.url).toContain("/sendVideo");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({ chat_id: "42", video: photoUrl });
    expect(JSON.stringify(logs)).not.toContain(botToken);
    calls = [];
    const album = await operate(
      telegram.projectId,
      telegram.connectionId,
      "telegram.send_media_group",
      {
        media: [
          { type: "photo", media: photoUrl, caption: "one" },
          { type: "document", media: "https://8.8.8.8/file.pdf", parseMode: "Markdown" },
        ],
      },
    );
    expect(album.status).toBe(200);
    expect(calls[0]?.url).toContain("/sendMediaGroup");
    expect(JSON.parse(calls[0]?.body ?? "{}")).toEqual({
      chat_id: "42",
      media: [
        { type: "photo", media: photoUrl, caption: "one" },
        { type: "document", media: "https://8.8.8.8/file.pdf", parse_mode: "Markdown" },
      ],
    });
    expect(downloads).toBe(0);
    calls = [];
    const mixed = await operate(
      telegram.projectId,
      telegram.connectionId,
      "telegram.send_media_group",
      { media: [{ type: "photo", media: "http://8.8.8.8/a.jpg" }] },
    );
    expect(mixed.status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  test("sets a youtube thumbnail only on the bound channel and a googleapis upload", async () => {
    const youtube = await youtubeOwned();
    const publisher = postToken();
    const denied = await operate(
      youtube.projectId,
      youtube.connectionId,
      "youtube.set_thumbnail",
      { videoId, mediaUrl: photoUrl },
      publisher,
    );
    expect(denied.status).toBe(403);
    expect(asRecord(asRecord(denied.json).error).code).toBe("policy_write_disabled");
    expect(calls).toHaveLength(0);
    expect(downloads).toBe(0);
    deps.config.allowLiveWrites = true;
    const local = await operate(
      youtube.projectId,
      youtube.connectionId,
      "youtube.set_thumbnail",
      { videoId, mediaUrl: "https://10.1.1.1/thumb.jpg" },
      publisher,
    );
    expect(local.status).toBe(400);
    expect(calls).toHaveLength(0);
    expect(downloads).toBe(0);
    assertSecretFree(local.text, [youtubeToken]);
    deps.fetchImpl = async (input, init) => {
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : "",
        headers: new Headers(init?.headers),
      });
      return Response.json({ items: [{ id: videoId, snippet: { channelId: "other-chan" } }] });
    };
    const mismatch = await operate(
      youtube.projectId,
      youtube.connectionId,
      "youtube.set_thumbnail",
      { videoId, mediaUrl: photoUrl },
      publisher,
    );
    expect(mismatch.status).toBe(403);
    expect(asRecord(asRecord(mismatch.json).error).code).toBe("resource_not_granted");
    expect(calls).toHaveLength(1);
    expect(downloads).toBe(0);
    calls = [];
    deps.fetchImpl = async (input, init) => {
      const body = init?.body;
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body:
          typeof body === "string"
            ? body
            : body instanceof Uint8Array
              ? `bytes:${body.byteLength}`
              : "",
        headers: new Headers(init?.headers),
      });
      if (String(input).includes("/thumbnails/set")) {
        return new Response("{}", {
          status: 200,
          headers: { location: "https://evil.example/upload" },
        });
      }
      return Response.json({ items: [{ id: videoId, snippet: { channelId } }] });
    };
    const rejected = await operate(
      youtube.projectId,
      youtube.connectionId,
      "youtube.set_thumbnail",
      { videoId, mediaUrl: photoUrl },
      publisher,
    );
    expect(rejected.status).toBe(502);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.method).toBe("POST");
    expect(calls.some((call) => call.method === "PUT")).toBe(false);
    calls = [];
    downloads = 0;
    logs.length = 0;
    deps.fetchImpl = async (input, init) => {
      const body = init?.body;
      calls.push({
        url: String(input),
        method: init?.method ?? "GET",
        body:
          typeof body === "string"
            ? body
            : body instanceof Uint8Array
              ? `bytes:${body.byteLength}`
              : "",
        headers: new Headers(init?.headers),
      });
      const url = String(input);
      if (url.includes("/youtube/v3/videos")) {
        return Response.json({ items: [{ id: videoId, snippet: { channelId } }] });
      }
      if (url.includes("/thumbnails/set")) {
        return new Response("{}", {
          status: 200,
          headers: {
            location: "https://www.googleapis.com/upload/youtube/v3/thumbnails?upload_id=1",
          },
        });
      }
      return new Response("{}", { status: 200 });
    };
    const set = await operate(
      youtube.projectId,
      youtube.connectionId,
      "youtube.set_thumbnail",
      { videoId, mediaUrl: photoUrl },
      publisher,
    );
    expect(set.status).toBe(200);
    expect(dataOf(set.json).body).toEqual({ videoId, mime: "image/jpeg" });
    expect(downloads).toBe(1);
    expect(calls).toHaveLength(3);
    expect(calls[0]?.url).toContain(`/youtube/v3/videos?id=${videoId}&part=snippet`);
    expect(calls[0]?.headers.get("authorization")).toBe(`Bearer ${youtubeToken}`);
    expect(calls[1]?.method).toBe("POST");
    expect(calls[1]?.url).toBe(
      `https://www.googleapis.com/youtube/v3/thumbnails/set?videoId=${videoId}&uploadType=resumable`,
    );
    expect(calls[1]?.body).toBe(JSON.stringify({ videoId }));
    expect(calls[1]?.headers.get("authorization")).toBe(`Bearer ${youtubeToken}`);
    expect(calls[1]?.headers.get("content-type")).toBe("application/json; charset=UTF-8");
    expect(calls[1]?.headers.get("x-upload-content-type")).toBe("image/jpeg");
    expect(calls[1]?.headers.get("x-upload-content-length")).toBe(String(jpeg.byteLength));
    expect(calls[2]?.method).toBe("PUT");
    expect(calls[2]?.url).toBe(
      "https://www.googleapis.com/upload/youtube/v3/thumbnails?upload_id=1",
    );
    expect(calls[2]?.headers.get("authorization")).toBeNull();
    expect(calls[2]?.headers.get("content-type")).toBe("image/jpeg");
    expect(calls[2]?.body).toBe(`bytes:${jpeg.byteLength}`);
    expect(JSON.stringify(logs)).not.toContain(youtubeToken);
    assertSecretFree(set.text, [youtubeToken]);
  });
});
