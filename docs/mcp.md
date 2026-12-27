# MCP

The server speaks MCP on standard input and output.

```json
{
  "mcpServers": {
    "hiai-connect": {
      "command": "bun",
      "args": ["/path/to/hiai-connect/src/app/cli.ts", "mcp"],
      "env": {
        "HIAI_CONNECT_HOME": "/path/to/.hiai-connect",
        "HIAI_CONNECT_TOKEN": "<agent token>"
      }
    }
  }
}
```

| Tool               | Purpose                                  |
| ------------------ | ---------------------------------------- |
| `list_connections` | Accounts, exact resources and operations |
| `explain_action`   | Decision and reason, without running     |
| `run_action`       | Run once, or ask a person                |
| `list_requests`    | Requests that wait or were decided       |
| `get_receipt`      | Recorded result of an action             |

There is no tool to approve a request or change a rule. A person does that in the terminal or through the API with an owner token.

An agent that can run shell commands as you can also read the data folder and use the CLI. Run the server as another user, or on another machine, when you need that boundary.
