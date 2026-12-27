import { describe, expect, test } from "bun:test";

import { HttpError } from "../../../src/server/errors.js";
import {
  downloadPublicImage,
  resolvePublicMediaUrl,
} from "../../../src/server/operations/media-guard.js";

const lookup = async () => [{ address: "1.1.1.1", family: 4 }];

describe("public media guard", () => {
  test("rejects private, local, and non-https targets without a network call", async () => {
    const rejected = [
      "http://cdn.example/a.jpg",
      "https://user:pass@cdn.example/a.jpg",
      "https://localhost/a.jpg",
      "https://meta.internal/a.jpg",
      "https://127.0.0.1/a.jpg",
      "https://10.1.1.1/a.jpg",
      "https://192.168.1.9/a.jpg",
      "https://169.254.169.254/a.jpg",
    ];
    for (const value of rejected) {
      await expect(resolvePublicMediaUrl(value, lookup)).rejects.toMatchObject({
        code: "upstream_host_rejected",
      });
    }
  });

  test("accepts a public literal and pins DNS results from the injected lookup", async () => {
    const literal = await resolvePublicMediaUrl("https://8.8.8.8/a.jpg", async () => {
      throw new Error("lookup must not run");
    });
    expect(literal.address).toBe("8.8.8.8");
    let asked = "";
    const named = await resolvePublicMediaUrl("https://cdn.example/a.jpg", async (hostname) => {
      asked = hostname;
      return [{ address: "1.1.1.1", family: 4 }];
    });
    expect(asked).toBe("cdn.example");
    expect(named.address).toBe("1.1.1.1");
    await expect(
      resolvePublicMediaUrl("https://cdn.example/a.jpg", async () => [
        { address: "127.0.0.1", family: 4 },
      ]),
    ).rejects.toMatchObject({ code: "upstream_host_rejected" });
  });

  test("downloads only a pinned 200 image and does not follow another host", async () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const image = await downloadPublicImage("https://cdn.example/a.jpg", {
      lookup,
      request: async (url, pinned) => {
        expect(url.hostname).toBe("cdn.example");
        expect(pinned.address).toBe("1.1.1.1");
        return { status: 200, mime: "image/jpeg", bytes };
      },
    });
    expect(image.bytes).toEqual(bytes);
    await expect(
      downloadPublicImage("https://cdn.example/a.jpg", {
        lookup,
        request: async () => ({ status: 302, mime: "image/jpeg", bytes }),
      }),
    ).rejects.toBeInstanceOf(HttpError);
  });
});
