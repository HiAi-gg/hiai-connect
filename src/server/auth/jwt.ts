import { createHmac, timingSafeEqual } from "node:crypto";
import type { AppConfig, TrustEntry } from "../config.js";
import { HttpError } from "../errors.js";
import { isServiceId, type ServiceId } from "../providers/catalog.js";

export type VerifiedActor = {
  serviceId: ServiceId;
  issuer: string;
  scopes: string[];
  actorId: string | null;
  reportOnly?: true;
};

type JwtClaims = {
  iss: string;
  aud: string;
  sub: string;
  exp: number;
  nbf: number;
  iat: number;
  scopes: string[];
  actor?: string;
};

export function signServiceJwt(claims: JwtClaims, secret: string): string {
  const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = base64url(JSON.stringify(claims));
  const signature = createHmac("sha256", secret).update(`${header}.${body}`).digest("base64url");
  return `${header}.${body}.${signature}`;
}

export function verifyServiceJwt(
  token: string,
  config: AppConfig,
  nowSeconds: number,
): VerifiedActor {
  const parts = token.split(".");
  if (parts.length !== 3) throw new HttpError(401, "invalid_token");
  const [encodedHeader, encodedBody, encodedSignature] = parts;
  if (!encodedHeader || !encodedBody || !encodedSignature)
    throw new HttpError(401, "invalid_token");
  let header: { alg?: unknown };
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8")) as {
      alg?: unknown;
    };
    payload = JSON.parse(Buffer.from(encodedBody, "base64url").toString("utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    throw new HttpError(401, "invalid_token");
  }
  if (header.alg !== "HS256") throw new HttpError(401, "invalid_token");
  const issuer = payload.iss;
  if (typeof issuer !== "string") throw new HttpError(401, "unknown_caller");
  const trust = config.trust.find((entry) => entry.issuer === issuer);
  if (!trust) throw new HttpError(401, "unknown_caller");
  const expected = createHmac("sha256", trust.secret)
    .update(`${encodedHeader}.${encodedBody}`)
    .digest();
  const actual = Buffer.from(encodedSignature, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw new HttpError(401, "invalid_token");
  }
  assertClaims(payload, trust, config.audience, nowSeconds);
  const scopes = payload.scopes;
  if (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== "string")) {
    throw new HttpError(401, "invalid_token");
  }
  const claimed = scopes as string[];
  if (claimed.some((scope) => !trust.scopes.includes(scope))) {
    throw new HttpError(403, "scope_exceeds_trust");
  }
  if (trust.reportOnly) {
    if (
      trust.serviceId !== config.roles.report ||
      claimed.length !== 1 ||
      claimed[0] !== "operations.execute" ||
      "actor" in payload
    )
      throw new HttpError(403, "scope_exceeds_trust");
    return {
      serviceId: trust.serviceId,
      issuer: trust.issuer,
      scopes: claimed,
      actorId: null,
      reportOnly: true,
    };
  }
  let actorId: string | null = null;
  if ("actor" in payload && payload.actor !== undefined) {
    if (typeof payload.actor !== "string" || !/^[A-Za-z0-9._:-]{1,200}$/.test(payload.actor)) {
      throw new HttpError(401, "invalid_token");
    }
    actorId = payload.actor;
  }
  return { serviceId: trust.serviceId, issuer: trust.issuer, scopes: claimed, actorId };
}

function assertClaims(
  payload: Record<string, unknown>,
  trust: TrustEntry,
  audience: string,
  nowSeconds: number,
): void {
  if (payload.aud !== audience) throw new HttpError(401, "wrong_audience");
  if (payload.sub !== trust.serviceId || !isServiceId(String(payload.sub))) {
    throw new HttpError(401, "wrong_service");
  }
  for (const key of ["exp", "nbf", "iat"] as const) {
    if (typeof payload[key] !== "number" || !Number.isFinite(payload[key])) {
      throw new HttpError(401, "invalid_token");
    }
  }
  const exp = payload.exp as number;
  const nbf = payload.nbf as number;
  const iat = payload.iat as number;
  if (exp <= nowSeconds) throw new HttpError(401, "token_expired");
  if (nbf > nowSeconds) throw new HttpError(401, "token_not_yet_valid");
  if (iat > nowSeconds + 60) throw new HttpError(401, "invalid_token");
}

function base64url(value: string): string {
  return Buffer.from(value, "utf8").toString("base64url");
}
