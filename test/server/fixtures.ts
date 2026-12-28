import { signServiceJwt } from "../../src/server/auth/jwt.js";
import type { AppConfig } from "../../src/server/config.js";
import type { ServiceId } from "../../src/server/providers/catalog.js";
import { DEFAULT_ROLES } from "../../src/server/providers/catalog.js";

export const RETURN_URL = "https://app.example/oauth/return";
export const MARKETING_SECRET = "marketing-test-secret";
export const ADMIN_SECRET = "admin-test-secret-value";
export const POST_SECRET = "post-test-secret-value";
export const KIT_SECRET = "kit-test-secret-value1";

const MANAGEMENT = [
  "connections.read",
  "connections.write",
  "connections.revoke",
  "oauth.start",
  "operations.execute",
  "import.plan",
  "import.execute",
  "projects.read",
  "projects.write",
];

export function testConfig(patch?: Partial<AppConfig>): AppConfig {
  const kek1 = Buffer.alloc(32, 3);
  const kek2 = Buffer.alloc(32, 9);
  const config: AppConfig = {
    port: 0,
    databaseUrl:
      process.env.DATABASE_URL ?? "postgres://connect_test:placeholder@127.0.0.1:5432/connect_test",
    audience: "hiai-connect",
    publicUrl: "http://127.0.0.1:3000",
    kekRing: new Map([
      [1, kek1],
      [2, kek2],
    ]),
    kekVersion: 1,
    trust: [
      {
        serviceId: "marketing",
        issuer: "https://issuer.example/marketing",
        secret: MARKETING_SECRET,
        scopes: MANAGEMENT,
      },
      {
        serviceId: "admin",
        issuer: "https://issuer.example/admin",
        secret: ADMIN_SECRET,
        scopes: MANAGEMENT,
      },
      {
        serviceId: "post",
        issuer: "https://issuer.example/post",
        secret: POST_SECRET,
        scopes: ["connections.read", "operations.execute", "operations.execute:publish"],
      },
      {
        serviceId: "kit",
        issuer: "https://issuer.example/kit",
        secret: KIT_SECRET,
        scopes: ["connections.read", "operations.execute"],
      },
    ],
    returnUrlAllowlist: [RETURN_URL],
    upstreamTimeoutMs: 1000,
    refreshTimeoutMs: 1000,
    chatgptTimeoutMs: 40,
    buildSha: "test-sha",
    refreshWorker: false,
    roles: DEFAULT_ROLES,
    serviceActions: {},
    allowLiveWrites: false,
    appCredentials: {
      google: { clientId: "google-client", clientSecret: "google-app-secret" },
      x: { clientId: "x-client", clientSecret: "x-app-secret" },
    },
    callbackRegistry: [],
    external: { checkedOn: null, items: [] },
    catalogExtra: {},
  };
  return { ...config, ...patch, appCredentials: patch?.appCredentials ?? config.appCredentials };
}

export function syntheticRuntimeEnv(databaseUrl: string): Record<string, string> {
  const kek = Buffer.alloc(32, 3).toString("base64");
  const trust = [
    {
      serviceId: "marketing",
      issuer: "https://issuer.example/marketing",
      secret: MARKETING_SECRET,
      scopes: MANAGEMENT,
    },
    {
      serviceId: "admin",
      issuer: "https://issuer.example/admin",
      secret: ADMIN_SECRET,
      scopes: MANAGEMENT,
    },
    {
      serviceId: "post",
      issuer: "https://issuer.example/post",
      secret: POST_SECRET,
      scopes: ["connections.read", "operations.execute", "operations.execute:publish"],
    },
    {
      serviceId: "kit",
      issuer: "https://issuer.example/kit",
      secret: KIT_SECRET,
      scopes: ["connections.read", "operations.execute"],
    },
  ];
  return {
    DATABASE_URL: databaseUrl,
    CONNECT_KEK_RING: JSON.stringify({ "1": kek }),
    CONNECT_KEK_VERSION: "1",
    CONNECT_SERVICE_TRUST: JSON.stringify(trust),
    CONNECT_AUDIENCE: "hiai-connect",
    CONNECT_PUBLIC_URL: "http://127.0.0.1:3000",
  };
}

export function serviceToken(
  serviceId: ServiceId,
  patch?: {
    secret?: string;
    scopes?: string[];
    audience?: string;
    exp?: number;
    issuer?: string;
    actor?: string;
    nowSeconds?: number;
  },
): string {
  const config = testConfig();
  const trust = config.trust.find((entry) => entry.serviceId === serviceId);
  if (!trust) throw new Error("missing trust");
  const now = patch?.nowSeconds ?? Math.floor(Date.now() / 1000);
  return signServiceJwt(
    {
      iss: patch?.issuer ?? trust.issuer,
      aud: patch?.audience ?? config.audience,
      sub: serviceId,
      iat: now,
      nbf: now,
      exp: patch?.exp ?? now + 600,
      scopes: patch?.scopes ?? trust.scopes,
      ...(patch?.actor ? { actor: patch.actor } : {}),
    },
    patch?.secret ?? trust.secret,
  );
}

export function reportIssuer(config: AppConfig) {
  const grant = {
    serviceId: config.roles.report,
    issuer: "https://reports.example",
    secret: "synthetic-reporting-credential-for-tests",
    scopes: ["operations.execute"],
    reportOnly: true as const,
  };
  config.trust.push(grant);
  return grant;
}
