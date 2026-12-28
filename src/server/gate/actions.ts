import type { Access } from "../../core/types.js";
import { writeScopeFor } from "../operations/fixed.js";
import { restOperation } from "../operations/rest.js";

/**
 * Actions that a service performs itself after asking for a decision. The access level is fixed
 * here, so a caller cannot describe a publication as a draft.
 */
export const SERVICE_ACTIONS: Record<string, Access> = {
  "store.catalog_list": "read",
  "store.item_get": "read",
  "store.translations_missing": "read",
  "store.products_from_links": "draft",
  "store.product_update": "write",
  "store.collection_save": "write",
  "store.collections_order": "write",
  "store.collection_layout": "write",
  "store.photo_upload_link": "write",
  "store.guide_save": "write",
  "store.products_publish": "write",
  "store.item_unpublish": "write",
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
