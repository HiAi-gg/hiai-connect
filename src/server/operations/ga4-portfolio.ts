import { HttpError } from "../errors.js";
import type { FetchImpl } from "../http/transport.js";
import { ROLES } from "../providers/catalog.js";

type Binding = {
  projectId: string;
  propertyId: string;
  hostname: string;
  aliases: string[];
};

export type Ga4Portfolio = {
  connectionId: string;
  ownerId: string;
  bindings: Binding[];
};

function validHostname(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 253 &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(value)
  );
}

export function parseGa4Portfolio(raw: string | undefined): Ga4Portfolio | undefined {
  if (!raw?.trim()) return undefined;
  const invalid = () => new Error("invalid configuration: CONNECT_GA4_PORTFOLIO");
  let value: Ga4Portfolio;
  try {
    value = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (
    !value ||
    typeof value.connectionId !== "string" ||
    !/^[A-Za-z0-9._:-]{1,80}$/.test(value.connectionId) ||
    typeof value.ownerId !== "string" ||
    !/^[A-Za-z0-9._:-]{1,200}$/.test(value.ownerId) ||
    !Array.isArray(value.bindings) ||
    value.bindings.length > 200
  ) {
    throw invalid();
  }
  const hosts = new Set<string>();
  for (const binding of value.bindings) {
    if (
      !binding ||
      typeof binding.projectId !== "string" ||
      !/^[A-Za-z0-9._:-]{1,80}$/.test(binding.projectId) ||
      typeof binding.propertyId !== "string" ||
      !/^[1-9]\d{0,19}$/.test(binding.propertyId) ||
      !validHostname(binding.hostname) ||
      !Array.isArray(binding.aliases) ||
      binding.aliases.length > 10
    ) {
      throw invalid();
    }
    for (const host of [binding.hostname, ...binding.aliases]) {
      if (!validHostname(host) || hosts.has(host)) throw invalid();
      hosts.add(host);
    }
  }
  return value;
}

export function portfolioBinding(
  portfolio: Ga4Portfolio | undefined,
  serviceId: string,
  input: {
    connectionId: string;
    projectId: string;
    operation: string;
    payload: Record<string, unknown>;
  },
): Binding | undefined {
  if (!portfolio || portfolio.connectionId !== input.connectionId) return undefined;
  if (serviceId !== ROLES.report || input.operation !== "ga4.run_report") {
    throw new HttpError(403, "resource_not_granted");
  }
  const binding = portfolio.bindings.find(
    (candidate) =>
      candidate.projectId === input.projectId &&
      candidate.propertyId === input.payload.propertyId &&
      candidate.hostname === input.payload.expectedHostname,
  );
  if (!binding) throw new HttpError(403, "resource_not_granted");
  return binding;
}

const ADMIN_ORIGIN = "https://analyticsadmin.googleapis.com";

export function discoveryInput(input: Record<string, unknown>) {
  const { propertyId, pageToken } = input;
  if (
    Object.keys(input).some((key) => key !== "propertyId" && key !== "pageToken") ||
    (propertyId !== undefined &&
      (typeof propertyId !== "string" || !/^[1-9]\d{0,19}$/.test(propertyId))) ||
    (pageToken !== undefined && (typeof pageToken !== "string" || pageToken.length > 4096))
  ) {
    throw new HttpError(400, "invalid_payload");
  }
  return { propertyId, pageToken };
}

export async function discoverGa4(
  fetchImpl: FetchImpl,
  accessToken: string,
  input: Record<string, unknown>,
  fence: { prepare(): Promise<void>; release(): Promise<void> },
  timeoutMs: number,
) {
  const { propertyId, pageToken } = discoveryInput(input);
  const url = new URL(
    propertyId ? `/v1beta/properties/${propertyId}/dataStreams` : "/v1beta/accountSummaries",
    ADMIN_ORIGIN,
  );
  url.searchParams.set("pageSize", "100");
  if (typeof pageToken === "string") url.searchParams.set("pageToken", pageToken);
  await fence.prepare();
  let response: Response;
  try {
    const pending = fetchImpl(url, {
      headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    await fence.release();
    response = await pending;
  } catch {
    throw new HttpError(502, "upstream_unreachable");
  }
  if (!response.ok)
    throw new HttpError(
      response.status === 403 ? 403 : response.status === 429 ? 429 : 502,
      response.status === 403
        ? "upstream_forbidden"
        : response.status === 429
          ? "rate_limited"
          : "upstream_status",
    );
  let body: Record<string, unknown>;
  try {
    const parsed = await response.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("invalid response");
    body = parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(502, "upstream_invalid_json");
  }
  const nextPageToken =
    typeof body.nextPageToken === "string" && body.nextPageToken.length <= 4096
      ? body.nextPageToken
      : null;
  if (propertyId) {
    const streams: Array<{ name: string; hostname: string; measurementId: string | null }> = [];
    for (const row of Array.isArray(body.dataStreams) ? body.dataStreams : []) {
      if (
        row?.type !== "WEB_DATA_STREAM" ||
        typeof row.name !== "string" ||
        !row.name.startsWith(`properties/${propertyId}/dataStreams/`)
      )
        continue;
      try {
        const u = new URL(row.webStreamData?.defaultUri);
        if ((u.protocol !== "https:" && u.protocol !== "http:") || !validHostname(u.hostname))
          continue;
        const measurementId = row.webStreamData?.measurementId;
        streams.push({
          name: row.name,
          hostname: u.hostname,
          measurementId: typeof measurementId === "string" ? measurementId : null,
        });
      } catch {
        // A web stream without a valid default URI cannot confirm a domain binding.
      }
    }
    return { propertyId, streams, nextPageToken };
  }
  const properties: Array<{ propertyId: string; name: string }> = [];
  for (const account of Array.isArray(body.accountSummaries) ? body.accountSummaries : []) {
    for (const row of Array.isArray(account?.propertySummaries) ? account.propertySummaries : []) {
      const match =
        typeof row?.property === "string"
          ? /^properties\/([1-9]\d{0,19})$/.exec(row.property)
          : null;
      if (match?.[1])
        properties.push({
          propertyId: match[1],
          name: typeof row.displayName === "string" ? row.displayName : "",
        });
    }
  }
  return { properties, nextPageToken };
}
