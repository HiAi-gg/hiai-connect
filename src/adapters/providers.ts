import type { Access } from "../core/types.js";
import { ConnectError } from "../core/validate.js";
import type { AppConfig, OAuthClient } from "../server/config.js";
import type { BoundResources, CredentialBlob } from "../server/db/types.js";
import { HttpError } from "../server/errors.js";
import { operationAccess } from "../server/gate/actions.js";
import { sendWithRetry } from "../server/http/transport.js";
import {
  authorizeUrl,
  exchangeCode,
  parseTokenResponse,
  unwrapInstagramToken,
} from "../server/oauth/flow.js";
import { longLived } from "../server/oauth/long-lived.js";
import { BLUESKY_HANDLE } from "../server/operations/bluesky.js";
import { executeChatGpt, isChatGptOperation } from "../server/operations/chatgpt.js";
import { executeFixedSequence } from "../server/operations/fixed.js";
import { REST_PROVIDERS } from "../server/operations/rest.js";
import { LINKEDIN_AUTHOR, type SocialDeps } from "../server/operations/social-exec.js";
import type { OauthProvider } from "../server/providers/catalog.js";
import { X_SCOPE_ALLOWLIST } from "../server/providers/catalog.js";
import { SOCIAL_PLATFORMS } from "../server/providers/social.js";
import { buildRefreshRequest } from "../server/refresh/refresh.js";
import type { Adapter, Operation, SignIn } from "./types.js";
import { AdapterError } from "./types.js";

/** What is stored, encrypted, for an account that was connected by signing in. */
type Secret = {
  clientId?: string;
  clientSecret?: string;
  developerToken?: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
};

type Shape = Record<string, unknown>;

type Spec = {
  title: string;
  /** Name of the input field that carries the bound resource. */
  field?: string;
  hint?: string;
  pattern?: RegExp;
  bind(resource: string): BoundResources;
  /** The provider in the shared code when it differs from the adapter id. */
  sign?: { provider: OauthProvider; scopes: readonly string[]; developerToken?: true };
  check: { operation: string; input?: () => Shape } | null;
  operations: Record<string, { description: string; input: string }>;
};

const TIMEOUT_MS = 30_000;
const account = (id: string): BoundResources => ({ accountId: id });
const DIGITS = /^\d{1,32}$/;
const social = (provider: keyof typeof SOCIAL_PLATFORMS) => ({
  provider,
  scopes: SOCIAL_PLATFORMS[provider].scopes,
});
const google = (scope: string) => ({
  provider: "google" as const,
  scopes: [`https://www.googleapis.com/auth/${scope}`],
});
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);

