import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createModelClient } from '../src/index.js';
import { getProviderAdapter } from '../src/model-adapters.js';

const encoder = new TextEncoder();
const body = { model: 'model', messages: [{ role: 'user', content: 'Hi' }], max_tokens: 128 };
const event = (value, name) => (name ? 'event: ' + name + '\n' : '') + 'data: ' + JSON.stringify(value) + '\n\n';
const chunk = (delta, finish_reason = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const done = 'data: [DONE]\n\n';

function fixture({ dialect = 'openai', apiBase = 'https://model.invalid/v1', response }) {
  const requests = [];
  const client = createModelClient({
    config: { dialect, apiBase },
    relayEligible: () => true,
    transport: async (url, init) => {
      requests.push({ url, headers: init.headers, body: JSON.parse(init.body), signal: init.signal });
      return typeof response === 'function' ? response() : response;
    },
  });
  return { client, requests };
}

function sse(stream) {
  return new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
}

function pieces(bytes, length = 1) {
  let offset = 0;
  return sse(new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(offset, offset += length));
    },
  }));
}

function openStream(first, cancel) {
  let controller;
  const stream = new ReadableStream({
    start(source) {
      controller = source;
      if (first) source.enqueue(encoder.encode(first));
    },
    cancel,
  });
  return { controller, stream, response: sse(stream) };
}

test('Chat emits UTF-8 text before completion and handles split CRLF, comments and multiline data', async () => {
  const input = ': keepalive\r\n\r\nid: 7\r\ndata: {"choices":\r\ndata: [{"delta":{"content":"字🙂"}}]}\r\n\r\n'
    + event(chunk({ content: '!' }, 'stop')).replaceAll('\n', '\r')
    + event({ choices: [], usage: { prompt_tokens: 8, completion_tokens: 2 } }) + done;
  const { client, requests } = fixture({ response: pieces(encoder.encode(input)) });
  const events = [];
  const reply = await client.call(body, { onDelta: (delta) => events.push(delta) });
  assert.equal(requests[0].body.stream, true);
  assert.deepEqual(requests[0].body.stream_options, { include_usage: true });
  assert.equal(requests[0].headers.Accept, 'text/event-stream');
  assert.equal(reply.content, '字🙂!');
  assert.deepEqual(events, [
    { type: 'text_delta', delta: '字🙂', index: 0 },
    { type: 'text_delta', delta: '!', index: 0 },
    { type: 'usage', usage: { prompt_tokens: 8, completion_tokens: 2 } },
    { type: 'finish', stopReason: 'stop', truncated: false },
  ]);
});

