# Quick start

This connects one GitHub repository in read-only mode. You need Bun 1.4 or newer and a [fine-grained token](https://github.com/settings/personal-access-tokens) with read access to that repository.

## 1. Prepare

Install the [release file](../README.md#install), or use a clone after `bun install`, with `alias hiai-connect="bun $PWD/src/app/cli.ts"`.

```bash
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
hiai-connect policy draft "Allow reading"
```

This prints the exact rules and saves nothing. To save rules, use the [console](console.md) or a file:

```bash
hiai-connect policy apply demo rules.json
```

[`examples/github-read.json`](../examples/github-read.json) is a ready file for this step.

## 4. Give the agent a token

```bash
hiai-connect token add my-agent --role agent --project demo
```

The token is shown once. Continue with [MCP](mcp.md) or start the [API](api.md):

```bash
hiai-connect serve
```

It listens on `127.0.0.1:4310` and also serves the [console](console.md). Put it behind your own TLS proxy before other machines use it.

## With Docker

```bash
docker build -t hiai-connect .
docker volume create connect
docker run --rm -v connect:/data hiai-connect init
docker run --rm -v connect:/data hiai-connect token add me --role owner
docker run -d --name connect -v connect:/data -p 127.0.0.1:4310:4310 hiai-connect
```

Other commands run in the same container: `docker exec connect hiai-connect approvals`.
