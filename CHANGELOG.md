# Changelog

## 0.4.4

- Server: `CONNECT_SERVICE_ACTIONS` adds the actions of your own services. They can be limited to named people, one exact content and one receipt.
- Server: `CONNECT_ROLES` gives other names to the callers that manage, publish and read shared analytics.
- Server: the built-in `store.*` actions and the settings `CONNECT_STORE_*` are gone. List such actions in `CONNECT_SERVICE_ACTIONS` before you update.

## 0.4.3

- The release has a file with a fixed name, so one install command always gives the newest version.
- Server: the Pinterest sign-in asks for everything that publishing a pin needs.

## 0.4.2

- Server: an account that was moved in counts as working after its first accepted request. Before, the overview asked for attention although nothing was wrong.
- Server: services can ask about one letter with `email.send`, next to `email.campaign`.
- Server: the overview says which service owns an account and where to sign in again or disconnect it.

## 0.4.1

- Server: requests to Pinterest can be forwarded too.
- Fix: a Pinterest token is renewed with the sign-in method that Pinterest requires.

## 0.4.0

- Server: a service can keep its own provider code and send requests through Connect, which adds the credential. Works for X, LinkedIn, Instagram, Threads, YouTube, Exa and Firecrawl. See Forwarding in `docs/server.md`.
- Server: existing X and social tokens can be moved in with their expiry.
- Server: `CONNECT_REFRESH_WORKER=true` renews tokens inside the server. A second process is no longer needed.
- Server: revoking an X connection also ends the access at X.
- Server: requests that wait longer than ten seconds for a provider are no longer cut off.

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