test('DeepSeek Chat streams reasoning and interleaved calls and reconstructs replay state', async () => {
  const wire = event(chunk({ role: 'assistant', reasoning_content: 'First' }))
    + event(chunk({
      reasoning_content: ' second',
      tool_calls: [
        { index: 1, id: 'call_b', type: 'function', function: { name: 'other', arguments: '{"b":' } },
        { index: 0, id: 'call_a', type: 'function', function: { name: 'first', arguments: '{"a":' } },
      ],
    }))
    + event(chunk({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }))
    + event(chunk({ tool_calls: [{ index: 1, function: { arguments: '2}' } }] }, 'tool_calls'))
    + done;
  const { client, requests } = fixture({ dialect: 'auto', apiBase: 'https://api.deepseek.com', response: sse(wire) });
  const seen = [];
  const reply = await client.call(body, { onDelta: (delta) => seen.push(delta) });
  assert.equal(requests[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(reply.reasoning, 'First second');
  assert.equal(reply.rawMessage.reasoning_content, 'First second');
  assert.deepEqual(reply.toolCalls.map(({ id, input }) => [id, input]), [['call_a', { a: 1 }], ['call_b', { b: 2 }]]);
  assert.deepEqual(reply.rawMessage.tool_calls.map((call) => call.function.arguments), ['{"a":1}', '{"b":2}']);
  assert.deepEqual(seen.filter(({ type }) => type === 'tool_call_delta').map(({ index, delta }) => [index, delta]), [
    [1, '{"b":'], [0, '{"a":'], [0, '1}'], [1, '2}'],
  ]);
  assert.deepEqual(seen.filter(({ type }) => type === 'tool_call_done').map(({ toolCall }) => toolCall), reply.toolCalls);
  assert.deepEqual(seen.filter(({ type }) => type === 'reasoning_delta').map(({ delta }) => delta), ['First', ' second']);
});

test('Chat deduplicates exact tool metadata repeats and appends distinct prefix-sharing deltas', async () => {
  const wire = event(chunk({ tool_calls: [
    { index: 0, id: 'call_1', function: { name: 'bash', arguments: '{"input":' } },
    { index: 1, id: 'call_', function: { name: 'read_' } },
  ] })) + event(chunk({ tool_calls: [
    { index: 0, id: 'call_1', function: { name: 'bash' } },
    { index: 1, id: 'call_2', function: { name: 'read_record', arguments: '{"input":' } },
  ] })) + event(chunk({ tool_calls: [
    { index: 1, id: 'call_call_2', function: { name: 'read_read_record', arguments: '"review"}' } },
    { index: 0, id: 'call_1', function: { name: 'bash', arguments: '"list"}' } },
  ] }, 'tool_calls')) + done;
  const { client } = fixture({ response: sse(wire) });
  const events = [];
  const reply = await client.call(body, { onDelta: (delta) => events.push(delta) });
  assert.deepEqual(reply.toolCalls, [
    { id: 'call_1', name: 'bash', input: { input: 'list' }, argumentsError: null },
    { id: 'call_call_2', name: 'read_read_record', input: { input: 'review' }, argumentsError: null },
  ]);
  assert.deepEqual(reply.rawMessage.tool_calls.map(({ id, function: fn }) => [id, fn.name]), [
    ['call_1', 'bash'], ['call_call_2', 'read_read_record'],
  ]);
  assert.deepEqual(events.filter(({ type, index }) => type === 'tool_call_delta' && index === 0).map(({ delta }) => delta),
    ['{"input":', '"list"}']);
});

test('EOF flush handles completion frames without a final blank line in each streaming dialect', async () => {
  const chat = event(chunk({ content: 'OK' }, 'stop'));
  for (const ending of ['data: [DONE]\n', 'data: [DONE]\r', 'data: [DONE]']) {
    const { client } = fixture({ response: pieces(encoder.encode(chat + ending)) });
    assert.equal((await client.call(body, { onDelta() {} })).content, 'OK');
  }
  const anthropic = event({ type: 'message_start', message: { role: 'assistant' } })
    + event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'OK' } })
    + event({ type: 'content_block_stop', index: 0 })
    + event({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })
    + event({ type: 'message_stop' }).slice(0, -1);
  const responses = event({ type: 'response.completed', response: { status: 'completed', output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] },
  ] } }).slice(0, -1);
  for (const [dialect, wire] of [['anthropic', anthropic], ['openai-responses', responses]]) {
    const { client } = fixture({ dialect, response: pieces(encoder.encode(wire), 7) });
    assert.equal((await client.call(body, { onDelta() {} })).content, 'OK');
  }
});

