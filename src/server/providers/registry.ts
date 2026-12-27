import { COVERAGE_EXECUTABLE } from "../operations/fixed.js";
import { IMPLEMENTED_OPERATIONS } from "./catalog.js";

export function executableOperations(): string[] {
  return [...IMPLEMENTED_OPERATIONS, ...COVERAGE_EXECUTABLE];
}

/** Known, but not available yet. */
export function pendingOperations(): string[] {
  return ["gtm.list_containers", "gtm.publish_version", "google.service_account"];
}
