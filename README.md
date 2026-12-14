# locus-harness

```bash
npm install @guanhua097/locus-harness
# Optional browser execution substrate:
npm install locus-runtime
```

**Release status:** these are the approved npm names. Public-registry installation
has not yet been verified for this documentation revision; run these commands
after release or use the release owner's candidate tarballs. The repository name
remains `locus-harness`; use `@guanhua097/locus-harness` for npm and ESM imports.

```js
import { createModelClient, createAgentSession } from '@guanhua097/locus-harness';
```

Locus Harness is the headless orchestration core for model-driven agents in
web applications. This framework-free ES module provides agent sessions,
task lifecycle, provider adapters and SSE streaming, approvals, capability
composition, and tool budgets. Hosts provide model, tool, and storage ports.
Harness does not own the browser VFS, Pyodide runtime, or Product UI.

Embed Harness alone when your host already provides tools and storage, or
pair it with [locus-runtime](https://github.com/boccchi2993/locus-runtime)
for browser-local VFS, shell, and Python execution.

**Start here:** [Locus overview and headless embedding guide](https://github.com/boccchi2993/locus-product/blob/main/README.md) ·
[For AI agents: reading guide](https://github.com/boccchi2993/locus-product/blob/main/docs/AGENT-READING-GUIDE.md)

**Try it:** [Locus reference workbench](https://locus-browser-agent-runtime.pages.dev)

**Repository history:** [M4B mainline verification (archived)](https://github.com/boccchi2993/locus-product/blob/main/docs/archive/M4B-MAINLINE-VERIFICATION.md) · [Harness provenance](docs/PROVENANCE.md) · [Maintenance TODO](TODO.md)

Owns (independent of the Runtime and the Product):

- agent loop (`AgentSession`), task lifecycle (`createTaskRunner`), approval semantics
  (`createApprovalController`),
- model protocol and transport: provider adapters, `createModelClient` with captured
  configuration, provider identity, tools-downgrade and fallback policy,
- provider replay validation (the real `validateReplayPrefix` /
  `validateNormalizedPrefix` algorithms),
- image capability gate (registry, gate, probe, provider-rejection classification),
- capability composition core (descriptor validation, `CapabilityManager`,
  plugin runtime provider seam, `TaskEnvironment`).

Does not own and never imports: Runtime (VFS/shell/Python/network/workers), Vue,
Product store/persistence/tools routing, IDB/OPFS. Tools arrive through an injected
`ToolPort`, execution-environment descriptions through a description port, persistence
through injected storage ports, image bytes through an image-input port, telemetry
through an injected sink.

## Public surface (import from `'@guanhua097/locus-harness'`)

The package exposes exactly one entry (`.`). Grouped exports:

- Agent loop: `createAgentSession` / `AgentSession`, `buildSystemPrompt`,
  `historyBudgetBytes()`, `maxToolIterations()`, `HISTORY_BUDGET_BYTES`,
  `MAX_TOOL_ITERATIONS`.
- Task lifecycle: `createTaskRunner`, `isPersistenceFailure`, `TASK_OUTCOME_REASONS`.
- Provider sessions + replay validation: `createProviderSessions`,
  `replayValidationError`, `validateReplayPrefix`, `validateNormalizedPrefix`.
- Model layer: `createModelClient`, `MODEL_TIMEOUT_MS`, `MODEL_MAX_RESPONSE_BYTES`,
  `getProviderAdapter`, `OpenAIAdapter`, `AnthropicAdapter`,
  `createProviderIdentity`, `createCredentialIdentity`, `projectNormalizedHistory`,
  `rawReplayIdentityCompatible`.
- Approval semantics: `createApprovalController` / `ApprovalController`, `APPROVAL_KINDS`.
- Image capability gate: `createModelCapabilityRegistry` / `ModelCapabilityRegistry`,
  `createImageInputGate`, `runImageInputProbe`, `classifyImageProviderError`,
  `imageInputUnavailableNotice`.
- Capability composition core: `createCapabilityManager` / `CapabilityManager`,
  `SkillSourceStore`, `pythonExtensionKeyOf`, `validatePluginPayload`,
  `EXTENSION_ID_PATTERN`,
  `EXTENSION_PY_MODULE_PATTERN`, `CAPABILITY_CATALOG`, `PLUGIN_CATALOG`,
  `SKILL_CATALOG`, `MCP_CATALOG`.
- Descriptor + skill-instance contract (added by review round 1 — real Product
  consumers at the source baseline; the ORIGINAL definitions, no copies):
  `validateCapabilityDescriptor`, `validatePluginDescriptor`,
  `validateSkillDescriptor`, `validateMcpDescriptor`, `skillInstancePath`,
  `SKILL_INSTANCE_ROOT`, `SKILL_INSTANCE_MARKER`, `SKILL_INSTANCE_MAX_BYTES`,
  `sha256Hex`.
- Declaration + compat: `harnessCapabilities()`, `ensureHarnessCore()` (a
  no-assembly shim resolving to `undefined` — factories need no init call).

Deliberately NOT exported: `SKILL_DIFF_MAX_CHARS` — an approval-card display
bound with no Harness consumer; it belongs to the Product and was moved there during M3c. Package-internal module exports (test-only consumers) stay
off the entry; see `docs/EXTRACTION-PLAN.md` §3 for the full caller-audit
table and the ownership decisions.

License: Apache-2.0 (see [LICENSE](LICENSE)). Provenance: source commit, per-file blob
SHAs and extraction mapping are recorded in [docs/PROVENANCE.md](docs/PROVENANCE.md).

## Tool budgets and pauses

`createAgentSession({ ..., maxToolCalls, limitRenewals, maxRenewals })` starts
each run with 128 business tool calls by default. The existing `maxToolCalls`
setting controls the starting budget. `limitRenewals` defaults to `false` and
`maxRenewals` defaults to `2`. To update the renewal policy for subsequent runs,
call `session.setToolBudgetRenewals({ limitRenewals?, maxRenewals? })` with a
boolean and a positive integer, respectively.

Every session advertises the Harness-owned `renew_tool_budget` native tool,
including sessions with an empty ToolPort registry. Call it with `{}`. In
text fallback, use one JSON fence containing `{"tool":"renew_tool_budget","input":{}}`.
Hosts with `bash` also support the standalone `mcp call harness renew_tool_budget '{}'`
command. `mcp servers` uses the ToolPort and includes the `harness` entry on a
successful listing. A failed listing preserves the ToolPort result and counts
as a business failure. `mcp tools harness` and `mcp describe harness renew_tool_budget`
are handled entirely in the host, as is renewal.

Native batches admit their business calls together up to the next renewal
that could increase capacity. Each group must fit the available budget before
its first business call. The following group uses the actual renewal outcome.
Read-only host discovery, malformed renewal calls, and calls blocked by the
user-configured renewal cap leave the surrounding business calls in one group.

Approval adds 64 business calls. The last 10 business calls block renewal if
all failed. The user's renewal limit takes precedence when enabled.
Renewal attempts leave the business budget and error counters untouched except
for the 64 calls added by an approval. After three consecutive denials without
an intervening business call, the run ends with `error` and code
`tool_budget_renewal_repeated`.

| Event | Fields |
| --- | --- |
| `tool_budget_renewal` | `approved: boolean`, `reason: 'approved' \| 'renewal_limit_reached' \| 'consecutive_errors' \| 'invalid_arguments'`, `addedToolCalls: 64 \| 0`, `remaining: number`, `renewalsUsed: number`, `consecutiveErrors: number`. |
| `warning` | For a budget or consecutive-error pause, `code: 'budget_exhausted' \| 'consecutive_errors_paused'`, `message: string`, `remaining: number`, `consecutiveErrors: number`. |
| `task_end` | `reason: 'budget_exhausted' \| 'consecutive_errors_paused'` for these pauses. The same reason is returned by the TaskRunner handle's `ended` promise. |

TaskRunner adds the usual `taskId` to these events. A user can continue by
submitting a new run in the same conversation. Product can feature-detect the
interface via `harnessCapabilities().capabilities.toolBudgetRenewal`. The
`harnessCapabilities().ports.toolPort.hostTools` list names the tools reserved
by the Harness. `TASK_OUTCOME_REASONS` declares the terminal reason vocabulary.

When `ToolPort.execute()` returns an integer `exitCode`, the Harness includes
it as optional `exitCode: number` on the `tool_result` event and on the
`onNormalizedMessage` tool-result payload, including text fallback rows with
`role: 'user'`. Zero is preserved. A nonzero shell exit counts as a business
failure. Provider replay frames and wire messages retain their existing shape.

## Streaming model calls

`createModelClient(...).call(body, { onDelta, signal, timeoutMs, stream })`
returns the usual `Promise<ModelEnvelope>`. Pass `onDelta(event)` to request SSE.
The client uses the JSON request path when the callback is omitted or `stream`
is `false`. `callText` accepts the same options and returns the final text.
`timeoutMs` defaults to 180 seconds. SSE uses it for the connection and first
byte, then restarts the timer on each received chunk. JSON uses it for the
entire request. When `max_tokens` is omitted, OpenAI Chat and Responses leave
their output limits to the provider and Anthropic Messages sends 16384.
`createAgentSession({ ..., maxTokens? })` has no default output cap.
`session.setMaxTokens(number)` sets a positive integer limit for subsequent
runs. Pass `null`, `undefined`, or `''` to clear it. A known context window
reserves output tokens only when an explicit limit is set.

Chat SSE appends distinct ID and function-name fragments even when a new
fragment starts with the assembled value. Exact repeats of the assembled
value are ignored for gateways that resend full metadata. The wire format
does not distinguish an identical new fragment from such a repeat.

Chat Completions (including DeepSeek) and Anthropic Messages use the existing
dialect configuration. Set `config.dialect` to `'openai-responses'` for the
OpenAI Responses endpoint. Pass `body.reasoning` for Responses options such as
`{ summary: 'auto' }` when the model supports reasoning summaries.

| Event type | Fields |
| --- | --- |
| `text_delta`, `reasoning_delta` | `delta` is the new text, `index` identifies the provider block or item. |
| `tool_call_start` | `index`, `id`, `name` identify the call as information becomes available. |
| `tool_call_delta` | `index`, `id`, `name`, `delta` (the next argument string fragment). |
| `tool_call_done` | `index`, `id`, `name`, `toolCall` (`{ id, name, input, argumentsError }`). |
| `usage` | `usage` contains the final provider counters when supplied. |
| `finish` | `stopReason`, `truncated`. |
| `error`, `abort` | `error` is also the rejection reason of the returned promise. |

The client waits for asynchronous delta callbacks before reading further.
Use the final envelope for replay and tool execution. A gateway that returns
JSON can still supply a final envelope, with `usage` and `finish` events
where applicable. Terminal `error` and `abort` notifications leave the request
rejection intact if the callback fails. A callback exception during streaming
rejects the request as `StreamCallbackError` with the original `cause`.

## Development and consumption

```bash
npm ci
npm run build
npm test
npm run test:e2e
npm pack
```

The split-closeout baseline has 18 unit suites and a built standalone Harness
browser host. Browser tests require Chrome. The independent tarball consumer uses
its own installation and build; see [coverage](docs/TEST-COVERAGE-MAP.md) and
[verification](docs/M3B-VERIFICATION.md). Model traffic in these gates uses fakes.
For a complete runnable OPFS + host `/api/chat` integration with model SSE and
agent events, see the [headless embedding example](https://github.com/boccchi2993/locus-product#embed-headlessly-in-your-own-web-app).
Import only from `@guanhua097/locus-harness`; use candidate tarballs before the
public release. The custom model transport returns a Fetch `Response`, while
`createAgentSession` receives `modelClient: (body, opts) => client.call(body, opts)`
and an explicit `toolPort` with `definitions()` and `execute()`.