test('Anthropic Messages merges cumulative usage and replays thinking signatures and tool blocks', async () => {
  const frames = [
    ['message_start', { message: { id: 'msg', model: 'model', role: 'assistant', content: [], usage: { input_tokens: 12, output_tokens: 1 } } }],
    ['ping', {}],
    ['content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '' } }],
    ['content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'Consider' } }],
    ['content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sig' } }],
    ['content_block_stop', { index: 0 }],
    ['content_block_start', { index: 1, content_block: { type: 'text', text: 'Look' } }],
    ['content_block_delta', { index: 1, delta: { type: 'text_delta', text: ' now' } }],
    ['content_block_stop', { index: 1 }],
    ['content_block_start', { index: 2, content_block: { type: 'redacted_thinking', data: 'opaque' } }],
    ['content_block_stop', { index: 2 }],
    ['content_block_start', { index: 3, content_block: { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: {} } }],
    ['content_block_delta', { index: 3, delta: { type: 'input_json_delta', partial_json: '{"q":' } }],
    ['content_block_delta', { index: 3, delta: { type: 'input_json_delta', partial_json: '"now"}' } }],
    ['content_block_stop', { index: 3 }],
    ['message_delta', { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 6 } }],
    ['message_stop', {}],
  ];
  const wire = frames.map(([type, data]) => event({ type, ...data }, type)).join('');
  const { client, requests } = fixture({ dialect: 'anthropic', apiBase: 'https://model.invalid', response: pieces(encoder.encode(wire), 13) });
  const seen = [];
  const reply = await client.call(body, { onDelta: (delta) => seen.push(delta) });
  assert.equal(requests[0].url, 'https://model.invalid/v1/messages');
  assert.equal(requests[0].body.stream, true);
  assert.equal('stream_options' in requests[0].body, false);
  assert.equal(reply.content, 'Look now');
  assert.equal(reply.reasoning, 'Consider');
  assert.equal(reply.stopReason, 'tool_use');
  assert.deepEqual(reply.usage, { input_tokens: 12, output_tokens: 6 });
  assert.deepEqual(reply.rawMessage.content, [
    { type: 'thinking', thinking: 'Consider', signature: 'sig' },
    { type: 'text', text: 'Look now' },
    { type: 'redacted_thinking', data: 'opaque' },
    { type: 'tool_use', id: 'toolu_1', name: 'lookup', input: { q: 'now' } },
  ]);
  assert.deepEqual(seen.map(({ type }) => type), [
    'reasoning_delta', 'text_delta', 'text_delta', 'tool_call_start', 'tool_call_delta',
    'tool_call_delta', 'tool_call_done', 'usage', 'finish',
  ]);
  assert.deepEqual(seen.find(({ type }) => type === 'tool_call_done').toolCall, reply.toolCalls[0]);
});

test('Responses SSE streams text, reasoning summary and function arguments, and replays by call ID', async () => {
  const call = { type: 'function_call', id: 'item_1', call_id: 'call_1', name: 'lookup' };
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Thinking' }], encrypted_content: 'opaque' };
  const final = {
    id: 'resp_1', status: 'completed', usage: { input_tokens: 16, output_tokens: 9 }, output: [
      reasoning,
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Look now' }] },
      call,
    ],
  };
  const wire = [
    ['response.created', { response: { id: 'resp_1', output: [] } }],
    ['response.reasoning_summary_text.delta', { output_index: 0, delta: 'Thinking' }],
    ['response.output_text.delta', { output_index: 1, delta: 'Look ' }],
    ['response.output_item.added', { output_index: 2, item: { ...call, arguments: '' } }],
    ['response.function_call_arguments.delta', { output_index: 2, delta: '{"q":' }],
    ['response.output_text.delta', { output_index: 1, delta: 'now' }],
    ['response.function_call_arguments.delta', { output_index: 2, delta: '"now"}' }],
    ['response.function_call_arguments.done', { output_index: 2, arguments: '{"q":"now"}' }],
    ['response.output_item.done', { output_index: 2, item: call }],
    ['response.completed', { response: final }],
  ].map(([type, data]) => event({ type, ...data }, type)).join('');
  const { client, requests } = fixture({ dialect: 'openai-responses', response: sse(wire) });
  const seen = [];
  const reply = await client.call({ ...body, reasoning: { summary: 'auto' } }, { onDelta: (delta) => seen.push(delta) });
  assert.equal(requests[0].url, 'https://model.invalid/v1/responses');
  assert.equal(requests[0].body.max_output_tokens, 128);
  assert.equal(requests[0].body.stream, true);
  assert.deepEqual(requests[0].body.reasoning, { summary: 'auto' });
  assert.equal(reply.content, 'Look now');
  assert.equal(reply.reasoning, 'Thinking');
  assert.equal(reply.reasoningType, 'summary');
  assert.equal(reply.providerMetadata.id, 'resp_1');
  assert.deepEqual(reply.usage, final.usage);
  assert.deepEqual(reply.toolCalls, [{ id: 'call_1', name: 'lookup', input: { q: 'now' }, argumentsError: null }]);
  assert.deepEqual(seen.map(({ type }) => type), [
    'reasoning_delta', 'text_delta', 'tool_call_start', 'tool_call_delta', 'text_delta',
    'tool_call_delta', 'tool_call_done', 'usage', 'finish',
  ]);
  const adapter = getProviderAdapter({ dialect: 'openai-responses' });
  assert.deepEqual(adapter.inspectRawReplayFrame({ raw: reply.rawMessage }).toolCallIds, ['call_1']);
  const replay = adapter.serializeRequest({ ...body, messages: [
    ...body.messages, reply.rawMessage, { role: 'tool_result', toolCallId: 'call_1', content: 'found' },
  ] });
  assert.deepEqual(replay.input[1], reasoning);
  assert.equal(replay.input[3].arguments, '{"q":"now"}');
  assert.deepEqual(replay.input[4], { type: 'function_call_output', call_id: 'call_1', output: 'found' });
});

