<script lang="ts">
import EmptyState from "@hiai-gg/hiai-ui/components/EmptyState.svelte";
import StatusBadge from "@hiai-gg/hiai-ui/components/StatusBadge.svelte";
import { Alert } from "@hiai-gg/hiai-ui/components/ui/alert/index";
import { Button, buttonVariants } from "@hiai-gg/hiai-ui/components/ui/button/index";
import { ConfirmDialog } from "@hiai-gg/hiai-ui/components/ui/confirm-dialog/index";
import { Input } from "@hiai-gg/hiai-ui/components/ui/input/index";
import { Label } from "@hiai-gg/hiai-ui/components/ui/label/index";
import { SimpleSelect } from "@hiai-gg/hiai-ui/components/ui/select/index";
import { type AdapterInfo, type Api, type Connection, message, type Pause, when } from "../api.js";
import Heading from "../Heading.svelte";

const { api }: { api: Api } = $props();
const STATUS = {
  active: { status: "active", label: "Works" },
  needs_attention: { status: "failed", label: "Needs attention" },
  revoked: { status: "draft", label: "Revoked" },
} as const;

let connections = $state<Connection[]>([]);
let projects = $state<string[]>([]);
let adapters = $state<AdapterInfo[]>([]);
let pauses = $state<Pause[]>([]);
let loaded = $state(false);
let busy = $state(false);
let error = $state("");
let adding = $state(false);
let revoking = $state<Connection | null>(null);
let stopping = $state("");

let project = $state("");
let newProject = $state("");
let adapter = $state("");
let label = $state("");
let resources = $state("");
let credential = $state("");
let clientId = $state("");
let clientSecret = $state("");
let developerToken = $state("");
let again = $state<Connection | null>(null);
let signInUrl = $state("");
const chosen = $derived(adapters.find((item) => item.id === adapter));
const stopped = (name: string) => pauses.filter((item) => item.project === name);

async function load() {
  const [one, two, three, four] = await Promise.all([
    api.connections(),
    api.projects(),
    api.adapters(),
    api.pauses(),
  ]);
  connections = one.connections;
  projects = two.projects;
  adapters = three.adapters;
  pauses = four.pauses;
  project ||= projects[0] ?? "";
  adapter ||= adapters[0]?.id ?? "";
}

async function act(work: () => Promise<unknown>) {
  busy = true;
  error = "";
  try {
    await work();
    await load();
  } catch (cause) {
    error = message(cause);
  }
  loaded = true;
  busy = false;
}

const app = () => ({
  clientId: clientId.trim(),
  clientSecret: clientSecret.trim(),
  ...(developerToken ? { developerToken: developerToken.trim() } : {}),
});

const add = () =>
  act(async () => {
    const target = project || newProject.trim();
    if (!project) await api.addProject(target);
    const input = {
      project: target,
      adapter,
      label,
      resources: resources.split(/[\s,]+/).filter(Boolean),
    };
    if (chosen?.signIn) signInUrl = (await api.signIn({ ...input, ...app() })).url;
    else await api.addConnection({ ...input, ...(credential ? { credential } : {}) });
    project = target;
    label = resources = credential = newProject = clientId = clientSecret = developerToken = "";
    adding = false;
  });

const signInAgain = () =>
  act(async () => {
    if (!again) return;
    signInUrl = (await api.signIn({ connectionId: again.id, ...app() })).url;
    again = null;
    clientId = clientSecret = developerToken = "";
  });

const signsIn = (item: Connection) => adapters.find((one) => one.id === item.adapter)?.signIn;

$effect(() => void act(async () => {}));
</script>

