import { ConnectError } from "../core/validate.js";
import type { Adapter } from "./types.js";
import { AdapterError } from "./types.js";

const ORIGIN = "https://api.github.com";
const REPOSITORY = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const MAX_BYTES = 2_000_000;

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

function repository(input: Record<string, unknown>, extra: readonly string[] = []): string {
  for (const key of Object.keys(input)) {
    if (key !== "repository" && !extra.includes(key)) {
      throw new ConnectError("invalid_input", `Unknown field "${key}"`);
    }
  }
  const value = input.repository;
  if (typeof value !== "string" || !REPOSITORY.test(value) || /\/\.{1,2}$/.test(value)) {
    throw new ConnectError("invalid_input", "repository must look like owner/name");
  }
  return value;
}

function limitOf(input: Record<string, unknown>): number {
  const limit = input.limit ?? 20;
  if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 100) {
    throw new ConnectError("invalid_input", "limit must be 1 to 100");
  }
  return limit as number;
}

/** Read-only GitHub access with a token that the user creates. */
export function githubAdapter(fetchImpl: Fetch = fetch): Adapter {
  const get = async (path: string, credential: string | null, signal: AbortSignal) => {
    if (!credential) throw new AdapterError("credential_missing", true);
    let response: Response;
    try {
      response = await fetchImpl(`${ORIGIN}${path}`, {
        redirect: "manual",
        signal,
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${credential}`,
          "user-agent": "hiai-connect",
          "x-github-api-version": "2022-11-28",
        },
      });
    } catch {
      // Reads change nothing, so a lost answer is safe to repeat.
      throw new AdapterError("provider_unreachable", true);
    }
    // Provider bodies are not copied into errors: they can repeat request data.
    if (response.status === 401) throw new AdapterError("credential_rejected", true);
    if (response.status === 403 || response.status === 429) {
      const limited =
        response.status === 429 || response.headers.get("x-ratelimit-remaining") === "0";
      throw new AdapterError(limited ? "provider_rate_limited" : "provider_forbidden", true);
    }
    if (response.status === 404) throw new AdapterError("resource_not_found", true);
    if (!response.ok) throw new AdapterError("provider_error", true);
    const body = await response.text().catch(() => null);
    if (body === null || body.length > MAX_BYTES) throw new AdapterError("provider_error", true);
    try {
      return JSON.parse(body) as unknown;
    } catch {
      throw new AdapterError("provider_error", true);
    }
  };
  const name = { type: "string", description: "Bound repository, as owner/name" };
  return {
    id: "github",
    title: "GitHub (read only)",
    offline: false,
    needsCredential: true,
    async check(credential, resources, signal) {
      for (const resource of resources) {
        await get(`/repos/${repository({ repository: resource })}`, credential, signal);
      }
    },
    operations: {
      "github.repository.read": {
        access: "read",
        description: "Read the public facts of one repository",
        input: {
          type: "object",
          required: ["repository"],
          additionalProperties: false,
          properties: { repository: name },
        },
        describe: (input) => ({ resource: repository(input) }),
        async execute(input, { credential, signal }) {
          const row = (await get(`/repos/${repository(input)}`, credential, signal)) as Record<
            string,
            unknown
          >;
          return {
            name: row.full_name,
            description: row.description,
            defaultBranch: row.default_branch,
            openIssues: row.open_issues_count,
            stars: row.stargazers_count,
            pushedAt: row.pushed_at,
          };
        },
      },
      "github.issues.list": {
        access: "read",
        description: "List open issues of one repository",
        input: {
          type: "object",
          required: ["repository"],
          additionalProperties: false,
          properties: { repository: name, limit: { type: "integer", minimum: 1, maximum: 100 } },
        },
        describe(input) {
          limitOf(input);
          return { resource: repository(input, ["limit"]) };
        },
        async execute(input, { credential, signal }) {
          const rows = await get(
            `/repos/${repository(input, ["limit"])}/issues?state=open&per_page=${limitOf(input)}`,
            credential,
            signal,
          );
          if (!Array.isArray(rows)) throw new AdapterError("provider_error", true);
          return rows
            .filter((row) => !(row as Record<string, unknown>).pull_request)
            .map((row) => {
              const issue = row as Record<string, unknown>;
              return {
                number: issue.number,
                title: issue.title,
                createdAt: issue.created_at,
                comments: issue.comments,
              };
            });
        },
      },
    },
  };
}
