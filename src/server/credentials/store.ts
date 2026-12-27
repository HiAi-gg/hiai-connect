import type { AppConfig } from "../config.js";
import { type Envelope, openString, rewrapString, sealString } from "../crypto/envelope.js";
import type { CredentialBlob, RawConnection } from "../db/types.js";
import { HttpError } from "../errors.js";

export function sealCredential(
  config: AppConfig,
  binding: { projectId: string; connectionId: string; purpose: string },
  blob: CredentialBlob,
): Envelope {
  const kek = config.kekRing.get(config.kekVersion);
  if (!kek) throw new HttpError(500, "unknown_key_version");
  return sealString(JSON.stringify(blob), kek, {
    keyVersion: config.kekVersion,
    projectId: binding.projectId,
    connectionId: binding.connectionId,
    purpose: binding.purpose,
  });
}

export function openCredential(config: AppConfig, row: RawConnection): CredentialBlob {
  if (!row.ciphertext || !row.iv || !row.wrapped_dek || !row.wrap_iv || !row.key_version) {
    throw new HttpError(409, "credential_missing");
  }
  const kek = config.kekRing.get(row.key_version);
  if (!kek) throw new HttpError(409, "unknown_key_version");
  const purpose = row.credential_purpose ?? "credential";
  const plaintext = openString(
    {
      keyVersion: row.key_version,
      iv: row.iv,
      ciphertext: row.ciphertext,
      wrappedDek: row.wrapped_dek,
      wrapIv: row.wrap_iv,
      algorithm: "aes-256-gcm",
    },
    kek,
    {
      keyVersion: row.key_version,
      projectId: row.project_id,
      connectionId: row.id,
      purpose,
    },
  );
  const parsed = JSON.parse(plaintext) as CredentialBlob;
  if (!parsed || typeof parsed !== "object" || typeof parsed.kind !== "string") {
    throw new HttpError(409, "ciphertext_invalid");
  }
  return parsed;
}

export function rewrapCredential(config: AppConfig, row: RawConnection): Envelope {
  if (
    !row.ciphertext ||
    !row.iv ||
    !row.wrapped_dek ||
    !row.wrap_iv ||
    !row.key_version ||
    row.dek_algorithm !== "aes-256-gcm"
  ) {
    throw new HttpError(409, "credential_missing");
  }
  const oldKek = config.kekRing.get(row.key_version);
  const newKek = config.kekRing.get(config.kekVersion);
  if (!oldKek || !newKek) throw new HttpError(409, "unknown_key_version");
  const purpose = row.credential_purpose ?? "credential";
  return rewrapString(
    {
      keyVersion: row.key_version,
      iv: row.iv,
      ciphertext: row.ciphertext,
      wrappedDek: row.wrapped_dek,
      wrapIv: row.wrap_iv,
      algorithm: "aes-256-gcm",
    },
    oldKek,
    { keyVersion: row.key_version, projectId: row.project_id, connectionId: row.id, purpose },
    newKek,
    { keyVersion: config.kekVersion, projectId: row.project_id, connectionId: row.id, purpose },
  );
}

export type SealedPkce = {
  verifier: string;
  redirectUri: string;
};

export function sealPkce(
  config: AppConfig,
  binding: { projectId: string; stateId: string },
  material: SealedPkce,
): Envelope {
  const kek = config.kekRing.get(config.kekVersion);
  if (!kek) throw new HttpError(500, "unknown_key_version");
  const plaintext = JSON.stringify({
    verifier: material.verifier,
    redirectUri: material.redirectUri,
  });
  return sealString(plaintext, kek, {
    keyVersion: config.kekVersion,
    projectId: binding.projectId,
    connectionId: binding.stateId,
    purpose: "oauth_pkce",
  });
}

export function openPkce(
  config: AppConfig,
  row: {
    project_id: string;
    id: string;
    pkce_ciphertext: string | null;
    pkce_iv: string | null;
    pkce_wrapped_dek: string | null;
    pkce_wrap_iv: string | null;
    pkce_key_version: number | null;
  },
): SealedPkce {
  if (
    !row.pkce_ciphertext ||
    !row.pkce_iv ||
    !row.pkce_wrapped_dek ||
    !row.pkce_wrap_iv ||
    !row.pkce_key_version
  ) {
    throw new HttpError(409, "pkce_missing");
  }
  const kek = config.kekRing.get(row.pkce_key_version);
  if (!kek) throw new HttpError(409, "unknown_key_version");
  const plaintext = openString(
    {
      keyVersion: row.pkce_key_version,
      iv: row.pkce_iv,
      ciphertext: row.pkce_ciphertext,
      wrappedDek: row.pkce_wrapped_dek,
      wrapIv: row.pkce_wrap_iv,
      algorithm: "aes-256-gcm",
    },
    kek,
    {
      keyVersion: row.pkce_key_version,
      projectId: row.project_id,
      connectionId: row.id,
      purpose: "oauth_pkce",
    },
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    throw new HttpError(409, "ciphertext_invalid");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(409, "ciphertext_invalid");
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.verifier !== "string" || record.verifier.length === 0) {
    throw new HttpError(409, "ciphertext_invalid");
  }
  if (typeof record.redirectUri !== "string" || record.redirectUri.length === 0) {
    throw new HttpError(409, "ciphertext_invalid");
  }
  return { verifier: record.verifier, redirectUri: record.redirectUri };
}
