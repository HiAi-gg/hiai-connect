import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hiaiUi } from "@hiai-gg/hiai-ui/vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";

/** Writes the license of every package that ends up in the bundle. */
function licenses(): Plugin {
  return {
    name: "licenses",
    generateBundle(_options, bundle) {
      // Tailwind adds its base styles to the CSS, which has no list of modules.
      const folders = new Set([join(import.meta.dirname, "node_modules/tailwindcss")]);
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        for (const [id, info] of Object.entries(chunk.modules)) {
          const match = /^\0?(.*\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(id);
          if (match?.[1] && info.renderedLength > 0) folders.add(match[1]);
        }
      }
      const parts = [...folders].sort().map((folder) => {
        const { name, version } = JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
        const files = readdirSync(folder).filter((file) => /^(licen[cs]e|notice)/i.test(file));
        if (files.length === 0) this.error(`${name} has no license file`);
        return [
          `${name} ${version}`,
          ...files.map((file) => readFileSync(join(folder, file), "utf8")),
        ]
          .map((text) => text.trim())
          .join("\n\n");
      });
      this.emitFile({
        type: "asset",
        fileName: "licenses.txt",
        source: `${parts.join(`\n\n${"-".repeat(72)}\n\n`)}\n`,
      });
    },
  };
}

export default defineConfig({
  plugins: [hiaiUi(), tailwindcss(), svelte(), licenses()],
  build: { outDir: "../dist/console", emptyOutDir: true },
  server: { proxy: { "/v1": "http://127.0.0.1:4310" } },
});
