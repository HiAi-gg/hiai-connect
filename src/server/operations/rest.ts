import type { Access } from "../../core/types.js";
import type { BoundResources, CredentialBlob } from "../db/types.js";
import { HttpError } from "../errors.js";
import type { OutboundRequest } from "../http/transport.js";

/** One fixed call to a provider that uses an API key. The host and the path never come from input. */
type Field =
  | { type: "text"; max: number; optional?: true; pattern?: RegExp }
  | { type: "integer"; min: number; max: number; optional?: true }
  | { type: "texts"; items: number; max: number; optional?: true }
  | { type: "messages"; optional?: true };

type RestOperation = {
  access: Access;
  description: string;
  method: "GET" | "POST" | "PUT";
  path: (resource: string, input: Input) => string;
  fields: Record<string, Field>;
  body?: (input: Input, resource: string) => unknown;
};

type Input = Record<string, unknown>;

type RestProvider = {
  title: string;
  origin: string;
  /** What the connection is bound to. `null` means the whole account behind the key. */
  resource: { name: string; pattern: RegExp } | null;
  headers: (key: string) => Record<string, string>;
  /** Free read that proves the key. Missing when the provider has none. */
  check: string | null;
  operations: Record<string, RestOperation>;
};

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });
const query = (values: Record<string, unknown>) => {
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value !== undefined) params.set(name, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
};
const limit = (max: number): Field => ({ type: "integer", min: 1, max, optional: true });
const text = (max: number, pattern?: RegExp): Field => ({
  type: "text",
  max,
  ...(pattern ? { pattern } : {}),
});
const maybe = (field: Field): Field => ({ ...field, optional: true });
const WEB = /^https:\/\/[^\s]+$/;
const REPOSITORY = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export const REST_PROVIDERS: Record<string, RestProvider> = {
  github: {
    title: "GitHub",
    origin: "https://api.github.com",
    resource: { name: "repository, as owner/name", pattern: REPOSITORY },
    headers: (key) => ({
      ...bearer(key),
      accept: "application/vnd.github+json",
      "user-agent": "hiai-connect",
      "x-github-api-version": "2022-11-28",
    }),
    check: "github.repository.read",
    operations: {
      "github.repository.read": {
        access: "read",
        description: "Read the facts of one repository",
        method: "GET",
        path: (repo) => `/repos/${repo}`,
        fields: {},
      },
      "github.commits.list": {
        access: "read",
        description: "List recent commits",
        method: "GET",
        path: (repo, input) => `/repos/${repo}/commits${query({ per_page: input.limit ?? 20 })}`,
        fields: { limit: limit(100) },
      },
      "github.checks.list": {
        access: "read",
        description: "List check runs of one commit",
        method: "GET",
        path: (repo, input) => `/repos/${repo}/commits/${input.sha}/check-runs`,
        fields: { sha: text(40, /^[0-9a-f]{40}$/) },
      },
      "github.issues.list": {
        access: "read",
        description: "List open issues and pull requests",
        method: "GET",
        path: (repo, input) =>
          `/repos/${repo}/issues${query({ state: "open", per_page: input.limit ?? 20 })}`,
        fields: { limit: limit(100) },
      },
      "github.issue.create": {
        access: "write",
        description: "Create an issue",
        method: "POST",
        path: (repo) => `/repos/${repo}/issues`,
        fields: { title: text(250), body: maybe(text(60_000)) },
        body: ({ title, body }) => ({ title, body }),
      },
      "github.issue.comment": {
        access: "write",
        description: "Comment on an issue or a pull request",
        method: "POST",
        path: (repo, input) => `/repos/${repo}/issues/${input.number}/comments`,
        fields: { number: { type: "integer", min: 1, max: 10_000_000 }, body: text(60_000) },
        body: ({ body }) => ({ body }),
      },
    },
  },
  cloudflare: {
    title: "Cloudflare",
    origin: "https://api.cloudflare.com",
    resource: { name: "zone id", pattern: /^[0-9a-f]{32}$/ },
    headers: bearer,
    check: "cloudflare.zone.read",
    operations: {
      "cloudflare.zone.read": {
        access: "read",
        description: "Read one zone",
        method: "GET",
        path: (zone) => `/client/v4/zones/${zone}`,
        fields: {},
      },
      "cloudflare.dns.list": {
        access: "read",
        description: "List DNS records of the zone",
        method: "GET",
        path: (zone, input) =>
          `/client/v4/zones/${zone}/dns_records${query({ per_page: input.limit ?? 100 })}`,
        fields: { limit: limit(100) },
      },
      "cloudflare.dns.create": {
        access: "write",
        description: "Create a DNS record",
        method: "POST",
        path: (zone) => `/client/v4/zones/${zone}/dns_records`,
        fields: {
          type: text(5, /^(A|AAAA|CNAME|TXT|MX)$/),
          name: text(255),
          content: text(4000),
          ttl: { type: "integer", min: 1, max: 86_400, optional: true },
          priority: { type: "integer", min: 0, max: 65_535, optional: true },
        },
        body: ({ type, name, content, ttl, priority }) => ({
          type,
          name,
          content,
          ttl: ttl ?? 1,
          priority,
        }),
      },
    },
  },
  hostinger: {
    title: "Hostinger",
    origin: "https://developers.hostinger.com",
    resource: { name: "domain", pattern: DOMAIN },
    headers: bearer,
    check: "hostinger.dns.read",
    operations: {
      "hostinger.dns.read": {
        access: "read",
        description: "Read the DNS zone of the domain",
        method: "GET",
        path: (domain) => `/api/dns/v1/zones/${domain}`,
        fields: {},
      },
      "hostinger.domain.read": {
        access: "read",
        description: "Read the registration of the domain",
        method: "GET",
        path: (domain) => `/api/domains/v1/portfolio/${domain}`,
        fields: {},
      },
    },
  },
  stripe: {
    title: "Stripe (read only)",
    origin: "https://api.stripe.com",
    resource: null,
    headers: bearer,
    check: "stripe.balance.read",
    operations: {
      "stripe.balance.read": {
        access: "read",
        description: "Read the account balance",
        method: "GET",
        path: () => "/v1/balance",
        fields: {},
      },
      "stripe.charges.list": {
        access: "read",
        description: "List recent charges",
        method: "GET",
        path: (_account, input) => `/v1/charges${query({ limit: input.limit ?? 20 })}`,
        fields: { limit: limit(100) },
      },
      "stripe.subscriptions.list": {
        access: "read",
        description: "List recent subscriptions",
        method: "GET",
        path: (_account, input) => `/v1/subscriptions${query({ limit: input.limit ?? 20 })}`,
        fields: { limit: limit(100) },
      },
    },
  },
  exa: {
    title: "Exa",
    origin: "https://api.exa.ai",
    resource: null,
    headers: (key) => ({ "x-api-key": key }),
    check: null,
    operations: {
      "exa.search": {
        access: "read",
        description: "Search the web",
        method: "POST",
        path: () => "/search",
        fields: {
          query: text(1000),
          limit: limit(25),
          includeDomains: maybe({ type: "texts", items: 20, max: 253 }),
        },
        body: (input) => ({
          query: input.query,
          numResults: input.limit ?? 10,
          includeDomains: input.includeDomains,
          contents: { highlights: true },
        }),
      },
    },
  },
  firecrawl: {
    title: "Firecrawl",
    origin: "https://api.firecrawl.dev",
    resource: null,
    headers: bearer,
    check: "firecrawl.credits",
    operations: {
      "firecrawl.credits": {
        access: "read",
        description: "Read the remaining credits",
        method: "GET",
        path: () => "/v2/team/credit-usage",
        fields: {},
      },
      "firecrawl.search": {
        access: "read",
        description: "Search the web",
        method: "POST",
        path: () => "/v2/search",
        fields: { query: text(500), limit: limit(20) },
        body: (input) => ({ query: input.query, limit: input.limit ?? 5 }),
      },
      "firecrawl.scrape": {
        access: "read",
        description: "Read one public page as Markdown",
        method: "POST",
        path: () => "/v2/scrape",
        fields: { url: text(2000, WEB) },
        body: ({ url }) => ({ url, formats: ["markdown"] }),
      },
    },
  },
  openai: {
    title: "OpenAI",
    origin: "https://api.openai.com",
    resource: null,
    headers: bearer,
    check: "openai.models.list",
    operations: {
      "openai.models.list": {
        access: "read",
        description: "List available models",
        method: "GET",
        path: () => "/v1/models",
        fields: {},
      },
      "openai.response.create": {
        access: "internal",
        description: "Ask a model. The provider charges for it",
        method: "POST",
        path: () => "/v1/responses",
        fields: {
          model: text(100),
          input: text(200_000),
          maxOutputTokens: { type: "integer", min: 16, max: 128_000 },
        },
        body: ({ model, input, maxOutputTokens }) => ({
          model,
          input,
          max_output_tokens: maxOutputTokens,
          store: false,
        }),
      },
      "openai.embedding.create": {
        access: "internal",
        description: "Create embeddings. The provider charges for it",
        method: "POST",
        path: () => "/v1/embeddings",
        fields: { model: text(100), input: { type: "texts", items: 256, max: 30_000 } },
        body: ({ model, input }) => ({ model, input }),
      },
    },
  },
  openrouter: {
    title: "OpenRouter",
    origin: "https://openrouter.ai",
    resource: null,
    headers: bearer,
    check: "openrouter.key.read",
    operations: {
      "openrouter.key.read": {
        access: "read",
        description: "Read usage and limits of the key",
        method: "GET",
        path: () => "/api/v1/key",
        fields: {},
      },
      "openrouter.models.list": {
        access: "read",
        description: "List available models",
        method: "GET",
        path: () => "/api/v1/models",
        fields: {},
      },
      "openrouter.chat.create": {
        access: "internal",
        description: "Ask a model. The provider charges for it",
        method: "POST",
        path: () => "/api/v1/chat/completions",
        fields: {
          model: text(150),
          messages: { type: "messages" },
          maxTokens: { type: "integer", min: 1, max: 128_000 },
        },
        body: ({ model, messages, maxTokens }) => ({ model, messages, max_tokens: maxTokens }),
      },
    },
  },
  devto: {
    title: "DEV",
    origin: "https://dev.to",
    resource: null,
    headers: (key) => ({ "api-key": key, accept: "application/vnd.forem.api-v1+json" }),
    check: "devto.profile",
    operations: {
      "devto.profile": {
        access: "read",
        description: "Read the connected profile",
        method: "GET",
        path: () => "/api/users/me",
        fields: {},
      },
      "devto.articles.list": {
        access: "read",
        description: "List your articles, drafts included",
        method: "GET",
        path: (_account, input) => `/api/articles/me/all${query({ per_page: input.limit ?? 30 })}`,
        fields: { limit: limit(100) },
      },
      "devto.article.draft": {
        access: "draft",
        description: "Save an unpublished article",
        method: "POST",
        path: () => "/api/articles",
        fields: {
          title: text(128),
          markdown: text(100_000),
          tags: maybe({ type: "texts", items: 4, max: 30 }),
          canonicalUrl: maybe(text(2000, WEB)),
        },
        body: (input) => ({ article: { ...article(input), published: false } }),
      },
      "devto.article.publish": {
        access: "write",
        description: "Publish a saved article",
        method: "PUT",
        path: (_account, input) => `/api/articles/${input.articleId}`,
        fields: { articleId: { type: "integer", min: 1, max: 2_000_000_000 } },
        body: () => ({ article: { published: true } }),
      },
    },
  },
};

