const SECRET_KEY =
  /token|secret|password|authorization|ciphertext|apikey|api_key|refresh|private|database|kek|credential|wrapped/i;

const JWT_VALUE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const CREDENTIAL_QUERY =
  /(?:^|[?&#]|%3[fF]|%26)(?:access_token|refresh_token|id_token|client_secret|code|api_key|apikey|client_id)(?:=|%3[dD])/i;

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function credentialQuery(value: string): boolean {
  if (CREDENTIAL_QUERY.test(value)) return true;
  const decoded = safeDecode(value);
  return decoded !== value && CREDENTIAL_QUERY.test(decoded);
}

export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[redacted]";
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.includes("postgres://") || value.includes("postgresql://")) return "[redacted]";
    if (JWT_VALUE.test(value)) return "[redacted]";
    if (credentialQuery(value)) return "[redacted]";
    if (value.length > 4000) return "[redacted]";
    return value;
  }
  if (Array.isArray(value)) return value.map((entry) => redact(entry, depth + 1));
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      output[key] = SECRET_KEY.test(key) ? "[redacted]" : redact(entry, depth + 1);
    }
    return output;
  }
  return "[redacted]";
}

const SENSITIVE_FIELD =
  /token|secret|password|authorization|api[-_]?key|credential|refresh|private[-_]?key|wrapped|ciphertext/i;

export function sanitizePublic(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 8) return undefined;
  if (value === null || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (holdsSecret(value, secrets) || credentialQuery(value)) return undefined;
    if (value.length > 4000) return undefined;
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map((entry) => sanitizePublic(entry, secrets, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SENSITIVE_FIELD.test(key)) continue;
      const cleaned = sanitizePublic(entry, secrets, depth + 1);
      if (cleaned !== undefined) output[key] = cleaned;
    }
    return output;
  }
  return undefined;
}

function holdsSecret(value: string, secrets: readonly string[]): boolean {
  const decoded = safeDecode(value);
  const twice = safeDecode(decoded);
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    if (value.includes(secret) || decoded.includes(secret) || twice.includes(secret)) return true;
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret && (value.includes(encoded) || decoded.includes(encoded))) return true;
    if (value.includes(encodeURIComponent(encoded))) return true;
  }
  return false;
}
