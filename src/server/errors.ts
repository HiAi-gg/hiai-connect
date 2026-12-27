export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly classification: string | undefined;

  constructor(status: number, code: string, classification?: string) {
    super(code);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.classification = classification;
  }
}

export function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; cause?: unknown };
  if (record.code === "23505") return true;
  return isUniqueViolation(record.cause);
}

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name: string }).name === "AbortError"
  );
}
