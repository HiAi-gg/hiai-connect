# HTTP API

Send `Authorization: Bearer <token>`. Agent tokens see only their projects. Routes marked "owner" need an owner token. Errors look like `{"error":{"code":"...","message":"..."}}`.

| Method and path                        | Owner | Purpose                                           |
| -------------------------------------- | ----- | ------------------------------------------------- |
| `GET /health`                          |       | Liveness, no token                                |
| `GET /v1/me`                           |       | Name, role and projects of the token              |
| `GET /v1/projects`                     |       | Projects this token can use                       |
| `POST /v1/projects`                    | yes   | Create a project: `{"id":"..."}`                  |
| `GET /v1/adapters`                     | yes   | Available services and their operations           |
| `GET /v1/connections`                  |       | Connections without credentials                   |
| `GET /v1/connections/:id/operations`   |       | Operations with input schemas                     |
| `POST /v1/connections`                 | yes   | Add a connection                                  |
| `POST /v1/sign-in`                     | yes   | Start a sign-in. Returns the provider address     |
| `GET /oauth/callback`                  |       | Where the provider sends the owner back           |
| `POST /v1/connections/:id/check`       | yes   | Prove that the credential reaches each resource   |
| `POST /v1/connections/:id/rotate`      | yes   | Replace the credential                            |
| `POST /v1/connections/:id/revoke`      | yes   | Delete the credential and stop the connection     |
| `POST /v1/actions`                     |       | Run an action                                     |
| `POST /v1/actions/explain`             |       | Decision and reason, without running              |
| `GET /v1/actions`                      |       | Receipts                                          |
| `POST /v1/actions/:id/reconcile`       | yes   | Record what the provider shows                    |
| `GET /v1/approvals?status=pending`     |       | Requests                                          |
| `POST /v1/approvals/decide`            | yes   | `{"ids":["..."],"verdict":"approve"}` or `reject` |
| `POST /v1/approvals/:id/revoke`        | yes   | Take a decision back                              |
| `GET /v1/decisions`, `GET /v1/limits`  |       | Records and used limits                           |
| `GET`, `PUT /v1/policies/:project`     | yes   | Read, or save with `expectedVersion`              |
| `POST /v1/policies/draft`, `/simulate` | yes   | Preview. Nothing is saved                         |
| `POST /v1/policies/:project/forecast`  | yes   | What given rules do with each operation           |
| `GET /v1/pauses`                       | yes   | Stopped actions                                   |
| `POST /v1/pauses`, `/v1/pauses/resume` | yes   | Stop or continue matching actions                 |

## TypeScript

```ts
import { connectClient } from "@hiai-gg/hiai-connect/client";

const connect = connectClient({ url: "http://127.0.0.1:4310", token });
const { connections } = await connect.connections();
const result = await connect.run({
  connectionId: connections[0].id,
  operation: "github.issues.list",
  input: { repository: "owner/name" },
});
```

## Results of an action

| `status`    | What to do                                                                                |
| ----------- | ----------------------------------------------------------------------------------------- |
| `succeeded` | Use the result                                                                            |
| `waiting`   | Wait for a person, then send the same request again                                       |
| `denied`    | Stop. The reason is in `explanation`                                                      |
| `failed`    | The provider did nothing                                                                  |
| `unknown`   | The provider may have acted. Look there, then reconcile. Do not repeat it under a new key |
