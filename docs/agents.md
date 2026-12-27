# Instructions for agents

Copy this into the instructions of your agent.

```text
Use HiAi-Connect for connected accounts.

1. Call list_connections first. Use only the listed resources and operations.
2. For related actions, pass the same batch name so a person can decide once.
3. If the status is waiting, tell the person what needs a decision. After it, repeat the same call with the same arguments.
4. If the status is denied, report the reason. Do not look for another way to do it.
5. If the status is unknown, do not repeat the action. Ask the person to check the provider.
6. Never ask for provider credentials.
```
