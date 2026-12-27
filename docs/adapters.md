# Writing an adapter

An adapter implements `Adapter` from `src/adapters/types.ts`. `src/adapters/sandbox.ts` is a complete example. For a service with an API key it is enough to add a table entry in `src/server/operations/rest.ts`: the local version and the server then both have it.

- `operations` lists each operation with a fixed `access`: `read`, `draft`, `internal` or `write`. The agent cannot change it.
- `describe` checks the input and returns the resource, destination, files, recipients and cost. Rules use this, not the agent's own description.
- `execute` receives the credential and must not return it or put it in an error.
- `check` proves with a harmless read that the credential reaches each resource.

Throw `AdapterError(code, certain)` when a call fails. Set `certain` to `true` only when the provider surely did nothing. Otherwise the receipt becomes `unknown` and a person reconciles it.

Test at least a rejected credential, a wrong resource, a lost answer and a repeated call. Tests must not use the network.
