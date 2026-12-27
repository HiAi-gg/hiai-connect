import type { AppConfig } from "../config.js";
import {
  isOauthProvider,
  isServiceId,
  type OauthProvider,
  type ServiceId,
} from "../providers/catalog.js";

export type RegisteredCallback = {
  serviceId: ServiceId;
  projectId: string;
  provider: OauthProvider;
  callbackUrl: string;
};

export function centralCallbackUrl(publicUrl: string, provider: string): string {
  return `${publicUrl.replace(/\/$/, "")}/api/v1/oauth/${provider}/callback`;
}

export function centralCallbackPath(provider: string): string {
  return `/api/v1/oauth/${provider}/callback`;
}

export function storedCallbackPath(
  publicUrl: string,
  provider: string,
  redirectUri: string,
): string {
  if (redirectUri === centralCallbackUrl(publicUrl, provider)) return centralCallbackPath(provider);
  return redirectUri;
}

export function registeredCallback(
  config: Pick<AppConfig, "callbackRegistry">,
  serviceId: string,
  projectId: string,
  provider: string,
): string | null {
  const entry = config.callbackRegistry.find(
    (candidate) =>
      candidate.serviceId === serviceId &&
      candidate.projectId === projectId &&
      candidate.provider === provider,
  );
  return entry?.callbackUrl ?? null;
}

export function resolveRedirectUri(
  config: Pick<AppConfig, "publicUrl" | "callbackRegistry">,
  serviceId: string,
  projectId: string,
  provider: string,
): string {
  return (
    registeredCallback(config, serviceId, projectId, provider) ??
    centralCallbackUrl(config.publicUrl, provider)
  );
}

export function matchCallbackUrl(
  config: Pick<AppConfig, "publicUrl" | "callbackRegistry">,
  serviceId: string,
  projectId: string | null,
  provider: string,
  callbackUrl: string,
): "central" | "registered" | "mismatch" {
  if (callbackUrl === centralCallbackUrl(config.publicUrl, provider)) return "central";
  if (!projectId) return "mismatch";
  const registered = registeredCallback(config, serviceId, projectId, provider);
  if (registered && callbackUrl === registered) return "registered";
  return "mismatch";
}

export function parseCallbackRegistry(raw: string | undefined): RegisteredCallback[] {
  if (!raw || raw.trim().length === 0) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("invalid configuration: CONNECT_CALLBACK_REGISTRY");
  }
  if (!Array.isArray(parsed)) throw new Error("invalid configuration: CONNECT_CALLBACK_REGISTRY");
  const entries: RegisteredCallback[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("invalid configuration: CONNECT_CALLBACK_REGISTRY");
    }
    const record = entry as Record<string, unknown>;
    const serviceId = record.serviceId;
    const projectId = record.projectId;
    const provider = record.provider;
    const callbackUrl = record.callbackUrl;
    if (typeof serviceId !== "string" || !isServiceId(serviceId)) {
      throw new Error("invalid configuration: CONNECT_CALLBACK_REGISTRY");
    }
    if (typeof projectId !== "string" || !/^[A-Za-z0-9._:-]{1,80}$/.test(projectId)) {
      throw new Error("invalid configuration: CONNECT_CALLBACK_REGISTRY");
    }
    if (typeof provider !== "string" || !isOauthProvider(provider)) {
      throw new Error("invalid configuration: CONNECT_CALLBACK_REGISTRY");
    }
    if (typeof callbackUrl !== "string" || !isExactCallbackUrl(callbackUrl, provider)) {
      throw new Error("invalid configuration: CONNECT_CALLBACK_REGISTRY");
    }
    entries.push({ serviceId, projectId, provider, callbackUrl });
  }
  const keys = new Set(
    entries.map((entry) => `${entry.serviceId}\n${entry.projectId}\n${entry.provider}`),
  );
  if (keys.size !== entries.length) {
    throw new Error("invalid configuration: CONNECT_CALLBACK_REGISTRY");
  }
  return entries;
}

function isExactCallbackUrl(value: string, provider: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) return false;
  if (parsed.username || parsed.password || parsed.hash || parsed.search) return false;
  return parsed.pathname === centralCallbackPath(provider);
}
