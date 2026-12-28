import { HttpError } from "./errors.js";
import { RESERVED_GROUPS } from "./gate/actions.js";
import { type ExternalConnections, jsonObject, parseExternal } from "./gate/external.js";
import { type ActionGroups, parseServiceActions } from "./gate/service-actions.js";
import { parseCallbackRegistry, type RegisteredCallback } from "./oauth/registry.js";
import { type Ga4Portfolio, parseGa4Portfolio } from "./operations/ga4-portfolio.js";
import { type IntelligenceBinding, parseIntelligenceBindings } from "./operations/intelligence.js";
import {
  ACTIVE_OAUTH_PROVIDERS,
  DEFAULT_ROLES,
  isKnownScope,
  isServiceId,
  type OauthProvider,
  type Roles,
  type ServiceId,
} from "./providers/catalog.js";

const FORBIDDEN_ENV = [
  "CONNECT_TRANSPORT",
  "CONNECT_FIXTURE",
  "CONNECT_FIXTURE_TRANSPORT",
  "CONNECT_TOKEN_URL_OVERRIDE",
] as const;

export type TrustEntry = {
  serviceId: ServiceId;
  issuer: string;
  secret: string;
  scopes: string[];
  reportOnly?: true;
};

export type OAuthClient = {
  clientId: string;
  clientSecret: string;
};

export type AppConfig = {
  port: number;
  databaseUrl: string;
  audience: string;
  publicUrl: string;
  kekRing: Map<number, Buffer>;
  kekVersion: number;
  trust: TrustEntry[];
  returnUrlAllowlist: string[];
  upstreamTimeoutMs: number;
  refreshTimeoutMs: number;
  chatgptTimeoutMs: number;
  buildSha: string;
  refreshWorker: boolean;
  roles: Roles;
  /** Actions of your own services, next to the built-in ones. */
  serviceActions: ActionGroups;
  allowLiveWrites: boolean;
  linkedinVersion?: string;
  appCredentials: Partial<Record<OauthProvider, OAuthClient>>;
  callbackRegistry: RegisteredCallback[];
  intelligenceBindings?: IntelligenceBinding[];
  ga4Portfolio?: Ga4Portfolio;
  /** Provider access outside this server, shown in the overview. */
  external: ExternalConnections;
  /** Extra fields of the operation list for clients that check its exact shape. */
  catalogExtra: Record<string, unknown>;
};

export function assertRuntimeEnv(env: NodeJS.ProcessEnv): void {
  for (const key of FORBIDDEN_ENV) {
    const value = env[key];
    if (value !== undefined && value !== "") {
      throw new Error(`refusing environment ${key}`);
    }
  }
}

export function assertSafeDatabaseUrl(databaseUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl);
  } catch {
    throw new Error("invalid database url");
  }
  const user = decodeURIComponent(parsed.username);
  const database = parsed.pathname.replace(/^\//, "");
  if (user.length === 0 || user === "postgres") {
    throw new Error("refusing database role");
  }
  if (["", "postgres", "template0", "template1"].includes(database)) {
    throw new Error("refusing database name");
  }
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  const value = env[key];
  if (!value) throw new Error(`missing configuration: ${key}`);
  return value;
}

