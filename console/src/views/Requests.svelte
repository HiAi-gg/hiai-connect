<script lang="ts">
import EmptyState from "@hiai-gg/hiai-ui/components/EmptyState.svelte";
import StatusBadge from "@hiai-gg/hiai-ui/components/StatusBadge.svelte";
import { Alert } from "@hiai-gg/hiai-ui/components/ui/alert/index";
import { Button } from "@hiai-gg/hiai-ui/components/ui/button/index";
import { type Api, type Approval, message, when } from "../api.js";
import Heading from "../Heading.svelte";

const { api }: { api: Api } = $props();
let approvals = $state<Approval[]>([]);
let loaded = $state(false);
let busy = $state(false);
let error = $state("");

const BADGE: Record<string, string> = { approved: "active", rejected: "failed" };
const pending = $derived(approvals.filter((item) => item.status === "pending"));
const decided = $derived(approvals.filter((item) => item.status !== "pending").slice(0, 50));
/** One group is one series of one agent in one project. A single request is its own group. */
const groups = $derived([
  ...Map.groupBy(pending, (item) =>
    item.batch ? [item.project, item.actor, item.batch].join("\n") : item.id,
  ).values(),
]);

async function load() {
  try {
    approvals = (await api.approvals()).approvals;
    error = "";
  } catch (cause) {
    error = message(cause);
  }
  loaded = true;
}

async function act(work: () => Promise<unknown>) {
  busy = true;
  let failed = "";
  try {
    await work();
  } catch (cause) {
    failed = message(cause);
  }
  await load();
  error ||= failed;
  busy = false;
}

$effect(() => {
  void load();
  const timer = setInterval(() => !busy && !document.hidden && void load(), 10_000);
  return () => clearInterval(timer);
});
</script>

<Heading title="Requests" text="Actions that wait for you. An approval is valid only for the exact content shown here. If it changes, you are asked again." />
{#if error}<Alert variant="destructive" class="mb-4">{error}</Alert>{/if}

{#if loaded && groups.length === 0}
  <EmptyState title="Nothing waits for you" description="When a rule says that a person decides, the request appears here." />
{/if}

<div class="space-y-6">
  {#each groups as group (group[0]?.id)}
    {const first = $derived(group[0] as Approval)}
    <section class="rounded-lg border border-border">
      <div class="flex flex-wrap items-center justify-between gap-3 border-b border-border px-4 py-3">
        <div class="min-w-0">
          <h2 class="font-medium break-words">
            {first.batch ? `${first.batch}: ${group.length} ${group.length === 1 ? "item" : "items"}` : first.subject}
          </h2>
          <p class="text-sm text-muted-foreground">{first.actor} in {first.project}</p>
        </div>
        <div class="flex gap-2">
          <Button variant="outline" size="sm" disabled={busy} onclick={() => act(() => api.decide(group.map((item) => item.id), "reject"))}>
            {group.length > 1 ? "Reject all" : "Reject"}
          </Button>
          <Button size="sm" disabled={busy} onclick={() => act(() => api.decide(group.map((item) => item.id), "approve"))}>
            {group.length > 1 ? `Approve ${group.length}` : "Approve"}
          </Button>
        </div>
      </div>
      <ul class="divide-y divide-border">
        {#each group as item (item.id)}
          <li class="px-4 py-3 text-sm">
            <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <span class="font-medium break-all">{item.action} <span class="font-normal text-muted-foreground">{item.subject}</span></span>
              <span class="text-muted-foreground">{when(item.requestedAt)}</span>
            </div>
            <p class="mt-1">{item.reason}</p>
            <dl class="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-muted-foreground">
              {#if item.request.destination}<div><dt class="inline">To:</dt> <dd class="inline text-foreground">{item.request.destination}</dd></div>{/if}
              {#if item.request.recipients}<div><dt class="inline">Recipients:</dt> <dd class="inline text-foreground">{item.request.recipients.length}</dd></div>{/if}
              {#if item.request.cost}<div><dt class="inline">Cost:</dt> <dd class="inline text-foreground">{item.request.cost.amount} {item.request.cost.currency}</dd></div>{/if}
              {#if item.request.attachments?.length}<div><dt class="inline">Files:</dt> <dd class="inline text-foreground">{item.request.attachments.map((file) => file.name).join(", ")}</dd></div>{/if}
            </dl>
            {#if group.length > 1}
              <div class="mt-2 flex gap-2">
                <Button variant="outline" size="sm" disabled={busy} onclick={() => act(() => api.decide([item.id], "reject"))}>Reject this one</Button>
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    </section>
  {/each}
</div>

{#if decided.length > 0}
  <h2 class="mt-10 mb-3 text-lg font-semibold">Decided</h2>
  <ul class="divide-y divide-border border-y border-border text-sm">
    {#each decided as item (item.id)}
      <li class="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
        <StatusBadge status={BADGE[item.status] ?? "draft"} label={item.status} />
        <span class="min-w-0 flex-1 basis-48 break-words">{item.action} <span class="text-muted-foreground">{item.subject}</span></span>
        <span class="text-muted-foreground">{item.decidedBy ?? item.actor}, {when(item.decidedAt ?? item.requestedAt)}</span>
        {#if item.status === "approved"}
          <Button variant="ghost" size="sm" disabled={busy} onclick={() => act(() => api.takeBack(item.id))}>Take back</Button>
        {/if}
      </li>
    {/each}
  </ul>
{/if}
