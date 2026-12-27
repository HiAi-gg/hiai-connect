import type { BoundResources, CredentialBlob } from "../db/types.js";
import { HttpError } from "../errors.js";
import { rejectUnknown } from "../http/body.js";
import type { OutboundRequest } from "../http/transport.js";
import { GOOGLE_ADS_ORIGIN, ROLES } from "../providers/catalog.js";
import type { Ga4Portfolio } from "./ga4-portfolio.js";

export const SEARCH_SCOPE = "https://www.googleapis.com/auth/webmasters.readonly";
export const ADS_SCOPE = "https://www.googleapis.com/auth/adwords";
export const MI_OPS = [
  "search_console.query",
  "google_ads.keyword_ideas",
  "google_ads.keyword_volume",
] as const;
export type IntelligenceBinding = { projectId: string; connectionId: string } & (
  | { hostname: string; siteUrl: string }
  | { customerId: string; loginCustomerId?: string }
);
export function intelligenceOnly(scopes: readonly string[], scope: string): boolean {
  return scopes.length === 1 && scopes[0] === scope;
}
export function parseIntelligenceBindings(raw?: string): IntelligenceBinding[] {
  const bad = () => new Error("invalid configuration: CONNECT_INTELLIGENCE_BINDINGS");
  if (!raw?.trim()) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw bad();
  }
  if (!Array.isArray(data) || data.length > 2000) throw bad();
  const keys = new Set<string>();
  const typeById = new Map<string, string>();
  for (const item of data) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw bad();
    for (const name of ["projectId", "connectionId"])
      if (typeof item[name] !== "string" || !/^[A-Za-z0-9._:-]{1,80}$/.test(item[name]))
        throw bad();
    const isSearch = "hostname" in item;
    const fields = isSearch ? ["hostname", "siteUrl"] : ["customerId", "loginCustomerId"];
    if (Object.keys(item).some((k) => !["projectId", "connectionId", ...fields].includes(k)))
      throw bad();
    if (isSearch) {
      const h = item.hostname;
      if (
        typeof h !== "string" ||
        h.length > 253 ||
        !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(h) ||
        ![`sc-domain:${h}`, `https://${h}/`].includes(item.siteUrl)
      )
        throw bad();
    } else {
      for (const name of ["customerId", ...("loginCustomerId" in item ? ["loginCustomerId"] : [])])
        if (typeof item[name] !== "string" || !/^\d{10}$/.test(item[name])) throw bad();
    }
    const key = JSON.stringify([item.projectId, item.connectionId]);
    const kind = isSearch ? "search" : "ads";
    if (
      keys.has(key) ||
      (typeById.has(item.connectionId) && typeById.get(item.connectionId) !== kind)
    )
      throw bad();
    typeById.set(item.connectionId, kind);
    keys.add(key);
  }
  return data;
}

export function intelligenceBinding(
  bindings: readonly IntelligenceBinding[],
  serviceId: string,
  input: {
    operation: string;
    projectId: string;
    connectionId: string;
    payload: Record<string, unknown>;
  },
  portfolio?: Ga4Portfolio,
): BoundResources | undefined {
  const found = bindings.filter((b) => b.connectionId === input.connectionId);
  const op = MI_OPS.find((e) => e === input.operation);
  if (!op && found.length === 0) return;
  const b = found.find((x) => x.projectId === input.projectId);
  if (!b || !op || serviceId !== ROLES.report) throw new HttpError(403, "resource_not_granted");
  if (op === "search_console.query") {
    if (!("hostname" in b) || input.payload.expectedHostname !== b.hostname)
      throw new HttpError(403, "resource_not_granted");
    // Only a domain property covers both names. A URL prefix stays exact.
    const alias = `www.${b.hostname}`;
    const paired =
      b.siteUrl === `sc-domain:${b.hostname}` &&
      !b.hostname.startsWith("www.") &&
      !bindings.some((x) => "hostname" in x && x.hostname === alias) &&
      portfolio?.bindings.some(
        (x) =>
          x.projectId === b.projectId && x.hostname === b.hostname && x.aliases.includes(alias),
      );
    return {
      hostFilter: b.hostname,
      searchProperty: b.siteUrl,
      hostAliases: paired ? [alias] : [],
    };
  }
  if (!("customerId" in b) || input.payload.customerId !== b.customerId)
    throw new HttpError(403, "resource_not_granted");
  return {
    customerId: b.customerId,
    ...(b.loginCustomerId ? { loginCustomerId: b.loginCustomerId } : {}),
  };
}

