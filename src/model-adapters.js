// ============================================================
//  PROVIDER ADAPTERS
//
//  Provenance: extracted from boccchi2993/Locus-browser-agent-runtime
//  (branch refactor/repository-split-m2c) at commit
//  2aec76e78431382873be1db8a6db6310cc89c782, src/model-adapters.js
//  (blob 0a616a5573f7d6767ac2aff61848453523937e76). Apache-2.0, see
//  LICENSE. M3b conversion: the classic globalThis publishes and the
//  classic cross-file references became real ESM imports/exports;
//  the algorithmic content is unchanged.
//  Provider-specific request/response/replay semantics, isolated
//  from the generic model transport in src/model.js:
//
//    AgentSession → ModelClient (model.js) → ProviderAdapter (here)
//
//  Core distinction: provider identity ≠ API dialect. Any HTTPS
//  endpoint may speak either dialect (official APIs, third-party
//  compatible gateways, enterprise proxies, self-hosted relays).
//  There is intentionally NO provider hostname allowlist.
//
//  A ProviderAdapter is pure logic — no DOM, no fetch, no UI
//  globals — so it can be tested directly in Node:
//
//    adapter.buildEndpoints(apiBase)   → ordered endpoint URLs to try
//    adapter.buildHeaders({ apiKey, apiBase }) → auth/protocol headers
//    adapter.serializeRequest(input)   → provider request JSON
//    adapter.prepareHistory(messages)  → replay policy for stored history
//    adapter.createStream()            -> incremental protocol state
//    adapter.parseResponse(data)       → normalized response envelope
//    adapter.isToolingUnsupportedError(err) → explicit request-validation
//                                       rejection of the tools payload only
//
//  Envelope (docs/MODEL-PROTOCOL.md):
//    { content, reasoning, reasoningType, toolCalls, rawMessage,
//      stopReason, usage, providerMetadata, truncated }
//
//  toolCalls is the normalized provider-native tool request list:
//    [{ id, name, input, argumentsError? }]
//  input is the parsed arguments OBJECT (never a raw string, never
//  eval'd); argumentsError marks an unparseable/invalid arguments
//  payload — the harness turns it into a failed tool result, it is
//  NEVER executed.
//
//  History may contain provider-neutral tool results produced by
//  AgentSession:
//    { role: 'tool_result', toolCallId, toolName, content, success }
//  prepareHistory maps them onto the provider wire shape (OpenAI
//  role:'tool' / Anthropic user tool_result blocks). AgentSession never
//  sees those wire shapes.
//
//  Replay policy lives HERE, not in AgentSession: rawMessage is the
//  provider-native assistant state, and prepareHistory/serializeRequest
//  decide how it re-enters the next request. Unknown provider-native
//  fields/blocks are preserved, never destructively normalized.
//
//  Error constructors live in model.js; adapters reference them at
//  call time only (a real ESM import here — the edge is circular with
//  model.js but both sides are hoisted function declarations used at
//  call time, so the live binding always resolves).
// ============================================================
import { makeParseError } from './model.js';
import { nativeResultContent, toolOutputNote, TOOL_RESULT_MAX_CHARS } from './agent.js';

// Auto dialect detection from the endpoint form (only used when the
// configured dialect is 'auto'; an explicit dialect always wins):
// - api.anthropic.com            → anthropic
// - any base ending in /anthropic → anthropic (e.g. api.deepseek.com/anthropic)
// - everything else               → openai
function detectDialect(apiBase) {
  const base = String(apiBase || '').replace(/\/+$/, '');
  if (/api\.anthropic\.com/i.test(base) || /\/anthropic$/i.test(base)) {
    return 'anthropic';
  }
  return 'openai';
}

// Endpoint identity is deliberately narrower than an origin and deliberately
// wider than a hostname: gateway paths often select a different tenant or
// protocol. The relay/proxy is transport only and is not part of this
// identity.
function normalizeCredentialEndpoint(apiBase) {
  const raw = String(apiBase || '').trim();
  let url;
  try { url = new URL(raw); } catch (e) { throw new Error('invalid custom endpoint: ' + raw); }
  const scheme = String(url.protocol || '').toLowerCase();
  if (scheme !== 'http:' && scheme !== 'https:') throw new Error('invalid custom endpoint scheme: ' + raw);
  if (url.username || url.password) throw new Error('custom endpoint must not contain URL credentials');
  const path = (url.pathname || '').replace(/\/+$/, '');
  const port = url.port ? ':' + url.port : '';
  const query = url.search ? '?' + Array.from(url.searchParams.entries()).sort(function (a, b) {
    return a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]);
  }).map(function (pair) { return encodeURIComponent(pair[0]) + '=' + encodeURIComponent(pair[1]); }).join('&') : '';
  return scheme + '//' + String(url.hostname || '').toLowerCase() + port + path + query;
}

function adapterForIdentity(config) {
  const c = config || {};
  const name = c.adapterId || c.dialect;
  if (name === 'openai-responses') return ResponsesAdapter;
  if (name === 'anthropic-compatible' || c.provider === 'anthropic' || c.dialect === 'anthropic') return AnthropicAdapter;
  if (name === 'openai-compatible' || c.provider === 'openai' || c.dialect === 'openai') return OpenAIAdapter;
  return null;
}

function createCredentialIdentity(config) {
  const c = config || {};
  const adapter = adapterForIdentity(c) || (typeof getProviderAdapter === 'function' ? getProviderAdapter(c) : null);
  const requestedDialect = String(c.dialect || '');
  const dialect = requestedDialect && requestedDialect !== 'auto'
    ? requestedDialect : String(adapter && adapter.dialect || requestedDialect);
  const provider = String(c.provider || adapter && adapter.providerFamily || dialect);
  const adapterId = String(c.adapterId || adapter && adapter.adapterId || dialect);
  const endpointIdentity = normalizeCredentialEndpoint(String(c.endpointIdentity || c.apiBase || ''));
  if (!endpointIdentity) throw new Error('credential endpoint identity is required');
  return { provider: provider, adapterId: adapterId, dialect: dialect, endpointIdentity: endpointIdentity };
}

