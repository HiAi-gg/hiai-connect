# Quick start

This connects one GitHub repository in read-only mode. You need Bun 1.4 or newer and a [fine-grained token](https://github.com/settings/personal-access-tokens) with read access to that repository.

## 1. Prepare

```bash
bun install
alias hiai-connect="bun $PWD/src/app/cli.ts"
hiai-connect init
hiai-connect project add demo
```

`init` creates `.hiai-connect` with the database and its encryption key. Back up both. Without the key, stored credentials cannot be read.

## 2. Connect the repository

```bash
read -rs HIAI_CONNECT_CREDENTIAL && export HIAI_CONNECT_CREDENTIAL
hiai-connect connection add --project demo --adapter github \
  --label "My repository" --resource owner/name
unset HIAI_CONNECT_CREDENTIAL
hiai-connect connection check <id>
```

The connection reaches only the repositories that you name.

## 3. Write rules

```bash
hiai-connect policy apply demo examples/github-read.json
```

## 4. Give the agent a token

```bash
hiai-connect token add my-agent --role agent --project demo
```

The token is shown once. Continue with [MCP](mcp.md) or start the [API](api.md):

```bash
hiai-connect serve
```

It listens on `127.0.0.1:4310`. Put it behind your own TLS proxy before other machines use it.