function invalid(): never {
  throw new HttpError(400, "invalid_payload");
}
function date(value: unknown) {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d\d-\d\d$/.test(value)) invalid();
  const d = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(d) || new Date(d).toISOString().slice(0, 10) !== value) invalid();
  return d;
}
function text(value: unknown, max: number): string {
  if (
    typeof value !== "string" ||
    value.length > max ||
    Array.from(value).some((c) => c.charCodeAt(0) < 32) ||
    !value.trim()
  )
    invalid();
  return value.trim();
}
export function intelligenceRequest(input: {
  operation: string;
  payload: Record<string, unknown>;
  bound: BoundResources;
  credential: CredentialBlob;
  config: { upstreamTimeoutMs: number };
}): OutboundRequest {
  const { operation, payload: p, bound, credential, config } = input;
  if (credential.kind !== "oauth" || !credential.accessToken)
    throw new HttpError(409, "credential_missing");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${credential.accessToken}`,
    "content-type": "application/json",
    accept: "application/json",
  };
  const post = (url: string, body: unknown): OutboundRequest => ({
    url,
    method: "POST",
    body: JSON.stringify(body),
    allowedHosts: [new URL(url).host],
    headers,
    timeoutMs: config.upstreamTimeoutMs,
  });
  const limit = p.limit === undefined ? 50 : p.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100) invalid();
  if (operation === "search_console.query") {
    rejectUnknown(p, ["expectedHostname", "startDate", "endDate", "limit", "query", "country"]);
    if (!bound.hostFilter || !bound.searchProperty || bound.hostFilter !== p.expectedHostname)
      throw new HttpError(403, "resource_not_granted");
    const span = date(p.endDate) - date(p.startDate);
    if (span < 0 || span >= 366 * 86400000) invalid();
    const filters = [
      {
        dimension: "page",
        operator: "includingRegex",
        expression:
          "^https?://" +
          (bound.hostAliases?.includes(`www.${bound.hostFilter}`) &&
          bound.searchProperty === `sc-domain:${bound.hostFilter}`
            ? "(www\\.)?"
            : "") +
          bound.hostFilter.replaceAll(".", "\\.") +
          "/",
      },
    ];
    if (p.query !== undefined)
      filters.push({ dimension: "query", operator: "contains", expression: text(p.query, 160) });
    if (p.country !== undefined) {
      if (typeof p.country !== "string" || !/^[a-zA-Z]{3}$/.test(p.country)) invalid();
      filters.push({
        dimension: "country",
        operator: "equals",
        expression: p.country.toLowerCase(),
      });
    }
    return post(
      "https://www.googleapis.com/webmasters/v3/sites/" +
        encodeURIComponent(bound.searchProperty) +
        "/searchAnalytics/query",
      {
        startDate: p.startDate,
        endDate: p.endDate,
        dimensions: ["query"],
        rowLimit: limit,
        type: "web",
        dataState: "final",
        dimensionFilterGroups: [{ groupType: "and", filters }],
      },
    );
  }
  const ideas = operation === "google_ads.keyword_ideas";
  if (!ideas && operation !== "google_ads.keyword_volume") invalid();
  rejectUnknown(p, ["customerId", "keywords", "languageId", "geoTargetId", "limit"]);
  if (!bound.customerId || p.customerId !== bound.customerId)
    throw new HttpError(403, "resource_not_granted");
  if (bound.loginCustomerId) headers["login-customer-id"] = bound.loginCustomerId;
  for (const id of [p.geoTargetId, p.languageId])
    if (typeof id !== "string" || !/^[1-9]\d{0,9}$/.test(id)) invalid();
  if (!Array.isArray(p.keywords) || !p.keywords.length || p.keywords.length > (ideas ? 20 : 100))
    invalid();
  const keywords = [...new Set(p.keywords.map((k) => text(k, 80)))];
  return post(
    GOOGLE_ADS_ORIGIN +
      "/v26/customers/" +
      bound.customerId +
      ":" +
      (ideas ? "generateKeywordIdeas" : "generateKeywordHistoricalMetrics"),
    {
      keywordPlanNetwork: "GOOGLE_SEARCH",
      language: `languageConstants/${p.languageId}`,
      geoTargetConstants: [`geoTargetConstants/${p.geoTargetId}`],
      includeAdultKeywords: false,
      ...(ideas ? { keywordSeed: { keywords }, pageSize: limit } : { keywords }),
    },
  );
}

// Ads v26 uses Cloud project access. Explorer denials can still carry the legacy enum.
// Only map structured Google API status details, never forward provider text.
export function keywordDenial(response: { status: number; bodyText: string }): void {
  if (response.status !== 403 && response.status !== 400) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.bodyText);
  } catch {
    return;
  }
  const details = (parsed as { error?: { details?: unknown } } | null)?.error?.details;
  if (!Array.isArray(details)) return;
  for (const detail of details) {
    if (detail?.reason === "SERVICE_DISABLED") throw new HttpError(403, "google_ads_api_disabled");
    if (!Array.isArray(detail?.errors)) continue;
    for (const entry of detail.errors) {
      const code = entry?.errorCode?.authorizationError;
      if (
        code === "DEVELOPER_TOKEN_NOT_APPROVED" ||
        code === "CLOUD_PROJECT_NOT_APPROVED_FOR_PRODUCTION" ||
        code === "SERVICE_ACCESS_DENIED"
      )
        throw new HttpError(403, "google_ads_basic_keyword_research_required");
    }
  }
}
