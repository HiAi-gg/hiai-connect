export const SOCIAL_OAUTH_PROVIDERS = [
  "instagram",
  "facebook",
  "linkedin",
  "threads",
  "pinterest",
  "tiktok",
  "youtube",
] as const;

export type SocialOauthProvider = (typeof SOCIAL_OAUTH_PROVIDERS)[number];

export const INSTAGRAM_GRAPH_VERSION = "v22.0";
export const INSTAGRAM_GRAPH_ORIGIN = "https://graph.instagram.com";
/** Insights use an older version of the API than publishing. */
export const INSTAGRAM_INSIGHTS_VERSION = "v19.0";
export const FACEBOOK_GRAPH_ORIGIN = "https://graph.facebook.com";
export const FACEBOOK_GRAPH_VERSION = "v27.0";
export const INSTAGRAM_INSIGHT_METRICS = [
  "impressions",
  "reach",
  "engagement",
  "likes",
  "comments",
  "shares",
  "saved",
] as const;
export const THREADS_GRAPH_ORIGIN = "https://graph.threads.net";
export const LINKEDIN_ORIGIN = "https://api.linkedin.com";
export const LINKEDIN_TOKEN_URL = "https://www.linkedin.com/oauth/v2/accessToken";
export const PINTEREST_ORIGIN = "https://api.pinterest.com";
export const TIKTOK_ORIGIN = "https://open.tiktokapis.com";
export const YOUTUBE_UPLOAD_ORIGIN = "https://www.googleapis.com";

export type TokenAuth = "body" | "basic";

export type SocialPlatform = {
  authUrl: string;
  tokenUrl: string;
  scopes: readonly string[];
  /** Allowed when asked for by name. */
  more?: readonly string[];
  scopeJoin: "," | " ";
  tokenAuth: TokenAuth;
  clientParam: "client_id" | "client_key";
  refreshable: boolean;
};

export const SOCIAL_PLATFORMS: Record<SocialOauthProvider, SocialPlatform> = {
  instagram: {
    authUrl: "https://www.instagram.com/oauth/authorize",
    tokenUrl: "https://api.instagram.com/oauth/access_token",
    scopes: ["instagram_business_basic", "instagram_business_content_publish"],
    scopeJoin: ",",
    tokenAuth: "body",
    clientParam: "client_id",
    refreshable: true,
  },
  facebook: {
    authUrl: "https://www.facebook.com/v27.0/dialog/oauth",
    tokenUrl: "https://graph.facebook.com/v27.0/oauth/access_token",
    scopes: ["pages_manage_posts", "pages_read_engagement", "pages_show_list"],
    scopeJoin: " ",
    tokenAuth: "body",
    clientParam: "client_id",
    refreshable: true,
  },
  linkedin: {
    authUrl: "https://www.linkedin.com/oauth/v2/authorization",
    tokenUrl: LINKEDIN_TOKEN_URL,
    scopes: ["openid", "profile", "w_member_social"],
    more: [
      "r_basicprofile",
      "rw_organization_admin",
      "w_organization_social",
      "r_organization_social",
    ],
    scopeJoin: " ",
    tokenAuth: "body",
    clientParam: "client_id",
    refreshable: true,
  },
  threads: {
    authUrl: "https://threads.com/oauth/authorize",
    tokenUrl: "https://graph.threads.net/oauth/access_token",
    scopes: ["threads_basic", "threads_content_publish", "threads_manage_insights"],
    scopeJoin: " ",
    tokenAuth: "body",
    clientParam: "client_id",
    refreshable: true,
  },
  pinterest: {
    authUrl: "https://www.pinterest.com/oauth/",
    tokenUrl: "https://api.pinterest.com/v5/oauth/token",
    scopes: ["boards:read", "boards:write", "pins:read", "pins:write", "user_accounts:read"],
    scopeJoin: ",",
    tokenAuth: "basic",
    clientParam: "client_id",
    refreshable: true,
  },
  tiktok: {
    authUrl: "https://www.tiktok.com/v2/auth/authorize/",
    tokenUrl: "https://open.tiktokapis.com/v2/oauth/token/",
    scopes: ["user.info.basic", "video.publish", "video.list"],
    scopeJoin: ",",
    tokenAuth: "body",
    clientParam: "client_key",
    refreshable: true,
  },
  youtube: {
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    scopes: [
      "https://www.googleapis.com/auth/youtube.upload",
      "https://www.googleapis.com/auth/youtube.force-ssl",
      "https://www.googleapis.com/auth/youtube.readonly",
    ],
    scopeJoin: " ",
    tokenAuth: "body",
    clientParam: "client_id",
    refreshable: true,
  },
};

export function isSocialOauthProvider(value: string): value is SocialOauthProvider {
  return (SOCIAL_OAUTH_PROVIDERS as readonly string[]).includes(value);
}

export function socialScopeAllowlist(provider: string): readonly string[] {
  if (!isSocialOauthProvider(provider)) return [];
  return [...SOCIAL_PLATFORMS[provider].scopes, ...(SOCIAL_PLATFORMS[provider].more ?? [])];
}
