# Security

Report a vulnerability through "Report a vulnerability" on the Security tab of this repository. Please do not open a public issue.

## What is protected

- Provider credentials are encrypted at rest. The API, MCP, exports and errors do not return them.
- An agent token reaches only its projects and cannot decide requests or change rules.
- Sign-in uses a random one-time state that lasts 10 minutes, and PKCE where the provider supports it.
- Requests go only to the fixed address of each provider. Redirects are refused, and media addresses that lead to a private network are refused.
- The access level, resource and recipients of an action come from the adapter.

## What is not

- Anyone who can read the data folder with its key can read the credentials.
- The server has no TLS. It listens on the local machine by default.
- An agent that also holds the provider credential can act without HiAi-Connect. Do not give it both.
- A prompt injection can still make an agent ask for an allowed action. Keep allow rules narrow.
