import { describe, expect, test } from "bun:test";
import { draftRules } from "../src/core/draft.js";
import { evaluate, insideWindow } from "../src/core/evaluate.js";
import { simulate } from "../src/core/simulate.js";
import type { ActionRequest, Rule } from "../src/core/types.js";
import { validateRequest, validateRules } from "../src/core/validate.js";
import { post, WRITE } from "./helpers.js";

const now = new Date("2030-01-07T10:00:00Z");
const decide = (rules: Rule[], request: ActionRequest = post(1)) =>
  evaluate({ request, facts: WRITE, policies: [{ project: "alpha", version: 1, rules }], now });
const rule = (effect: Rule["effect"], extra: Partial<Rule> = {}): Rule => ({
  id: effect,
  effect,
  actions: ["publish.*"],
  ...extra,
});

describe("evaluate", () => {
  test("deny beats review, review beats allow, nothing means review", () => {
    expect(decide([rule("allow"), rule("review"), rule("deny")]).effect).toBe("deny");
    expect(decide([rule("allow"), rule("review")]).effect).toBe("review");
    expect(decide([rule("allow")]).effect).toBe("allow");
    expect(decide([])).toMatchObject({ effect: "review", code: "no_rule" });
  });

  test("a temporary allow lifts a review until it expires, never a deny", () => {
    const temporary = rule("allow", {
      id: "t",
      temporary: true,
      expiresAt: "2030-01-07T11:00:00Z",
    });
    expect(decide([temporary, rule("review")]).code).toBe("allowed_temporarily");
    expect(decide([temporary, rule("deny")]).effect).toBe("deny");
    const over = { ...temporary, expiresAt: "2030-01-07T09:00:00Z" };
    expect(decide([over, rule("review")]).effect).toBe("review");
  });

  test("a paused allow stops allowing; a paused deny still denies", () => {
    expect(decide([rule("allow", { paused: true })]).effect).toBe("review");
    expect(decide([rule("deny", { paused: true })]).effect).toBe("deny");
  });

  test("conditions that are not met or not known ask a person", () => {
    const capped = rule("allow", { when: { maxCost: { amount: 5, currency: "EUR" } } });
    const cost = (amount: number, currency = "EUR") => post(1, { cost: { amount, currency } });
    expect(decide([capped], cost(5)).effect).toBe("allow");
    expect(decide([capped], cost(6)).effect).toBe("review");
    expect(decide([capped], cost(1, "USD")).effect).toBe("review");
    expect(decide([capped]).explanation).toContain("cost is unknown");
    // A second, broader allow must not hide the condition.
    expect(decide([capped, rule("allow", { id: "all" })], cost(6)).effect).toBe("review");
  });

  test("rules of another project never apply", () => {
    const policies = [{ project: "beta", version: 1, rules: [rule("allow")] }];
    expect(evaluate({ request: post(1), facts: WRITE, policies, now }).code).toBe("no_rule");
  });

  test("windows work across midnight and time zones", () => {
    const night = { from: "22:00", to: "02:00", timeZone: "Europe/Madrid", days: [1] };
    expect(insideWindow(night, new Date("2030-01-07T21:30:00Z"))).toBe(true);
    expect(insideWindow(night, new Date("2030-01-08T00:30:00Z"))).toBe(true);
    expect(insideWindow(night, new Date("2030-01-07T00:30:00Z"))).toBe(false);
  });
});

describe("validation", () => {
  test("unknown fields are rejected", () => {
    expect(() => validateRequest({ ...post(1), approved: true })).toThrow("approved");
    expect(() => validateRules([{ ...rule("deny"), when_: {} }])).toThrow("when_");
  });
  test("a request cannot name every project", () => {
    expect(() => validateRequest(post(1, { project: "*" }))).toThrow("one project");
  });
  test("a temporary rule must end", () => {
    expect(() => validateRules([rule("allow", { temporary: true })])).toThrow("must expire");
  });
});

