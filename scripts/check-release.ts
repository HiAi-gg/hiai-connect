/**
 * Stops private data before it is published. Checks every tracked file, or the files in a folder:
 *   bun scripts/check-release.ts [folder]
 *
 * PRIVATE_TERMS holds words that must never appear, one per line. The list itself is private: it
 * comes from a repository secret or from the ignored file .private-terms, and a hit is reported
 * by line number in the list, not by its text.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Only these places belong to the project. A new top-level name must be added here on purpose. */
const ALLOWED =
  /^(?:src|test|docs|examples|scripts|console|\.github|\.githooks)\/|^(?:README|CHANGELOG|SECURITY|CONTRIBUTING)\.md$|^(?:LICENSE|Dockerfile|package\.json|bun\.lock|biome\.json|tsconfig\.json|\.gitignore|\.dockerignore)$/;
const FORBIDDEN_FILE =
  /(?:^|\/)\.env|\.(?:pem|key|p12|pfx|dump|sqlite|log|map|bak|har)$|(?:^|\/)id_(?:rsa|ed25519)/i;
const PATTERNS: Record<string, RegExp> = {
  "private key": /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  "provider token":
    /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{40,}|sk-(?:proj-|ant-|or-)?[A-Za-z0-9_-]{32,}|(?:sk|rk)_live_\w{16,}|AIza[\w-]{35}|ya29\.[\w-]{20,}|GOCSPX-[\w-]{20,}|xox[abprs]-[\w-]{10,}|AKIA[A-Z0-9]{16}|\d{8,10}:AA[\w-]{33}|fc-[0-9a-f]{32})\b/,
  "private address":
    /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d{1,3}\.\d{1,3}\b/,
  "e-mail address":
    /\b[\w.+-]+@(?!(?:[\w-]+\.)*(?:example|test|invalid)\b|(?:[\w-]+\.)*example\.(?:com|org|net)\b|users\.noreply\.github\.com\b|\d)[\w-]+\.[a-z]{2,}\b/i,
  "home folder": /\/(?:home|Users)\/(?!bun\b|user\b|you\b)[a-z][\w.-]+/,
};

const folder = process.argv[2];
const files = folder
  ? readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((item) => item.isFile())
      .map((item) => join(item.parentPath, item.name))
  : new TextDecoder()
      .decode(Bun.spawnSync(["git", "ls-files", "-z"]).stdout)
      .split("\0")
      .filter((name) => name && existsSync(name));
const terms = (
  process.env.PRIVATE_TERMS ??
  (existsSync(".private-terms") ? readFileSync(".private-terms", "utf8") : "")
)
  .split("\n")
  .map((line) => line.trim().toLowerCase())
  .filter((line) => line.length >= 4);
if (process.argv.includes("--require-terms") || process.env.REQUIRE_PRIVATE_TERMS === "true") {
  if (terms.length === 0) {
    console.error("PRIVATE_TERMS is empty, so the private list was not checked");
    process.exit(1);
  }
}

const NOTICE = "console/node_modules/@hiai-gg/hiai-ui/NOTICE";
const notices = new Set(
  existsSync(NOTICE)
    ? readFileSync(NOTICE)
        .toString("latin1")
        .split("\n")
        .map((line) => line.trim())
    : [],
);

const found: string[] = [];
if (!folder) {
  // Deleted lines, commit messages and author names are published as well.
  const log = Bun.spawnSync(
    ["git", "log", "-p", "--all", "--format=%H%n%an <%ae>%n%cn <%ce>%n%B"],
    {
      maxBuffer: 1 << 30,
    },
  );
  // The addresses of GitHub, Dependabot and Claude are public. Any other address in a commit is a leak.
  const history = new TextDecoder("latin1")
    .decode(log.stdout)
    .replace(/^.* <[^>]*@users\.noreply\.github\.com>$/gm, "")
    .replace(/^(.*)<(?:noreply@(?:github|anthropic)|support@github)\.com>$/gm, "$1");
  if (/^[^+\- ].* <[^<>\s]+@[^<>\s]+>$/m.test(history)) found.push("git history: e-mail address");
  const lower = history.toLowerCase();
  for (const [index, term] of terms.entries()) {
    if (lower.includes(term)) found.push(`git history: private term number ${index + 1}`);
  }
  for (const name of ["private key", "provider token"]) {
    if (PATTERNS[name]?.test(history)) found.push(`git history: ${name}`);
  }
}
for (const file of files) {
  if (!folder && !ALLOWED.test(file)) found.push(`${file}: not on the list of project files`);
  if (FORBIDDEN_FILE.test(file)) found.push(`${file}: this kind of file is never published`);
  const text = readFileSync(file).toString("latin1");
  // The console repeats the published notices of its packages. Only their exact lines are exempt.
  const own = file.endsWith("dist/console/licenses.txt")
    ? text
        .split("\n")
        .filter((line) => !notices.has(line.trim()))
        .join("\n")
    : text;
  const lower = own.toLowerCase();
  for (const [index, term] of terms.entries()) {
    if (lower.includes(term)) found.push(`${file}: private term number ${index + 1}`);
  }
  // Built and vendored text of other projects can hold their public contact addresses.
  const external = folder !== undefined || file.endsWith("bun.lock");
  for (const [name, pattern] of Object.entries(PATTERNS)) {
    if (external && name === "e-mail address") continue;
    // These files block private addresses, so they must name some.
    if (name === "private address" && /\/media(?:-guard)?(?:\.test)?\.ts$/.test(file)) continue;
    const line = text.split("\n").findIndex((item) => pattern.test(item));
    if (line >= 0) found.push(`${file}:${line + 1}: ${name}`);
  }
}
if (found.length > 0) {
  console.error(found.join("\n"));
  process.exit(1);
}
console.log(`${files.length} files are clean. Private terms checked: ${terms.length}`);
