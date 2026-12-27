import { createHash } from "node:crypto";
import type { ActionRequest } from "./types.js";

/** JSON with sorted keys, so equal values always give equal digests. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
  return `{${entries.join(",")}}`;
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * Digest of everything a person approves. Recipients are left out on purpose: removing one keeps
 * the approval, adding one does not. The engine checks that separately.
 */
export function fingerprint(request: ActionRequest): string {
  return sha256(
    canonicalJson({
      project: request.project,
      environment: request.environment,
      actor: request.actor.id,
      onBehalfOf: request.actor.onBehalfOf,
      action: request.action,
      connectionId: request.connectionId,
      accountId: request.accountId,
      resource: request.resource,
      subject: request.subject,
      destination: request.destination,
      content: request.content,
      attachments: [...(request.attachments ?? [])].sort((a, b) =>
        `${a.name}\0${a.digest}` < `${b.name}\0${b.digest}` ? -1 : 1,
      ),
      scheduledFor: request.scheduledFor,
      cost: request.cost,
    }),
  );
}