test('abort during an open stream releases the reader even if cancel rejects', async () => {
  const controller = new AbortController();
  const reasons = [];
  const { response, stream } = openStream(event(chunk({ content: 'partial' })), () => Promise.reject(new Error('cancel failed')));
  const { client, requests } = fixture({ response });
  let sawDelta;
  const first = new Promise((resolve) => { sawDelta = resolve; });
  const pending = client.call(body, {
    signal: controller.signal,
    onDelta(delta) {
      reasons.push(delta);
      if (delta.type === 'text_delta') sawDelta();
    },
  });
  await first;
  assert.equal(stream.locked, true);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError', cancelled: true });
  assert.equal(stream.locked, false);
  assert.equal(requests[0].signal.aborted, true);
  assert.equal(requests.length, 1);
  assert.deepEqual(reasons.map(({ type }) => type), ['text_delta', 'abort']);
});

test('SSE resets the idle deadline on transport chunks, including comments, beyond the original total deadline', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { response, controller } = openStream(event(chunk({ content: 'first' })));
  const { client, requests } = fixture({ response });
  const events = [];
  const pending = client.call(body, { timeoutMs: 100, onDelta: (event) => events.push(event.type) });
  await new Promise(setImmediate);
  assert.deepEqual(events, ['text_delta']);
  t.mock.timers.tick(90);
  controller.enqueue(encoder.encode(': heartbeat\n\n'));
  await new Promise(setImmediate);
  t.mock.timers.tick(90);
  controller.enqueue(encoder.encode(event(chunk({ content: ' second' }, 'stop'))));
  await new Promise(setImmediate);
  t.mock.timers.tick(90);
  controller.enqueue(encoder.encode(done));
  assert.equal((await pending).content, 'first second');
  assert.deepEqual(events, ['text_delta', 'text_delta', 'finish']);
  assert.equal(requests.length, 1);
});

test('streaming timeouts distinguish connection, first byte, and idle phases without retry', async (t) => {
  for (const [phase, first] of [
    ['waiting for response headers', undefined], ['waiting for first SSE byte', null],
    ['SSE stream idle', event(chunk({ content: 'partial' }))],
  ]) {
    await t.test(phase, async (t) => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let cancelled = false;
      const source = openStream(first, () => { cancelled = true; });
      let sendHeaders;
      const response = new Promise((resolve) => { sendHeaders = resolve; });
      const { client, requests } = fixture({ response: () => response });
      const events = [];
      const pending = client.call(body, { timeoutMs: 100, onDelta: (event) => events.push(event.type) });
      t.mock.timers.tick(80);
      if (first !== undefined) sendHeaders(source.response);
      await new Promise(setImmediate);
      t.mock.timers.tick(first ? 100 : 20);
      await assert.rejects(pending, { name: 'TimeoutError', timeout: true, message: new RegExp(phase) });
      assert.equal(requests.length, 1);
      assert.equal(requests[0].signal.aborted, true);
      assert.equal(source.stream.locked, false);
      assert.equal(cancelled, first !== undefined);
      assert.equal(events.at(-1), 'error');
    });
  }
});

