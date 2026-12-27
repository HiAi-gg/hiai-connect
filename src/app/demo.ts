import { randomBytes } from "node:crypto";
import { describeRule, draftRules } from "../core/draft.js";
import { simulate } from "../core/simulate.js";
import type { Rule } from "../core/types.js";
import { openSqlite } from "../db/sqlite.js";
import { type Principal, type RunInput, Service } from "./service.js";

type Print = (line: string) => void;

/** The whole story on made-up data, in memory, without a network. */
export async function runDemo(print: Print = console.log): Promise<void> {
  const service = await openDemo(print);
  await service.close();
}

/** Runs the same story and returns the service, so that the console can show the result. */
export async function openDemo(print: Print = console.log): Promise<Service> {
  const service = await Service.open(openSqlite(":memory:"), { key: randomBytes(32) });
  try {
    print("HiAi-Connect local demo. All data is made up and nothing leaves this computer.\n");
    for (const project of ["garden-shop", "book-club"]) await service.createProject(project);
    const connect = (project: string, resource: string) =>
      service.addConnection({
        project,
        adapter: "sandbox",
        label: `${project} sandbox`,
        resources: [resource],
      });
    const garden = await connect("garden-shop", "site:garden");
    const books = await connect("book-club", "site:books");
    const token = await service.createToken("writer-agent", "agent", ["garden-shop"]);
    const agent: Principal = await service.authenticate(token);
    print("1. Two projects. The agent can use only garden-shop.");

    const sentence =
      "Allow analytics, prepare drafts, review publications as a series, block private data";
    const { rules, preview } = draftRules(sentence);
    const all: Rule[] = rules.map((rule) =>
      rule.id === "review-publishing" ? { ...rule, batch: { maxItems: 5 } } : rule,
    );
    print(`\n2. The owner writes: "${sentence}"`);
    for (const rule of all) print(`   ${describeRule(rule)}`);
    const forecast = simulate(
      [{ project: "garden-shop", version: 1, rules: all }],
      ["analytics.report", "publish.draft", "publish.post"].map((action) => ({
        at: "2030-01-07T09:00:00Z",
        asked: true,
        executed: true,
        facts: {
          access: action.endsWith("report") ? "read" : action.endsWith("draft") ? "draft" : "write",
          authority: { ok: true },
        },
        request: {
          project: "garden-shop",
          environment: "default",
          actor: { id: "writer-agent", kind: "agent" },
          action,
        },
      })),
    );
    print(
      `   Forecast on 3 sample actions: ${forecast.byEffect.allow} automatic, ${forecast.byEffect.review} to review.`,
    );
    if (preview.length !== all.length) throw new Error("demo: rule preview is incomplete");
    await service.engine.savePolicy("garden-shop", all, "demo-owner", 0);

    const run = (operation: string, input: Record<string, unknown>, batch?: string) =>
      service.run(agent, {
        connectionId: garden.id,
        operation,
        input,
        ...(batch ? { batch } : {}),
      } satisfies RunInput);
    const posts = [1, 2, 3, 4, 5].map((n) => ({
      channel: "site:garden",
      slug: `tip-${n}`,
      text: `Watering tip ${n}`,
      files: [{ name: "photo.png", data: `photo-${n}` }],
    }));
    print("\n3. The agent works without questions:");
    print(`   Read analytics: ${(await run("analytics.report", { site: "site:garden" })).status}`);
    const drafts = await Promise.all(posts.map((post) => run("publish.draft", post)));
    print(`   Drafts prepared: ${drafts.filter((item) => item.status === "succeeded").length}`);

    print("\n4. It asks to publish the series:");
    for (const post of posts) await run("publish.post", post, "spring-tips");
    const pending = await service.engine.approvals({ status: "pending" });
    print(`   One request with ${pending.length} posts. The owner approves it.`);
    await service.engine.decide(
      pending.map((item) => item.id),
      "approve",
      "demo-owner",
    );

    print("\n5. The photo in tip-3 is replaced before publishing:");
    const changed = posts.map((post) =>
      post.slug === "tip-3" ? { ...post, files: [{ name: "photo.png", data: "new-photo" }] } : post,
    );
    for (const post of changed) {
      const result = await run("publish.post", post, "spring-tips");
      print(`   ${post.slug}: ${result.status === "waiting" ? "back to review" : result.status}`);
    }

    print("\n6. Limits of the agent:");
    const again = await run("publish.post", posts[0] ?? {}, "spring-tips");
    print(
      `   Publish tip-1 again: ${again.status === "succeeded" && again.repeated ? "same receipt, not published twice" : again.status}`,
    );
    const foreign = await service
      .run(agent, {
        connectionId: books.id,
        operation: "analytics.report",
        input: { site: "site:books" },
      })
      .then((result) => result.status)
      .catch((error: Error) => error.message);
    print(`   Read book-club: ${foreign}`);
    const wrong = await run("analytics.report", { site: "site:other" });
    print(`   Read another site: ${wrong.status === "denied" ? wrong.explanation : wrong.status}`);
    print("\nEvery decision was recorded. Next: docs/quick-start.md");
    return service;
  } catch (error) {
    await service.close();
    throw error;
  }
}
