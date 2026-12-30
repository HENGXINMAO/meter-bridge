# Meter Bridge

A two-process lab for a tricky LLM gateway failure. A provider receives your request and stops answering. Is it safe to return the entire reservation to the caller?

Run on Node.js 24 with no npm dependencies. SQLite stores a single shared **output-token budget**. The gateway accepts a small non-streaming subset of Chat Completions. The demo provider echoes words and runs offline.

```sh
node --test
node provider.mjs
# In another terminal set GATEWAY_KEY to a local test value and run
node gateway.mjs
```

Use a unique key for each new call. Send the same key twice and only one request reaches the provider.

```sh
curl http://127.0.0.1:8080/v1/chat/completions -H "Authorization: Bearer $GATEWAY_KEY" -H "Idempotency-Key: chapter-1" -H "Content-Type: application/json" -d '{"model":"demo","max_tokens":8,"messages":[{"role":"user","content":"one two three"}]}'
curl http://127.0.0.1:8080/usage -H "Authorization: Bearer $GATEWAY_KEY"
```

| Outcome | Ledger state | Units held |
|---|---|---|
| In progress | active | requested maximum |
| Complete | settled | reported output tokens |
| Known rejection such as 429 | rejected | zero |
| Disconnect, ambiguous status or invalid usage | uncertain | requested maximum |

The local transaction reserves capacity before any network call. A duplicate ID returns 409, including after restart. No response body is cached.

## Reconcile an uncertain request

Use the local CLI only after matching a provider receipt to the exact request ID. The CLI trusts the operator's evidence and does not contact the provider. For example, suppose a different request named `draft-2` reserved 8 units, the connection dropped, and receipt `usage-73` confirms 3 output tokens.

```sh
node reconcile.mjs meter.sqlite draft-2 3 usage-73
# {"id":"draft-2","reserved":8,"charged":3,"released":5,"applied":true}
```

The command atomically settles the hold and stores the request ID, receipt reference, original reservation, actual usage and UTC time in `reconciliations`. Use a short nonsecret reference (letters, digits, dot, dash or underscore). An identical retry releases zero additional units. A conflicting receipt, excess charge or unknown ID fails without changing the balance. Use zero only when explicitly confirmed. The original request key still returns 409.

A process crash may leave active rows. The CLI refuses to modify those because an active provider call might still finish. There is no HTTP endpoint to release reservations.

Set BUDGET to change the total (default 10000). To opt into a real service, set MODEL_URL to a trusted HTTPS chat completions endpoint, MODEL_ID to an upstream model name and MODEL_TOKEN to a server-side credential. Then use model alias `remote`. Requests can incur provider charges. Only the demo is tested here. Keep credentials outside the repository.

This is a loopback development service with one account. Excludes prompt costs, billing in currency, streaming, automatic reconciliation and distributed replicas. The request digest covers the exact body bytes. SQLite retains IDs, digests, aliases and usage counts.

中文说明：用两个本地进程验证模型网关如何处理并发预扣、重复请求和上游状态不明。模拟服务按词计数，无需真实密钥或付费请求。
