# Server for several services

Use this when several of your own services share accounts. It has the same providers, rules and receipts as the local version, and stores data in PostgreSQL. It has an HTTP API and no console. Your services sign in to it, not people.

## Start

```bash
docker build --target server -t hiai-connect-server .
docker run -d --env-file connect.env -p 127.0.0.1:3000:3000 hiai-connect-server
```

From a clone: `bun run server`. The schema is created on the first start. `/health` and `/ready` need no token.

| Variable                                                    | Meaning                                                                   |
| ----------------------------------------------------------- | ------------------------------------------------------------------------- |
| `DATABASE_URL`                                              | Its own PostgreSQL database and user. The `postgres` user is refused      |
| `CONNECT_KEK_RING`                                          | Encryption keys: `{"1":"<32 bytes in base64>"}`                           |
| `CONNECT_KEK_VERSION`                                       | The key for new credentials. Keep old keys in the ring                    |
| `CONNECT_SERVICE_TRUST`                                     | Callers, see below                                                        |
| `CONNECT_PUBLIC_URL`                                        | Address of this server, used in sign-in                                   |
| `CONNECT_RETURN_URL_ALLOWLIST`                              | Exact pages to return to after a sign-in, separated by commas             |
| `CONNECT_<PROVIDER>_CLIENT_ID`, `_CLIENT_SECRET`            | Your app: `GOOGLE`, `X`, `LINKEDIN`, `YOUTUBE`                            |
| `CONNECT_<PROVIDER>_APP_ID`, `_APP_SECRET`                  | Your app: `INSTAGRAM`, `FACEBOOK`, `THREADS`, `PINTEREST`                 |
| `CONNECT_TIKTOK_CLIENT_KEY`, `CONNECT_TIKTOK_CLIENT_SECRET` | Your TikTok app                                                           |
| `CONNECT_ALLOW_LIVE_WRITES`                                 | `true` permits writes and paid calls. Off by default                      |
| `CONNECT_REFRESH_WORKER`                                    | `true` renews tokens in the background, shortly before they end           |
| `CONNECT_EXTERNAL_CONNECTIONS`                              | A note about access outside this server: `{"checkedOn":"...","items":[]}` |
| `CONNECT_CATALOG_EXTRA`                                     | Extra fields for `GET /api/v1/operations`                                 |
| `CONNECT_ROLES`                                             | Names of the callers with a role, see below                               |
| `CONNECT_SERVICE_ACTIONS`                                   | Actions of your own services, see below                                   |

## Callers

```json
[
  {
    "serviceId": "blog",
    "issuer": "blog",
    "secret": "<long random value>",
    "scopes": ["operations.execute"]
  }
]
```

A caller sends `Authorization: Bearer <JWT>`, signed with HS256 and its secret. Claims: `iss` is the issuer, `sub` the service id, `aud` is `hiai-connect`, then `iat`, `nbf`, `exp` and `scopes`. `actor` names the person behind the call. The token cannot ask for more than the entry allows.

A caller also needs a grant for each project. Three callers have a role: one manages projects, grants and rules, one publishes to social networks, and one reads shared analytics. By default they are called `admin`, `post` and `marketing`. To use other names, set `CONNECT_ROLES`, for example `{"publish":"blog"}`.

| Scope                                                              | Allows                                    |
| ------------------------------------------------------------------ | ----------------------------------------- |
| `projects.read`, `projects.write`                                  | Projects and grants                       |
| `connections.read`, `connections.write`, `connections.revoke`      | Accounts                                  |
| `oauth.start`                                                      | Start a sign-in                           |
| `operations.execute`                                               | Reads                                     |
| `operations.execute:publish`, `:ads.write`, `:ga4.write`, `:write` | The matching writes                       |
| `actions.submit`                                                   | Ask before the caller's own action        |
| `control.read`, `control.write`, `approvals.decide`                | Rules and decisions, managing caller only |

## Routes

Everything below starts with `/api/v1`.

