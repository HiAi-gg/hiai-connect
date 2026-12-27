import { createInterface } from "node:readline";
import { ConnectError } from "../core/validate.js";
import type { Principal, RunInput, Service } from "./service.js";

const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

const action = {
  type: "object",
  required: ["connectionId", "operation", "input"],
  additionalProperties: false,
  properties: {
    connectionId: { type: "string" },
    operation: { type: "string" },
    input: { type: "object" },
    batch: { type: "string", description: "Name of a series that a person can approve at once" },
    idempotencyKey: { type: "string", description: "Reuse it to repeat the same action safely" },
  },
};
const none = { type: "object", additionalProperties: false, properties: {} };

type Args = Record<string, unknown>;
type Tool = {
  description: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
  run(service: Service, who: Principal, args: Args): Promise<unknown>;
};

/** Deciding and changing rules are missing on purpose: an agent must not approve itself. */
const TOOLS: Record<string, Tool> = {
  list_connections: {
    description: "List the connected accounts, exact resources and operations you may use.",
    inputSchema: none,
    readOnly: true,
    async run(service, who) {
      return (await service.connections(who)).map((item) => ({
        ...item,
        operations: service
          .operations(item.adapter)
          .filter((operation) => item.operations.includes(operation.name)),
      }));
    },
  },
  explain_action: {
    description: "Say whether an action is allowed, needs a person, or is blocked, and why.",
    inputSchema: action,
    readOnly: true,
    run: (service, who, args) => service.explain(who, args as RunInput),
  },
  run_action: {
    description:
      "Run an action once. The result may be `waiting`: a person must decide, then call again with the same arguments. On `unknown`, do not retry with new arguments.",
    inputSchema: action,
    readOnly: false,
    run: (service, who, args) => service.run(who, args as RunInput),
  },
  list_requests: {
    description: "List your requests that wait for a person or were decided.",
    inputSchema: none,
    readOnly: true,
    async run(service, who) {
      const projects = service.scope(who);
      return service.engine.approvals(projects ? { projects } : {});
    },
  },
  get_receipt: {
    description: "Read the recorded result of an action.",
    inputSchema: {
      type: "object",
      required: ["receiptId"],
      additionalProperties: false,
      properties: { receiptId: { type: "string" } },
    },
    readOnly: true,
    async run(service, who, args) {
      const found = await service.engine.execution(String(args.receiptId));
      const scope = service.scope(who);
      if (!found || (scope && !scope.includes(found.project))) {
        throw new ConnectError("receipt_not_found");
      }
      return found;
    },
  },
};

type Message = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Args };

export async function handleMcp(service: Service, who: Principal, message: Message) {
  const reply = (body: Record<string, unknown>) => ({ jsonrpc: "2.0", id: message.id, ...body });
  // Notifications get no answer.
  if (message.id === undefined || message.id === null) return null;
  switch (message.method) {
    case "initialize": {
      const asked = String(message.params?.protocolVersion);
      return reply({
        result: {
          protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: "hiai-connect", version: "0.1.0" },
          instructions:
            "Call list_connections first. A connection covers only the resources it lists. If run_action returns waiting, tell the person and stop; do not rephrase the action to avoid the rule.",
        },
      });
    }
    case "ping":
      return reply({ result: {} });
    case "tools/list":
      return reply({
        result: {
          tools: Object.entries(TOOLS).map(([name, tool]) => ({
            name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: { readOnlyHint: tool.readOnly, openWorldHint: !tool.readOnly },
          })),
        },
      });
    case "tools/call": {
      const name = String(message.params?.name);
      const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : undefined;
      if (!tool) return reply({ error: { code: -32602, message: "Unknown tool" } });
      const args = (message.params?.arguments ?? {}) as Args;
      try {
        const allowed = Object.keys(tool.inputSchema.properties as object);
        const extra = Object.keys(args).find((key) => !allowed.includes(key));
        if (extra) throw new ConnectError("invalid_input", `Unknown field "${extra}"`);
        const value = await tool.run(service, who, args);
        return reply({ result: { content: [{ type: "text", text: JSON.stringify(value) }] } });
      } catch (error) {
        const known = error instanceof ConnectError;
        const text = known ? `${error.code}: ${error.message}` : "internal_error";
        return reply({ result: { isError: true, content: [{ type: "text", text }] } });
      }
    }
    default:
      return reply({ error: { code: -32601, message: "Method not found" } });
  }
}

/** Serves MCP on standard input and output until the input ends. */
export async function serveMcp(service: Service, token: string): Promise<void> {
  await service.authenticate(token);
  for await (const line of createInterface({ input: process.stdin })) {
    if (!line.trim()) continue;
    let answer: unknown;
    try {
      // Checked on every message, so a revoked token stops working at once.
      const who = await service.authenticate(token);
      answer = await handleMcp(service, who, JSON.parse(line) as Message);
    } catch (error) {
      answer =
        error instanceof SyntaxError
          ? { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }
          : { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Unauthorized" } };
    }
    if (answer) process.stdout.write(`${JSON.stringify(answer)}\n`);
  }
}
