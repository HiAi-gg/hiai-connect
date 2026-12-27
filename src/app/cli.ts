#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { describeRule, draftRules } from "../core/draft.js";
import { simulate } from "../core/simulate.js";
import { ConnectError, validateRules } from "../core/validate.js";
import { openSqlite } from "../db/sqlite.js";
import { consoleAssets } from "./console.js";
import { openDemo, runDemo } from "./demo.js";
import { createHandler, history } from "./http.js";
import { serveMcp } from "./mcp.js";
import { type Principal, Service } from "./service.js";

const HELP = `hiai-connect <command>

  demo [--console]                         Run the offline demo, then open it in the console
  init                                     Create the data folder and its encryption key
  project add <id>
  token add <name> --role agent|owner [--project <id>]...
  token revoke <name>
  connection add --project <id> --adapter <service> --label <text>
                 [--resource <name>]... [--operation <name>]... [--expires <time>]
  adapters                                 List services and how to name their resources
  connection list | check <id> | rotate <id> | revoke <id>
  policy show <project>
  policy draft "<sentence>"                Show exact rules. Saves nothing.
  policy apply <project> <rules.json>
  policy simulate <rules.json> <history.json>
  approvals [--status pending]
  approve <id>... | reject <id>...
  pause <project> <action> --reason <text>
  resume <project> <action>
  reconcile <receipt> succeeded|failed     Record what the provider shows
  export                                   Print all records without credentials
  serve [--port 4310] [--host 127.0.0.1]   API and console
  mcp                                      Serve MCP on standard input and output

Credentials are read from HIAI_CONNECT_CREDENTIAL, never from arguments.
MCP reads its agent token from HIAI_CONNECT_TOKEN.
Services that need a sign-in, for example Google or X, are connected in the console.
Set HIAI_CONNECT_URL to the public address when a proxy stands in front of the server.
Data lives in HIAI_CONNECT_HOME, by default ./.hiai-connect
`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: "boolean", short: "h" },
    project: { type: "string", multiple: true },
    adapter: { type: "string" },
    label: { type: "string" },
    resource: { type: "string", multiple: true },
    operation: { type: "string", multiple: true },
    expires: { type: "string" },
    role: { type: "string" },
    status: { type: "string" },
    reason: { type: "string" },
    port: { type: "string" },
    host: { type: "string" },
    console: { type: "boolean" },
  },
});

const home = resolve(process.env.HIAI_CONNECT_HOME ?? ".hiai-connect");
/** Whoever can run this command with the key file is the owner. */
const owner: Principal = { name: "local-owner", role: "owner", projects: [] };
const show = (value: unknown) => console.log(JSON.stringify(value, null, 2));

function need(value: string | undefined, label: string): string {
  if (!value) throw new ConnectError("invalid_input", `Missing ${label}. Run hiai-connect --help`);
  return value;
}

