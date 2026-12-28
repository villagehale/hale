# Model router

`src/model-router.mjs` chooses the provider for a task class. With no
`MODEL_ROUTE_*`, `MODEL_FALLBACK_*`, `MODEL_ROUTES`, or `LLM_PROVIDER`, every
class goes to Gemini. A Gemini failure fails over to Bedrock Haiku 4.5.
Direct Anthropic and a Claude model on the AI Gateway are rejected.
`messages.stream` returns its stream object on the same turn.

## Cached client

`anthropicClient` (`apps/worker/src/anthropic/client.ts`) and `pipelineClient`
/ `activityClient` (`apps/web/lib/pipeline/client.ts`) keep one routed client
for the life of the process.

Each `messages.create` and `messages.stream` reads the route, the fallback, and
the circuit settings again. A `process.env` edit in that process applies on
the next call. The API key, timeout, and retry count are the ones from
construction.

Preview and Prod inject env when the process starts. They do not edit
`process.env` in a running process, so an env change there needs a new
process.

## Stream failover

`messages.stream()` returns a stream object on the same turn. `.finalMessage()`
is a method on that object.

A primary error before the first event (billing, 403, 429, 5xx, timeout) sends
that same turn to the fallback. An error after the first event is that turn's
result. The fallback is not called, so the parent is not sent two replies.

## Circuit breaker

The breaker is per provider and task class. After `MODEL_CIRCUIT_FAILURES`
consecutive primary failures or timeouts (default 3), background calls go
straight to the fallback for `MODEL_CIRCUIT_COOLDOWN_MS` (default 30000). The
next call probes the primary. A success closes the breaker. A probe failure
opens it again. A `parent_reply` Gemini call still asks Gemini while the
circuit is open. Bedrock stays last resort, after Gemini has been tried.

Each transition logs one JSON line: `event` is `model_route_circuit`, with
`class`, `provider`, `from`, `to`, `failures`, and `cooldown_ms`.