| Route                                                      | Purpose                                                      |
| ---------------------------------------------------------- | ------------------------------------------------------------ |
| `POST`, `GET /projects`                                    | Projects                                                     |
| `POST`, `PUT /grants`, `POST /grants/revoke`               | Which service may use a project                              |
| `POST /connections`, `GET /connections?projectId=`         | Add and list accounts                                        |
| `POST /connections/:id/reconnect`, `/refresh`, `/revoke`   | Replace, renew or delete a credential                        |
| `POST /connections/oauth/start`                            | Start a sign-in. Returns `authorizationUrl`                  |
| `GET /oauth/:provider/callback`                            | Return address to allow at the provider                      |
| `GET /operations`                                          | Available operations                                         |
| `POST /operations`                                         | Run one: `projectId`, `connectionId`, `operation`, `payload` |
| `POST /connections/:id/forward`                            | Send a request of your own with the stored credential        |
| `POST /actions/check`, `/begin`, `/complete`               | A decision and a receipt for the caller's own action         |
| `GET /control/overview`, `/activity`, `/comparison`        | State, records, old and new decisions side by side           |
| `PUT /control/policies`, `POST /control/policies/simulate` | Save rules, or try them on past actions                      |
| `POST /control/approvals/decide`                           | Decide requests                                              |
| `POST /control/routes`                                     | Let rules decide one operation of one account                |

## Forwarding

A service that already has its own provider code can keep it and give the credential to Connect. It sends the same request to `/connections/:id/forward`:

| Header                 | Meaning                                                        |
| ---------------------- | -------------------------------------------------------------- |
| `x-connect-url`        | The full provider address, without a token                     |
| `x-connect-method`     | `GET` by default                                               |
| `x-connect-timeout-ms` | How long to wait for the provider, at most 120000              |
| `x-connect-key`        | Optional. When rules decide, a repeated key does not run again |

The body and the content type pass through unchanged, up to 32 MB. The answer is the provider's own status, body and a few headers, with `x-connect-forwarded: 1`. Without that header the answer comes from Connect: a status below 500 means that nothing was sent, and 502 or 504 means that the result is unknown.

Forwarding works for X, LinkedIn, Instagram, Threads, YouTube, Pinterest, Exa and Firecrawl, and only to their API addresses. Token addresses are refused. Writes to social networks need `operations.execute:publish`.

To move a token that you already have, send `tokenExpiresAt` with the credentials to `POST /connections` or `/reconnect`. Connect then renews it, so stop renewing it yourself.

## Your own actions

A service can ask for a decision about something that it does itself, such as `email.campaign` or `publish.article`. Add the actions of your own services with `CONNECT_SERVICE_ACTIONS`:

```json
{
  "shop": {
    "actions": { "item_get": "read", "item_update": "write" },
    "exact": true,
    "writers": [
      {
        "project": "<project id>",
        "account": "shop",
        "resource": "demo",
        "actors": ["<person id>"]
      }
    ]
  }
}
```

The names become `shop.item_get` and `shop.item_update`, and rules can use `shop.*`. The access level is `read`, `draft`, `internal` or `write`. A group cannot take the name of a provider or of a built-in action.

`exact` is optional and stricter. Only the managing caller may submit such a command, on behalf of a person. `content` is a SHA-256 of the command, and `idempotencyKey` and `subject` are `shop:` with another SHA-256. An approval covers this one content, and the result needs a receipt with the same hash. Only the people in `writers` may change something. Keep the group in the settings while it has unfinished commands.

## Rules

New rules only record what they would do. `POST /control/routes` with `"enforced": true` lets them decide, for one operation at a time, and `false` returns to the previous checks.

## Back up

Back up the database and the encryption keys in different places. Credentials cannot be read without the keys.

## Secondary report issuer

A reporting service can use one additional issuer during a migration. Keep the primary entry in `CONNECT_SERVICE_TRUST` and add a second entry with the same reporting `serviceId`, a unique `issuer`, a different random secret of at least 32 characters, `"reportOnly": true` and `"scopes": ["operations.execute"]`. The primary must already have this scope. The service name follows `CONNECT_ROLES.report`.

Use the same JWT claims as the primary, with the new issuer and only the execution scope. Omit `actor`. The secondary issuer can call only `POST /api/v1/operations` for `ga4.run_report` and `search_console.query`. Send only `projectId`, `connectionId`, `operation` and `payload`. All existing project, resource and provider checks still apply. Removing the second entry and restarting the server removes this access without changing the original caller or project grants.

Test both issuers before switching readers. A request to a management endpoint with the secondary token must return 403. Confirm that removing a project grant also blocks the secondary token. Keep the primary issuer configured while draining requests.
