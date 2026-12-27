# Connecting services

`hiai-connect adapters` lists every service, how to name its resource and its operations.

## With a key

```bash
read -rs HIAI_CONNECT_CREDENTIAL && export HIAI_CONNECT_CREDENTIAL
hiai-connect connection add --project demo --adapter cloudflare --label "Garden DNS" --resource <zone id>
unset HIAI_CONNECT_CREDENTIAL
```

Give the key the narrowest rights that the provider offers. For services without a resource, for example Exa, leave `--resource` out: the key covers the whole account.

A connection is checked with a harmless read. Exa, HikerAPI and YouTube search have no free one, so their first action shows whether the key works.

## With a sign-in

Google, X, Instagram, Facebook, Threads, LinkedIn, YouTube, Pinterest and TikTok need an app that you create at the provider.

1. In the provider's developer console, create an app and allow the return address `http://127.0.0.1:4310/oauth/callback`. Some providers accept only HTTPS: put the server behind your proxy and set `HIAI_CONNECT_URL`.
2. In the [console](console.md), choose Connections, Add connection, and enter the client id and secret.
3. Open the sign-in page and allow access.

For X, Instagram, Threads, LinkedIn, YouTube and TikTok the resource can stay empty: the account you sign in with is used. To post for a LinkedIn company, enter `urn:li:organization:<number>`.

The client secret and the tokens are stored encrypted. Tokens are renewed shortly before they end. If the provider ends the access, the connection asks you to sign in again and keeps its id, rules and history.

## What an operation may do

| Access     | Meaning                                  | Example                   |
| ---------- | ---------------------------------------- | ------------------------- |
| `read`     | Changes nothing                          | `ga4.run_report`          |
| `draft`    | Saves something that is not public       | `devto.article.draft`     |
| `internal` | Costs money but is not visible to others | `openai.response.create`  |
| `write`    | Is public or changes the account         | `linkedin.ugc_post`       |

Without a rule, every operation asks you first. [Policies](policies.md) can allow or block by access.