/** Input is written as names: `name?` is optional, `:list`, `:objects` and `:number` set the type. */
const SPECS: Record<string, Spec> = {
  ga4: {
    title: "Google Analytics",
    field: "property",
    hint: "Property number, for example 123456789",
    pattern: /^\d{1,20}$/,
    bind: (propertyId) => ({ propertyId }),
    sign: google("analytics.readonly"),
    check: { operation: "ga4.get_property_details" },
    operations: {
      "ga4.run_report": {
        description: "Run a report",
        input: "metrics:list dimensions?:list dateRanges?:objects",
      },
      "ga4.run_realtime_report": {
        description: "Read the last 30 minutes",
        input: "metrics:list dimensions?:list",
      },
      "ga4.get_property_details": { description: "Read the property settings", input: "" },
      "ga4.get_custom_dimensions_and_metrics": {
        description: "List custom dimensions and metrics",
        input: "",
      },
    },
  },
  search_console: {
    title: "Google Search Console",
    field: "site",
    hint: "sc-domain:garden.example or https://garden.example/",
    pattern: /^(?:sc-domain:|https:\/\/)[a-z0-9.-]+\/?$/,
    bind: (searchProperty) => {
      const host = hostOf(searchProperty);
      return { searchProperty, hostFilter: host, hostAliases: [`www.${host}`] };
    },
    sign: google("webmasters.readonly"),
    check: {
      operation: "search_console.query",
      input: () => ({ startDate: day(10), endDate: day(3), limit: 1 }),
    },
    operations: {
      "search_console.query": {
        description: "Read search queries, clicks and positions",
        input: "startDate endDate limit?:number query? country?",
      },
    },
  },
  google_ads: {
    title: "Google Ads",
    field: "customer",
    hint: "Customer number, or customer/manager",
    pattern: /^\d{10}(?:\/\d{10})?$/,
    bind: (value) => {
      const [customerId = "", loginCustomerId] = value.split("/");
      return { customerId, ...(loginCustomerId ? { loginCustomerId } : {}) };
    },
    sign: { ...google("adwords"), developerToken: true },
    check: { operation: "google_ads.get_account_currency" },
    operations: {
      "google_ads.get_campaign_performance": {
        description: "Read campaign results",
        input: "days?:number",
      },
      "google_ads.get_ad_performance": { description: "Read ad results", input: "days?:number" },
      "google_ads.run_gaql": { description: "Run a read-only GAQL query", input: "query" },
      "google_ads.get_ad_creatives": { description: "Read ad texts", input: "" },
      "google_ads.get_account_currency": { description: "Read the account currency", input: "" },
      "google_ads.get_image_assets": { description: "List image assets", input: "" },
      "google_ads.keyword_ideas": {
        description: "Find keyword ideas",
        input: "keywords:list languageId geoTargetId limit?:number",
      },
      "google_ads.keyword_volume": {
        description: "Read keyword search volume",
        input: "keywords:list languageId geoTargetId",
      },
      "google_ads.create_campaign_budget": {
        description: "Create a budget",
        input: "name amountMicros:number",
      },
      "google_ads.create_search_campaign": {
        description: "Create a paused search campaign",
        input: "name budgetResourceName",
      },
      "google_ads.create_ad_group": {
        description: "Create an ad group",
        input: "campaignResourceName name cpcBidMicros?:number",
      },
      "google_ads.create_keywords": {
        description: "Add keywords, separated by commas",
        input: "adGroupResourceName keywords matchType?",
      },
      "google_ads.create_responsive_search_ad": {
        description: "Create an ad. Separate headlines and descriptions with |",
        input: "adGroupResourceName headlines descriptions finalUrl",
      },
      "google_ads.add_negative_keywords": {
        description: "Add negative keywords, separated by commas",
        input: "campaignResourceName keywords matchType?",
      },
      "google_ads.update_campaign_status": {
        description: "Change the status of a campaign",
        input: "campaignId status",
      },
    },
  },
  chatgpt_ads: {
    title: "ChatGPT Ads (read only)",
    field: "account",
    hint: "Ad account id",
    pattern: /^[\w-]{1,100}$/,
    bind: (adAccountId) => ({ adAccountId }),
    check: { operation: "chatgpt_ads.ad_account" },
    operations: {
      "chatgpt_ads.ad_account": { description: "Read the ad account", input: "" },
      "chatgpt_ads.campaigns": { description: "List campaigns", input: "limit?:number" },
      "chatgpt_ads.conversions_pixels": { description: "List conversion pixels", input: "" },
      "chatgpt_ads.conversions_event_settings": {
        description: "List conversion events",
        input: "limit?:number",
      },
      "chatgpt_ads.ad_account_spend_limit_windows": {
        description: "Read spend limits",
        input: "",
      },
    },
  },
  x: {
    title: "X",
    field: "account",
    hint: "Numeric user id. Leave empty to use the account you sign in with",
    pattern: DIGITS,
    bind: account,
    sign: { provider: "x", scopes: X_SCOPE_ALLOWLIST },
    check: { operation: "x.public_metrics" },
    operations: {
      "x.public_metrics": { description: "Read followers and post counts", input: "" },
      "x.tweet_metrics": { description: "Read the results of a post", input: "tweetId" },
      "x.upload_media": { description: "Upload an image for a post", input: "mediaUrl" },
      "x.publish_tweet": { description: "Publish a post", input: "text mediaIds?:list" },
    },
  },
  instagram: {
    title: "Instagram",
    field: "account",
    hint: "Numeric account id. Leave empty to use the account you sign in with",
    pattern: DIGITS,
    bind: account,
    sign: social("instagram"),
    check: { operation: "instagram.profile" },
    operations: {
      "instagram.profile": { description: "Read the profile", input: "" },
      "instagram.media_insights": {
        description: "Read the results of a post",
        input: "mediaId metrics?:list",
      },
      "instagram.publish": {
        description: "Publish an image, video, reel or carousel",
        input: "caption mediaUrl? mediaType? carouselItems?:objects",
      },
    },
  },
  threads: {
    title: "Threads",
    field: "account",
    hint: "Numeric account id. Leave empty to use the account you sign in with",
    pattern: DIGITS,
    bind: account,
    sign: social("threads"),
    check: { operation: "threads.profile" },
    operations: {
      "threads.profile": { description: "Read the profile", input: "" },
      "threads.publish": { description: "Publish a post", input: "text mediaUrl?" },
    },
  },
  facebook: {
    title: "Facebook Page",
    field: "page",
    hint: "Numeric page id",
    pattern: DIGITS,
    bind: account,
    sign: social("facebook"),
    check: { operation: "facebook.profile" },
    operations: {
      "facebook.profile": { description: "Read the page", input: "" },
      "facebook.publish_feed": { description: "Publish a post", input: "message link? mediaUrl?" },
    },
  },
  linkedin: {
    title: "LinkedIn",
    field: "author",
    hint: "urn:li:organization:123 for a page. Leave empty to use your own profile",
    pattern: LINKEDIN_AUTHOR,
    bind: account,
    sign: social("linkedin"),
    check: { operation: "linkedin.profile" },
    operations: {
      "linkedin.profile": { description: "Read the signed-in member", input: "" },
      "linkedin.social_actions": { description: "Read reactions to a post", input: "shareUrn" },
      "linkedin.ugc_post": { description: "Publish a post", input: "text mediaUrl? title?" },
    },
  },
  youtube: {
    title: "YouTube",
    field: "channel",
    hint: "Channel id. Leave empty to use the channel you sign in with",
    pattern: /^[\w-]{1,64}$/,
    bind: account,
    sign: social("youtube"),
    check: { operation: "youtube.channel" },
    operations: {
      "youtube.channel": { description: "Read the channel", input: "" },
      "youtube.upload_status": { description: "Read the state of an upload", input: "videoId" },
      "youtube.upload": {
        description: "Upload a video",
        input: "title mediaUrl description? privacyStatus?",
      },
      "youtube.set_thumbnail": { description: "Set the thumbnail", input: "videoId mediaUrl" },
    },
  },
  pinterest: {
    title: "Pinterest",
    field: "board",
    hint: "Board id",
    pattern: /^[\w-]{1,64}$/,
    bind: account,
    sign: social("pinterest"),
    check: { operation: "pinterest.profile" },
    operations: {
      "pinterest.profile": { description: "Read the profile", input: "" },
      "pinterest.list_boards": { description: "List boards", input: "" },
      "pinterest.create_pin": {
        description: "Create a pin",
        input: "title description imageUrl link?",
      },
    },
  },
  tiktok: {
    title: "TikTok",
    field: "account",
    hint: "Account id. Leave empty to use the account you sign in with",
    pattern: /^[\w.-]{1,128}$/,
    bind: account,
    sign: social("tiktok"),
    check: { operation: "tiktok.profile" },
    operations: {
      "tiktok.profile": { description: "Read the profile", input: "" },
      "tiktok.publish_status": { description: "Read the state of a post", input: "publishId" },
      "tiktok.publish_init": {
        description: "Publish a video from a public address",
        input: "videoUrl title description? privacyLevel?",
      },
    },
  },
  telegram: {
    title: "Telegram bot",
    field: "chat",
    hint: "Chat number, for example -1001234567890",
    pattern: /^-?\d{1,20}$/,
    bind: account,
    check: null,
    operations: {
      "telegram.send_message": { description: "Send a message", input: "text" },
      "telegram.send_photo": { description: "Send a photo", input: "photo caption? parseMode?" },
      "telegram.send_media": {
        description: "Send a video, audio or document",
        input: "mediaType mediaUrl caption? parseMode?",
      },
      "telegram.send_media_group": { description: "Send an album", input: "media:objects" },
    },
  },
  bluesky: {
    title: "Bluesky",
    field: "account",
    hint: "Your handle. The credential is an app password",
    pattern: BLUESKY_HANDLE,
    bind: account,
    check: { operation: "bluesky.profile" },
    operations: {
      "bluesky.profile": { description: "Read the account id", input: "" },
      "bluesky.publish": { description: "Publish a post", input: "text link?" },
    },
  },
  sociavault: {
    title: "SociaVault",
    bind: () => ({}),
    check: { operation: "sociavault.credits" },
    operations: {
      "sociavault.credits": { description: "Read the remaining credits", input: "" },
      "sociavault.twitter_search": { description: "Search X", input: "query" },
      "sociavault.tiktok_search": { description: "Search TikTok", input: "query" },
      "sociavault.reddit_search": { description: "Search Reddit", input: "query" },
    },
  },
  hikerapi: {
    title: "HikerAPI",
    bind: () => ({}),
    check: null,
    operations: {
      "hikerapi.hashtag_top": { description: "Read top posts of a hashtag", input: "name" },
    },
  },
  youtube_data: {
    title: "YouTube search",
    bind: () => ({}),
    check: null,
    operations: {
      "youtube_data.search": {
        description: "Search public videos",
        input: "q maxResults?:number",
      },
    },
  },
};