<Heading title="Connections" text="Accounts that agents can use through HiAi-Connect. An agent reaches only the resources listed here and never sees the credential.">
  {#snippet actions()}
    <Button variant={adding ? "outline" : "default"} onclick={() => (adding = !adding)}>{adding ? "Cancel" : "Add connection"}</Button>
  {/snippet}
</Heading>
{#if error}<Alert variant="destructive" class="mb-4">{error}</Alert>{/if}

{#if signInUrl}
  <Alert class="mb-6" title="Continue at the provider">
    <p>Sign in on the provider's page and allow access. The link works for 10 minutes. Then come back here.</p>
    <div class="mt-3 flex flex-wrap gap-2">
      <a href={signInUrl} target="_blank" rel="noreferrer" class={buttonVariants({ size: "sm" })}>Open the sign-in page</a>
      <Button variant="outline" size="sm" disabled={busy} onclick={() => act(async () => { signInUrl = ""; })}>I have signed in</Button>
    </div>
  </Alert>
{/if}

{#snippet ownApp(developer: boolean)}
  <div class="space-y-2">
    <Label for="client-id">Client id of your app</Label>
    <Input id="client-id" autocomplete="off" bind:value={clientId} required />
  </div>
  <div class="space-y-2">
    <Label for="client-secret">Client secret</Label>
    <Input id="client-secret" type="password" autocomplete="off" bind:value={clientSecret} required />
  </div>
  {#if developer}
    <div class="space-y-2">
      <Label for="developer-token">Developer token</Label>
      <Input id="developer-token" type="password" autocomplete="off" bind:value={developerToken} required />
    </div>
  {/if}
  <p class="break-words text-sm text-muted-foreground sm:col-span-2">Create an app at the provider and allow this return address: {location.origin}/oauth/callback. The secret is stored encrypted and is never shown again.</p>
{/snippet}

{#if again}
  <form
    class="mb-8 grid gap-4 rounded-lg border border-border p-4 sm:grid-cols-2"
    onsubmit={(event) => {
      event.preventDefault();
      void signInAgain();
    }}
  >
    <h2 class="font-medium sm:col-span-2">Sign in again: {again.label}</h2>
    {@render ownApp(signsIn(again)?.developerToken ?? false)}
    <div class="flex gap-2 sm:col-span-2">
      <Button type="submit" disabled={busy}>Continue</Button>
      <Button variant="outline" onclick={() => (again = null)}>Cancel</Button>
    </div>
  </form>
{/if}

{#if adding}
  <form
    class="mb-8 grid gap-4 rounded-lg border border-border p-4 sm:grid-cols-2"
    onsubmit={(event) => {
      event.preventDefault();
      void add();
    }}
  >
    <div class="space-y-2">
      <SimpleSelect label="Project" bind:value={project} options={[...projects.map((name) => ({ value: name, label: name })), { value: "", label: "New project" }]} />
      {#if !project}
        <Label for="new-project">Name of the new project</Label>
        <Input id="new-project" bind:value={newProject} required pattern="[a-z0-9][a-z0-9\-]*" title="Lower-case letters, digits and hyphens" />
      {/if}
    </div>
    <SimpleSelect label="Service" bind:value={adapter} options={adapters.map((item) => ({ value: item.id, label: item.title }))} />
    <div class="space-y-2">
      <Label for="label">Name</Label>
      <Input id="label" bind:value={label} required maxlength={100} />
    </div>
    {#if chosen?.resource !== null}
      <div class="space-y-2">
        <Label for="resources">Resources, separated by spaces</Label>
        <Input id="resources" bind:value={resources} required={!chosen?.signIn?.findsAccount} />
        <p class="text-sm text-muted-foreground">{chosen?.resource?.hint ?? "For example site:garden"}</p>
      </div>
    {/if}
    {#if chosen?.signIn}
      {@render ownApp(chosen.signIn.developerToken)}
    {:else if chosen?.needsCredential}
      <div class="space-y-2 sm:col-span-2">
        <Label for="credential">Key or token from the service</Label>
        <Input id="credential" type="password" autocomplete="off" bind:value={credential} required />
        <p class="text-sm text-muted-foreground">Stored encrypted. It is never shown again.</p>
      </div>
    {/if}
    <div class="sm:col-span-2"><Button type="submit" disabled={busy}>{busy ? "Checking access…" : chosen?.signIn ? "Continue to sign in" : "Add and check"}</Button></div>
  </form>
{/if}

{#if loaded && connections.length === 0 && !adding}
  <EmptyState title="No connections yet" description="Add an account and name the exact resources that agents may use." actionLabel="Add connection" onAction={() => (adding = true)} />
{/if}

{#each projects as name (name)}
  {const items = $derived(connections.filter((item) => item.project === name))}
  {const holds = $derived(stopped(name))}
  <section class="mb-10">
    <div class="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
      <h2 class="text-lg font-semibold">{name}</h2>
      {#if holds.length === 0}
        <Button variant="outline" size="sm" disabled={busy} onclick={() => (stopping = name)}>Stop all actions</Button>
      {/if}
    </div>
    {#each holds as hold (hold.action)}
      <Alert variant="warning" class="mt-3" title={hold.action === "*" ? "All actions are stopped" : `Stopped: ${hold.action}`}>
        <span class="mr-3">{hold.reason}</span>
        <Button variant="outline" size="sm" disabled={busy} onclick={() => act(() => api.resume(name, hold.action))}>Continue</Button>
      </Alert>
    {/each}
    <ul class="divide-y divide-border">
      {#each items as item (item.id)}
        <li class="flex flex-wrap items-start gap-x-4 gap-y-3 py-4 text-sm">
          <div class="min-w-0 flex-1 basis-64">
            <div class="flex flex-wrap items-center gap-2"><span class="text-base font-medium">{item.label}</span><StatusBadge {...STATUS[item.status]} /></div>
            <p class="mt-1 break-words">{item.resources.join(", ")}</p>
            <p class="mt-1 break-words text-muted-foreground">{item.operations.join(", ")}</p>
            {#if item.fix && item.status !== "revoked"}<p class="mt-2 {item.status === 'active' ? 'text-muted-foreground' : 'text-destructive'}">{item.fix}</p>{/if}
          </div>
          <div class="text-muted-foreground">
            <p>Checked: {when(item.checkedAt)}</p>
            {#if item.expiresAt}<p>Expires: {when(item.expiresAt)}</p>{/if}
          </div>
          {#if item.status !== "revoked"}
            <div class="flex gap-2">
              <Button variant="outline" size="sm" disabled={busy} onclick={() => act(() => api.check(item.id))}>Check</Button>
              {#if signsIn(item)}<Button variant="outline" size="sm" disabled={busy} onclick={() => { adding = false; again = item; }}>Sign in again</Button>{/if}
              <Button variant="ghost" size="sm" disabled={busy} onclick={() => (revoking = item)}>Revoke</Button>
            </div>
          {/if}
        </li>
      {:else}
        <li class="py-4 text-sm text-muted-foreground">No connections in this project.</li>
      {/each}
    </ul>
  </section>
{/each}

<ConfirmDialog
  open={revoking !== null}
  title="Revoke this connection?"
  description="Agents lose access at once and the stored credential is deleted. To use the account again, add it as a new connection."
  confirmLabel="Revoke"
  variant="destructive"
  onCancel={() => (revoking = null)}
  onConfirm={() => {
    const id = revoking?.id;
    revoking = null;
    if (id) void act(() => api.revoke(id));
  }}
/>
<ConfirmDialog
  open={stopping !== ""}
  title="Stop all actions in {stopping}?"
  description="New actions are blocked until you continue. Actions that already started are not cancelled."
  confirmLabel="Stop all actions"
  variant="destructive"
  requireReason
  reasonLabel="Reason"
  reasonPlaceholder="Agents see this text"
  onCancel={() => (stopping = "")}
  onConfirm={(reason) => {
    const name = stopping;
    stopping = "";
    void act(() => api.pause(name, reason ?? "Stopped by the owner"));
  }}
/>
