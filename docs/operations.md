# Operations and recovery

## Settings

| Variable                  | Meaning                                               |
| ------------------------- | ----------------------------------------------------- |
| `HIAI_CONNECT_HOME`       | Data folder, `./.hiai-connect` by default             |
| `HIAI_CONNECT_KEY`        | Base64 encryption key, instead of the key file        |
| `HIAI_CONNECT_CREDENTIAL` | Provider credential for `connection add` and `rotate` |
| `HIAI_CONNECT_TOKEN`      | Agent token for MCP                                   |
| `HIAI_CONNECT_URL`        | Public address behind a proxy, used for sign-in       |

## Back up and restore

Stop the server, then copy the whole data folder. Keep a copy of the key in another place. To restore, put both back and run `hiai-connect connection check <id>`.

## Update

Back up, read the [changelog](../CHANGELOG.md), install the new version and start it. The schema only adds tables in this version.

## Something looks wrong

| Situation                    | Action                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------- |
| Stop an agent now            | `hiai-connect pause <project> "*" --reason "..."`                                   |
| A token leaked               | `hiai-connect token revoke <name>`                                                  |
| A provider credential leaked | Revoke it at the provider, then `hiai-connect connection revoke <id>`               |
| A provider ended the access  | Connections, "Sign in again"                                                         |
| A receipt is `unknown`       | Look at the provider, then `hiai-connect reconcile <receipt> succeeded` or `failed` |
