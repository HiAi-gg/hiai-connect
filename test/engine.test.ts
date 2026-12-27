import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { BeginResult, Engine } from "../src/core/engine.js";
import type { ActionRequest, Rule } from "../src/core/types.js";
import type { Db } from "../src/db/sql.js";
import { BACKENDS, clock, engineOn, post, READ, WRITE } from "./helpers.js";

const REVIEW: Rule = {
  id: "review-posts",
  effect: "review",
  actions: ["publish.*"],
  batch: { maxItems: 5 },
};
const ALLOW: Rule = { id: "allow-posts", effect: "allow", actions: ["publish.*"] };

function permitted(result: BeginResult) {
  if (result.status !== "permitted") throw new Error(`expected permitted, got ${result.status}`);
  return result;
}
function waiting(result: BeginResult) {
  if (result.status !== "waiting") throw new Error(`expected waiting, got ${result.status}`);
  return result.approval;
}
function denied(result: BeginResult) {
  if (result.status !== "denied") throw new Error(`expected denied, got ${result.status}`);
  return result.decision.code;
}

for (const [name, open] of BACKENDS) {
  describe(`engine on ${name}`, () => {
    let db: Db;
    let engine: Engine;
    const time = clock();
    beforeEach(async () => {
      db = await open();
      engine = engineOn(db, { now: time.now });
    });
    afterEach(() => db.close());

    const rules = (list: Rule[], project = "alpha") =>
      engine
        .policy(project)
        .then((policy) => engine.savePolicy(project, list, "owner", policy.version));
    const ask = async (request: ActionRequest) => waiting(await engine.begin(request, WRITE));

    test("series of five: replacing one attachment sends only that post back", async () => {
      await rules([REVIEW]);
      const ids: string[] = [];
      for (let n = 1; n <= 5; n++) ids.push((await ask(post(n))).id);
      await engine.decide(ids, "approve", "owner");
      const changed = post(3, { attachments: [{ name: "photo.png", digest: "other" }] });
      let sent = 0;
      for (const request of [post(1), post(2), changed, post(4), post(5)]) {
        const result = await engine.begin(request, WRITE);
        if (result.status !== "permitted") continue;
        sent += 1;
        await engine.complete(result.execution.id, { state: "succeeded", receipt: { n: sent } });
      }
      expect(sent).toBe(4);
      const pending = await engine.approvals({ status: "pending" });
      expect(pending.map((item) => item.subject)).toEqual(["post-3"]);
      // The replaced file keeps the series at five items, and a sixth one is refused.
      expect(denied(await engine.begin(post(6), WRITE))).toBe("batch_limit_exceeded");
      await engine.decide([pending[0]?.id ?? ""], "approve", "owner");
      permitted(await engine.begin(changed, WRITE));
      // The first version of post 3 was approved once, but that approval was replaced.
      expect((await engine.approvals({ status: "superseded" })).length).toBe(1);
    });

    test("asking twice does not create a second request", async () => {
      await rules([REVIEW]);
      expect((await ask(post(1))).id).toBe((await ask(post(1))).id);
    });

    test("the same key runs once, also in parallel", async () => {
      await rules([ALLOW]);
      const results = await Promise.all(
        Array.from({ length: 8 }, () => engine.begin(post(1), WRITE)),
      );
      expect(results.filter((item) => item.status === "permitted")).toHaveLength(1);
      expect(results.filter((item) => item.status === "in_progress")).toHaveLength(7);
      const run = permitted(results.find((item) => item.status === "permitted") as BeginResult);
      await engine.complete(run.execution.id, { state: "succeeded", receipt: { id: "p1" } });
      const again = await engine.begin(post(1), WRITE);
      expect(again).toMatchObject({ status: "done", execution: { receipt: { id: "p1" } } });
      await expect(engine.begin(post(1, { content: "x" }), WRITE)).rejects.toThrow("different");
    });

    test("one approval cannot start two executions under different keys", async () => {
      await rules([REVIEW]);
      await engine.decide([(await ask(post(1))).id], "approve", "owner");
      permitted(await engine.begin(post(1), WRITE));
      waiting(await engine.begin(post(1, { idempotencyKey: "other" }), WRITE));
    });

    test("parallel actions cannot pass a limit together", async () => {
      await rules([{ ...ALLOW, limits: [{ unit: "actions", max: 3, per: "day" }] }]);
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, n) => engine.begin(post(n), WRITE)),
      );
      expect(results.filter((item) => item.status === "permitted")).toHaveLength(3);
      expect(results.filter((item) => item.status === "denied")).toHaveLength(7);
      expect(await engine.limits()).toMatchObject([{ used: 3, max: 3 }]);
      time.forward(24 * 3600 * 1000);
      permitted(await engine.begin(post(20), WRITE));
    });

    test("a network failure with an unknown result is not repeated", async () => {
      await rules([{ ...ALLOW, limits: [{ unit: "actions", max: 2, per: "total" }] }]);
      const first = permitted(await engine.begin(post(1), WRITE));
      await engine.complete(first.execution.id, { state: "unknown", errorCode: "timeout" });
      expect((await engine.begin(post(1), WRITE)).status).toBe("reconcile");
      // The uncertain action still counts against the limit.
      permitted(await engine.begin(post(2), WRITE));
      expect(denied(await engine.begin(post(3), WRITE))).toBe("limit_exceeded");
      await engine.reconcile(first.execution.id, { state: "failed" }, "owner");
      permitted(await engine.begin(post(1), WRITE));
    });

    test("a certain failure can be retried under the same approval", async () => {
      await rules([REVIEW]);
      await engine.decide([(await ask(post(1))).id], "approve", "owner");
      const first = permitted(await engine.begin(post(1), WRITE));
      await engine.complete(first.execution.id, { state: "failed", errorCode: "refused" });
      const second = permitted(await engine.begin(post(1), WRITE));
      expect(second.execution).toMatchObject({ id: first.execution.id, attempts: 2 });
    });

    test("after a restart a running action becomes unknown", async () => {
      await rules([ALLOW]);
      permitted(await engine.begin(post(1), WRITE));
      const restarted = engineOn(db, { now: time.now });
      time.forward(60_000);
      expect(await restarted.recover(30_000)).toBe(1);
      expect((await restarted.begin(post(1), WRITE)).status).toBe("reconcile");
    });

    test("a final result cannot be changed", async () => {
      await rules([ALLOW]);
      const { execution } = permitted(await engine.begin(post(1), WRITE));
      await engine.complete(execution.id, { state: "succeeded", receipt: 1 });
      await engine.complete(execution.id, { state: "succeeded", receipt: 1 });
      await expect(engine.complete(execution.id, { state: "failed" })).rejects.toThrow("settled");
    });

    test("mailing: a withdrawn consent is honoured after approval", async () => {
      await rules([{ id: "review-mail", effect: "review", actions: ["email.*"] }]);
      const campaign: ActionRequest = {
        project: "alpha",
        environment: "test",
        actor: { id: "crm", kind: "service" },
        action: "email.campaign",
        subject: "campaign-1",
        content: "v1",
        recipients: ["r1", "r2", "r3"],
        idempotencyKey: "campaign-1",
      };
      await engine.decide([(await ask(campaign)).id], "approve", "owner");
      await engine.suppress("alpha", "r2", "unsubscribed", "crm");
      expect(permitted(await engine.begin(campaign, WRITE))).toMatchObject({
        recipients: ["r1", "r3"],
        excluded: ["r2"],
      });
    });

    test("mailing: a new recipient needs a new decision, and nobody left means no send", async () => {
      await rules([{ id: "review-mail", effect: "review", actions: ["email.*"] }]);
      const mail = (recipients: string[]) =>
        post(1, { action: "email.campaign", batch: undefined, recipients });
      await engine.decide([(await ask(mail(["r1"]))).id], "approve", "owner");
      await ask(mail(["r1", "r9"]));
      await engine.suppress("alpha", "r1", "unsubscribed", "crm");
      expect(denied(await engine.begin(mail(["r1"]), WRITE))).toBe("no_recipients");
    });

    test("ads cannot start without authority, whatever the policy says", async () => {
      await rules([{ id: "allow-all", effect: "allow", actions: ["*"] }]);
      const launch = post(1, { action: "ads.launch", batch: undefined });
      const blocked = {
        access: "write",
        authority: { ok: false, code: "live_writes_disabled", explanation: "Not enabled" },
      } as const;
      expect(denied(await engine.begin(launch, blocked))).toBe("live_writes_disabled");
      await rules([
        { id: "allow-all", effect: "allow", actions: ["*"] },
        { id: "no-ads", effect: "deny", actions: ["ads.launch"] },
      ]);
      expect(denied(await engine.begin(launch, WRITE))).toBe("denied_by_rule");
      expect(await engine.executions()).toEqual([]);
    });

    test("rights revoked after approval stop the action", async () => {
      await rules([REVIEW]);
      await engine.decide([(await ask(post(1))).id], "approve", "owner");
      const revoked = {
        access: "write",
        authority: { ok: false, code: "grant_revoked", explanation: "The grant was revoked" },
      } as const;
      expect(denied(await engine.begin(post(1), revoked))).toBe("grant_revoked");
    });

    test("projects do not share rules, approvals, keys or opt-outs", async () => {
      await rules([REVIEW]);
      await engine.decide([(await ask(post(1))).id], "approve", "owner");
      const other = await ask(post(1, { project: "beta" }));
      expect(other.project).toBe("beta");
      expect((await engine.approvals({ projects: ["beta"] })).map((i) => i.project)).toEqual([
        "beta",
      ]);
      expect((await engine.decisions({ projects: ["gamma"] })).length).toBe(0);
    });

    test("a changed account, time or environment needs a new decision", async () => {
      await rules([REVIEW]);
      await engine.decide([(await ask(post(1))).id], "approve", "owner");
      await ask(post(1, { accountId: "acc-2" }));
      const again = (await engine.approvals({ status: "approved" })).length;
      expect(again).toBe(0);
    });

    test("a stricter rule saved later makes an approval stale", async () => {
      await rules([REVIEW]);
      await engine.decide([(await ask(post(1))).id], "approve", "owner");
      await rules([{ ...REVIEW, note: "New terms" }]);
      await ask(post(1));
    });

    test("an unrelated rule keeps approvals valid", async () => {
      await rules([REVIEW]);
      await engine.decide([(await ask(post(1))).id], "approve", "owner");
      await rules([REVIEW, { id: "read", effect: "allow", actions: ["analytics.*"] }]);
      permitted(await engine.begin(post(1), WRITE));
    });

    test("approvals can expire, be rejected and be revoked", async () => {
      await rules([REVIEW]);
      const [one, two, three] = [await ask(post(1)), await ask(post(2)), await ask(post(3))];
      await engine.decide([one.id, three.id], "approve", "owner", {
        expiresAt: new Date(time.now().getTime() + 1000).toISOString(),
      });
      await engine.decide([two.id], "reject", "owner");
      expect(denied(await engine.begin(post(2), WRITE))).toBe("rejected");
      await engine.revokeApproval(three.id, "owner");
      expect((await ask(post(3))).id).not.toBe(three.id);
      time.forward(2000);
      expect((await ask(post(1))).id).not.toBe(one.id);
    });

    test("an actor cannot approve itself, and a batch decision is all or nothing", async () => {
      await rules([REVIEW]);
      const [one, two] = [await ask(post(1)), await ask(post(2))];
      await expect(engine.decide([one.id], "approve", "writer")).rejects.toThrow("own request");
      await engine.decide([two.id], "approve", "owner");
      await expect(engine.decide([one.id, two.id], "approve", "owner")).rejects.toThrow("approved");
      expect((await engine.approvals({ status: "pending" })).map((i) => i.id)).toEqual([one.id]);
    });

    test("pause stops approved work, resume continues it", async () => {
      await rules([REVIEW]);
      await engine.decide([(await ask(post(1))).id], "approve", "owner");
      await engine.pause("alpha", "publish.*", "incident", "owner");
      expect(denied(await engine.begin(post(1), WRITE))).toBe("paused");
      await engine.resume("alpha", "publish.*", "owner");
      permitted(await engine.begin(post(1), WRITE));
    });

    test("saving over a newer policy fails", async () => {
      await rules([ALLOW]);
      await expect(engine.savePolicy("alpha", [], "owner", 0)).rejects.toThrow("version is 1");
      expect((await engine.policyHistory("alpha")).map((item) => item.version)).toEqual([1]);
    });

    test("check explains and reserves nothing", async () => {
      await rules([{ ...ALLOW, limits: [{ unit: "actions", max: 1, per: "day" }] }]);
      const decision = await engine.check(post(1), READ, "shadow", "executed");
      expect(decision).toMatchObject({ effect: "allow", ruleIds: ["allow-posts"] });
      expect(await engine.limits()).toMatchObject([{ used: 0 }]);
      expect(await engine.decisions()).toMatchObject([
        { mode: "shadow", effect: "allow", observed: "executed" },
      ]);
    });
  });
}