function createProviderIdentity(config) {
  const c = config || {};
  const credential = createCredentialIdentity(c);
  const adapter = adapterForIdentity(c) || (typeof getProviderAdapter === 'function' ? getProviderAdapter(c) : null);
  return {
    provider: credential.provider,
    adapterId: credential.adapterId,
    dialect: credential.dialect,
    endpointIdentity: credential.endpointIdentity,
    model: String(c.model || ''),
    protocolVersion: String(c.protocolVersion || adapter && adapter.protocolVersion || ''),
  };
}

function rawReplayIdentityCompatible(adapter, sessionMeta, currentConfig) {
  if (!sessionMeta || sessionMeta.rawReplayInvalid || sessionMeta.persistenceState && sessionMeta.persistenceState !== 'healthy') return false;
  const c = currentConfig || {};
  let current;
  try {
    current = createProviderIdentity(Object.assign({}, c, {
      adapterId: adapter.adapterId, provider: adapter.providerFamily, dialect: adapter.dialect,
    }));
  } catch (e) { return false; }
  if (sessionMeta.provider !== current.provider
      || sessionMeta.adapterId !== current.adapterId
      || sessionMeta.dialect !== current.dialect
      || sessionMeta.endpointIdentity !== current.endpointIdentity) return false;
  if (sessionMeta.protocolVersion !== current.protocolVersion) return false;
  // Raw protocol state is model-specific by default. Adapters must opt in
  // explicitly before a model switch may reuse opaque reasoning/signatures.
  return sessionMeta.model === current.model || adapter.rawHistoryModelPortable === true;
}

// Light response metadata worth keeping for debugging/future adapters —
// never a second copy of the full response body (rawMessage already holds
// the replay-relevant assistant state).
function pickMetadata(fields) {
  let out = null;
  for (const k in fields) {
    if (fields[k] !== undefined && fields[k] !== null) {
      if (!out) out = {};
      out[k] = fields[k];
    }
  }
  return out;
}

// A provider-neutral tool result from AgentSession history.
function isNeutralToolResult(m) {
  return !!m && m.role === 'tool_result' && typeof m.toolCallId === 'string';
}

// ---------- rich user content (Image Feedback v1) ----------
// User messages may carry provider-neutral rich content parts:
//   { type: 'text', text }                                  — semantic
//   { type: 'image', mimeType, dataBase64 }                 — resolved
// Unresolved semantic refs ({ type:'image', attachmentId }) must NEVER
// reach serialization: the harness resolver materializes them first, so
// their presence here is an internal wiring bug and fails loudly
// instead of silently sending an image-less request.
function assertResolvedImagePart(part) {
  if (typeof part.dataBase64 !== 'string' || !part.dataBase64) {
    throw new Error('internal: an unresolved image attachment reached request serialization (missing dataBase64)');
  }
  if (typeof part.mimeType !== 'string' || !part.mimeType) {
    throw new Error('internal: resolved image part is missing mimeType');
  }
}

function isSemanticRichContent(m) {
  return !!m && m.role === 'user' && Array.isArray(m.content);
}

function openaiRichContentParts(parts) {
  return parts.map(function (part) {
    if (part && part.type === 'text' && typeof part.text === 'string') {
      return { type: 'text', text: part.text };
    }
    if (part && part.type === 'image') {
      assertResolvedImagePart(part);
      return {
        type: 'image_url',
        image_url: { url: 'data:' + part.mimeType + ';base64,' + part.dataBase64 },
      };
    }
    throw new Error('internal: unsupported rich content part "' + String(part && part.type) + '"');
  });
}

function anthropicRichContentParts(parts) {
  return parts.map(function (part) {
    if (part && part.type === 'text' && typeof part.text === 'string') {
      return { type: 'text', text: part.text };
    }
    if (part && part.type === 'image') {
      assertResolvedImagePart(part);
      return {
        type: 'image',
        source: { type: 'base64', media_type: part.mimeType, data: part.dataBase64 },
      };
    }
    throw new Error('internal: unsupported rich content part "' + String(part && part.type) + '"');
  });
}

function neutralResultText(m) {
  return typeof m.content === 'string' ? m.content : String(m.content == null ? '' : m.content);
}

// Conservative shared test: the provider EXPLICITLY rejected the request
// at validation time (400/422) because of the tools payload. Anything
// ambiguous (auth, quota, 5xx, timeouts, parse failures) is NOT a tooling
// rejection — see the double-billing rules in model.js.
function errorMentionsTooling(msg) {
  const s = String(msg || '').toLowerCase();
  return /\b(tools|tool_choice|functions?|function_call)\b/.test(s) &&
    /(unknown|unrecognized|unexpect|unsupported|not supported|not allowed|invalid|extra)/.test(s);
}

// SSE frames are delimited by blank lines. Keep partial lines and CRLF
// boundaries across transport chunks, and join repeated data fields.
function createSseDecoder() {
  let line = '';
  let event = '';
  let data = [];
  let skipLF = false;
  function takeFrame() {
    const frame = data.length ? { event, data: data.join('\n') } : null;
    event = '';
    data = [];
    return frame;
  }

  function readField() {
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') event = value;
    if (field === 'data') data.push(value);
    line = '';
  }

  function* push(chunk) {
    let offset = skipLF && chunk.startsWith('\n') ? 1 : 0;
    if (!chunk) return;
    skipLF = chunk.endsWith('\r');
    for (const delimiter of chunk.matchAll(/\r\n?|\n/g)) {
      if (delimiter.index < offset) continue;
      line += chunk.slice(offset, delimiter.index);
      offset = delimiter.index + delimiter[0].length;
      if (!line) {
        const frame = takeFrame();
        if (frame) yield frame;
      } else {
        readField();
      }
    }
    line += chunk.slice(offset);
  }

  function* flush() {
    if (line) readField();
    const frame = takeFrame();
    if (frame) yield frame;
  }

  return { push, flush };
}

