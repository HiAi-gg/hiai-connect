# Contributing

```bash
bun install
bun run lint
bun run check
bun test
```

The console lives in `console/`. Run `bun run console:check` and `bun run console:build` after a change there. For live reload, start `hiai-connect serve` and then `bun run dev` in that folder.

Set `TEST_POSTGRES_URL` to an empty database to run the engine tests on PostgreSQL too.

- Use synthetic data only. Never commit credentials, real accounts or logs.
- A change to a decision needs a test that shows the old and new result.
- Keep the core free of network calls and runtime dependencies.
