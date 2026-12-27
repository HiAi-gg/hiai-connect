export type Effect = "allow" | "review" | "deny";

/** How strong an operation is. The operator's catalog sets this, never the agent. */
export type Access = "read" | "draft" | "internal" | "write";

export type Actor = {
  id: string;
  kind: "agent" | "service" | "user";
  /** The person the agent acts for, when the caller proved that delegation. */
  onBehalfOf?: string;
};

export type Attachment = { name: string; digest: string };
export type Money = { amount: number; currency: string };

export type ActionRequest = {
  project: string;
  environment: string;
  actor: Actor;
  action: string;
  connectionId?: string;
  accountId?: string;
  resource?: string;
  /** Stable identity of the thing acted on, for example a post id. */
  subject?: string;
  destination?: string;
  /** Digest or version of the content. Never the content itself. */
  content?: string;
  attachments?: Attachment[];
  /** Opaque recipient ids. */
  recipients?: string[];
  scheduledFor?: string;
  cost?: Money;
  batch?: string;
  idempotencyKey?: string;
};

/** Facts the server looked up. An agent cannot supply them. */
export type Facts = {
  access: Access;
  authority: { ok: true } | { ok: false; code: string; explanation: string };
};

export type TimeWindow = {
  /** ISO weekdays, 1 is Monday. */
  days?: number[];
  from: string;
  to: string;
  timeZone: string;
};

export type Conditions = {
  maxRecipients?: number;
  maxCost?: Money;
  maxAttachments?: number;
  window?: TimeWindow;
};

export type Limit = {
  unit: "actions" | "recipients" | "cost";
  max: number;
  per: "hour" | "day" | "month" | "total";
  currency?: string;
};

export type Rule = {
  id: string;
  effect: Effect;
  /** Exact names or a trailing wildcard, for example `analytics.*`. */
  actions: string[];
  access?: Access[];
  environments?: string[];
  actors?: string[];
  connections?: string[];
  accounts?: string[];
  resources?: string[];
  destinations?: string[];
  when?: Conditions;
  limits?: Limit[];
  batch?: { maxItems?: number; maxCost?: Money };
  /** A temporary allow may lift a review. It never lifts a deny. */
  temporary?: boolean;
  startsAt?: string;
  expiresAt?: string;
  paused?: boolean;
  note?: string;
};

export type Policy = {
  /** A project id, or `*` for rules that apply to every project. */
  project: string;
  version: number;
  rules: Rule[];
};

export type Decision = {
  effect: Effect;
  code: string;
  explanation: string;
  ruleIds: string[];
  /** Policy versions used, as `project@version`. */
  policyVersions: string[];
  /** Digest of the matching rules. An approval stays valid only while this stays the same. */
  basis: string;
  limits: Array<Limit & { ruleId: string; project: string }>;
  batchLimits: Array<{ ruleId: string; maxItems?: number; maxCost?: Money }>;
  expiresAt: string | null;
};

export type Pause = { project: string; action: string; reason: string };
