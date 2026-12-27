# Changelog

## 0.3.0

- 26 services, among them Google Analytics, Search Console, Google Ads, the large social networks, GitHub, Cloudflare, Stripe and OpenAI.
- Sign in to an account from the console with your own app. Tokens are renewed by themselves, once, also when several processes use the same account.
- A server for several services: PostgreSQL, a signed identity and separate rights for each service, comparison of new rules with existing checks before a switch. See `docs/server.md`.
- GitHub can create issues and comments. Its results are now the unchanged provider answers.
- The check for private data covers sources, history and the package.
- Clones need `bun install`: the program now has three runtime dependencies.

## 0.2.0

First public release.

- Browser console for requests, rules, connections and activity.
- Forecast: what a set of rules does with each operation, before saving.
- `demo --console` opens the offline demo in the browser.
- Docker image.
- A sentence with an unknown word no longer makes a rule from the words around it. Before, "allow posts except on weekends" lost the exception.
- The package is now called `@hiai-gg/hiai-connect`.

## 0.1.0

Internal version: rules, approvals, limits, receipts, HTTP API, TypeScript client, CLI, MCP, an offline demo, and a read-only GitHub adapter.
