import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

import { HttpError } from "../errors.js";

const blocked = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(address, prefix, "ipv4");
}
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
blocked.addSubnet("2001::", 23, "ipv6");
blocked.addSubnet("2001:db8::", 32, "ipv6");
blocked.addSubnet("2002::", 16, "ipv6");

export type ResolvedAddress = { address: string; family: number };
export type MediaResolver = (hostname: string) => Promise<ResolvedAddress[]>;
export type MediaBytes = { status: number; mime: string; bytes: Uint8Array };
export type MediaRequest = (url: URL, pinned: ResolvedAddress) => Promise<MediaBytes>;

const IMAGE_MIME = ["image/jpeg", "image/png", "image/webp"] as const;
export const MEDIA_BYTE_LIMIT = 8 * 1024 * 1024;

const defaultResolver: MediaResolver = async (hostname) => lookup(hostname, { all: true });

export async function resolvePublicMediaUrl(
  value: string,
  resolver: MediaResolver = defaultResolver,
): Promise<{ url: URL; address: string; family: number }> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new HttpError(400, "invalid_payload");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443")
  ) {
    throw new HttpError(400, "upstream_host_rejected");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (
    hostname === "localhost" ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname === "metadata.google.internal"
  ) {
    throw new HttpError(400, "upstream_host_rejected");
  }
  const ipFamily = isIP(hostname);
  let addresses: ResolvedAddress[];
  try {
    addresses = ipFamily ? [{ address: hostname, family: ipFamily }] : await resolver(hostname);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "upstream_host_rejected");
  }
  if (
    addresses.length === 0 ||
    addresses.some((item) =>
      item.family === 4
        ? blocked.check(item.address, "ipv4")
        : item.family !== 6 ||
          !globalV6.check(item.address, "ipv6") ||
          blocked.check(item.address, "ipv6"),
    )
  ) {
    throw new HttpError(400, "upstream_host_rejected");
  }
  const pinned = addresses[0];
  if (!pinned) throw new HttpError(400, "upstream_host_rejected");
  return { url, address: pinned.address, family: pinned.family };
}

function defaultRequest(url: URL, pinned: ResolvedAddress): Promise<MediaBytes> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      url,
      {
        method: "GET",
        timeout: 30_000,
        lookup: (_hostname, options, callback) => {
          if (typeof options === "object" && options.all) {
            (callback as (error: null, addresses: ResolvedAddress[]) => void)(null, [pinned]);
            return;
          }
          callback(null, pinned.address, pinned.family);
        },
      },
      (response) => {
        const mime = String(response.headers["content-type"] ?? "")
          .split(";")[0]
          ?.trim()
          .toLowerCase();
        const declared = Number(response.headers["content-length"] ?? 0);
        if (response.statusCode !== 200 || !mime || declared > MEDIA_BYTE_LIMIT) {
          response.destroy();
          reject(new HttpError(502, "upstream_invalid_response", "upstream_invalid_response"));
          return;
        }
        const chunks: Buffer[] = [];
        let length = 0;
        response.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > MEDIA_BYTE_LIMIT) {
            response.destroy();
            reject(new HttpError(502, "upstream_invalid_response", "upstream_invalid_response"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("error", () =>
          reject(new HttpError(502, "upstream_unreachable", "upstream_unreachable")),
        );
        response.on("end", () =>
          resolve({
            status: 200,
            mime,
            bytes: new Uint8Array(Buffer.concat(chunks)),
          }),
        );
      },
    );
    req.on("timeout", () => {
      req.destroy();
      reject(new HttpError(504, "upstream_timeout", "upstream_timeout"));
    });
    req.on("error", () =>
      reject(new HttpError(502, "upstream_unreachable", "upstream_unreachable")),
    );
    req.end();
  });
}

export async function downloadPublicMedia(
  value: string,
  mimeAllow: readonly string[],
  options?: { lookup?: MediaResolver; request?: MediaRequest },
): Promise<{ bytes: Uint8Array; mime: string }> {
  const pinned = await resolvePublicMediaUrl(value, options?.lookup ?? defaultResolver);
  const request = options?.request ?? defaultRequest;
  let downloaded: MediaBytes;
  try {
    downloaded = await request(pinned.url, pinned);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, "upstream_unreachable", "upstream_unreachable");
  }
  if (downloaded.status !== 200 || !mimeAllow.includes(downloaded.mime)) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  if (downloaded.bytes.byteLength === 0 || downloaded.bytes.byteLength > MEDIA_BYTE_LIMIT) {
    throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
  }
  return { bytes: downloaded.bytes, mime: downloaded.mime };
}

export function downloadPublicImage(
  value: string,
  options?: { lookup?: MediaResolver; request?: MediaRequest },
): Promise<{ bytes: Uint8Array; mime: string }> {
  return downloadPublicMedia(value, IMAGE_MIME, options);
}
