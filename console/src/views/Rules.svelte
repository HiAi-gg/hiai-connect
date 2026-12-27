<script lang="ts">
import { Alert } from "@hiai-gg/hiai-ui/components/ui/alert/index";
import { Button } from "@hiai-gg/hiai-ui/components/ui/button/index";
import { Label } from "@hiai-gg/hiai-ui/components/ui/label/index";
import { SimpleSelect } from "@hiai-gg/hiai-ui/components/ui/select/index";
import { Textarea } from "@hiai-gg/hiai-ui/components/ui/textarea/index";
import { untrack } from "svelte";
import {
  type Api,
  type Effect,
  type Forecast,
  message,
  type Rule,
  type SavedPolicy,
} from "../api.js";
import Heading from "../Heading.svelte";

const { api }: { api: Api } = $props();
const LANES: Array<{ effect: Effect; title: string; line: string }> = [
  { effect: "allow", title: "Runs by itself", line: "border-success" },
  { effect: "review", title: "Asks you first", line: "border-warning" },
  { effect: "deny", title: "Blocked", line: "border-destructive" },
];

let projects = $state<string[]>([]);
let project = $state("");
let policy = $state<SavedPolicy | null>(null);
/** The rules on screen. They differ from the saved ones until the owner saves. */
let rules = $state<Rule[]>([]);
let forecast = $state<Forecast | null>(null);
let sentence = $state("");
let unclear = $state<string[]>([]);
let changed = $state(false);
let busy = $state(false);
let error = $state("");
let done = $state("");

async function attempt(work: () => Promise<void>) {
  busy = true;
  error = "";
  done = "";
  try {
    await work();
  } catch (cause) {
    error = message(cause);
  }
  busy = false;
}

async function open(name: string) {
  policy = await api.policy(name);
  rules = policy.rules;
  forecast = await api.forecast(name, rules);
  unclear = [];
  changed = false;
}

async function show(next: Rule[]) {
  forecast = await api.forecast(project, next);
  rules = next;
  changed = true;
}

const preview = () =>
  attempt(async () => {
    const draft = await api.draft(sentence);
    unclear = draft.unclear;
    const ids = new Set(draft.rules.map((rule) => rule.id));
    if (draft.rules.length > 0) {
      await show([...rules.filter((rule) => !ids.has(rule.id)), ...draft.rules]);
    }
  });

const save = () =>
  attempt(async () => {
    const saved = await api.savePolicy(project, $state.snapshot(rules), policy?.version ?? 0);
    await open(project);
    sentence = "";
    done = `Rules saved as version ${saved.version}.`;
  });

$effect(() => {
  void attempt(async () => {
    projects = (await api.projects()).projects;
    project = projects[0] ?? "*";
  });
});
$effect(() => {
  const name = project;
  if (name) untrack(() => void attempt(() => open(name)));
});
</script>

<Heading title="Rules" text="Write what agents may do. You see the exact result before anything is saved.">
  {#snippet actions()}
    <div class="w-full sm:w-64">
      <SimpleSelect
        ariaLabel="Project"
        bind:value={project}
        options={[...projects.map((name) => ({ value: name, label: name })), { value: "*", label: "Every project" }]}
      />
    </div>
  {/snippet}
</Heading>

<form
  class="space-y-2"
  onsubmit={(event) => {
    event.preventDefault();
    void preview();
  }}
>
  <Label for="sentence">New rules in your words</Label>
  <Textarea id="sentence" rows={2} bind:value={sentence} required placeholder="Allow analytics, prepare drafts, review publications as a series, block private data" />
  <Button type="submit" variant="outline" disabled={busy || !sentence.trim()}>Show result</Button>
</form>

<div class="mt-4 space-y-3" aria-live="polite">
  {#if error}<Alert variant="destructive">{error}</Alert>{/if}
  {#if done}<Alert variant="success">{done}</Alert>{/if}
  {#if unclear.length > 0}
    <Alert variant="warning" title="Some words were not understood">
      Say this part differently, or leave it out: {unclear.join("; ")}
    </Alert>
  {/if}
</div>

{#if forecast}
  <section class="mt-8" aria-labelledby="result">
    <div class="mb-3 flex flex-wrap items-center justify-between gap-3">
      <h2 id="result" class="text-lg font-semibold">{changed ? "Result of the new rules" : "Current rules"}</h2>
      {#if changed}
        <div class="flex gap-2">
          <Button variant="ghost" disabled={busy} onclick={() => attempt(() => open(project))}>Discard</Button>
          <Button disabled={busy || unclear.length > 0} onclick={save}>Save rules</Button>
        </div>
      {/if}
    </div>
    <div class="grid gap-4 md:grid-cols-3">
      {#each LANES as lane (lane.effect)}
        {const items = $derived(forecast.operations.filter((item) => item.effect === lane.effect))}
        <div class="border-t-4 pt-3 {lane.line}">
          <h3 class="flex justify-between font-medium">{lane.title}<span class="text-muted-foreground tabular-nums">{items.length}</span></h3>
          <ul class="mt-2 divide-y divide-border text-sm">
            {#each items as item (item.connection + item.operation)}
              <li class="py-2">
                <span class="font-medium break-all">{item.operation}</span>
                <span class="text-muted-foreground"> in {item.connection}</span>
                <p class="text-muted-foreground">{item.explanation}</p>
              </li>
            {:else}
              <li class="py-2 text-muted-foreground">No operations</li>
            {/each}
          </ul>
        </div>
      {/each}
    </div>
    <p class="mt-3 text-sm text-muted-foreground">
      This shows an ordinary call. Limits, prices, recipients and working hours can still stop or hold a real one.
    </p>

    <h2 class="mt-10 mb-2 text-lg font-semibold">Exact rules</h2>
    {#if rules.length === 0}
      <p class="text-sm text-muted-foreground">No rules yet. Every action waits for you.</p>
    {/if}
    <ul class="divide-y divide-border border-y border-border text-sm empty:hidden">
      {#each rules as rule, index (rule.id)}
        <li class="flex items-center justify-between gap-4 py-3">
          <span>{forecast.preview[index]}</span>
          <Button variant="ghost" size="sm" disabled={busy} aria-label="Remove rule {rule.id}" onclick={() => attempt(() => show(rules.filter((item) => item.id !== rule.id)))}>Remove</Button>
        </li>
      {/each}
    </ul>
  </section>
{/if}