function optionalClient(
  id: string | undefined,
  secret: string | undefined,
): OAuthClient | undefined {
  if (!id && !secret) return undefined;
  if (!id || !secret) return undefined;
  return { clientId: id, clientSecret: secret };
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  assertRuntimeEnv(env);
  const databaseUrl = required(env, "DATABASE_URL");
  assertSafeDatabaseUrl(databaseUrl);
  const kekRing = parseKekRing(required(env, "CONNECT_KEK_RING"));
  const kekVersion = Number(env.CONNECT_KEK_VERSION ?? "1");
  if (!Number.isInteger(kekVersion) || !kekRing.has(kekVersion)) {
    throw new Error("missing configuration: CONNECT_KEK_VERSION");
  }
  const roles = parseRoles(env.CONNECT_ROLES);
  const trust = parseTrust(required(env, "CONNECT_SERVICE_TRUST"), roles.report);
  if (trust.length === 0) throw new Error("missing configuration: CONNECT_SERVICE_TRUST");
  const ga4Portfolio = parseGa4Portfolio(env.CONNECT_GA4_PORTFOLIO);
  const intelligenceBindings = parseIntelligenceBindings(env.CONNECT_INTELLIGENCE_BINDINGS);
  if (
    ga4Portfolio &&
    intelligenceBindings.some((b) => b.connectionId === ga4Portfolio.connectionId)
  )
    throw new Error("invalid configuration: CONNECT_INTELLIGENCE_BINDINGS overlaps GA4");
  const allowlist = (env.CONNECT_RETURN_URL_ALLOWLIST ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return {
    port: numberEnv(env.PORT, 3000),
    databaseUrl,
    audience: env.CONNECT_AUDIENCE?.trim() || "hiai-connect",
    publicUrl: (env.CONNECT_PUBLIC_URL ?? "http://127.0.0.1:3000").replace(/\/$/, ""),
    kekRing,
    kekVersion,
    trust,
    returnUrlAllowlist: allowlist,
    upstreamTimeoutMs: numberEnv(env.CONNECT_UPSTREAM_TIMEOUT_MS, 15_000),
    refreshTimeoutMs: numberEnv(env.CONNECT_REFRESH_TIMEOUT_MS, 15_000),
    chatgptTimeoutMs: numberEnv(env.CONNECT_CHATGPT_TIMEOUT_MS, 20_000),
    buildSha: env.CONNECT_BUILD_SHA?.trim() || "unknown",
    refreshWorker: env.CONNECT_REFRESH_WORKER === "true",
    roles,
    serviceActions: parseServiceActions(env.CONNECT_SERVICE_ACTIONS, RESERVED_GROUPS),
    allowLiveWrites: env.CONNECT_ALLOW_LIVE_WRITES === "true",
    ...(env.CONNECT_LINKEDIN_VERSION ? { linkedinVersion: env.CONNECT_LINKEDIN_VERSION } : {}),
    appCredentials: {
      google: optionalClient(env.CONNECT_GOOGLE_CLIENT_ID, env.CONNECT_GOOGLE_CLIENT_SECRET),
      x: optionalClient(env.CONNECT_X_CLIENT_ID, env.CONNECT_X_CLIENT_SECRET),
      instagram: optionalClient(env.CONNECT_INSTAGRAM_APP_ID, env.CONNECT_INSTAGRAM_APP_SECRET),
      facebook: optionalClient(env.CONNECT_FACEBOOK_APP_ID, env.CONNECT_FACEBOOK_APP_SECRET),
      linkedin: optionalClient(env.CONNECT_LINKEDIN_CLIENT_ID, env.CONNECT_LINKEDIN_CLIENT_SECRET),
      threads: optionalClient(env.CONNECT_THREADS_APP_ID, env.CONNECT_THREADS_APP_SECRET),
      pinterest: optionalClient(env.CONNECT_PINTEREST_APP_ID, env.CONNECT_PINTEREST_APP_SECRET),
      tiktok: optionalClient(env.CONNECT_TIKTOK_CLIENT_KEY, env.CONNECT_TIKTOK_CLIENT_SECRET),
      youtube: optionalClient(env.CONNECT_YOUTUBE_CLIENT_ID, env.CONNECT_YOUTUBE_CLIENT_SECRET),
    },
    callbackRegistry: parseCallbackRegistry(env.CONNECT_CALLBACK_REGISTRY),
    ...(intelligenceBindings.length ? { intelligenceBindings } : {}),
    ...(ga4Portfolio ? { ga4Portfolio } : {}),
    external: parseExternal(env.CONNECT_EXTERNAL_CONNECTIONS),
    catalogExtra: jsonObject("CONNECT_CATALOG_EXTRA", env.CONNECT_CATALOG_EXTRA) ?? {},
  };
}

/** Replaces the names of the callers that carry a role. A missing role keeps its usual name. */
export function parseRoles(raw?: string): Roles {
  const value = jsonObject("CONNECT_ROLES", raw) ?? {};
  const roles = { ...DEFAULT_ROLES, ...value };
  const names: unknown[] = Object.values(roles);
  if (
    names.length !== 3 ||
    names.some((name) => typeof name !== "string" || !isServiceId(name)) ||
    new Set(names).size !== 3
  ) {
    throw new Error("invalid configuration: CONNECT_ROLES");
  }
  return roles;
}

function numberEnv(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error("invalid configuration number");
  }
  return parsed;
}