describe("plain-language rules", () => {
  test("English and Russian give the same exact rules", () => {
    const english = draftRules(
      "Allow analytics, prepare ad drafts without launching, review posts as a series, block budgets",
    );
    const russian = draftRules(
      "Разрешать аналитику, готовить рекламные черновики без запуска, согласовывать публикации серией, запрещать бюджет",
    );
    expect(english.unclear).toEqual([]);
    expect(russian).toEqual(english);
    expect(english.rules.map((item) => item.id)).toEqual([
      "allow-analytics",
      "allow-ads-drafts",
      "deny-ads-launch",
      "review-publishing",
      "deny-budget",
    ]);
    validateRules(english.rules);
  });
  test("what is not understood is reported, not guessed", () => {
    expect(draftRules("Allow teleportation").unclear).toEqual(["Allow teleportation"]);
    expect(draftRules("Allow posts except 7 of them").rules).toEqual([]);
  });
  test("one unknown word is enough to hold a clause back", () => {
    for (const text of [
      "Allow posts except on weekends",
      "Allow only analytics from Berlin",
      "Allow posts unless they are long",
      "Allow emails without approval",
      "Run nothing but good ads",
      "Разрешать публикации кроме выходных",
      "Разрешать только короткие публикации",
    ]) {
      expect(draftRules(text)).toMatchObject({ rules: [], unclear: [text] });
    }
    const mixed = draftRules("Allow analytics and dance");
    expect(mixed.rules.map((item) => item.id)).toEqual(["allow-analytics"]);
    expect(mixed.unclear).toEqual(["dance"]);
  });
  test("a clause without a verb follows the nearest one, understood or not", () => {
    const { rules } = draftRules("Allow analytics, block unicorns, posts");
    expect(rules.map((item) => item.id)).toEqual(["allow-analytics", "deny-publishing"]);
    expect(draftRules("Allow analytics and emails").rules.map((item) => item.id)).toEqual([
      "allow-analytics",
      "allow-email",
    ]);
  });
  test("ordinary wording is understood in full", () => {
    for (const text of [
      "Allow analytics, prepare drafts, review publications as a series, block private data",
      "Allow analytics, review publications as a series, block ad budgets",
      "Allow my agents to read analytics, never change ad budgets, ask me before publishing",
      "Allow up to 50 emails per day, do not launch ads, allow internal operations",
      "Разреши аналитику, черновики готовь сам, публикации согласовывай серией, запрети менять рекламный бюджет",
      "Разреши чтение аналитики, не разрешай рассылки, запрети запуск рекламы и передачу личных данных",
    ]) {
      expect(draftRules(text).unclear).toEqual([]);
    }
  });
  test("negations never become permissions", () => {
    for (const text of ["Do not allow posts", "Never publish posts", "Не разрешать публикации"]) {
      expect(draftRules(text).rules[0]?.effect).toBe("deny");
    }
  });
  test("asking before publications leaves drafts alone", () => {
    const { rules } = draftRules("prepare drafts, review publications");
    const draft = evaluate({
      request: post(1, { action: "publish.draft" }),
      facts: { access: "draft", authority: { ok: true } },
      policies: [{ project: "alpha", version: 1, rules }],
      now,
    });
    expect(draft.effect).toBe("allow");
  });
});

test("simulation counts a series as one request and lists new denials", () => {
  const event = (n: number, extra: Partial<ActionRequest> = {}) => ({
    request: post(n, extra),
    facts: WRITE,
    at: now.toISOString(),
    asked: true,
    executed: true,
  });
  const report = simulate(
    [
      {
        project: "alpha",
        version: 1,
        rules: [rule("review"), { id: "no-ads", effect: "deny", actions: ["ads.*"] }],
      },
    ],
    [event(1), event(2), event(3, { batch: undefined }), event(4, { action: "ads.launch" })],
  );
  expect(report.requests).toMatchObject({ before: 4, after: 2 });
  expect(report.newlyDenied).toMatchObject([{ index: 3, code: "denied_by_rule" }]);
});

test("a topic can use the action names of your own adapters", () => {
  const draft = draftRules("allow analytics", { actions: { analytics: ["ga4.*", "search.*"] } });
  expect(draft.rules).toEqual([
    { id: "allow-analytics", effect: "allow", actions: ["ga4.*", "search.*"], access: ["read"] },
  ]);
});
