import type { Access } from "../../core/types.js";
import { jsonObject } from "./external.js";

/** Who may make changes with an exact action, and where. */
export type Writer = { project: string; account: string; resource: string; actors: string[] };

/**
 * Actions of your own services, next to the built-in ones. With `exact`, every command belongs to
 * one person, one exact content and one receipt, and only the listed writers may make changes.
 */
export type ActionGroup = {
  actions: Record<string, Access>;
  exact: boolean;
  writers: Writer[];
};
export type ActionGroups = Record<string, ActionGroup>;

const NAME = "CONNECT_SERVICE_ACTIONS";
const ACCESS: readonly unknown[] = ["read", "draft", "internal", "write"];

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const onlyKeys = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const isText = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 200;

function isWriter(value: unknown): value is Writer {
  return (
    isObject(value) &&
    onlyKeys(value, ["project", "account", "resource", "actors"]) &&
    [value.project, value.account, value.resource].every(isText) &&
    Array.isArray(value.actors) &&
    value.actors.length > 0 &&
    value.actors.every(isText)
  );
}

/** `reserved` are the first words of built-in actions and operations, which cannot be redefined. */
export function parseServiceActions(
  raw: string | undefined,
  reserved: ReadonlySet<string>,
): ActionGroups {
  const groups: ActionGroups = {};
  for (const [name, value] of Object.entries(jsonObject(NAME, raw) ?? {})) {
    if (!isObject(value)) throw new Error(`invalid configuration: ${NAME}`);
    const { actions, exact = false, writers = [] } = value;
    const valid =
      /^[a-z][a-z0-9_-]{0,31}$/.test(name) &&
      !reserved.has(name) &&
      onlyKeys(value, ["actions", "exact", "writers"]) &&
      isObject(actions) &&
      Object.keys(actions).length > 0 &&
      Object.entries(actions).every(
        ([action, access]) => /^[a-z][a-z0-9_.]{0,79}$/.test(action) && ACCESS.includes(access),
      ) &&
      typeof exact === "boolean" &&
      Array.isArray(writers) &&
      writers.every(isWriter) &&
      // Without `exact` nobody would check this list, so it must not look as if it worked.
      (exact || writers.length === 0);
    if (!valid) throw new Error(`invalid configuration: ${NAME}`);
    groups[name] = { actions: actions as Record<string, Access>, exact, writers };
  }
  return groups;
}

const split = (action: string): [string, string] => {
  const dot = action.indexOf(".");
  return dot < 0 ? [action, ""] : [action.slice(0, dot), action.slice(dot + 1)];
};

export function groupAccess(groups: ActionGroups, action: string): Access | undefined {
  const [name, rest] = split(action);
  const actions = Object.hasOwn(groups, name) ? groups[name]?.actions : undefined;
  return actions && Object.hasOwn(actions, rest) ? actions[rest] : undefined;
}

/** The group and its name when the action follows the exact rules. */
export function exactGroup(
  groups: ActionGroups,
  action: string,
): (ActionGroup & { name: string }) | undefined {
  const [name] = split(action);
  const group = Object.hasOwn(groups, name) ? groups[name] : undefined;
  return group?.exact ? { ...group, name } : undefined;
}
