# Policies

A policy is a list of rules for one project, or for all projects with `*`. Both lists apply.

```json
[
  { "id": "allow-reading", "effect": "allow", "actions": ["*"], "access": ["read", "draft"] },
  {
    "id": "review-posts",
    "effect": "review",
    "actions": ["publish.*"],
    "batch": { "maxItems": 5 },
    "limits": [{ "unit": "actions", "max": 10, "per": "day" }]
  },
  { "id": "no-budgets", "effect": "deny", "actions": ["ads.budget.*"] }
]
```

A rule can also name `environments`, `actors`, `connections`, `accounts`, `resources` and `destinations`. `when` adds conditions such as `maxRecipients`, `maxCost`, `maxAttachments` and a time `window`. `startsAt` and `expiresAt` bound a rule in time. An `allow` rule with `temporary: true` lifts a review until it expires. It never lifts a deny.

## Order

1. The agent's project, connection, resource and operation are checked first. No rule can extend them.
2. A pause stops matching actions, including approved ones.
3. Deny, then review, then allow. An action without a rule goes to review.

## Approvals

An approval belongs to the exact action: content, files, destination, time and recipients. A removed recipient keeps it valid. An added recipient, a changed file or a changed rule needs a new decision. Give related actions the same `batch` name to decide them together.

## Before you save

```bash
hiai-connect policy draft "Allow analytics, review publications as a series, block ad budgets"
hiai-connect policy simulate rules.json history.json
```

`draft` prints exact rules. If one word in a part of the sentence is unknown, that part is listed under `unclear` and makes no rule. `simulate` replays past actions and shows what would change. Neither saves anything. See [`examples`](../examples) for complete files.