function json(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function initialize(): void {
  const path = join(home, "key");
  if (existsSync(path)) throw new ConnectError("already_initialized", `${home} already exists`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(path, randomBytes(32).toString("base64"), { mode: 0o600, flag: "wx" });
  console.log(`Created ${home}. Back up the key file separately from the database.`);
}

function readKey(): Buffer {
  if (process.env.HIAI_CONNECT_KEY) return Buffer.from(process.env.HIAI_CONNECT_KEY, "base64");
  const path = join(home, "key");
  if (!existsSync(path)) throw new ConnectError("not_initialized", "Run hiai-connect init first");
  if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) {
    throw new ConnectError("unsafe_key_file", `Other users can read ${path}. Run chmod 600`);
  }
  return Buffer.from(readFileSync(path, "utf8").trim(), "base64");
}

const NO_CONSOLE = "The console is not built. Run: bun run console:build";

function listen(service: Service) {
  const assets = consoleAssets();
  const server = Bun.serve({
    port: Number(values.port ?? 4310),
    hostname: values.host ?? "127.0.0.1",
    // Uploads can take minutes, and the default would close the connection after ten seconds.
    idleTimeout: 255,
    fetch: createHandler(service, {
      ...(assets ? { assets } : {}),
      ...(process.env.HIAI_CONNECT_URL ? { publicUrl: process.env.HIAI_CONNECT_URL } : {}),
    }),
  });
  return { url: server.url.href, console: assets !== undefined };
}

/** Everything stays in memory. The token works only until this command stops. */
async function demoConsole(): Promise<void> {
  if (!consoleAssets()) throw new ConnectError("console_missing", NO_CONSOLE);
  const service = await openDemo();
  const token = await service.createToken("demo-owner", "owner", []);
  const { url } = listen(service);
  console.log(`\nOpen the demo console. Press Ctrl+C to stop.\n${url}#token=${token}`);
}

async function main(): Promise<void> {
  const [command, sub, ...rest] = positionals;
  if (values.help || !command) return console.log(HELP);
  if (command === "demo") return values.console ? demoConsole() : runDemo();
  if (command === "init") return initialize();
  if (command === "policy" && sub === "draft") return show(draftRules(need(rest[0], "sentence")));
  if (command === "policy" && sub === "simulate") {
    const rules = validateRules(json(need(rest[0], "rules file")));
    const events = history(json(need(rest[1], "history file")));
    return show(simulate([{ project: "*", version: 0, rules }], events));
  }

  const key = readKey();
  const service = await Service.open(openSqlite(join(home, "connect.sqlite")), { key });
  if (command === "serve") {
    const { url, console: open } = listen(service);
    console.log(`API: ${url}`);
    console.log(open ? `Console: ${url}` : NO_CONSOLE);
    return;
  }
  try {
    const { engine } = service;
    switch (`${command} ${sub ?? ""}`.trim()) {
      case "mcp":
        return await serveMcp(service, need(process.env.HIAI_CONNECT_TOKEN, "HIAI_CONNECT_TOKEN"));
      case "project add":
        await service.createProject(need(rest[0], "project id"));
        return console.log("Project is ready");
      case "token add": {
        const role = values.role ?? "agent";
        if (role !== "agent" && role !== "owner") throw new ConnectError("invalid_input", "--role");
        const token = await service.createToken(need(rest[0], "name"), role, values.project ?? []);
        return console.log(`${token}\nThis token is shown once.`);
      }
      case "token revoke":
        return console.log(
          (await service.revokeToken(need(rest[0], "name"))) ? "Revoked" : "Not found",
        );
      case "connection add": {
        const credential = process.env.HIAI_CONNECT_CREDENTIAL;
        return show(
          await service.addConnection({
            project: need(values.project?.[0], "--project"),
            adapter: need(values.adapter, "--adapter"),
            label: need(values.label, "--label"),
            resources: values.resource ?? [],
            ...(values.operation ? { operations: values.operation } : {}),
            ...(values.expires ? { expiresAt: values.expires } : {}),
            ...(credential ? { credential } : {}),
          }),
        );
      }
      case "connection list":
        return show(await service.connections(owner));
      case "connection check":
        return show(await service.checkConnection(need(rest[0], "connection id")));
      case "connection rotate":
        return show(
          await service.rotateConnection(
            need(rest[0], "connection id"),
            need(process.env.HIAI_CONNECT_CREDENTIAL, "HIAI_CONNECT_CREDENTIAL"),
            values.expires,
          ),
        );
      case "connection revoke":
        return show(await service.revokeConnection(need(rest[0], "connection id")));
      case "policy show": {
        const policy = await engine.policy(need(rest[0], "project"));
        return show({ ...policy, preview: policy.rules.map(describeRule) });
      }
      case "policy apply": {
        const project = need(rest[0], "project");
        const rules = json(need(rest[1], "rules file"));
        const { version } = await engine.policy(project);
        const saved = await engine.savePolicy(project, rules, owner.name, version);
        return show({ version: saved.version, preview: saved.rules.map(describeRule) });
      }
      case "export":
        return show(await service.exportData());
    }
    switch (command) {
      case "adapters":
        return show(
          [...service.adapters.values()].map((item) => ({
            adapter: item.id,
            title: item.title,
            resource: item.resource?.hint ?? null,
            connect: item.signIn
              ? "sign in with the console"
              : item.needsCredential
                ? "key"
                : "none",
            operations: Object.keys(item.operations),
          })),
        );
      case "approvals":
        return show(
          await engine.approvals(values.status ? { status: values.status as "pending" } : {}),
        );
      case "approve":
      case "reject":
        return show(await engine.decide(positionals.slice(1), command, owner.name));
      case "pause":
        await engine.pause(
          need(sub, "project"),
          need(rest[0], "action"),
          need(values.reason, "--reason"),
          owner.name,
        );
        return console.log("Paused");
      case "resume":
        return console.log(
          (await engine.resume(need(sub, "project"), need(rest[0], "action"), owner.name))
            ? "Resumed"
            : "Nothing was paused",
        );
      case "reconcile": {
        const state = rest[0];
        if (state !== "succeeded" && state !== "failed") {
          throw new ConnectError("invalid_input", "Say succeeded or failed");
        }
        return show(await engine.reconcile(need(sub, "receipt"), { state }, owner.name));
      }
    }
    throw new ConnectError("unknown_command", "Run hiai-connect --help");
  } finally {
    await service.close();
  }
}

main().catch((error: unknown) => {
  const known = error instanceof ConnectError || error instanceof SyntaxError;
  console.error(
    known ? (error as Error).message : `Unexpected ${(error as Error)?.name ?? "error"}`,
  );
  process.exitCode = 1;
});