function streamError(error) {
  return makeParseError(error?.message || error?.type || 'provider reported an SSE error');
}

function createModelStream(adapter) {
  const decoder = createSseDecoder();
  const protocol = adapter.createStream();
  function* frames(chunk, done) {
    yield* decoder.push(chunk);
    if (done) yield* decoder.flush();
  }
  return {
    *push(chunk, done = false) {
      for (const frame of frames(chunk, done)) {
        if (frame.data.trim() === '[DONE]' && frame.event !== 'error') {
          if (adapter === OpenAIAdapter) return true;
          throw makeParseError('unexpected [DONE] before the provider completion event');
        }
        let payload;
        try { payload = JSON.parse(frame.data); } catch (error) {
          // Some gateways use a plain-text error event.
          if (frame.event === 'error') throw streamError({ message: frame.data });
          throw makeParseError('invalid JSON in model SSE frame');
        }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          throw makeParseError('invalid payload in model SSE frame');
        }
        const type = payload.type || frame.event;
        if (type === 'error' || frame.event === 'error' || payload.error) {
          throw streamError(payload.error || payload);
        }
        const events = [];
        const done = protocol.consume(type, payload, (event) => events.push(event));
        yield* events;
        if (done) return true;
      }
      return false;
    },
    result: protocol.result,
  };
}

function emitText(emit, type, delta, index) {
  if (typeof delta === 'string' && delta) emit({ type, delta, index });
}

function toolEvent(type, index, call, details) {
  return { type, index, id: call.id || '', name: call.name || '', ...details };
}

function parseFunctionCall(id, name, rawArgs) {
  let input = null;
  let argumentsError = null;
  if (typeof rawArgs === 'string') {
    try { input = JSON.parse(rawArgs); } catch (e) { argumentsError = 'tool arguments are not valid JSON'; }
  } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    input = rawArgs;
  } else {
    argumentsError = 'tool arguments missing or not a JSON string';
  }
  return {
    id: typeof id === 'string' ? id : '',
    name: typeof name === 'string' ? name : '',
    input,
    argumentsError,
  };
}

function orderedEntries(items) {
  return [...items.entries()].sort(([a], [b]) => a - b);
}

// Preserve the protocol's delta semantics for differing fragments. Some
// gateways repeat the full metadata, so an exact repeat of the assembled
// value is a no-op. Prefix overlap alone cannot distinguish a cumulative
// update from a legitimate fragment.
function mergeToolMetadata(current, part) {
  if (typeof part !== 'string' || !part || part === current) return current;
  return current + part;
}

function createChatStream() {
  let message = { role: 'assistant', content: null };
  const data = { choices: [{}] };
  const tools = new Map();
  return {
    consume(type, chunk, emit) {
      for (const field of ['id', 'model', 'system_fingerprint', 'service_tier']) {
        if (chunk[field] != null) data[field] = chunk[field];
      }
      if (chunk.usage) data.usage = { ...data.usage, ...chunk.usage };
      const choice = chunk.choices?.find((item, index) => (item.index ?? index) === 0);
      if (!choice) return false;

      const { content, reasoning_content, reasoning, tool_calls, ...fields } = choice.delta || {};
      message = { ...message, ...fields };
      if (typeof content === 'string') {
        message.content = (message.content || '') + content;
        emitText(emit, 'text_delta', content, 0);
      }
      for (const [field, delta] of [['reasoning_content', reasoning_content], ['reasoning', reasoning]]) {
        if (typeof delta === 'string') message[field] = (message[field] || '') + delta;
      }
      emitText(emit, 'reasoning_delta', reasoning_content ?? reasoning, 0);

      for (const [position, part] of (tool_calls || []).entries()) {
        const index = part.index ?? position;
        const previous = tools.get(index);
        const call = previous || { id: '', type: 'function', function: { name: '' } };
        const fn = part.function || {};
        const id = mergeToolMetadata(call.id, part.id);
        const name = mergeToolMetadata(call.function.name, fn.name);
        const metadataChanged = id !== call.id || name !== call.function.name;
        call.id = id;
        if (part.type) call.type = part.type;
        call.function.name = name;
        if (!previous) {
          tools.set(index, call);
          emit(toolEvent('tool_call_start', index, { id: call.id, name: call.function.name }));
        }
        if (typeof fn.arguments === 'string') {
          call.function.arguments = (call.function.arguments || '') + fn.arguments;
        } else if (fn.arguments && typeof fn.arguments === 'object') {
          call.function.arguments = fn.arguments;
        }
        if (fn.arguments || (previous && metadataChanged)) {
          emit(toolEvent('tool_call_delta', index, { id: call.id, name: call.function.name }, {
            delta: typeof fn.arguments === 'string' ? fn.arguments : '',
          }));
        }
      }
      if (choice.finish_reason) data.choices[0].finish_reason = choice.finish_reason;
      return false;
    },
    result(emit) {
      if (tools.size) {
        message.tool_calls = orderedEntries(tools).map(([index, call]) => {
          const normalized = parseFunctionCall(call.id, call.function.name, call.function.arguments);
          emit(toolEvent('tool_call_done', index, normalized, { toolCall: normalized }));
          return call;
        });
      }
      data.choices[0].message = message;
      const result = OpenAIAdapter.parseResponse(data);
      if (!result.reasoning && message.reasoning) {
        result.reasoning = message.reasoning;
        result.reasoningType = 'raw';
      }
      return result;
    },
  };
}

