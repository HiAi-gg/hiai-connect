import { readdirSync } from "node:fs";
import { join } from "node:path";

const HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

/** The built console of this package. */
export const CONSOLE_FOLDER = join(import.meta.dir, "../../dist/console");

/** Serves the built console, or returns undefined when it was not built. */
export function consoleAssets(folder = CONSOLE_FOLDER) {
  let files: Set<string>;
  try {
    files = new Set(
      readdirSync(folder, { recursive: true, withFileTypes: true })
        .filter((item) => item.isFile())
        .map((item) => join(item.parentPath, item.name).slice(folder.length)),
    );
  } catch {
    return undefined;
  }
  if (!files.has("/index.html")) return undefined;
  // Only names from the list are opened, so a path from a request cannot leave the folder.
  return async (path: string): Promise<Response | null> => {
    const name = path === "/" ? "/index.html" : path;
    if (!files.has(name)) return null;
    return new Response(Bun.file(join(folder, name)), {
      headers: {
        ...HEADERS,
        "cache-control": name.startsWith("/assets/")
          ? "public, max-age=31536000, immutable"
          : "no-cache",
      },
    });
  };
}
