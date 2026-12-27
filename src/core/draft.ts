import type { Access, Effect, Rule } from "./types.js";

export type DraftResult = {
  rules: Rule[];
  /** One exact sentence per rule, to show before saving. */
  preview: string[];
  /** Parts of the sentence that were not understood. Do not save while this is not empty. */
  unclear: string[];
};

/** Action names of your own adapters for a topic, for example `{ analytics: ["ga4.*"] }`. */
export type DraftOptions = { actions?: Record<string, string[]> };

type Topic = { id: string; words: RegExp; actions: string[]; access?: Access[] };

const TOPICS: Topic[] = [
  {
    id: "budget",
    words: /\b(budgets?|spend(ing)?|bids?)\b|бюджет|ставк|расход/iu,
    actions: ["ads.budget.*"],
  },
  {
    id: "ads-launch",
    words:
      /\b(launch(ing)?|start(ing)?|run(ning)?|enable|enabling)\b.*\b(ads?|campaigns?)\b|запуск\p{L}* реклам|реклам\p{L}* запуск/iu,
    actions: ["ads.launch"],
  },
  {
    id: "ads-drafts",
    words:
      /\b(ads?|campaigns?|advertising)\b.*\bdrafts?\b|\bdrafts?\b.*\b(ads?|campaigns?|advertising)\b|реклам\p{L}* черновик|черновик\p{L}* реклам/iu,
    actions: ["ads.*"],
    access: ["draft"],
  },
  {
    id: "analytics",
    words: /\b(analytics|reports?|statistics|search console)\b|аналитик|отч[её]т|статистик/iu,
    actions: ["analytics.*"],
    access: ["read"],
  },
  {
    id: "drafts",
    words: /\bdrafts?\b|черновик/iu,
    actions: ["*"],
    access: ["draft"],
  },
  {
    id: "publishing",
    words:
      /\b(publish(ing)?|publications?|posts?|posting)\b|публикац|публиков|пост(ы|ов|ами)?(?!\p{L})/iu,
    actions: ["publish.*"],
    access: ["write"],
  },
  {
    id: "email",
    words: /\b(e-?mails?|newsletters?|mailings?|campaign mail)\b|рассыл|письм|писем/iu,
    actions: ["email.*"],
    access: ["write"],
  },
  {
    id: "private-data",
    words: /\b(private|personal|customer) data\b|(приватн|персональн|личн)\p{L}* данн/iu,
    actions: ["data.export"],
  },
  {
    id: "internal",
    words: /\binternal\b|внутренн/iu,
    actions: ["*"],
    access: ["internal"],
  },
  {
    id: "reading",
    words: /\b(read(ing)?|view(ing)?)\b|чтени|читать/iu,
    actions: ["*"],
    access: ["read"],
  },
];

