import { socialWriteScope } from "../operations/social-exec.js";
import { ROLES, type ServiceId } from "../providers/catalog.js";

const PUBLISH = "operations.execute:publish";

// Caller boundary only. It does not prove that a publication was approved.
export function socialProductOwnerDenial(
  serviceId: ServiceId,
  operation: string,
): "product_owner_denied" | null {
  if (serviceId === ROLES.publish) return null;
  if (operation === "x.publish_tweet" || socialWriteScope(operation) === PUBLISH) {
    return "product_owner_denied";
  }
  return null;
}
