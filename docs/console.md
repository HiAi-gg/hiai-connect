# Console

`hiai-connect serve` opens the API and the console on `http://127.0.0.1:4310`.

Create an owner token and sign in with it:

```bash
hiai-connect token add me --role owner
```

| Screen      | What you do there                                                                    |
| ----------- | ------------------------------------------------------------------------------------ |
| Requests    | Approve or reject what waits. A series has one button. You can take an approval back |
| Rules       | Write rules in words, see what every operation would do, then save                   |
| Connections | Add, check or revoke an account. Stop all actions of a project                       |
| Activity    | Read every decision with its reason. Settle results that are unknown                 |

The token stays in the browser tab and is forgotten when you close it. Agent tokens cannot sign in.

The console sends the token and new credentials to its own server only. On another machine, use it through HTTPS or an SSH tunnel.

From a git clone, build the console once with `bun run console:build`. The API and CLI work without it.