const VERBS: Array<{ effect: Effect; words: RegExp }> = [
  {
    effect: "deny",
    words:
      /\b(deny|block|forbid|prohibit|never|do not|don't|no)\b|запре(т|щ)|нельзя|не (разреша|допуска|дава)/iu,
  },
  {
    effect: "review",
    words: /\b(ask|review|approve|approval|confirm)\b|согласов|спрашив|подтвержд|утвержд/iu,
  },
  {
    effect: "allow",
    words: /\b(allow|permit|let|enable|prepare|collect)\b|разреш|собира|готов|можно/iu,
  },
];

const SERIES = /\b(series|batch(es)?|together|at once)\b|сери(я|ю|ей|ями)|пакет/iu;
const WITHOUT_LAUNCH = /\bwithout (launch|launching|starting|running)( them)?\b|без запуска/iu;
const LIMIT =
  /\b(?:up to|at most|max(?:imum)?)\s+(\d{1,9})\s*(recipients|people|posts?|actions?|emails?)?\s*(?:per|a|an|each)\s+(hour|day|month)\b|(?:до|не более)\s+(\d{1,9})\s*(получател\p{L}*|пост\p{L}*|пис\p{L}*|действи\p{L}*)?\s*в\s+(час|день|месяц)/iu;
const PERIOD: Record<string, "hour" | "day" | "month"> = {
  hour: "hour",
  day: "day",
  month: "month",
  час: "hour",
  день: "day",
  месяц: "month",
};

/**
 * Turns one sentence into exact rules, in English or Russian. This is a fixed vocabulary, not a
 * language model: what it does not know is returned in `unclear`, never guessed.
 */
export function draftRules(text: string, options: DraftOptions = {}): DraftResult {
  const rules: Rule[] = [];
  const preview: string[] = [];
  const unclear: string[] = [];
  let last: Effect | null = null;
  for (const raw of text.split(
    /[,;.\n]|\band\b(?=\s+(?:allow|deny|block|forbid|ask|review|never))|\sи\s(?=\p{L}*(?:разреш|запре|согласов|собира))/iu,
  )) {
    const clause = raw.trim();
    if (!clause) continue;
    const withoutLaunch = WITHOUT_LAUNCH.test(clause);
    const body = clause.replace(WITHOUT_LAUNCH, " ").trim();
    const verb: Effect | null = VERBS.find((item) => item.words.test(body))?.effect ?? last;
    const topic = TOPICS.find((item) => item.words.test(body));
    if (!verb || (!topic && !(withoutLaunch && body === ""))) {
      unclear.push(clause);
      continue;
    }
    last = verb;
    if (topic) {
      const rule: Rule = {
        id: `${verb}-${topic.id}`,
        effect: verb,
        actions: options.actions?.[topic.id] ?? topic.actions,
      };
      // Asking before "publications" must not also stop their drafts.
      if (topic.access) rule.access = topic.access;
      const limit = LIMIT.exec(body);
      if (limit) {
        const noun = limit[2] ?? limit[5] ?? "";
        rule.limits = [
          {
            unit: /^(recipients|people|получател)/iu.test(noun) ? "recipients" : "actions",
            max: Number(limit[1] ?? limit[4]),
            per: PERIOD[(limit[3] ?? limit[6] ?? "day").toLowerCase()] ?? "day",
          },
        ];
      } else if (/\d/u.test(body)) {
        unclear.push(clause);
        continue;
      }
      if (SERIES.test(body)) rule.note = "One request covers the series";
      add(rule);
    }
    if (withoutLaunch) add({ id: "deny-ads-launch", effect: "deny", actions: ["ads.launch"] });
  }
  return { rules, preview, unclear };

  function add(rule: Rule): void {
    if (rules.some((item) => item.id === rule.id)) return;
    rules.push(rule);
    preview.push(describeRule(rule));
  }
}

/** The exact meaning of a rule in plain words. */
export function describeRule(rule: Rule): string {
  const verb = { allow: "Allow", review: "Ask before", deny: "Block" }[rule.effect];
  const parts = [`${verb} ${rule.actions.join(", ")}`];
  if (rule.access) parts.push(`only ${rule.access.join(" or ")} operations`);
  const lists: Array<[string, string[] | undefined]> = [
    ["agents", rule.actors],
    ["environments", rule.environments],
    ["connections", rule.connections],
    ["accounts", rule.accounts],
    ["resources", rule.resources],
    ["destinations", rule.destinations],
  ];
  for (const [label, values] of lists) if (values) parts.push(`${label}: ${values.join(", ")}`);
  const when = rule.when;
  if (when?.maxRecipients !== undefined) parts.push(`up to ${when.maxRecipients} recipients`);
  if (when?.maxAttachments !== undefined) parts.push(`up to ${when.maxAttachments} attachments`);
  if (when?.maxCost) parts.push(`up to ${when.maxCost.amount} ${when.maxCost.currency} each`);
  if (when?.window) {
    const { from, to, timeZone, days } = when.window;
    parts.push(`${from}-${to} ${timeZone}${days ? `, weekdays ${days.join(", ")}` : ""}`);
  }
  for (const limit of rule.limits ?? []) {
    parts.push(`at most ${limit.max} ${limit.currency ?? limit.unit} per ${limit.per}`);
  }
  if (rule.batch?.maxItems !== undefined) parts.push(`series of up to ${rule.batch.maxItems}`);
  if (rule.batch?.maxCost) {
    parts.push(`series up to ${rule.batch.maxCost.amount} ${rule.batch.maxCost.currency}`);
  }
  if (rule.startsAt) parts.push(`from ${rule.startsAt}`);
  if (rule.expiresAt) parts.push(`until ${rule.expiresAt}`);
  if (rule.paused)
    parts.push(rule.effect === "allow" ? "paused" : "pause has no effect on this rule");
  return parts.join("; ");
}
