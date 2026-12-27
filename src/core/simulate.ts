import { evaluate } from "./evaluate.js";
import type { ActionRequest, Effect, Facts, Policy } from "./types.js";

/** One past action. `asked` is true when a person had to confirm it at the time. */
export type HistoryEvent = {
  request: ActionRequest;
  facts: Facts;
  at: string;
  asked: boolean;
  executed: boolean;
};

export type SimulationRow = {
  action: string;
  events: number;
  allow: number;
  review: number;
  deny: number;
};

export type SimulationReport = {
  events: number;
  byEffect: Record<Effect, number>;
  byAction: SimulationRow[];
  /** Number of decisions people made then, and would make under the new policy. */
  requests: { before: number; after: number; per100Before: number; per100After: number };
  /** Executed in the past, denied by the new policy. Each one needs an explanation. */
  newlyDenied: Array<{ index: number; action: string; code: string; explanation: string }>;
  /** Confirmed by a person in the past, automatic under the new policy. */
  newlyAutomatic: number;
  /** Automatic in the past, needs a person under the new policy. */
  newlyAsked: number;
};

/** Replays history through the same decision function. It has no side effects. */
export function simulate(
  policies: readonly Policy[],
  history: readonly HistoryEvent[],
): SimulationReport {
  const byEffect: Record<Effect, number> = { allow: 0, review: 0, deny: 0 };
  const rows = new Map<string, SimulationRow>();
  const prompts = new Set<string>();
  const newlyDenied: SimulationReport["newlyDenied"] = [];
  let before = 0;
  let newlyAutomatic = 0;
  let newlyAsked = 0;
  history.forEach((event, index) => {
    const decision = evaluate({
      request: event.request,
      facts: event.facts,
      policies,
      now: new Date(event.at),
    });
    byEffect[decision.effect] += 1;
    const action = event.request.action;
    const row = rows.get(action) ?? { action, events: 0, allow: 0, review: 0, deny: 0 };
    row.events += 1;
    row[decision.effect] += 1;
    rows.set(action, row);
    if (event.asked) before += 1;
    if (decision.effect === "review") {
      const { project, batch } = event.request;
      prompts.add(batch ? `batch\0${project}\0${batch}` : `event\0${index}`);
      if (!event.asked) newlyAsked += 1;
    }
    if (decision.effect === "allow" && event.asked) newlyAutomatic += 1;
    if (decision.effect === "deny" && event.executed) {
      newlyDenied.push({ index, action, code: decision.code, explanation: decision.explanation });
    }
  });
  const per100 = (value: number) =>
    history.length === 0 ? 0 : Math.round((value / history.length) * 10_000) / 100;
  return {
    events: history.length,
    byEffect,
    byAction: [...rows.values()].sort((a, b) => b.events - a.events),
    requests: {
      before,
      after: prompts.size,
      per100Before: per100(before),
      per100After: per100(prompts.size),
    },
    newlyDenied,
    newlyAutomatic,
    newlyAsked,
  };
}
