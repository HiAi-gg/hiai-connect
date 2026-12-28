import type { Access } from "../../core/types.js";
import { writeScopeFor } from "../operations/fixed.js";
import { restOperation } from "../operations/rest.js";
import { ACTIVE_CONNECTION_PROVIDERS, PENDING_PROVIDERS } from "../providers/catalog.js";

/**
 * Actions that a service performs itself after asking for a decision. CONNECT_SERVICE_ACTIONS can
 * add more. The access level is fixed on the server, so a caller cannot describe a publication as a draft.
 */
export const SERVICE_ACTIONS: Record<string, Access> = {
  "email.campaign": "write",
  "email.send": "write",
  "email.test": "internal",
  "crm.contact.update": "internal",
  "publish.draft": "draft",
  "publish.post": "write",
  "publish.article": "write",
  "publish.article.draft": "draft",
  "ads.draft": "draft",
  "ads.launch": "write",
  "ads.budget.change": "write",
  "analytics.read": "read",
  "content.draft": "draft",
  "agent.task": "internal",
};

/** The first word of everything the server knows itself. Own actions need another one. */
export const RESERVED_GROUPS: ReadonlySet<string> = new Set(
  [
    ...Object.keys(SERVICE_ACTIONS),
    ...ACTIVE_CONNECTION_PROVIDERS,
    ...PENDING_PROVIDERS,
    "search_console",
  ].map((name) => name.split(".")[0] ?? name),
);

/** Never available through this route, whatever the rules say. */
export const BLOCKED_ACTIONS: Record<string, string> = {
  "ads.launch": "Ad launch is not enabled in Connect",
  "ads.budget.change": "Ad budgets cannot be changed through Connect",
};

/** Operation names behind the words people use when they describe a rule. */
export const RULE_WORDS: Record<string, string[]> = {
  analytics: ["analytics.*", "ga4.*", "search_console.*"],
};

export function operationAccess(operation: string): Access {
  const rest = restOperation(operation);
  if (rest) return rest.operation.access;
  return writeScopeFor(operation) ? "write" : "read";
}