function createAnthropicStream() {
  const blocks = new Map();
  let message;
  let thinkingBlocks = 0;
  return {
    consume(type, payload, emit) {
      if (type === 'message_start') {
        message = { ...payload.message, content: [] };
        return false;
      }
      if (type === 'ping') return false;
      if (!message) throw makeParseError('Anthropic SSE event before message_start');
      const { index, delta = {} } = payload;
      if (type === 'content_block_start') {
        const block = { ...payload.content_block };
        blocks.set(index, { block, args: '', stopped: false });
        if (block.type === 'tool_use') {
          emit(toolEvent('tool_call_start', index, block));
        } else if (block.type === 'thinking') {
          if (thinkingBlocks++) emitText(emit, 'reasoning_delta', '\n', index);
          emitText(emit, 'reasoning_delta', block.thinking, index);
        } else if (block.type === 'text') {
          emitText(emit, 'text_delta', block.text, index);
        }
      } else if (type === 'content_block_delta' || type === 'content_block_stop') {
        const entry = blocks.get(index);
        if (!entry || entry.stopped) throw makeParseError('Anthropic SSE event for an inactive content block');
        const { block } = entry;
        if (type === 'content_block_stop') {
          entry.stopped = true;
          if (block.type === 'tool_use') {
            if (entry.args) {
              try { block.input = JSON.parse(entry.args); } catch (e) { block.input = null; }
            }
            const toolCall = anthropicToolCall(block);
            emit(toolEvent('tool_call_done', index, toolCall, { toolCall }));
          }
        } else if (delta.type === 'text_delta' || delta.type === 'thinking_delta') {
          const field = delta.type === 'text_delta' ? 'text' : 'thinking';
          block[field] = (block[field] || '') + delta[field];
          emitText(emit, field === 'text' ? 'text_delta' : 'reasoning_delta', delta[field], index);
        } else if (delta.type === 'signature_delta') {
          block.signature = (block.signature || '') + delta.signature;
        } else if (delta.type === 'input_json_delta') {
          entry.args += delta.partial_json;
          emit(toolEvent('tool_call_delta', index, block, { delta: delta.partial_json }));
        } else if (delta.type === 'citations_delta') {
          (block.citations ||= []).push(delta.citation);
        }
      } else if (type === 'message_delta') {
        message = { ...message, ...delta };
        if (payload.usage) message.usage = { ...message.usage, ...payload.usage };
      }
      return type === 'message_stop';
    },
    result() {
      if ([...blocks.values()].some(({ stopped }) => !stopped)) {
        throw makeParseError('Anthropic SSE message stopped before all content blocks finished');
      }
      message.content = orderedEntries(blocks).map(([, entry]) => entry.block);
      return AnthropicAdapter.parseResponse(message);
    },
  };
}

function anthropicToolCall(part) {
  const validInput = part.input && typeof part.input === 'object' && !Array.isArray(part.input);
  return {
    id: typeof part.id === 'string' ? part.id : '',
    name: typeof part.name === 'string' ? part.name : '',
    input: validInput ? part.input : null,
    argumentsError: validInput ? null : 'tool_use input is not an object',
  };
}

