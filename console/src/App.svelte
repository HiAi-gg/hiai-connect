<script lang="ts">
import { Alert } from "@hiai-gg/hiai-ui/components/ui/alert/index";
import { Button } from "@hiai-gg/hiai-ui/components/ui/button/index";
import { Input } from "@hiai-gg/hiai-ui/components/ui/input/index";
import { Label } from "@hiai-gg/hiai-ui/components/ui/label/index";
import { ThemeModeToggle, ThemeProvider } from "@hiai-gg/hiai-ui/theme";
import { type Api, ApiError, message, openApi } from "./api.js";
import Activity from "./views/Activity.svelte";
import Connections from "./views/Connections.svelte";
import Requests from "./views/Requests.svelte";
import Rules from "./views/Rules.svelte";

const KEY = "hiai-connect-token";
const VIEWS = {
  requests: "Requests",
  rules: "Rules",
  connections: "Connections",
  activity: "Activity",
};
type View = keyof typeof VIEWS;

let api = $state<Api | null>(null);
let name = $state("");
let token = $state("");
let error = $state("");
let busy = $state(false);
let view = $state<View>("requests");

async function signIn(value: string) {
  busy = true;
  error = "";
  try {
    const next = openApi(value.trim());
    const me = await next.me();
    if (me.role !== "owner") throw new Error("This is an agent token. Use an owner token.");
    // Session storage keeps the token in this tab only.
    sessionStorage.setItem(KEY, value.trim());
    name = me.name;
    api = next;
    token = "";
  } catch (cause) {
    if (cause instanceof ApiError && cause.status === 401) sessionStorage.removeItem(KEY);
    error = message(cause);
  } finally {
    busy = false;
  }
}

function signOut() {
  sessionStorage.removeItem(KEY);
  api = null;
}

const fromLink = new URLSearchParams(location.hash.slice(1)).get("token");
if (fromLink) history.replaceState(null, "", location.pathname);
const saved = fromLink ?? sessionStorage.getItem(KEY);
if (saved) void signIn(saved);
</script>

<ThemeProvider storageKey="hiai-connect-theme" writeCookie={false}>
  {#if api}
    <div class="mx-auto min-h-dvh max-w-6xl px-4 pb-16 sm:px-6">
      <header class="flex flex-wrap items-center gap-x-6 gap-y-3 border-b border-border py-4">
        <strong class="text-base">HiAi-Connect</strong>
        <nav aria-label="Sections" class="order-last flex w-full gap-1 overflow-x-auto sm:order-none sm:w-auto">
          {#each Object.entries(VIEWS) as [id, title] (id)}
            <button
              type="button"
              aria-current={view === id ? "page" : undefined}
              onclick={() => (view = id as View)}
              class="rounded-md px-2 py-2 text-sm sm:px-3 font-medium text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring aria-[current=page]:bg-accent aria-[current=page]:text-accent-foreground"
            >{title}</button>
          {/each}
        </nav>
        <div class="ml-auto flex items-center gap-2">
          <span class="hidden text-sm text-muted-foreground sm:inline">{name}</span>
          <ThemeModeToggle size="sm" />
          <Button variant="ghost" size="sm" onclick={signOut}>Sign out</Button>
        </div>
      </header>
      <main class="pt-8">
        {#if view === "requests"}<Requests {api} />
        {:else if view === "rules"}<Rules {api} />
        {:else if view === "connections"}<Connections {api} />
        {:else}<Activity {api} />{/if}
      </main>
    </div>
  {:else}
    <main class="mx-auto flex min-h-dvh max-w-md flex-col justify-center px-4">
      <h1 class="text-2xl font-semibold text-balance">Decide what your agents can do</h1>
      <p class="mt-2 text-sm text-muted-foreground">
        Sign in with an owner token. To create one, run this on the server:
      </p>
      <code class="mt-3 block overflow-x-auto rounded-md bg-muted px-3 py-2 text-sm">hiai-connect token add me --role owner</code>
      <form
        class="mt-6 space-y-3"
        onsubmit={(event) => {
          event.preventDefault();
          void signIn(token);
        }}
      >
        <Label for="token">Owner token</Label>
        <Input id="token" type="password" autocomplete="off" bind:value={token} required />
        {#if error}<Alert variant="destructive">{error}</Alert>{/if}
        <Button type="submit" class="w-full" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</Button>
      </form>
    </main>
  {/if}
</ThemeProvider>
