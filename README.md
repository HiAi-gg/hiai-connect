# HiAi-Connect

**Give AI agents access to your tools. Decide what they can do.**

HiAi-Connect sits between an agent and your accounts. You connect an account once, name the exact resources, and write rules. Each action is then allowed, sent to you for a decision, or blocked.

- The agent never sees the credential.
- One approval can cover a series. If one item changes, only that item comes back to you.
- A repeated call returns the first receipt instead of acting twice.
- Every decision is recorded with its reason.

![Rules screen: every operation in one of three columns: runs by itself, asks you first, blocked](docs/rules.png)

It is one program with a local database. It needs no account, no other HiAi product and no cloud service, and it sends no telemetry.

## Try it offline

You need [Bun](https://bun.sh) 1.4 or newer.

```bash
git clone https://github.com/HiAi-gg/hiai-connect && cd hiai-connect
bun run demo
```

The demo uses synthetic data and no network. It prepares five posts, asks once, replaces a photo in one post, and shows that only this post needs a new decision.

To continue in the browser, build the console once and open the link that the demo prints:

```bash
bun run console:build
bun run demo --console
```

## Install

| Way          | Command                                                                                                            |
| ------------ | ------------------------------------------------------------------------------------------------------------------ |
| Release file | `bun add --global https://github.com/HiAi-gg/hiai-connect/releases/download/v0.2.0/hiai-gg-hiai-connect-0.2.0.tgz` |
| Docker       | `docker build -t hiai-connect .`                                                                                   |
| Source       | `git clone`, then `bun src/app/cli.ts`                                                                             |

The release file and the image include the console. [Quick start](docs/quick-start.md) then connects a GitHub repository in read-only mode with your own token.

## Decisions

| Result | Meaning                |
| ------ | ---------------------- |
| Allow  | The action runs        |
| Review | A person decides first |
| Deny   | The action is blocked  |

Deny wins over review, and review wins over allow. An action that no rule covers goes to review. Rules never add access: an agent is still limited to its project, the connection, its resources and its operations.

## Use it from

- a browser: the [console](docs/console.md) for requests, rules, connections and activity
- an agent: [MCP](docs/mcp.md)
- a service: [HTTP API and TypeScript SDK](docs/api.md)
- a terminal: `hiai-connect --help`
- your own code: `import { Engine } from "@hiai-gg/hiai-connect"`

## Included adapters

| Adapter   | Operations                            | Network        |
| --------- | ------------------------------------- | -------------- |
| `sandbox` | Synthetic analytics, drafts and posts | No             |
| `github`  | Read a repository, list open issues   | api.github.com |

To add a service, see [writing an adapter](docs/adapters.md).

## Limits of this version

- The GitHub adapter only reads. There is no OAuth sign-in yet: use tokens that you create.
- Rules from a sentence use a fixed vocabulary in English and Russian. A part with any unknown word is returned to you and makes no rule.
- The CLI stores data in SQLite. PostgreSQL is available to code that embeds the engine.

More: [policies](docs/policies.md), [operations and recovery](docs/operations.md), [instructions for agents](docs/agents.md), [security](SECURITY.md), [contributing](CONTRIBUTING.md).

MIT license. The console is built with [hiai-ui](https://github.com/HiAi-gg/hiai-ui) and [hiai-sdk](https://github.com/HiAi-gg/hiai-sdk), both MIT and included at build time. The build writes the licenses of everything in the console to `dist/console/licenses.txt`.
