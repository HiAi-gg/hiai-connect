import type { OAuthClient } from "../config.js";
import { HttpError } from "../errors.js";
import { classifyHttpStatus, sendWithRetry, type TransportDeps } from "../http/transport.js";
import { FACEBOOK_GRAPH_ORIGIN, FACEBOOK_GRAPH_VERSION } from "../providers/social.js";

type Tokens = {
  accessToken: string;
  refreshToken?: string;
  expiresIn: number;
  scope: string | null;
};

/**
 * Meta first returns a token for about an hour. This changes it for a token of about 60 days,
 * which can be renewed. For Facebook it then takes the token of the bound page.
 */
export async function longLived(
  provider: string,
  tokens: Tokens,
  client: OAuthClient,
  accountId: string | undefined,
  transport: TransportDeps,
  timeoutMs: number,
): Promise<Tokens> {
  const get = async (target: string, params: Record<string, string>, bearer?: string) => {
    const url = new URL(target);
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    const response = await sendWithRetry(
      {
        url: url.toString(),
        method: "GET",
        headers: {
          accept: "application/json",
          ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
        },
        timeoutMs,
        allowedHosts: [url.host],
        logPath: url.pathname,
      },
      transport,
      [],
    );
    if (response.status !== 200) throw classifyHttpStatus(response.status);
    const body = parse(response.bodyText);
    if (typeof body?.access_token !== "string" || !body.access_token) {
      throw new HttpError(502, "upstream_invalid_response", "upstream_invalid_response");
    }
    return {
      accessToken: body.access_token,
      expiresIn: typeof body.expires_in === "number" ? body.expires_in : 60 * 86_400,
    };
  };
  if (provider === "instagram" || provider === "threads") {
    const next = await get(
      provider === "instagram"
        ? "https://graph.instagram.com/access_token"
        : "https://graph.threads.net/access_token",
      {
        grant_type: provider === "instagram" ? "ig_exchange_token" : "th_exchange_token",
        client_secret: client.clientSecret,
        access_token: tokens.accessToken,
      },
    );
    return { ...next, refreshToken: next.accessToken, scope: tokens.scope };
  }
  if (provider === "facebook") {
    const graph = `${FACEBOOK_GRAPH_ORIGIN}/${FACEBOOK_GRAPH_VERSION}`;
    const user = await get(`${graph}/oauth/access_token`, {
      grant_type: "fb_exchange_token",
      client_id: client.clientId,
      client_secret: client.clientSecret,
      fb_exchange_token: tokens.accessToken,
    });
    if (!accountId) return { ...user, refreshToken: user.accessToken, scope: tokens.scope };
    if (!/^\d{1,32}$/.test(accountId)) throw new HttpError(409, "resource_not_bound");
    const page = await get(`${graph}/${accountId}`, { fields: "access_token" }, user.accessToken);
    return {
      accessToken: page.accessToken,
      refreshToken: page.accessToken,
      expiresIn: user.expiresIn,
      scope: tokens.scope,
    };
  }
  return tokens;
}

function parse(text: string): { access_token?: unknown; expires_in?: unknown } | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