test('abort interrupts a pending reader read, and a rejecting terminal callback preserves the abort', async () => {
  const controller = new AbortController();
  let cancelled = false;
  let sawRead;
  const reading = new Promise((resolve) => { sawRead = resolve; });
  const stream = new ReadableStream({
    pull() { sawRead(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const { client } = fixture({ response: sse(stream) });
  const seen = [];
  const pending = client.call(body, {
    signal: controller.signal,
    async onDelta(delta) {
      seen.push(delta.type);
      throw new Error('listener failed');
    },
  });
  await reading;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
  assert.deepEqual(seen, ['abort']);
});

test('clean EOF or a connection error after a live delta cannot retry inference', async (t) => {
  for (const fail of [false, true]) {
    await t.test(fail ? 'reset connection' : 'early EOF', async () => {
      const { response, stream, controller } = openStream(event(chunk({ content: 'visible' })));
      const { client, requests } = fixture({ response });
      const seen = [];
      await assert.rejects(client.call(body, {
        onDelta(delta) {
          seen.push(delta.type);
          if (delta.type !== 'text_delta') return;
          if (fail) controller.error(new TypeError('connection reset'));
          else controller.close();
        },
      }), (error) => {
        assert.equal(error.name, 'BodyReadError');
        assert.match(error.cause.message, fail ? /connection reset/ : /completion marker/);
        return true;
      });
      assert.deepEqual(seen, ['text_delta', 'error']);
      assert.equal(requests.length, 1);
      assert.equal(stream.locked, false);
    });
  }
});

test('SSE errors are terminal and cancel the stream without replaying the request', async (t) => {
  const failures = [
    ['openai', event({ error: { message: 'upstream unavailable' } })],
    ['anthropic', event({ type: 'error', error: { type: 'overloaded_error', message: 'upstream unavailable' } }, 'error')],
    ['openai-responses', event({ type: 'response.failed', response: { error: { message: 'upstream unavailable' } } })],
    ['openai', 'event: error\ndata: upstream unavailable\n\n'],
  ];
  for (const [dialect, frame] of failures) {
    await t.test(dialect, async () => {
      let cancelled = false;
      const { response, stream } = openStream(frame, () => { cancelled = true; });
      const { client, requests } = fixture({ dialect, response });
      const seen = [];
      await assert.rejects(client.call(body, {
        onDelta(delta) { seen.push(delta.type); },
      }), { name: 'ParseError', message: 'upstream unavailable' });
      assert.deepEqual(seen, ['error']);
      assert.equal(cancelled, true);
      assert.equal(stream.locked, false);
      assert.equal(requests.length, 1);
    });
  }
});

test('streaming remains opt-in and a JSON response from a streaming endpoint retains the envelope', async () => {
  const { client, requests } = fixture({
    response: () => Response.json({ choices: [{ message: { content: 'legacy' }, finish_reason: 'stop' }] }),
  });
  const never = () => assert.fail('stream callback was disabled');
  assert.equal((await client.call(body, { stream: true })).content, 'legacy');
  assert.equal(await client.callText(body, { stream: false, onDelta: never }), 'legacy');
  assert.equal('stream' in requests[0].body, false);
  assert.equal('stream' in requests[1].body, false);
  const seen = [];
  assert.equal((await client.call(body, { onDelta: (delta) => seen.push(delta.type) })).content, 'legacy');
  assert.deepEqual(seen, ['finish']);
});

test('a failing callback releases the reader and never causes relay retry', async () => {
  const { stream, response } = openStream(event(chunk({ content: 'partial' })));
  const { client, requests } = fixture({ response });
  const seen = [];
  await assert.rejects(client.call(body, {
    async onDelta(delta) {
      seen.push(delta.type);
      throw new TypeError('render failed');
    },
  }), (error) => {
    assert.equal(error.name, 'StreamCallbackError');
    assert.equal(error.cause.message, 'render failed');
    return true;
  });
  assert.equal(stream.locked, false);
  assert.deepEqual(seen, ['text_delta']);
  assert.equal(requests.length, 1);
});

test('the protocol completion marker closes an otherwise open connection', async () => {
  let cancelled = false;
  const wire = event(chunk({ content: 'complete' }, 'stop')) + done;
  const { stream, response } = openStream(wire, () => { cancelled = true; });
  const { client } = fixture({ response });
  assert.equal(await client.callText(body, { onDelta() {} }), 'complete');
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});

test('pre-header abort rejects promptly and disposes a late response', async () => {
  const controller = new AbortController();
  let deliver;
  const waiting = new Promise((resolve) => { deliver = resolve; });
  let cancelled = false;
  const { stream, response } = openStream(null, () => { cancelled = true; });
  const { client, requests } = fixture({ response: () => waiting });
  const seen = [];
  const result = client.call(body, { signal: controller.signal, onDelta: (delta) => seen.push(delta.type) });
  controller.abort();
  await assert.rejects(result, { name: 'AbortError' });
  deliver(response);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, ['abort']);
  assert.equal(requests.length, 1);
  assert.equal(cancelled, true);
  assert.equal(stream.locked, false);
});
