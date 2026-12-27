export type BoundResources = {
  searchProperty?: string;
  adAccountId?: string;
  customerId?: string;
  propertyId?: string;
  hostFilter?: string;
  hostAliases?: readonly string[];
  accountId?: string;
  containerId?: string;
  externalAccountId?: string;
  loginCustomerId?: string;
  /** The exact repository, zone or domain of a key-based provider. */
  resource?: string;
};

export type PublicConnection = {
  id: string;
  projectId: string;
  provider: string;
  authKind: string;
  status: string;
  displayName: string | null;
  externalAccountId: string | null;
  scopes: string[];
  verifiedScopes: string[];
  capabilities: string[];
  health: string;
  tokenExpiresAt: string | null;
  keyVersion: number | null;
  legacyExternalId: string | null;
  legacyPostizId: string | null;
  sourceAccountId: string | null;
  sourceService: string | null;
  sourceTenant: string | null;
  callbackPath: string | null;
  boundResources: BoundResources;
  refreshGeneration: number;
  createdAt: string;
  updatedAt: string;
};

export type CredentialBlob =
  | { kind: "api_key"; apiKey: string; fallbackApiKey?: string }
  | {
      kind: "authorized_user";
      clientId: string;
      clientSecret: string;
      refreshToken: string;
      accessToken?: string;
      developerToken?: string;
    }
  | { kind: "oauth"; accessToken: string; refreshToken?: string };

export type RawConnection = {
  id: string;
  project_id: string;
  provider: string;
  auth_kind: string;
  status: string;
  display_name: string | null;
  external_account_id: string | null;
  scopes: string[];
  capabilities: string[];
  health: string;
  token_expires_at: Date | null;
  key_version: number | null;
  legacy_external_id: string | null;
  legacy_postiz_id: string | null;
  source_account_id: string | null;
  source_service: string | null;
  source_tenant: string | null;
  callback_path: string | null;
  bound_resources: BoundResources;
  ciphertext: string | null;
  iv: string | null;
  wrapped_dek: string | null;
  wrap_iv: string | null;
  dek_algorithm: string | null;
  credential_purpose: string | null;
  refresh_generation: number;
  verified_scopes: string[];
  created_at: Date;
  updated_at: Date;
};
