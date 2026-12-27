# Contributing

```bash
bun install
bun run lint
bun run check
bun test
```

Set `TEST_POSTGRES_URL` to an empty database to run the engine tests on PostgreSQL too.

- Use synthetic data only. Never commit credentials, real accounts or logs.
- A change to a decision needs a test that shows the old and new result.
- Keep the core free of network calls and runtime dependencies.
