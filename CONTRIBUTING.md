# Contributing

```bash
bun install
bun run lint
bun run check
bun test
```

The console lives in `console/`. Run `bun run console:check` and `bun run console:build` after a change there. For live reload, start `hiai-connect serve` and then `bun run dev` in that folder.

`bun test ./test/*.test.ts` needs nothing else. The server tests in `test/server` need `DATABASE_URL` with a disposable database called `connect_test`. Set `TEST_POSTGRES_URL` to an empty database to run the engine tests on PostgreSQL too.

## Private data

```bash
git config core.hooksPath .githooks
```

This runs `bun scripts/check-release.ts` before each push. The same check runs on every pull request and before a release: it looks for tokens, private addresses, e-mail addresses and unexpected files in the sources, the whole history and the package. Put words that must never appear, one per line, in `.private-terms`. Git ignores that file.

Name your branch `change/<topic>`. The repository refuses other names, so that a branch from another project cannot be pushed here by mistake.

## Rules

- Use synthetic data only. Never commit credentials, real accounts or logs.
- A change to a decision needs a test that shows the old and new result.
- Keep `src/core` free of network calls and runtime dependencies.