// ---------- OpenAI-compatible adapter ----------
const OpenAIAdapter = {
  dialect: 'openai',
  adapterId: 'openai-compatible',
  providerFamily: 'openai',
  rawHistoryModelPortable: false,
  protocolVersion: 'chat-completions-v1',
  streamRequest: { stream: true, stream_options: { include_usage: true } },
  createStream: createChatStream,

  isRawReplayCompatible(sessionMeta, currentConfig) {
    return rawReplayIdentityCompatible(this, sessionMeta, currentConfig);
  },

  // Raw provider state is the protocol source of truth. Persisted frame
  // metadata is checked by validateReplayPrefix after this classification;
  // it must never decide whether an assistant tool call is inspected.
  inspectRawReplayFrame(frame) {
    const raw = frame && frame.raw;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('OpenAI raw replay frame is malformed');
    if (raw.role === 'assistant') {
      if (raw.tool_calls !== undefined && !Array.isArray(raw.tool_calls)) throw new Error('OpenAI raw replay tool_calls is malformed');
      const toolCallIds = [];
      for (const call of raw.tool_calls || []) {
        if (!call || typeof call !== 'object' || Array.isArray(call)
          || typeof call.id !== 'string' || !call.id
          || !call.function || typeof call.function !== 'object'
          || Array.isArray(call.function) || typeof call.function.name !== 'string'
          || !call.function.name) {
          throw new Error('OpenAI raw replay tool call is malformed');
        }
        toolCallIds.push(call.id);
      }
      if (new Set(toolCallIds).size !== toolCallIds.length) throw new Error('OpenAI raw replay tool-call ids are duplicated');
      return { semanticKind: 'assistant', role: 'assistant', toolCallIds: toolCallIds, toolResultId: null };
    }
    if (raw.role === 'tool_result') {
      if (typeof raw.toolCallId !== 'string' || !raw.toolCallId) throw new Error('OpenAI raw replay tool result id is malformed');
      return { semanticKind: 'tool_result', role: 'tool_result', toolCallIds: [], toolResultId: raw.toolCallId };
    }
    if (raw.role === 'user') return { semanticKind: 'user', role: 'user', toolCallIds: [], toolResultId: null };
    throw new Error('OpenAI raw replay role is unknown');
  },

  validateRawReplay(frames) {
    for (const frame of frames || []) this.inspectRawReplayFrame(frame);
    return true;
  },

  // Tolerate both endpoint layouts: bare base + /chat/completions first,
  // then the /v1 variant (fallback policy in model.js decides when the
  // second attempt is allowed — never on authoritative/parse/timeout errors).
  // The user's base path is appended verbatim: with an explicit dialect
  // selected, a path segment like /anthropic is just part of the endpoint
  // identity (e.g. an enterprise gateway route), never a protocol hint
  // to strip. Only redundant trailing slashes are removed.
  buildEndpoints(apiBase) {
    const root = String(apiBase || '').replace(/\/+$/, '');
    return [root + '/chat/completions', root + '/v1/chat/completions'];
  },

  buildHeaders(config) {
    return {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + config.apiKey,
    };
  },

  // History entries are provider-native (rawMessage objects produced by
  // parseResponse, user/tool-feedback strings) EXCEPT neutral tool
  // results, which map onto role:'tool' messages with the exact matching
  // tool_call_id. Reasoning_content and any provider-specific
  // continuation fields ride along unchanged.
  prepareHistory(messages) {
    return (messages || []).map((m) => {
      if (isNeutralToolResult(m)) {
        return { role: 'tool', tool_call_id: m.toolCallId, content: neutralResultText(m) };
      }
      // Rich user content → Chat Completions content parts. Assistant
      // rawMessages (including array payloads from some providers) pass
      // through verbatim.
      if (isSemanticRichContent(m)) {
        return Object.assign({}, m, { content: openaiRichContentParts(m.content) });
      }
      return m;
    });
  },

  serializeRequest(input) {
    const messages = this.prepareHistory(input.messages || []).slice();
    if (input.system) messages.unshift({ role: 'system', content: input.system });
    const body = { model: input.model, messages: messages };
    if (input.max_tokens) body.max_tokens = input.max_tokens;
    // Provider-neutral tool definitions → OpenAI function tools. The
    // model decides whether a tool is needed (no forced tool_choice).
    if (Array.isArray(input.tools) && input.tools.length) {
      body.tools = input.tools.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.inputSchema },
      }));
    }
    return body;
  },

  parseResponse(data) {
    if (data.choices && data.choices[0]) {
      const choice = data.choices[0];
      const msg = choice.message || choice.delta || {};
      const content = typeof msg.content === 'string' ? msg.content : '';
      const reasoning = typeof msg.reasoning_content === 'string' && msg.reasoning_content
        ? msg.reasoning_content : null;
      // Native tool calls → normalized { id, name, input }. arguments is
      // a JSON STRING on the wire; parse it safely (never eval). An
      // unparseable payload is preserved as argumentsError so the harness
      // can fail the call honestly instead of executing garbage.
      const toolCalls = [];
      if (Array.isArray(msg.tool_calls)) {
        for (const c of msg.tool_calls) {
          if (!c || typeof c !== 'object') continue;
          const fn = c.function || {};
          toolCalls.push(parseFunctionCall(c.id, fn.name, fn.arguments));
        }
      }
      const envelope = {
        content: content,
        reasoning: reasoning,
        reasoningType: reasoning ? 'raw' : null,
        toolCalls: toolCalls.length ? toolCalls : null,
        stopReason: choice.finish_reason || null,
        usage: data.usage || null,
        providerMetadata: pickMetadata({
          id: data.id,
          model: data.model,
          system_fingerprint: data.system_fingerprint,
          service_tier: data.service_tier,
        }),
        // Replay the provider-native message object unchanged (keeps
        // reasoning_content, tool_calls and any unknown provider fields).
        rawMessage: msg,
        truncated: choice.finish_reason === 'length',
      };
      // A tool-only response (zero visible text) is a VALID response.
      if (content || toolCalls.length) return envelope;
      if (choice.finish_reason === 'length') {
        throw makeParseError('The model reached the token limit before producing visible text (finish_reason: length).');
      }
      throw makeParseError('The response contains no visible text (finish_reason: ' + (choice.finish_reason || 'unknown') + ').');
    }
    if (data.error) throw makeParseError(data.error.message || JSON.stringify(data.error));
    throw makeParseError('The response format is invalid.');
  },

  // Only an explicit request-validation rejection of the tools payload
  // justifies the one-time downgrade to a tool-less request (model.js).
  isToolingUnsupportedError(e) {
    if (!e || (e.status !== 400 && e.status !== 422)) return false;
    const pe = e.providerError || {};
    const param = String(pe.param || '').toLowerCase();
    if (param === 'tools' || param === 'tool_choice' || param === 'functions' || param === 'function_call') return true;
    return errorMentionsTooling(e.message);
  },
};