const REST_FIELD: Record<string, string> = {
  github: "repository",
  cloudflare: "zone",
  hostinger: "domain",
};

/** The one resource of a connection whose key covers a whole account. */
export const WHOLE_ACCOUNT = "account";

const TYPES: Record<string, Shape> = {
  text: { type: "string" },
  number: { type: "integer" },
  list: { type: "array", items: { type: "string" } },
  objects: { type: "array", items: { type: "object" } },
};

function hostOf(property: string): string {
  return property.replace(/^(?:sc-domain:|https:\/\/)/, "").replace(/\/$/, "");
}

function schemaOf(input: string): { properties: Record<string, Shape>; required: string[] } {
  const properties: Record<string, Shape> = {};
  const required: string[] = [];
  for (const item of input.split(" ").filter(Boolean)) {
    const [name = "", type = "text"] = item.split(":");
    const key = name.replace("?", "");
    properties[key] = TYPES[type] ?? {};
    if (!name.endsWith("?")) required.push(key);
  }
  return { properties, required };
}

function restSchema(provider: string, operation: string) {
  const fields = REST_PROVIDERS[provider]?.operations[operation]?.fields ?? {};
  const properties: Record<string, Shape> = {};
  for (const [name, field] of Object.entries(fields)) {
    properties[name] =
      field.type === "integer"
        ? { type: "integer", minimum: field.min, maximum: field.max }
        : field.type === "text"
          ? { type: "string", maxLength: field.max }
          : (TYPES[field.type === "texts" ? "list" : "objects"] ?? {});
  }
  const required = Object.keys(fields).filter((name) => !fields[name]?.optional);
  return { properties, required };
}

