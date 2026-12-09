import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAgentSession, createModelClient, createProviderIdentity, createProviderSessions,
  createTaskRunner, getProviderAdapter, harnessCapabilities, projectNormalizedHistory,
  validateNormalizedPrefix, validateReplayPrefix,
} from '../src/index.js';
import { AGENT_TOOL_DEFINITIONS } from './fixtures/product-tool-registry.mjs';

const config = { apiBase: 'https://model.invalid/v1', model: 'fixture', dialect: 'openai' };
const chat = (message, finish_reason = 'stop') => ({ choices: [{ message: { role: 'assistant', ...message }, finish_reason }] });
const done = chat({ content: 'Done' });
const native = (name, input) => chat({ content: null, tool_calls: [{
  id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(input) },
}] }, 'tool_calls');
const fenced = (name, input) => chat({ content: '```json\n' + JSON.stringify({ tool: name, input }) + '\n```' });

function scriptedModel(dialect, replies) {
  const requests = [];
  const client = createModelClient({
    config: { ...config, dialect },
    transport: async (url, request) => {
      const response = replies[requests.length];
      requests.push(JSON.parse(request.body));
      assert.ok(response, 'unexpected model request to ' + url);
      return Response.json(response);
    },
  });
  return { client, requests };
}

function taskRunner(session, events, persistUser) {
  return createTaskRunner({
    sessionEpoch: () => session.generation,
    emit: (event) => events.push(event),
    prepare: async () => {
      const userText = 'Review records';
      if (persistUser) await persistUser(userText);
      return { status: 'ready', run: (ctx) => session.run(userText, ctx) };
    },
  });
}

test('the public model and task entry points discover and call the host renewal even with no injected tools', async () => {
  const { client, requests } = scriptedModel('openai', [native('renew_tool_budget', {}), fenced('renew_tool_budget', {}), done]);
  const events = [];
  let portExecutions = 0;
  const session = createAgentSession({
    modelClient: client.call,
    toolPort: {
      definitions: () => [],
      execute: async () => { portExecutions++; return { success: false, output: 'Unexpected port call' }; },
    },
  });
  const handle = taskRunner(session, events).submit('Review records');
  assert.deepEqual(await handle.ended, { reason: 'completed' });
  assert.deepEqual(harnessCapabilities().ports.toolPort.hostTools, ['renew_tool_budget']);
  assert.deepEqual(requests[0].tools.map(({ function: fn }) => [fn.name, fn.parameters]), [
    ['renew_tool_budget', { type: 'object', properties: {}, additionalProperties: false }],
  ]);
  assert.match(requests[0].messages[0].content, /{"tool":"renew_tool_budget","input":{}}/);
  assert.doesNotMatch(requests[0].messages[0].content, /\bbash\b/);
  assert.equal(portExecutions, 0);
  assert.deepEqual(events.filter(({ type }) => type === 'tool_budget_renewal').map(({ approved, remaining }) =>
    [approved, remaining]), [[true, 192], [true, 256]]);
  assert.match(requests[1].messages.find(({ role }) => role === 'tool').content, /Budget renewed by 64/);
  assert.match(requests[2].messages.at(-1).content, /Budget renewed by 64/);
});

const providerReplies = {
  openai: done,
  'openai-responses': { status: 'completed', output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done' }] },
  ] },
  anthropic: { content: [{ type: 'text', text: 'Done' }], stop_reason: 'end_turn' },
};