function article(input: Input) {
  return {
    title: input.title,
    body_markdown: input.markdown,
    tags: input.tags,
    canonical_url: input.canonicalUrl,
  };
}

const ALL = Object.fromEntries(
  Object.entries(REST_PROVIDERS).flatMap(([provider, item]) =>
    Object.entries(item.operations).map(([name, operation]) => [name, { provider, operation }]),
  ),
);

export function restOperation(name: string) {
  return Object.hasOwn(ALL, name) ? ALL[name] : undefined;
}

export const REST_OPERATIONS = Object.keys(ALL);

function valid(field: Field, value: unknown): boolean {
  if (field.type === "text") {
    return (
      typeof value === "string" &&
      value.trim().length > 0 &&
      value.length <= field.max &&
      (!field.pattern || field.pattern.test(value))
    );
  }
  if (field.type === "integer") {
    return Number.isInteger(value) && Number(value) >= field.min && Number(value) <= field.max;
  }
  if (!Array.isArray(value) || value.length === 0) return false;
  if (field.type === "texts") {
    return (
      value.length <= field.items &&
      value.every((item) => typeof item === "string" && item && item.length <= field.max)
    );
  }
  return (
    value.length <= 200 &&
    value.every(
      (item) =>
        item &&
        typeof item === "object" &&
        Object.keys(item).every((key) => key === "role" || key === "content") &&
        ["system", "user", "assistant"].includes(item.role) &&
        typeof item.content === "string" &&
        item.content.length <= 200_000,
    )
  );
}