// ---------- Anthropic-compatible adapter ----------
const AnthropicAdapter = {
  dialect: 'anthropic',
  adapterId: 'anthropic-compatible',
  providerFamily: 'anthropic',
  rawHistoryModelPortable: false,
  protocolVersion: 'messages-v1',
  streamRequest: { stream: true },
  createStream: createAnthropicStream,

  isRawReplayCompatible(sessionMeta, currentConfig) {
    return rawReplayIdentityCompatible(this, sessionMeta, currentConfig);
  },

  inspectRawReplayFrame(frame) {
    const raw = frame && frame.raw;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Anthropic raw replay frame is malformed');
    if (raw.role === 'assistant') {
      if (!Array.isArray(raw.content)) throw new Error('Anthropic raw replay assistant content is malformed');
      const toolCallIds = [];
      for (const block of raw.content) {
        if (block && block.type === 'tool_use') {
          if (typeof block.id !== 'string' || !block.id) throw new Error('Anthropic raw replay tool-use id is malformed');
          toolCallIds.push(block.id);
        }
      }
      if (new Set(toolCallIds).size !== toolCallIds.length) throw new Error('Anthropic raw replay tool-use ids are duplicated');
      return { semanticKind: 'assistant', role: 'assistant', toolCallIds: toolCallIds, toolResultId: null };
    }
    if (raw.role === 'tool_result') {
      if (typeof raw.toolCallId !== 'string' || !raw.toolCallId) throw new Error('Anthropic raw replay tool result id is malformed');
      return { semanticKind: 'tool_result', role: 'tool_result', toolCallIds: [], toolResultId: raw.toolCallId };
    }
    if (raw.role === 'user') return { semanticKind: 'user', role: 'user', toolCallIds: [], toolResultId: null };
    throw new Error('Anthropic raw replay role is unknown');
  },

  validateRawReplay(frames) {
    for (const frame of frames || []) this.inspectRawReplayFrame(frame);
    return true;
  },

  buildEndpoints(apiBase) {
    return [String(apiBase || '').replace(/\/+$/, '') + '/v1/messages'];
  },

  buildHeaders(config) {
    // x-api-key + anthropic-version.
    // anthropic-dangerous-direct-browser-access is only for the official
    // API's direct browser access; third-party compatible endpoints are
    // not required to recognize it.
    const headers = {
      'Content-Type': 'application/json',
      'x-api-key': config.apiKey,
      'anthropic-version': '2023-06-01',
    };
    if (/api\.anthropic\.com/i.test(String(config.apiBase || ''))) {
      headers['anthropic-dangerous-direct-browser-access'] = 'true';
    }
    return headers;
  },

  // rawMessage.content is the EXACT provider block array (text, thinking,
  // redacted_thinking, tool_use, opaque/unknown blocks) — replayed
  // verbatim, in order. Unknown does not mean irrelevant. Neutral tool
  // results become ONE user message per consecutive run, holding
  // tool_result blocks with the exact matching tool_use_id.
  prepareHistory(messages) {
    const out = [];
    let pendingResults = null;
    for (const m of messages || []) {
      if (isNeutralToolResult(m)) {
        if (!pendingResults) {
          pendingResults = { role: 'user', content: [] };
          out.push(pendingResults);
        }
        pendingResults.content.push({
          type: 'tool_result',
          tool_use_id: m.toolCallId,
          content: neutralResultText(m),
          is_error: m.success === false,
        });
      } else {
        pendingResults = null;
        // Rich user content → Messages API content blocks. Assistant
        // rawMessages keep their EXACT provider block arrays (thinking,
        // tool_use, opaque state) — replay fidelity is untouched.
        if (isSemanticRichContent(m)) {
          out.push(Object.assign({}, m, { content: anthropicRichContentParts(m.content) }));
        } else {
          out.push(m);
        }
      }
    }
    return out;
  },

  serializeRequest(input) {
    const body = {
      model: input.model,
      system: input.system,
      messages: this.prepareHistory(input.messages || []),
      max_tokens: input.max_tokens ?? 16384,
    };
    // Provider-neutral tool definitions → Anthropic tools. No forced
    // tool_choice: the model decides whether a tool is needed.
    if (Array.isArray(input.tools) && input.tools.length) {
      body.tools = input.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
      }));
    }
    return body;
  },

  parseResponse(data) {
    if (!Array.isArray(data.content)) {
      if (typeof data.content === 'string' && data.content) {
        return {
          content: data.content,
          reasoning: null,
          reasoningType: null,
          toolCalls: null,
          stopReason: data.stop_reason || null,
          usage: data.usage || null,
          providerMetadata: pickMetadata({
            id: data.id, model: data.model, stop_sequence: data.stop_sequence,
          }),
          rawMessage: { role: 'assistant', content: data.content },
          truncated: data.stop_reason === 'max_tokens',
        };
      }
      if (data.error) {
        throw makeParseError(data.error.message || data.error.type || JSON.stringify(data.error));
      }
      throw makeParseError('The response contains no visible text.');
    }

    // content is a block array. Visible text blocks become `content`;
    // provider-returned thinking becomes visible `reasoning`; tool_use
    // blocks become normalized tool calls; redacted / opaque / unknown
    // blocks are preserved in rawMessage for replay but never rendered
    // as fake prose.
    const text = data.content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('');
    const reasoning = data.content
      .filter((part) => part && part.type === 'thinking' && typeof part.thinking === 'string')
      .map((part) => part.thinking)
      .join('\n') || null;
    const toolCalls = data.content
      .filter((part) => part && part.type === 'tool_use')
      .map(anthropicToolCall);

    const envelope = {
      content: text,
      reasoning: reasoning,
      reasoningType: reasoning ? 'raw' : null,
      toolCalls: toolCalls.length ? toolCalls : null,
      stopReason: data.stop_reason || null,
      usage: data.usage || null,
      providerMetadata: pickMetadata({
        id: data.id, model: data.model, stop_sequence: data.stop_sequence,
      }),
      // The complete block array, in provider order — authoritative
      // continuation state for the next request.
      rawMessage: { role: 'assistant', content: data.content },
      truncated: data.stop_reason === 'max_tokens',
    };
    // A tool-only response (zero visible text) is a VALID response.
    if (text || toolCalls.length) return envelope;
    if (data.stop_reason === 'max_tokens') {
      throw makeParseError('The model reached the token limit before producing visible text (stop_reason: max_tokens).');
    }
    throw makeParseError('The response contains no visible text (stop_reason: ' + (data.stop_reason || 'unknown') + ').');
  },

  // Only an explicit request-validation rejection of the tools payload
  // justifies the one-time downgrade to a tool-less request (model.js).
  isToolingUnsupportedError(e) {
    if (!e || (e.status !== 400 && e.status !== 422)) return false;
    return errorMentionsTooling(e.message);
  },
};