test('TaskRunner → AgentSession → model wire uses provider defaults when unset and after clearing an explicit limit', async (t) => {
  for (const [dialect, reply] of Object.entries(providerReplies)) {
    await t.test(dialect, async () => {
      const { client, requests } = scriptedModel(dialect, [reply, reply, reply, reply, reply]);
      const modelInputs = [];
      const session = createAgentSession({
        // A small provider-independent window must work with no explicit cap.
        contextWindowTokens: 6000,
        modelClient(request, opts) { modelInputs.push(request); return client.call(request, opts); },
        toolPort: { definitions: () => [], execute: async () => assert.fail('unexpected tool call') },
      });
      const runner = taskRunner(session, []);
      const run = async () => assert.deepEqual(await runner.submit('Review records').ended, { reason: 'completed' });
      await run();
      session.setMaxTokens(1024);
      await run();
      session.setMaxTokens(null);
      await run();
      session.setMaxTokens(512);
      await run();
      session.setMaxTokens('');
      await run();
      assert.deepEqual(modelInputs.map((r) => Object.hasOwn(r, 'max_tokens')), [false, true, false, true, false]);
      const field = dialect === 'openai-responses' ? 'max_output_tokens' : 'max_tokens';
      const defaultValue = dialect === 'anthropic' ? 16384 : undefined;
      assert.deepEqual(requests.map((r) => r[field]), [defaultValue, 1024, defaultValue, 512, defaultValue]);
      assert.deepEqual(requests.map((r) => Object.hasOwn(r, field)),
        [defaultValue !== undefined, true, defaultValue !== undefined, true, defaultValue !== undefined]);
      assert.equal(requests.some((r) => Object.hasOwn(r, field === 'max_tokens' ? 'max_output_tokens' : 'max_tokens')), false);
    });
  }
});

test('native and text exit codes survive events and the real normalized persistence port', async (t) => {
  for (const [mode, command] of [['native', native('bash', { input: 'review records' })],
    ['text', fenced('bash', 'review records')]]) {
    await t.test(mode, async () => {
      const { client, requests } = scriptedModel('openai', [command, done]);
      const frames = [];
      const normalized = [];
      const providerSessions = createProviderSessions({
        persistence: {
          get: async () => null,
          loadProviderSession: async () => null,
          loadProviderFrames: async () => frames,
          loadNormalizedMessages: async () => normalized,
          saveProviderSession: async (row) => row,
          appendProviderFrame: async (frame) => { frames.push(frame); return frame; },
          saveNormalizedMessage: async (row) => { normalized.push(row); return row; },
        },
        persistConversation: async () => {},
        reportIssue: (error) => { throw error; },
        getAdapter: getProviderAdapter,
        providerConfig: () => config,
        createProviderIdentity,
        projectHistory: projectNormalizedHistory,
        durableId: () => 'fixture-session',
        now: () => '2026-12-09T00:00:00.000Z',
      });
      const conversation = { id: 'fixture-conversation' };
      const row = await providerSessions.ensureSession(conversation);
      const context = providerSessions.makeContext(conversation, row);
      const events = [];
      const session = createAgentSession({
        modelClient: client.call,
        persistence: context,
        toolPort: {
          definitions: () => AGENT_TOOL_DEFINITIONS,
          execute: async () => ({ output: 'Ordinary failure', success: true, exitCode: 7 }),
        },
      });
      const handle = taskRunner(session, events, (text) => context.onUserMessage(text, null)).submit('Review records');
      assert.deepEqual(await handle.ended, { reason: 'completed' });
      const event = events.find(({ type }) => type === 'tool_result');
      const result = normalized.find(({ kind }) => kind === 'tool_result');
      assert.equal(event.exitCode, 7);
      assert.equal(result.exitCode, 7);
      assert.equal(event.success, false);
      assert.equal(result.success, false);
      assert.equal(result.toolResult, 'Ordinary failure');
      assert.equal(result.role, mode === 'native' ? 'tool_result' : 'user');
      assert.equal(validateReplayPrefix(row, frames, getProviderAdapter(config)).valid, true);
      assert.equal(validateNormalizedPrefix(conversation.id, normalized).valid, true);
      const previousSchema = normalized.map(({ exitCode, ...entry }) => entry);
      assert.equal(validateNormalizedPrefix(conversation.id, previousSchema).valid, true);
      assert.deepEqual(projectNormalizedHistory(normalized, 'openai'), projectNormalizedHistory(previousSchema, 'openai'));
      assert.equal(requests[1].messages.some((m) => Object.hasOwn(m, 'exitCode')), false);
    });
  }
});
