import { socialWriteScope } from "../operations/social-exec.js";

const PUBLISH = "operations.execute:publish";

// Caller boundary only. It does not prove that a publication was approved.
export function socialProductOwnerDenial(
  isPublisher: boolean,
  operation: string,
): "product_owner_denied" | null {
  if (isPublisher) return null;
  if (operation === "x.publish_tweet" || socialWriteScope(operation) === PUBLISH) {
    return "product_owner_denied";
  }
  return null;
}