export function restRequest(input: {
  operation: string;
  payload: Input;
  bound: BoundResources;
  credential: CredentialBlob;
  config: { upstreamTimeoutMs: number };
}): OutboundRequest {
  const found = restOperation(input.operation);
  if (!found) throw new HttpError(404, "unknown_operation");
  const provider = REST_PROVIDERS[found.provider] as RestProvider;
  const { operation } = found;
  if (input.credential.kind !== "api_key") throw new HttpError(409, "credential_missing");
  const resource = input.bound.resource ?? "";
  if (provider.resource && !provider.resource.pattern.test(resource)) {
    throw new HttpError(409, "resource_not_bound");
  }
  for (const key of Object.keys(input.payload)) {
    if (!Object.hasOwn(operation.fields, key)) throw new HttpError(400, "invalid_payload");
  }
  for (const [name, field] of Object.entries(operation.fields)) {
    const value = input.payload[name];
    if (value === undefined ? !field.optional : !valid(field, value)) {
      throw new HttpError(400, "invalid_payload");
    }
  }
  return {
    url: provider.origin + operation.path(resource, input.payload),
    method: operation.method,
    headers: {
      accept: "application/json",
      ...(operation.body ? { "content-type": "application/json" } : {}),
      ...provider.headers(input.credential.apiKey),
    },
    ...(operation.body ? { body: JSON.stringify(operation.body(input.payload, resource)) } : {}),
    // Model answers and page reads take longer than an ordinary call.
    timeoutMs:
      operation.access === "internal"
        ? Math.max(input.config.upstreamTimeoutMs, 60_000)
        : input.config.upstreamTimeoutMs,
    allowedHosts: [new URL(provider.origin).host],
  };
}