function restSpec(id: string): Spec {
  const item = REST_PROVIDERS[id];
  if (!item) throw new Error(`Unknown provider ${id}`);
  return {
    title: item.title,
    ...(item.resource
      ? { field: REST_FIELD[id] ?? "resource", hint: item.resource.name }
      : undefined),
    ...(item.resource ? { pattern: item.resource.pattern } : {}),
    bind: (resource) => (item.resource ? { resource } : {}),
    check: item.check ? { operation: item.check } : null,
    operations: Object.fromEntries(
      Object.entries(item.operations).map(([name, { description }]) => [
        name,
        { description, input: "" },
      ]),
    ),
  };
}

function readSecret(value: string): Secret {
  // A plain value is an access token that the owner made at the provider.
  if (!value.startsWith("{")) return { accessToken: value };
  try {
    const parsed = JSON.parse(value) as Shape;
    if (Object.values(parsed).every((item) => typeof item === "string")) return parsed as Secret;
  } catch {
    // Reported below.
  }
  throw new AdapterError("credential_missing", true);
}

function blobOf(id: string, operation: string, credential: string): CredentialBlob {
  const sign = SPECS[id]?.sign;
  if (!sign) return { kind: "api_key", apiKey: credential };
  const secret = readSecret(credential);
  const accessToken = secret.accessToken ?? "";
  const usesUser = id === "ga4" || (id === "google_ads" && !operation.includes(".keyword_"));
  if (!usesUser) return { kind: "oauth", accessToken };
  return {
    kind: "authorized_user",
    clientId: secret.clientId ?? "",
    clientSecret: secret.clientSecret ?? "",
    refreshToken: secret.refreshToken ?? "",
    accessToken,
    ...(secret.developerToken ? { developerToken: secret.developerToken } : {}),
  };
}

