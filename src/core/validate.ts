import type { ActionRequest, Limit, Money, Rule } from "./types.js";

export class ConnectError extends Error {
  constructor(
    readonly code: string,
    message: string = code,
    readonly status = 400,
  ) {
    super(message);
  }
}

const NAME = /^[A-Za-z0-9._:@/+-]{1,200}$/;
const ACTION = /^[a-z0-9_]+(?:[.-][a-z0-9_]+)*$/;
const PATTERN = /^(?:\*|[a-z0-9_]+(?:[.-][a-z0-9_]+)*(?:\.\*)?)$/;
const CURRENCY = /^[A-Z]{3}$/;
const CLOCK = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const EFFECTS = ["allow", "review", "deny"];
const ACCESS = ["read", "draft", "internal", "write"];
const UNITS = ["actions", "recipients", "cost"];
const PERIODS = ["hour", "day", "month", "total"];

function fail(message: string): never {
  throw new ConnectError("invalid_input", message);
}

function known(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) fail(`${label}: unknown field "${key}"`);
  }
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    fail(`${label} must be an object`);
  return value as Record<string, unknown>;
}

function name(value: unknown, label: string): string {
  if (typeof value !== "string" || !NAME.test(value)) fail(`${label} is not a valid identifier`);
  return value;
}

function optionalName(value: unknown, label: string): void {
  if (value !== undefined) name(value, label);
}

function names(value: unknown, label: string): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.length === 0 || value.length > 200) {
    fail(`${label} must be a list with 1 to 200 entries`);
  }
  for (const item of value) name(item, label);
}

export function isoTime(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
    !Number.isFinite(Date.parse(value))
  ) {
    fail(`${label} must be an ISO time with a time zone`);
  }
  return new Date(value).toISOString();
}

function money(value: unknown, label: string): Money {
  const record = object(value, label);
  known(record, ["amount", "currency"], label);
  if (typeof record.amount !== "number" || !Number.isFinite(record.amount) || record.amount < 0) {
    fail(`${label}.amount must be zero or more`);
  }
  if (typeof record.currency !== "string" || !CURRENCY.test(record.currency)) {
    fail(`${label}.currency must be a three-letter code`);
  }
  return record as Money;
}

function count(value: unknown, label: string): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 0)) {
    fail(`${label} must be a whole number`);
  }
}

const REQUEST_KEYS = [
  "project",
  "environment",
  "actor",
  "action",
  "connectionId",
  "accountId",
  "resource",
  "subject",
  "destination",
  "content",
  "attachments",
  "recipients",
  "scheduledFor",
  "cost",
  "batch",
  "idempotencyKey",
] as const;

/** Rejects unknown fields, so a caller cannot smuggle in `approved: true` or a URL. */
export function validateRequest(input: unknown): ActionRequest {
  const value = object(input, "request");
  known(value, REQUEST_KEYS, "request");
  if (value.project === "*") fail("project must be one project");
  name(value.project, "project");
  name(value.environment, "environment");
  const actor = object(value.actor, "actor");
  known(actor, ["id", "kind", "onBehalfOf"], "actor");
  name(actor.id, "actor.id");
  if (!["agent", "service", "user"].includes(actor.kind as string)) fail("actor.kind is unknown");
  optionalName(actor.onBehalfOf, "actor.onBehalfOf");
  if (typeof value.action !== "string" || !ACTION.test(value.action)) fail("action is not valid");
  for (const key of [
    "connectionId",
    "accountId",
    "resource",
    "subject",
    "destination",
    "content",
    "batch",
    "idempotencyKey",
  ] as const) {
    optionalName(value[key], key);
  }
  if (value.attachments !== undefined) {
    if (!Array.isArray(value.attachments) || value.attachments.length > 100) {
      fail("attachments must be a list of up to 100 files");
    }
    for (const item of value.attachments) {
      const file = object(item, "attachment");
      known(file, ["name", "digest"], "attachment");
      if (typeof file.name !== "string" || !file.name || file.name.length > 200) {
        fail("attachment.name is not valid");
      }
      name(file.digest, "attachment.digest");
    }
  }
  if (value.recipients !== undefined) {
    if (!Array.isArray(value.recipients) || value.recipients.length > 100_000) {
      fail("recipients must be a list of up to 100000 ids");
    }
    for (const item of value.recipients) name(item, "recipient");
    if (new Set(value.recipients).size !== value.recipients.length) fail("recipients repeat");
  }
  if (value.cost !== undefined) money(value.cost, "cost");
  const request = value as unknown as ActionRequest;
  return value.scheduledFor === undefined
    ? request
    : { ...request, scheduledFor: isoTime(value.scheduledFor, "scheduledFor") };
}