// Responses uses a different wire format and replay identity from Chat
// Completions, even when both endpoints live on the same server.
function createResponsesStream() {
  const calls = new Map();
  let response;
  function updateCall(index, item, emit) {
    const previous = calls.get(index);
    const call = { ...previous, ...item };
    if (!item.arguments && previous?.arguments) call.arguments = previous.arguments;
    calls.set(index, call);
    if (!previous) emit(toolEvent('tool_call_start', index, { id: call.call_id, name: call.name }));
    return call;
  }
  function completeCall(index, item, emit) {
    const call = updateCall(index, item, emit);
    if (call.done) return;
    call.done = true;
    const toolCall = parseFunctionCall(call.call_id, call.name, call.arguments);
    emit(toolEvent('tool_call_done', index, toolCall, { toolCall }));
  }
  return {
    consume(type, payload, emit) {
      const index = payload.output_index;
      if (type === 'response.output_text.delta') {
        emitText(emit, 'text_delta', payload.delta, index);
      } else if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
        emitText(emit, 'reasoning_delta', payload.delta, index);
      } else if (type === 'response.output_item.added' && payload.item?.type === 'function_call') {
        updateCall(index, payload.item, emit);
      } else if (type === 'response.function_call_arguments.delta') {
        const call = calls.get(index);
        if (!call) throw makeParseError('Responses SSE arguments delta before function call started');
        call.arguments = (call.arguments || '') + payload.delta;
        emit(toolEvent('tool_call_delta', index, { id: call.call_id, name: call.name }, { delta: payload.delta }));
      } else if (type === 'response.function_call_arguments.done') {
        updateCall(index, { arguments: payload.arguments, ...(payload.name ? { name: payload.name } : {}) }, emit);
      } else if (type === 'response.output_item.done' && payload.item?.type === 'function_call') {
        completeCall(index, payload.item, emit);
      } else if (type === 'response.failed') {
        throw streamError(payload.response?.error);
      } else if (type === 'response.completed' || type === 'response.incomplete') {
        response = payload.response;
        return true;
      }
      return false;
    },
    result(emit) {
      if (!Array.isArray(response?.output)) throw makeParseError('Responses SSE completion frame has no output');
      response = {
        ...response,
        output: response.output.map((item, index) => {
          if (item.type !== 'function_call') return item;
          completeCall(index, item, emit);
          const { done, ...call } = calls.get(index);
          return call;
        }),
      };
      return ResponsesAdapter.parseResponse(response);
    },
  };
}

const ResponsesAdapter = {
  dialect: 'openai-responses',
  adapterId: 'openai-responses',
  providerFamily: 'openai',
  rawHistoryModelPortable: false,
  protocolVersion: 'responses-v1',
  buildHeaders: OpenAIAdapter.buildHeaders,
  isRawReplayCompatible: OpenAIAdapter.isRawReplayCompatible,
  validateRawReplay: OpenAIAdapter.validateRawReplay,
  isToolingUnsupportedError: OpenAIAdapter.isToolingUnsupportedError,
  streamRequest: { stream: true },
  createStream: createResponsesStream,

  buildEndpoints(apiBase) {
    const root = String(apiBase || '').replace(/\/+$/, '');
    if (root.endsWith('/responses')) return [root];
    return [root + '/responses', root + '/v1/responses'];
  },

  inspectRawReplayFrame(frame) {
    const raw = frame && frame.raw;
    if (raw?.role !== 'assistant') return OpenAIAdapter.inspectRawReplayFrame(frame);
    if (!Array.isArray(raw.output)) throw new Error('Responses raw replay output is malformed');
    // Reuse the normalized classification and validation of function-call
    // ids and names, with Responses' call_id as the tool-result join key.
    const tool_calls = raw.output.filter((item) => item?.type === 'function_call')
      .map((item) => ({ id: item.call_id, function: { name: item.name } }));
    return OpenAIAdapter.inspectRawReplayFrame({ raw: { role: 'assistant', tool_calls } });
  },

  prepareHistory(messages) {
    const items = [];
    for (const message of messages || []) {
      if (isNeutralToolResult(message)) {
        items.push({ type: 'function_call_output', call_id: message.toolCallId, output: neutralResultText(message) });
      } else if (message.role === 'assistant' && Array.isArray(message.output)) {
        items.push(...message.output);
      } else {
        // Semantic history (including history from a different protocol)
        // reaches this adapter as role/content and optional Chat-shaped calls.
        let content = message.content;
        if (isSemanticRichContent(message)) {
          content = openaiRichContentParts(content).map((part) => part.type === 'text'
            ? { type: 'input_text', text: part.text }
            : { type: 'input_image', image_url: part.image_url.url, detail: 'auto' });
        }
        if (content) items.push({ role: message.role, content });
        for (const call of message.tool_calls || []) {
          items.push({
            type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments,
          });
        }
      }
    }
    return items;
  },

  serializeRequest(input) {
    // Replay output items using the local history, including encrypted
    // reasoning state, without depending on server-stored response IDs.
    const body = {
      model: input.model,
      input: this.prepareHistory(input.messages),
      store: false,
      include: ['reasoning.encrypted_content'],
    };
    if (input.system) body.instructions = input.system;
    if (input.max_tokens) body.max_output_tokens = input.max_tokens;
    if (input.reasoning) body.reasoning = input.reasoning;
    if (input.tools?.length) {
      body.tools = input.tools.map((tool) => ({
        type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false,
      }));
    }
    return body;
  },

  parseResponse(data) {
    if (data.error) throw streamError(data.error);
    if (!Array.isArray(data.output)) throw makeParseError('Responses API payload has no output');
    const text = [];
    const summaries = [];
    const reasoningText = [];
    const toolCalls = [];
    for (const item of data.output) {
      if (item?.type === 'message') {
        for (const part of item.content || []) {
          if (part.type === 'output_text') text.push(part.text);
        }
      } else if (item?.type === 'reasoning') {
        for (const part of item.summary || []) {
          if (part.type === 'summary_text') summaries.push(part.text);
        }
        for (const part of item.content || []) {
          if (part.type === 'reasoning_text') reasoningText.push(part.text);
        }
      } else if (item?.type === 'function_call') {
        toolCalls.push(parseFunctionCall(item.call_id, item.name, item.arguments));
      }
    }
    const content = text.join('');
    const reasoning = summaries.join('\n') || reasoningText.join('\n') || null;
    const stopReason = data.incomplete_details?.reason || data.status || null;
    if (!content && !toolCalls.length) throw makeParseError('Responses API returned no visible text or tool calls (' + stopReason + ')');
    return {
      content,
      reasoning,
      reasoningType: reasoning ? (summaries.length ? 'summary' : 'raw') : null,
      toolCalls: toolCalls.length ? toolCalls : null,
      rawMessage: { role: 'assistant', content, output: data.output },
      stopReason,
      usage: data.usage || null,
      providerMetadata: pickMetadata({ id: data.id, model: data.model, service_tier: data.service_tier }),
      truncated: stopReason === 'max_output_tokens',
    };
  },
};