const CODES: Record<string, string> = {
  upstream_unauthorized: "credential_rejected",
  upstream_forbidden: "provider_forbidden",
  upstream_rate_limited: "provider_rate_limited",
  upstream_timeout: "provider_unreachable",
  upstream_unreachable: "provider_unreachable",
  resource_not_granted: "provider_forbidden",
  invalid_payload: "invalid_input",
};

export type ProviderDeps = Partial<Pick<SocialDeps, "fetchImpl" | "sleep" | "mediaLookup">>;

function configFor(provider?: OauthProvider, client?: OAuthClient): AppConfig {
  // The provider code reads only these settings. The rest belongs to the PostgreSQL server.
  return {
    upstreamTimeoutMs: TIMEOUT_MS,
    chatgptTimeoutMs: TIMEOUT_MS,
    refreshTimeoutMs: TIMEOUT_MS,
    appCredentials: provider && client ? { [provider]: client } : {},
  } as AppConfig;
}

export function providerAdapter(id: string, deps: ProviderDeps = {}): Adapter {
  const spec = SPECS[id] ?? restSpec(id);
  const transport: SocialDeps = {
    fetchImpl: deps.fetchImpl ?? ((input, init) => fetch(input, init)),
    sleep: deps.sleep ?? ((ms) => Bun.sleep(ms)),
    log: () => {},
    ...(deps.mediaLookup ? { mediaLookup: deps.mediaLookup } : {}),
  };
  const { field } = spec;

  const call = async (
    operation: string,
    resource: string,
    payload: Shape,
    credential: string | null,
    signal: AbortSignal,
  ): Promise<unknown> => {
    if (!credential) throw new AdapterError("credential_missing", true);
    const bound = spec.bind(resource);
    const full = { ...payload };
    if (id === "google_ads") full.customerId = bound.customerId;
    if (id === "search_console") full.expectedHostname = bound.hostFilter;
    // Anything but a read may have worked, unless the provider refused its last request.
    let sent = false;
    let refused = false;
    const fetchImpl: SocialDeps["fetchImpl"] = async (input, init) => {
      if (init?.method !== "GET") sent = true;
      refused = false;
      const both = init?.signal ? AbortSignal.any([init.signal, signal]) : signal;
      const response = await transport.fetchImpl(input, { ...init, signal: both });
      refused = response.status >= 400 && response.status < 500 && response.status !== 408;
      return response;
    };
    const read = operationAccess(operation) === "read";
    try {
      const blob = blobOf(id, operation, credential);
      const shared = {
        payload: full,
        credential: blob,
        config: configFor(),
        transport: { ...transport, fetchImpl },
      };
      const result = isChatGptOperation(operation)
        ? await executeChatGpt({ ...shared, operation, boundAdAccountId: bound.adAccountId })
        : await executeFixedSequence({ ...shared, operation, bound, fence: OPEN });
      const body = result.body ?? result;
      if (body && typeof body === "object" && (body as Shape).published === false) {
        throw new AdapterError("media_not_ready", true);
      }
      return body;
    } catch (error) {
      if (error instanceof AdapterError) throw error;
      const code = error instanceof HttpError ? (CODES[error.code] ?? error.code) : "failed";
      throw new AdapterError(code, read || !sent || refused);
    }
  };

  const operation = (name: string, description: string, input: string): Operation => {
    const shape = Object.hasOwn(REST_PROVIDERS, id) ? restSchema(id, name) : schemaOf(input);
    const access: Access = operationAccess(name);
    return {
      access,
      description,
      input: {
        type: "object",
        additionalProperties: false,
        required: [...(field ? [field] : []), ...shape.required],
        properties: {
          ...(field ? { [field]: { type: "string", description: spec.hint } } : {}),
          ...shape.properties,
        },
      },
      describe(values) {
        for (const key of Object.keys(values)) {
          if (key !== field && !Object.hasOwn(shape.properties, key)) {
            throw new ConnectError("invalid_input", `Unknown field "${key}"`);
          }
        }
        for (const key of shape.required) {
          if (values[key] === undefined || values[key] === "") {
            throw new ConnectError("invalid_input", `${key} is required`);
          }
        }
        const resource = field ? values[field] : WHOLE_ACCOUNT;
        if (typeof resource !== "string" || (spec.pattern && !spec.pattern.test(resource))) {
          throw new ConnectError("invalid_input", `${field}: ${spec.hint}`);
        }
        return { resource, ...(access === "write" ? { destination: resource } : {}) };
      },
      execute(values, { credential, signal }) {
        const { [field ?? ""]: resource, ...payload } = values;
        return call(name, String(resource ?? WHOLE_ACCOUNT), payload, credential, signal);
      },
    };
  };

  return {
    id,
    title: spec.title,
    offline: false,
    needsCredential: true,
    slow: true,
    resource: field
      ? { name: field, hint: spec.hint ?? "", ...(spec.pattern ? { pattern: spec.pattern } : {}) }
      : null,
    provable: spec.check !== null || id === "telegram",
    operations: Object.fromEntries(
      Object.entries(spec.operations).map(([name, item]) => [
        name,
        operation(name, item.description, item.input),
      ]),
    ),
    async check(credential, resources, signal) {
      if (id === "telegram") {
        for (const chat of resources) await telegramChat(transport, credential, chat, signal);
      }
      if (!spec.check) return;
      const input = spec.check.input?.() ?? {};
      for (const resource of resources) {
        await call(spec.check.operation, resource, input, credential, signal);
      }
    },
    ...(spec.sign ? { signIn: signIn(id, spec.sign, transport) } : {}),
  };
}

