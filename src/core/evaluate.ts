import { canonicalJson, sha256 } from "./canonical.js";
import type {
  ActionRequest,
  Conditions,
  Decision,
  Effect,
  Facts,
  Pause,
  Policy,
  Rule,
  TimeWindow,
} from "./types.js";

export type EvaluationInput = {
  request: ActionRequest;
  facts: Facts;
  policies: readonly Policy[];
  pauses?: readonly Pause[];
  now: Date;
  /** Result when no rule matches. Never `allow`. */
  fallback?: "review" | "deny";
};

export function matchesAction(pattern: string, action: string): boolean {
  if (pattern === "*" || pattern === action) return true;
  return pattern.endsWith(".*") && action.startsWith(pattern.slice(0, -1));
}

function listed(list: readonly string[] | undefined, value: string | undefined): boolean {
  return list === undefined || (value !== undefined && list.includes(value));
}

function inScope(rule: Rule, request: ActionRequest, facts: Facts): boolean {
  return (
    rule.actions.some((pattern) => matchesAction(pattern, request.action)) &&
    (rule.access === undefined || rule.access.includes(facts.access)) &&
    listed(rule.environments, request.environment) &&
    listed(rule.actors, request.actor.id) &&
    listed(rule.connections, request.connectionId) &&
    listed(rule.accounts, request.accountId) &&
    listed(rule.resources, request.resource) &&
    listed(rule.destinations, request.destination)
  );
}

function inForce(rule: Rule, now: Date): boolean {
  if (rule.startsAt && Date.parse(rule.startsAt) > now.getTime()) return false;
  if (rule.expiresAt && Date.parse(rule.expiresAt) <= now.getTime()) return false;
  // A paused allow stops allowing. A paused deny or review keeps protecting.
  return !(rule.paused && rule.effect === "allow");
}

export function insideWindow(window: TimeWindow, at: Date): boolean {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: window.timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const part = (type: string) => parts.find((item) => item.type === type)?.value ?? "";
  let day = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(part("weekday")) + 1;
  const clock = `${part("hour")}:${part("minute")}`;
  const overnight = window.from > window.to;
  const inside = overnight
    ? clock >= window.from || clock < window.to
    : clock >= window.from && clock < window.to;
  if (overnight && clock < window.to) day = day === 1 ? 7 : day - 1;
  return inside && (window.days === undefined || window.days.includes(day));
}

function unmet(when: Conditions | undefined, request: ActionRequest, now: Date): string | null {
  if (!when) return null;
  if (when.maxRecipients !== undefined) {
    if (!request.recipients) return "the number of recipients is unknown";
    if (request.recipients.length > when.maxRecipients) {
      return `${request.recipients.length} recipients exceed the allowed ${when.maxRecipients}`;
    }
  }
  if (
    when.maxAttachments !== undefined &&
    (request.attachments?.length ?? 0) > when.maxAttachments
  ) {
    return `more than ${when.maxAttachments} attachments`;
  }
  if (when.maxCost) {
    if (!request.cost) return "the cost is unknown";
    if (request.cost.currency !== when.maxCost.currency) return "the cost is in another currency";
    if (request.cost.amount > when.maxCost.amount) {
      return `the cost exceeds ${when.maxCost.amount} ${when.maxCost.currency}`;
    }
  }
  if (when.window) {
    const at = request.scheduledFor ? new Date(request.scheduledFor) : now;
    if (!insideWindow(when.window, at)) return "the time is outside the allowed window";
  }
  return null;
}

type Match = { rule: Rule; project: string };

/**
 * Pure policy decision. The strictest matching result wins: deny, then review, then allow.
 * A policy can only narrow what the server already established in `facts`.
 */
export function evaluate(input: EvaluationInput): Decision {
  const { request, facts, now } = input;
  const policies = input.policies.filter(
    (policy) => policy.project === "*" || policy.project === request.project,
  );
  const matches: Match[] = [];
  for (const policy of policies) {
    for (const rule of policy.rules) {
      if (inScope(rule, request, facts) && inForce(rule, now)) {
        matches.push({ rule, project: policy.project });
      }
    }
  }
  matches.sort((a, b) => (`${a.project}\0${a.rule.id}` < `${b.project}\0${b.rule.id}` ? -1 : 1));

  const decide = (
    effect: Effect,
    code: string,
    explanation: string,
    used: readonly Match[],
  ): Decision => {
    const expiries = used
      .map(({ rule }) => rule.expiresAt)
      .filter((value): value is string => value !== undefined)
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    return {
      effect,
      code,
      explanation,
      ruleIds: used.map(({ rule }) => rule.id),
      policyVersions: policies.map((policy) => `${policy.project}@${policy.version}`),
      basis: sha256(
        canonicalJson(
          matches
            .filter(({ rule }) => !rule.temporary)
            .map(({ rule, project }) => ({ project, rule })),
        ),
      ),
      limits: matches.flatMap(({ rule, project }) =>
        (rule.limits ?? []).map((limit) => ({ ...limit, ruleId: rule.id, project })),
      ),
      batchLimits: matches.flatMap(({ rule }) =>
        rule.batch ? [{ ruleId: rule.id, ...rule.batch }] : [],
      ),
      expiresAt: expiries[0] ?? null,
    };
  };

  if (!facts.authority.ok) {
    return decide("deny", facts.authority.code, facts.authority.explanation, []);
  }
  const pause = (input.pauses ?? []).find(
    (item) =>
      (item.project === "*" || item.project === request.project) &&
      matchesAction(item.action, request.action),
  );
  if (pause) return decide("deny", "paused", `Automation is paused: ${pause.reason}`, []);

  const denied = matches.filter(({ rule }) => rule.effect === "deny");
  if (denied.length > 0) {
    return decide("deny", "denied_by_rule", describe(denied, "blocks this action"), denied);
  }

  const allowed: Match[] = [];
  const failed: Array<{ match: Match; reason: string }> = [];
  for (const match of matches.filter(({ rule }) => rule.effect === "allow")) {
    const reason = unmet(match.rule.when, request, now);
    if (reason) failed.push({ match, reason });
    else allowed.push(match);
  }
  const temporary = allowed.filter(({ rule }) => rule.temporary);
  if (temporary.length > 0) {
    return decide(
      "allow",
      "allowed_temporarily",
      describe(temporary, "allows this action for a limited time"),
      temporary,
    );
  }
  const review = matches.filter(({ rule }) => rule.effect === "review");
  if (review.length > 0) {
    return decide("review", "review_required", describe(review, "asks for a decision"), review);
  }
  // Every applicable allow must hold, otherwise a broad rule would hide a narrow condition.
  const missed = failed.filter(({ match }) => !match.rule.temporary);
  const first = missed[0];
  if (first) {
    return decide(
      "review",
      "outside_conditions",
      `Rule "${first.match.rule.id}" does not cover this: ${first.reason}`,
      missed.map(({ match }) => match),
    );
  }
  if (allowed.length > 0) {
    return decide("allow", "allowed_by_rule", describe(allowed, "allows this action"), allowed);
  }
  return input.fallback === "deny"
    ? decide("deny", "no_rule", "No rule covers this action", [])
    : decide("review", "no_rule", "No rule covers this action yet", []);
}

function describe(matches: readonly Match[], verb: string): string {
  const first = matches[0];
  if (!first) return "";
  const note = first.rule.note ? ` (${first.rule.note})` : "";
  const more = matches.length > 1 ? `, and ${matches.length - 1} more` : "";
  return `Rule "${first.rule.id}"${note} ${verb}${more}`;
}
