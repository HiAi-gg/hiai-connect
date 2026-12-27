import { HttpError } from "../errors.js";

const SAFE_ID = /^[A-Za-z0-9._:-]{1,80}$/;

export type RequestIds = {
  requestId: string;
  correlationId: string;
};

export function requestIds(request: Request): RequestIds {
  const requestHeader = request.headers.get("x-request-id");
  const correlationHeader = request.headers.get("x-correlation-id");
  return {
    requestId: requestHeader && SAFE_ID.test(requestHeader) ? requestHeader : crypto.randomUUID(),
    correlationId:
      correlationHeader && SAFE_ID.test(correlationHeader)
        ? correlationHeader
        : crypto.randomUUID(),
  };
}

export function readBearer(request: Request): string {
  const header = request.headers.get("authorization");
  if (!header) throw new HttpError(401, "missing_token");
  const match = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(header);
  const token = match?.[1];
  if (!token) throw new HttpError(401, "invalid_token");
  return token;
}

export async function readObject(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (text.length > 65_536) throw new HttpError(413, "payload_too_large");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid_json");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "invalid_payload");
  }
  return value as Record<string, unknown>;
}

export function rejectUnknown(body: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new HttpError(400, "invalid_payload");
  }
}

export function requireString(body: Record<string, unknown>, key: string, max = 200): string {
  const value = body[key];
  if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
    throw new HttpError(400, "invalid_payload");
  }
  return value;
}

export function optionalString(
  body: Record<string, unknown>,
  key: string,
  max = 200,
): string | undefined {
  if (!(key in body) || body[key] === undefined || body[key] === null) return undefined;
  return requireString(body, key, max);
}
