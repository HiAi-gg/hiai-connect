<script lang="ts">
import type { Snippet } from "svelte";

const { title, text, actions }: { title: string; text: string; actions?: Snippet } = $props();
</script>

<div class="mb-6 flex flex-wrap items-end justify-between gap-4">
  <div>
    <h1 class="text-2xl font-semibold">{title}</h1>
    <p class="mt-1 max-w-prose text-sm text-muted-foreground">{text}</p>
  </div>
  {@render actions?.()}
</div>