const OPEN = { prepare: async () => {}, release: async () => {} };

/** Reads the chat with the bot token. It sends nothing. */
async function telegramChat(
  transport: SocialDeps,
  token: string | null,
  chat: string,
  signal: AbortSignal,
): Promise<void> {
  if (!token || !/^[\w:-]{10,100}$/.test(token))
    throw new AdapterError("credential_rejected", true);
  const url = `https://api.telegram.org/bot${token}/getChat?chat_id=${encodeURIComponent(chat)}`;
  const response = await transport.fetchImpl(url, { redirect: "manual", signal }).catch(() => null);
  if (!response) throw new AdapterError("provider_unreachable", true);
  if (response.status === 401 || response.status === 404) {
    throw new AdapterError("credential_rejected", true);
  }
  if (!response.ok) throw new AdapterError("resource_not_found", true);
}

/** Where to read the id of the account that signed in. */
const IDENTITY: Record<string, { url: string; read(body: Shape): unknown }> = {
  x: { url: "https://api.x.com/2/users/me", read: (body) => (body.data as Shape)?.id },
  instagram: {
    url: "https://graph.instagram.com/v22.0/me?fields=user_id",
    read: (body) => body.user_id,
  },
  threads: { url: "https://graph.threads.net/v1.0/me?fields=id", read: (body) => body.id },
  linkedin: {
    url: "https://api.linkedin.com/v2/userinfo",
    read: (body) => (body.sub ? `urn:li:person:${body.sub}` : undefined),
  },
  youtube: {
    url: "https://www.googleapis.com/youtube/v3/channels?part=id&mine=true",
    read: (body) => ((body.items as Shape[]) ?? [])[0]?.id,
  },
  tiktok: {
    url: "https://open.tiktokapis.com/v2/user/info/?fields=open_id",
    read: (body) => ((body.data as Shape)?.user as Shape)?.open_id,
  },
};