function validateLimit(input: unknown, label: string): void {
  const limit = object(input, label);
  known(limit, ["unit", "max", "per", "currency"], label);
  if (!UNITS.includes(limit.unit as string)) fail(`${label}.unit is unknown`);
  if (!PERIODS.includes(limit.per as string)) fail(`${label}.per is unknown`);
  if (typeof limit.max !== "number" || !Number.isFinite(limit.max) || limit.max < 0) {
    fail(`${label}.max must be zero or more`);
  }
  if ((limit as Limit).unit === "cost") {
    if (typeof limit.currency !== "string" || !CURRENCY.test(limit.currency)) {
      fail(`${label}.currency is required for a cost limit`);
    }
  } else if (limit.currency !== undefined) fail(`${label}.currency is only for a cost limit`);
}

export function validateRules(input: unknown): Rule[] {
  if (!Array.isArray(input) || input.length > 500) fail("rules must be a list of up to 500 rules");
  const ids = new Set<string>();
  for (const item of input) {
    const rule = object(item, "rule");
    known(
      rule,
      [
        "id",
        "effect",
        "actions",
        "access",
        "environments",
        "actors",
        "connections",
        "accounts",
        "resources",
        "destinations",
        "when",
        "limits",
        "batch",
        "temporary",
        "startsAt",
        "expiresAt",
        "paused",
        "note",
      ],
      "rule",
    );
    const id = name(rule.id, "rule.id");
    const label = `rule ${id}`;
    if (ids.has(id)) fail(`${label} repeats`);
    ids.add(id);
    if (!EFFECTS.includes(rule.effect as string)) fail(`${label}: effect is unknown`);
    if (
      !Array.isArray(rule.actions) ||
      rule.actions.length === 0 ||
      rule.actions.some((action) => typeof action !== "string" || !PATTERN.test(action))
    ) {
      fail(`${label}: actions are not valid`);
    }
    if (
      rule.access !== undefined &&
      (!Array.isArray(rule.access) ||
        rule.access.length === 0 ||
        rule.access.some((access) => !ACCESS.includes(access as string)))
    ) {
      fail(`${label}: access is not valid`);
    }
    for (const key of [
      "environments",
      "actors",
      "connections",
      "accounts",
      "resources",
      "destinations",
    ] as const) {
      names(rule[key], `${label}: ${key}`);
    }
    if (rule.when !== undefined) {
      const when = object(rule.when, `${label}: when`);
      known(when, ["maxRecipients", "maxCost", "maxAttachments", "window"], `${label}: when`);
      count(when.maxRecipients, `${label}: maxRecipients`);
      count(when.maxAttachments, `${label}: maxAttachments`);
      if (when.maxCost !== undefined) money(when.maxCost, `${label}: maxCost`);
      if (when.window !== undefined) {
        const window = object(when.window, `${label}: window`);
        known(window, ["days", "from", "to", "timeZone"], `${label}: window`);
        if (!CLOCK.test(String(window.from)) || !CLOCK.test(String(window.to))) {
          fail(`${label}: window needs HH:MM times`);
        }
        if (window.from === window.to) fail(`${label}: window is empty`);
        if (
          window.days !== undefined &&
          (!Array.isArray(window.days) ||
            window.days.length === 0 ||
            window.days.some((day) => !Number.isInteger(day) || day < 1 || day > 7))
        ) {
          fail(`${label}: window days are 1 to 7`);
        }
        try {
          new Intl.DateTimeFormat("en-US", { timeZone: String(window.timeZone) });
        } catch {
          fail(`${label}: unknown time zone`);
        }
      }
    }
    if (rule.limits !== undefined) {
      if (!Array.isArray(rule.limits)) fail(`${label}: limits must be a list`);
      for (const limit of rule.limits) validateLimit(limit, `${label}: limit`);
    }
    if (rule.batch !== undefined) {
      const batch = object(rule.batch, `${label}: batch`);
      known(batch, ["maxItems", "maxCost"], `${label}: batch`);
      count(batch.maxItems, `${label}: batch.maxItems`);
      if (batch.maxCost !== undefined) money(batch.maxCost, `${label}: batch.maxCost`);
    }
    if (rule.startsAt !== undefined) isoTime(rule.startsAt, `${label}: startsAt`);
    if (rule.expiresAt !== undefined) isoTime(rule.expiresAt, `${label}: expiresAt`);
    for (const key of ["temporary", "paused"] as const) {
      if (rule[key] !== undefined && typeof rule[key] !== "boolean") {
        fail(`${label}: ${key} must be true or false`);
      }
    }
    if (rule.temporary && (rule.effect !== "allow" || rule.expiresAt === undefined)) {
      fail(`${label}: a temporary rule must allow and must expire`);
    }
    if (rule.note !== undefined && (typeof rule.note !== "string" || rule.note.length > 500)) {
      fail(`${label}: note is too long`);
    }
  }
  return input as Rule[];
}