// ---------- adapter selection ----------
// Explicit dialect always wins; 'auto' falls back to endpoint-shape
// detection. An explicit dialect makes ANY hostname usable — enterprise
// gateways and self-hosted relays included.
const PROVIDER_ADAPTERS = {
  openai: OpenAIAdapter,
  'openai-responses': ResponsesAdapter,
  anthropic: AnthropicAdapter,
};

function getProviderAdapter(config) {
  const c = config || {};
  const requested = c.dialect || 'auto';
  const name = requested === 'auto' ? detectDialect(c.apiBase) : requested;
  const adapter = PROVIDER_ADAPTERS[name];
  if (!adapter) {
    throw new Error('unknown API dialect "' + requested + '" (expected: auto, openai, openai-responses, anthropic)');
  }
  return adapter;
}

// Cross-provider continuation is intentionally semantic. It never forwards
// a foreign raw protocol object (thinking signatures, vendor extensions,
// tool-call wire wrappers, etc.) to a different adapter.
// Cross-provider projection of normalized rows into neutral history.
// options.toolOutputPathForRow(row) → path | null (Product-owned; the
// same file the live run named, see docs/CONTEXT-MANAGEMENT.md §3.1).
// Invariants:
//   - genuine user turns carry the internal `_taskStart` marker, so the
//     budget ladder can cut at task boundaries after a provider switch;
//   - native tool results get the SAME untrusted-data framing and
//     truncation as a live run (DECISIONS.md D1) — never the raw output;
//   - text-fallback feedback rows (role 'user', kind 'tool_result') replay
//     the exact feedback text that was sent, as a user turn — they have
//     no provider tool-call id and are never turned into native results.
function projectNormalizedHistory(messages, dialect, options) {
  var pathForRow = options && typeof options.toolOutputPathForRow === 'function' ? options.toolOutputPathForRow : null;
  var out = [];
  for (const m of messages || []) {
    if (!m) continue;
    if (m.kind === 'tool_result' && m.role === 'user') {
      out.push({ role: 'user', content: typeof m.text === 'string' ? m.text : '' });
      continue;
    }
    if (m.kind === 'tool_result' || m.role === 'tool_result') {
      var full = String(m.toolResult == null ? (m.content || '') : m.toolResult);
      var path = null;
      if (pathForRow && full.length > TOOL_RESULT_MAX_CHARS) {
        try { path = pathForRow(m); } catch (e) { path = null; }
        if (!(typeof path === 'string' && path && !/[\r\n\]]/.test(path))) path = null;
      }
      var result = {
        role: 'tool_result', toolCallId: m.toolCallId || '', toolName: m.toolName || '',
        content: nativeResultContent(m.toolName || '', m.success !== false, full, path ? toolOutputNote(path) : null),
        success: m.success !== false,
      };
      if (path) result._outputPath = path;
      out.push(result);
      continue;
    }
    if (m.kind === 'tool_call' && Array.isArray(m.toolCalls)) {
      if (dialect === 'anthropic') {
        var blocks = [];
        if (m.text) blocks.push({ type: 'text', text: m.text });
        m.toolCalls.forEach(function (c) { blocks.push({ type: 'tool_use', id: c.id || '', name: c.name || '', input: c.input || {} }); });
        out.push({ role: 'assistant', content: blocks });
      } else {
        out.push({ role: 'assistant', content: m.text || '', tool_calls: m.toolCalls.map(function (c) {
          return { id: c.id || '', type: 'function', function: { name: c.name || '', arguments: JSON.stringify(c.input || {}) } };
        }) });
      }
      continue;
    }
    var taskStart = (m.role || 'user') === 'user' && m.kind === 'message';
    // Rich user content survives cross-provider projection as SEMANTIC
    // parts (attachment refs, no base64). The target provider's
    // image-input gate decides per request whether the image crosses
    // its boundary — a text-only target gets the deterministic textual
    // notice, never a silent drop and never foreign wire shapes.
    if (Array.isArray(m.contentParts) && m.contentParts.length) {
      var rich = {
        role: m.role || 'user',
        content: m.contentParts.map(function (p) {
          if (p && p.type === 'image') return p;
          return { type: 'text', text: String(p && p.text || '') };
        }),
      };
      if (taskStart) rich._taskStart = true;
      out.push(rich);
      continue;
    }
    var plain = { role: m.role || 'user', content: typeof m.text === 'string' ? m.text : (typeof m.content === 'string' ? m.content : '') };
    if (taskStart) plain._taskStart = true;
    out.push(plain);
  }
  return out;
}
export {
  getProviderAdapter, OpenAIAdapter, AnthropicAdapter,
  createProviderIdentity, createCredentialIdentity,
  projectNormalizedHistory, rawReplayIdentityCompatible,
};
// detectDialect is package-internal surface consumed by the in-package
// model suites only — NOT part of the public entry.
export { detectDialect, createModelStream };
