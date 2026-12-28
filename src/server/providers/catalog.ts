import { REST_PROVIDERS } from "../operations/rest.js";
import { SOCIAL_OAUTH_PROVIDERS } from "./social.js";

export type ServiceId = string;

/** Any name can call the server. Three callers also carry a role, see CONNECT_ROLES. */
export type Roles = {
  /** Manages projects, grants, rules and approvals. */
  manage: ServiceId;
  /** The only caller that may publish to social networks. */
  publish: ServiceId;
  /** Reads analytics through the shared Google connections. */
  report: ServiceId;
};
export const DEFAULT_ROLES: Roles = { manage: "admin", publish: "post", report: "marketing" };

export const GA4_PORTFOLIO_DISCOVER_SCOPE = "ga4.portfolio.discover";

export const KNOWN_SCOPES = [
  "connections.read",
  "connections.write",
  "connections.revoke",
  "oauth.start",
  "operations.execute",
  GA4_PORTFOLIO_DISCOVER_SCOPE,
  "import.plan",
  "import.execute",
  "projects.read",
  "projects.write",
  "operations.execute:ads.write",
  "operations.execute:ga4.write",
  "operations.execute:gtm.write",
  "operations.execute:publish",
  "operations.execute:write",
  "control.read",
  "control.write",
  "approvals.decide",
  "actions.submit",
] as const;

export type KnownScope = (typeof KNOWN_SCOPES)[number];

export const ACTIVE_OAUTH_PROVIDERS = ["google", "x", ...SOCIAL_OAUTH_PROVIDERS] as const;
export type OauthProvider = (typeof ACTIVE_OAUTH_PROVIDERS)[number];

export const ACTIVE_CONNECTION_PROVIDERS = [
  "google",
  "x",
  "chatgpt_ads",
  "google_ads",
  "ga4",
  "telegram",
  "sociavault",
  "hikerapi",
  "youtube_data",
  "bluesky",
  ...Object.keys(REST_PROVIDERS),
  ...SOCIAL_OAUTH_PROVIDERS,
];

export const PENDING_PROVIDERS = [
  "gtm",
  "x-post",
  "umami",
  "awin",
  "impact",
  "trade_coffee",
  "amazon_associates",
  "travelpayouts",
  "tradedoubler",
  "shareasale",
] as const;

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const X_TOKEN_URL = "https://api.x.com/2/oauth2/token";
export const X_REVOKE_URL = "https://api.x.com/2/oauth2/revoke";
export const X_AUTHORIZE_URL = "https://x.com/i/oauth2/authorize";
export const CHATGPT_ADS_ORIGIN = "https://api.ads.openai.com";
export const CHATGPT_ADS_BASE = `${CHATGPT_ADS_ORIGIN}/v1`;
export const GOOGLE_ADS_ORIGIN = "https://googleads.googleapis.com";
export const GOOGLE_ADS_VERSION = "v23";
export const GA4_ADMIN_ORIGIN = "https://analyticsadmin.googleapis.com";
export const GA4_DATA_ORIGIN = "https://analyticsdata.googleapis.com";
export const X_API_ORIGIN = "https://api.x.com";
export const TELEGRAM_ORIGIN = "https://api.telegram.org";
export const SOCIAVAULT_ORIGIN = "https://api.sociavault.com";
export const HIKER_ORIGIN = "https://api.hikerapi.com";
export const YOUTUBE_ORIGIN = "https://www.googleapis.com";

export const GOOGLE_SCOPE_ALLOWLIST = [
  "https://www.googleapis.com/auth/webmasters.readonly",
  "https://www.googleapis.com/auth/adwords",
  "https://www.googleapis.com/auth/analytics.readonly",
  "https://www.googleapis.com/auth/analytics.edit",
  "openid",
  "email",
] as const;

export const X_SCOPE_ALLOWLIST = [
  "tweet.read",
  "tweet.write",
  "users.read",
  "offline.access",
  "media.write",
] as const;

export const CHATGPT_OPERATIONS = {
  "chatgpt_ads.ad_account": { path: "/ad_account", limit: false },
  "chatgpt_ads.campaigns": { path: "/campaigns", limit: true },
  "chatgpt_ads.conversions_pixels": { path: "/conversions/pixels", limit: false },
  "chatgpt_ads.conversions_event_settings": { path: "/conversions/event_settings", limit: true },
  "chatgpt_ads.ad_account_spend_limit_windows": {
    path: "/ad_account/spend_limit_windows",
    limit: false,
  },
} as const;

export type ChatGptOperationName = keyof typeof CHATGPT_OPERATIONS;

export const IMPLEMENTED_OPERATIONS = Object.keys(CHATGPT_OPERATIONS) as ChatGptOperationName[];

export function isServiceId(value: string): boolean {
  return /^[a-z][a-z0-9-]{0,31}$/.test(value);
}

export function isOauthProvider(value: string): value is OauthProvider {
  return (ACTIVE_OAUTH_PROVIDERS as readonly string[]).includes(value);
}

export function isPendingProvider(value: string): boolean {
  return (PENDING_PROVIDERS as readonly string[]).includes(value);
}

export function mappedAuthKind(provider: string): "api_key" | "authorized_user" | "oauth" {
  if (
    provider === "chatgpt_ads" ||
    provider === "telegram" ||
    provider === "sociavault" ||
    provider === "hikerapi" ||
    provider === "youtube_data" ||
    provider === "bluesky" ||
    Object.hasOwn(REST_PROVIDERS, provider)
  ) {
    return "api_key";
  }
  if (provider === "google_ads" || provider === "ga4") return "authorized_user";
  return "oauth";
}

export function isKnownScope(value: string): value is KnownScope {
  return (KNOWN_SCOPES as readonly string[]).includes(value);
}