export function parseKekRing(raw: string): Map<number, Buffer> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("invalid configuration: CONNECT_KEK_RING");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid configuration: CONNECT_KEK_RING");
  }
  const ring = new Map<number, Buffer>();
  for (const [versionText, key] of Object.entries(parsed)) {
    const version = Number(versionText);
    if (!Number.isInteger(version) || version < 1 || typeof key !== "string") {
      throw new Error("invalid configuration: CONNECT_KEK_RING");
    }
    const buffer = Buffer.from(key, "base64");
    if (buffer.length !== 32) throw new Error("invalid configuration: CONNECT_KEK_RING");
    ring.set(version, buffer);
  }
  if (ring.size === 0) throw new Error("invalid configuration: CONNECT_KEK_RING");
  return ring;
}

export function parseTrust(raw: string, reportService = DEFAULT_ROLES.report): TrustEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("invalid configuration: CONNECT_SERVICE_TRUST");
  }
  if (!Array.isArray(parsed)) throw new Error("invalid configuration: CONNECT_SERVICE_TRUST");
  const entries: TrustEntry[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") {
      throw new Error("invalid configuration: CONNECT_SERVICE_TRUST");
    }
    const record = entry as Record<string, unknown>;
    const serviceId = record.serviceId;
    const issuer = record.issuer;
    const secret = record.secret;
    const scopes = record.scopes;
    if (typeof serviceId !== "string" || !isServiceId(serviceId)) {
      throw new Error("invalid configuration: CONNECT_SERVICE_TRUST");
    }
    if (typeof issuer !== "string" || issuer.length < 3) {
      throw new Error("invalid configuration: CONNECT_SERVICE_TRUST");
    }
    if (typeof secret !== "string" || secret.length < 16) {
      throw new Error("invalid configuration: CONNECT_SERVICE_TRUST");
    }
    if (
      !Array.isArray(scopes) ||
      scopes.some((scope) => typeof scope !== "string" || !isKnownScope(scope))
    ) {
      throw new Error("invalid configuration: CONNECT_SERVICE_TRUST");
    }
    const reportOnly = record.reportOnly;
    if (
      reportOnly !== undefined &&
      (reportOnly !== true ||
        serviceId !== reportService ||
        secret.length < 32 ||
        scopes.length !== 1 ||
        scopes[0] !== "operations.execute")
    ) {
      throw new Error("invalid configuration: CONNECT_SERVICE_TRUST");
    }
    entries.push({
      serviceId,
      issuer,
      secret,
      scopes: scopes as string[],
      ...(reportOnly === true ? { reportOnly: true } : {}),
    });
  }
  // Existing OAuth and project-grant lookups are by service. Keep exactly
  // one primary entry per service and return it before any secondary issuer.
  const primary = entries.filter((entry) => !entry.reportOnly);
  const secondary = entries.filter((entry) => entry.reportOnly);
  const reporter = primary.find((entry) => entry.serviceId === reportService);
  const services = new Set(primary.map((entry) => entry.serviceId));
  const issuers = new Set(entries.map((entry) => entry.issuer));
  if (
    services.size !== primary.length ||
    issuers.size !== entries.length ||
    secondary.length > 1 ||
    secondary.some(
      (extra) =>
        !reporter?.scopes.includes("operations.execute") ||
        primary.some((entry) => entry.secret === extra.secret),
    )
  ) {
    throw new Error("invalid configuration: CONNECT_SERVICE_TRUST");
  }
  return [...primary, ...secondary];
}

export async function resolveBuildSha(explicit: string | undefined): Promise<string> {
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  return "unknown";
}

export function missingOptionalProviders(config: AppConfig): string[] {
  return ACTIVE_OAUTH_PROVIDERS.filter((provider) => !config.appCredentials[provider]);
}

export function startupMessage(error: unknown): string {
  if (error instanceof Error) {
    if (
      error.message.startsWith("refusing ") ||
      error.message.startsWith("invalid ") ||
      error.message.startsWith("missing configuration")
    ) {
      return error.message;
    }
  }
  if (error instanceof HttpError) return error.code;
  return "startup_failed";
}