function signIn(id: string, sign: NonNullable<Spec["sign"]>, transport: SocialDeps): SignIn {
  const { provider } = sign;
  const expiry = (seconds: number) => new Date(Date.now() + seconds * 1000).toISOString();
  return {
    developerToken: sign.developerToken === true,
    findsAccount: Object.hasOwn(IDENTITY, id),
    url: ({ clientId, redirectUri, state, challenge, resources }) =>
      authorizeUrl({
        provider,
        clientId,
        redirectUri,
        state,
        challenge,
        // Posting for a company page needs the page permissions.
        scopes: [
          ...sign.scopes,
          ...(id === "linkedin" && resources.some((item) => item.includes(":organization:"))
            ? (SOCIAL_PLATFORMS.linkedin.more ?? [])
            : []),
        ],
      }),
    async finish({ client, code, redirectUri, verifier, resources }) {
      try {
        const first = await exchangeCode(
          { config: configFor(), ...transport },
          { provider, code, redirectUri, verifier, ...client },
        );
        const tokens = await longLived(
          provider,
          first,
          client,
          resources[0],
          transport,
          TIMEOUT_MS,
        );
        const secret: Secret = {
          clientId: client.clientId,
          clientSecret: client.clientSecret,
          accessToken: tokens.accessToken,
          expiresAt: expiry(tokens.expiresIn),
          ...(tokens.refreshToken ? { refreshToken: tokens.refreshToken } : {}),
          ...(client.developerToken ? { developerToken: client.developerToken } : {}),
        };
        let accountId: string | undefined;
        const identity = IDENTITY[id];
        if (resources.length === 0 && identity) {
          const response = await transport.fetchImpl(identity.url, {
            headers: { authorization: `Bearer ${tokens.accessToken}` },
            redirect: "manual",
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
          const found = response.ok ? identity.read((await response.json()) as Shape) : undefined;
          if (found) accountId = String(found);
        }
        return {
          credential: JSON.stringify(secret),
          resources: accountId ? [accountId] : resources,
        };
      } catch (error) {
        // The provider's answer can hold a token, so only a code leaves this function.
        const code = error instanceof HttpError ? (CODES[error.code] ?? error.code) : "failed";
        throw new AdapterError(code, true);
      }
    },
    async renew(credential) {
      const secret = readSecret(credential);
      const due = !secret.accessToken || Date.parse(secret.expiresAt ?? "") < Date.now() + 300_000;
      const token = secret.refreshToken;
      if (!due || !token || !secret.clientId || !secret.clientSecret) return null;
      const client = { clientId: secret.clientId, clientSecret: secret.clientSecret };
      try {
        const response = await sendWithRetry(
          buildRefreshRequest(
            { config: configFor(provider, client) },
            { provider },
            { kind: "oauth", accessToken: secret.accessToken ?? token, refreshToken: token },
          ),
          transport,
          [],
        );
        if (response.status === 400 || response.status === 401) {
          throw new AdapterError("sign_in_again", true);
        }
        if (response.status !== 200) throw new AdapterError("provider_unreachable", true);
        const next = parseTokenResponse(unwrapInstagramToken(provider, response.bodyText));
        const sameToken = provider === "instagram" || provider === "threads";
        return JSON.stringify({
          ...secret,
          accessToken: next.accessToken,
          refreshToken: sameToken ? next.accessToken : (next.refreshToken ?? token),
          expiresAt: expiry(next.expiresIn),
        } satisfies Secret);
      } catch (error) {
        if (error instanceof AdapterError) throw error;
        throw new AdapterError("provider_unreachable", true);
      }
    },
  };
}

export const PROVIDER_IDS = [...Object.keys(REST_PROVIDERS), ...Object.keys(SPECS)];

export const providerAdapters = (deps?: ProviderDeps): Adapter[] =>
  PROVIDER_IDS.map((id) => providerAdapter(id, deps));
