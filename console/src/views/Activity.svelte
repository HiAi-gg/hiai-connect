<script lang="ts">
import EmptyState from "@hiai-gg/hiai-ui/components/EmptyState.svelte";
import StatusBadge from "@hiai-gg/hiai-ui/components/StatusBadge.svelte";
import { Alert } from "@hiai-gg/hiai-ui/components/ui/alert/index";
import { Button } from "@hiai-gg/hiai-ui/components/ui/button/index";
import {
  type Api,
  type DecisionRow,
  type Execution,
  type LimitUsage,
  message,
  when,
} from "../api.js";
import Heading from "../Heading.svelte";

const { api }: { api: Api } = $props();
const EFFECT = {
  allow: { status: "active", label: "Allowed" },
  review: { status: "pending", label: "Asked" },
  deny: { status: "failed", label: "Blocked" },
} as const;

let decisions = $state<DecisionRow[]>([]);
let unknown = $state<Execution[]>([]);
let limits = $state<LimitUsage[]>([]);
let loaded = $state(false);
let busy = $state(false);
let error = $state("");

async function load() {
  try {
    const [one, two, three] = await Promise.all([api.decisions(), api.actions(), api.limits()]);
    decisions = one.decisions;
    unknown = two.actions.filter((item) => item.state === "unknown");
    limits = three.limits;
  } catch (cause) {
    error = message(cause);
  }
  loaded = true;
}

async function settle(id: string, state: "succeeded" | "failed") {
  busy = true;
  error = "";
  try {
    await api.reconcile(id, state);
  } catch (cause) {
    error = message(cause);
  }
  await load();
  busy = false;
}

$effect(() => void load());
</script>

<Heading title="Activity" text="Every decision with its reason, newest first." />
{#if error}<Alert variant="destructive" class="mb-4">{error}</Alert>{/if}

{#each unknown as item (item.id)}
  <Alert variant="warning" class="mb-4" title="Unknown result: {item.action} {item.subject ?? ''}">
    <p>The service may have done this, but no answer arrived. Look there, then say what happened.</p>
    <div class="mt-3 flex flex-wrap gap-2">
      <Button size="sm" variant="outline" disabled={busy} onclick={() => settle(item.id, "succeeded")}>It was done</Button>
      <Button size="sm" variant="outline" disabled={busy} onclick={() => settle(item.id, "failed")}>It was not done</Button>
    </div>
  </Alert>
{/each}

{#if limits.length > 0}
  <h2 class="mb-2 text-lg font-semibold">Limits</h2>
  <ul class="mb-8 divide-y divide-border border-y border-border text-sm">
    {#each limits as item (item.project + item.ruleId + item.unit + item.per)}
      <li class="flex flex-wrap items-center gap-x-4 gap-y-1 py-3">
        <span class="min-w-0 flex-1 basis-48">{item.ruleId} in {item.project}</span>
        <meter class="h-2 w-32" min="0" max={item.max} value={item.used} aria-label="Used"></meter>
        <span class="tabular-nums">{item.used} of {item.max} {item.currency ?? item.unit}{item.per === "total" ? "" : ` per ${item.per}`}</span>
      </li>
    {/each}
  </ul>
{/if}

{#if loaded && decisions.length === 0}
  <EmptyState title="No activity yet" description="Give an agent a token. Its first action appears here." />
{:else}
  <ul class="divide-y divide-border border-y border-border text-sm">
    {#each decisions as item (item.id)}
      <li class="grid gap-x-4 gap-y-1 py-3 sm:grid-cols-[6rem_1fr_auto]">
        <div><StatusBadge {...EFFECT[item.effect]} /></div>
        <div class="min-w-0">
          <p class="break-words"><span class="font-medium">{item.action}</span>{item.subject && !item.subject.startsWith("input:") ? ` ${item.subject}` : ""} <span class="text-muted-foreground">{item.actor} in {item.project}</span></p>
          <p>{item.explanation}</p>
        </div>
        <time class="text-muted-foreground" datetime={item.at}>{when(item.at)}</time>
      </li>
    {/each}
  </ul>
{/if}
