import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAgentSession, createTaskRunner, harnessCapabilities, TASK_OUTCOME_REASONS } from '../src/index.js';
import { AGENT_TOOL_DEFINITIONS } from './fixtures/product-tool-registry.mjs';

const renew = "mcp call harness renew_tool_budget '{}'";
const mcpFailure = "mcp call records lookup '{}'";
const repeat = (value, count) => Array(count).fill(value);

function fixture(script, { serverResult, ...settings } = {}) {
  const events = [];
  const executions = [];
  const requests = [];
  const checkpoints = [];
  const normalized = [];
  const session = createAgentSession({
    ...settings,
    emit: (event) => events.push(event),
    persistence: {
      onProviderFrame: (frame) => frame,
      onCheckpoint: (checkpoint) => checkpoints.push(checkpoint),
      onNormalizedMessage: (row) => normalized.push(row),
    },
    modelClient: async (body) => {
      const turn = script[requests.length];
      requests.push(body);
      if (Array.isArray(turn)) {
        const toolCalls = turn.map((entry, index) => ({
          id: 'call-' + requests.length + '-' + index, name: 'bash',
          input: typeof entry === 'string' ? { input: entry } : entry,
        }));
        return {
          content: '', toolCalls, rawMessage: {
            role: 'assistant', content: null, tool_calls: toolCalls.map(({ id, name, input }) => ({
              id, type: 'function', function: { name, arguments: JSON.stringify(input) },
            })),
          },
        };
      }
      const content = turn === undefined ? 'Done'
        : '\u0060\u0060\u0060json\n' + JSON.stringify({ tool: 'bash', input: turn }) + '\n\u0060\u0060\u0060';
      return { content, rawMessage: { role: 'assistant', content } };
    },
    toolPort: {
      definitions: () => AGENT_TOOL_DEFINITIONS,
      async execute({ name, input, context }) {
        executions.push({ name, input, context });
        if (input === 'business-throw') throw new Error('record lookup failed');
        if (input === mcpFailure) return { success: true, isError: true, output: 'record unavailable' };
        if (input === 'business-status') return { success: true, status: 'error', output: 'record unavailable' };
        if (input === 'business-failure') return { success: false, output: 'record unavailable' };
        if (input === 'business-zero') return { exitCode: 0, output: 'ordinary tool result' };
        if (input === 'mcp servers') return serverResult ?? { success: true, output: 'records  connected  Record service' };
        return { success: true, exitCode: input === 'business-exit' ? 7 : 0, output: 'ordinary tool result' };
      },
    },
  });
  return {
    events, executions, requests, checkpoints, normalized, session,
    renewals: () => events.filter(({ type }) => type === 'tool_budget_renewal'),
    results: () => events.filter(({ type }) => type === 'tool_result'),
    notices: () => events.filter(({ type, output }) => type === 'tool_result' && output.includes('[Harness Notice]')),
    end: () => events.findLast(({ type }) => type === 'task_end'),
  };
}

const combinedNotice = (remaining, errors) => `[Harness Notice] Remaining tool calls: ${remaining}. Consecutive tool errors: ${errors}/20 (run will force-pause at 20). Budget renewal is currently LOCKED because the last 10 tool calls all failed. Do not call the renewal tool yet—change approach and get at least 1 real tool call to succeed first to unlock renewal, or stop and report the blocker to the user.`;

test('native and fallback renewals default to unlimited, add exactly 64, and stay in the host', async () => {
  const f = fixture([renew, [renew], renew, [renew], 'business-ok']);
  await f.session.run('Review records');
  assert.equal(f.session.maxToolCalls, 128);
  assert.equal(f.session.limitRenewals, false);
  assert.equal(f.session.maxRenewals, 2);
  assert.match(f.requests[0].system, /Call `renew_tool_budget` with an empty object/);
  assert.deepEqual(f.requests[0].tools.map(({ name }) => name), ['bash', 'cloud_bash', 'renew_tool_budget']);
  assert.deepEqual(f.renewals().map(({ approved, reason, addedToolCalls, remaining, renewalsUsed }) =>
    [approved, reason, addedToolCalls, remaining, renewalsUsed]), [
    [true, 'approved', 64, 192, 1], [true, 'approved', 64, 256, 2],
    [true, 'approved', 64, 320, 3], [true, 'approved', 64, 384, 4],
  ]);
  assert.deepEqual(f.executions.map(({ input }) => input), ['business-ok']);
  assert.equal(f.end().reason, 'completed');
});

test('the cap is opt-in, defaults to two, is configurable, and suppresses the 10-call renewal reminder', async () => {
  const capped = fixture([renew, renew, ...repeat('business-ok', 126), renew], {
    maxToolCalls: 8, limitRenewals: true,
  });
  await capped.session.run('Review records');
  assert.deepEqual(capped.renewals().map(({ reason }) => reason), ['approved', 'approved', 'renewal_limit_reached']);
  assert.equal(capped.renewals()[2].remaining, 10);
  assert.match(capped.results().at(-1).output, /user-configured limit of 2/);
  assert.deepEqual(capped.notices(), []);

  const custom = fixture([renew, renew], { limitRenewals: true, maxRenewals: 1 });
  await custom.session.run('Review more records');
  assert.deepEqual(custom.renewals().map(({ reason }) => reason), ['approved', 'renewal_limit_reached']);
  assert.match(custom.results().at(-1).output, /user-configured limit of 1/);
  assert.throws(() => custom.session.setToolBudgetRenewals({ limitRenewals: 'true' }), /boolean/);
  assert.throws(() => custom.session.setToolBudgetRenewals({ maxRenewals: 0 }), /positive integer/);
  assert.throws(() => fixture([], { maxRenewals: 1.5 }), /positive integer/);
});

test('all business failure forms count, a shell success clears the streak, and renewal never changes the window', async () => {
  const malformed = { key: 'VALUE_SHOULD_STAY_PRIVATE', input: 321, nested: { text: 'ALSO_PRIVATE' } };
  const failures = ['business-exit', [malformed], 'business-throw', [mcpFailure], 'business-status',
    'business-failure', { key: 'FALLBACK_VALUE_PRIVATE' }];
  const f = fixture([...failures, 'business-exit', 'business-exit', renew, 'business-exit', renew,
    ['business-zero'], renew, ...repeat('business-exit', 9), renew]);
  await f.session.run('Review records');
  assert.deepEqual(f.results().slice(0, failures.length).map(({ success }) => success), repeat(false, failures.length));
  assert.equal(f.results().find(({ output }) => output.includes('Tool execution failed')).backend, 'harness');
  assert.match(f.results()[1].output, /for bash: expected \{"input": "<shell command string>"\}/);
  assert.match(f.results()[1].output, /"key" \(string\), "input" \(number\), "nested" \(object\)/);
  assert.match(f.results()[6].output, /"input" \(object\)/);
  assert.doesNotMatch(f.results().map(({ output }) => output).join('\n'), /PRIVATE|321/);
  assert.deepEqual(f.renewals().map(({ reason, consecutiveErrors, remaining }) => [reason, consecutiveErrors, remaining]), [
    ['approved', 9, 183], ['consecutive_errors', 10, 182], ['approved', 0, 245], ['approved', 9, 300],
  ]);
  assert.equal(f.notices().length, 1);
  assert.match(f.notices()[0].output, /Consecutive tool errors: 10\/20\. Change approach now\./);
  assert.equal(f.end().reason, 'completed');
});

test('merged notice takes precedence for both threshold orderings and simultaneous thresholds', async () => {
  for (const [base, failureCount, remaining, errors] of [[20, 10, 10, 10], [18, 10, 8, 10], [22, 12, 10, 12]]) {
    const f = fixture(repeat('business-exit', failureCount), { maxToolCalls: base });
    await f.session.run('Review records');
    const result = f.results().at(-1);
    assert.equal(result.output, 'ordinary tool result\n' + combinedNotice(remaining, errors));
    assert.equal(f.requests.at(-1).messages.at(-1).content.split('[Harness Notice]').length, 2);
    assert.equal(f.notices().length, base === 20 ? 1 : 2);
  }
});

test('force-pause stops at error 20, gives every native call a replay result, and reaches Product', async () => {
  const f = fixture([...repeat('business-exit', 9), renew, ...repeat('business-exit', 9), renew,
    ['business-exit', 'business-exit', 'business-ok'], 'business-ok']);
  const runner = createTaskRunner({
    emit: (event) => f.events.push(event),
    sessionEpoch: () => f.session.generation,
    prepare: async () => ({ status: 'ready', run: (ctx) => f.session.run('Review records', ctx) }),
  });
  const handle = runner.submit('Review records');
  assert.deepEqual(await handle.ended, { reason: 'consecutive_errors_paused' });
  assert.equal(TASK_OUTCOME_REASONS.includes('consecutive_errors_paused'), true);
  assert.equal(harnessCapabilities().capabilities.toolBudgetRenewal, true);
  assert.equal(f.executions.length, 20);
  assert.equal(f.requests.length, 21);
  assert.deepEqual(f.renewals().map(({ reason, consecutiveErrors }) => [reason, consecutiveErrors]), [
    ['approved', 9], ['consecutive_errors', 18],
  ]);
  const pause = f.events.find(({ type, code }) => type === 'warning' && code === 'consecutive_errors_paused');
  assert.equal(pause.consecutiveErrors, 20);
  assert.equal(pause.remaining, 172);
  assert.equal(pause.taskId, f.end().taskId);
  assert.equal(f.events.filter(({ type }) => type === 'task_end').length, 1);
  const replayResults = f.session.history.slice(-3);
  assert.deepEqual(replayResults.map(({ toolCallId }) => toolCallId), ['call-21-0', 'call-21-1', 'call-21-2']);
  assert.match(replayResults[2].content, /not executed: task paused/);
  assert.equal(f.checkpoints.at(-1).frame.toolCallId, 'call-21-2');
});

test('repeated denied renewal without business calls stops without spending business budget or granting tool access', async () => {
  const f = fixture([...repeat('business-exit', 10), ...repeat([renew], 4), 'business-ok']);
  await f.session.run('Review records');
  assert.equal(f.executions.length, 10);
  assert.deepEqual(f.renewals().map(({ reason, remaining, consecutiveErrors }) => [reason, remaining, consecutiveErrors]),
    repeat(['consecutive_errors', 118, 10], 3));
  assert.equal(f.events.some(({ code }) => code === 'tool_budget_renewal_repeated'), true);
  assert.equal(f.end().reason, 'error');
});

test('the reserved renewal route diagnoses malformed inputs without sending them to bash', async () => {
  const input = "mcp call harness renew_tool_budget '{\"details\":\"PRIVATE_DETAIL\"}'";
  const f = fixture([[input], 'mcp call harness renew_tool_budget', "mcp call harness renew_tool_budget '{ }'"]);
  await f.session.run('Review records');
  assert.deepEqual(f.executions, []);
  assert.deepEqual(f.renewals().map(({ reason }) => reason), ['invalid_arguments', 'invalid_arguments', 'approved']);
  assert.match(f.results()[0].output, /for renew_tool_budget: expected \{\}.*"details" \(string\)/);
  assert.doesNotMatch(JSON.stringify(f.events), /PRIVATE_DETAIL/);
  assert.equal(f.renewals()[2].remaining, 192);
});

test('MCP server, tool, and schema discovery surface the host control with existing remote servers', async () => {
  const f = fixture([...repeat('business-exit', 9), 'mcp servers', ['mcp tools harness'],
    'mcp describe harness renew_tool_budget', 'business-exit', renew]);
  await f.session.run('Review records');
  const [servers, tools, description] = f.results().slice(9, 12);
  assert.match(servers.output, /^harness  ready  Harness built-in tools\nrecords  connected  Record service$/);
  assert.match(tools.output, /^renew_tool_budget  Request 64 additional business tool calls/);
  assert.deepEqual(JSON.parse(description.output).inputSchema, { type: 'object', properties: {}, additionalProperties: false });
  assert.deepEqual(f.executions.map(({ input }) => input), [...repeat('business-exit', 9), 'mcp servers', 'business-exit']);
  assert.deepEqual(f.renewals().map(({ reason, remaining, consecutiveErrors }) => [reason, remaining, consecutiveErrors]),
    [['approved', 181, 1]]);
});

test('failed ToolPort server discovery is the tenth business failure in native and text mode', async (t) => {
  for (const [mode, serverCall] of [['native', ['mcp servers']], ['text', 'mcp servers']]) {
    await t.test(mode, async () => {
      const output = 'Record service unavailable';
      const f = fixture([...repeat('business-exit', 9), 'mcp tools harness', serverCall, renew], {
        serverResult: { success: false, exitCode: 7, backend: 'browser', output },
      });
      await f.session.run('Review records');
      const result = f.results()[10];
      assert.equal(result.success, false);
      assert.equal(result.exitCode, 7);
      assert.equal(result.backend, 'browser');
      assert.equal(result.output, output + '\n[Harness Notice] Consecutive tool errors: 10/20. Change approach now. The run will force-pause at 20 consecutive errors.');
      const persisted = f.normalized[10];
      assert.equal(persisted.success, false);
      assert.equal(persisted.exitCode, 7);
      assert.equal(persisted.toolResult, output);
      assert.equal(persisted.role, mode === 'native' ? 'tool_result' : 'user');
      assert.deepEqual(f.renewals().map(({ reason, remaining, consecutiveErrors }) => [reason, remaining, consecutiveErrors]),
        [['consecutive_errors', 118, 10]]);
    });
  }
});

test('pure discovery cannot admit an oversized native batch, including one that would invoke mcp servers', async (t) => {
  for (const [label, business] of [['business calls', repeat('business-ok', 9)],
    ['delegated discovery and business calls', ['mcp servers', ...repeat('business-ok', 8)]]]) {
    await t.test(label, async () => {
      const f = fixture([['mcp tools harness', ...business]], { maxToolCalls: 8 });
      await f.session.run('Review records');
      assert.deepEqual(f.executions, []);
      assert.equal(f.events.find(({ code }) => code === 'budget_exhausted').remaining, 8);
      assert.equal(f.end().reason, 'budget_exhausted');
      assert.equal(f.results().length, 10);
      assert.deepEqual(f.results().slice(1).map(({ success }) => success), repeat(false, 9));
      assert.equal(f.checkpoints.at(-1).frame.toolCallId, 'call-1-9');
    });
  }
});

test('a denied renewal never admits the oversized business segment that follows it', async (t) => {
  const cases = [
    ['invalid_arguments', [], { maxToolCalls: 8 }, 'mcp call harness renew_tool_budget', 0],
    ['renewal_limit_reached', [renew, ...repeat('business-ok', 64)], { maxToolCalls: 8, limitRenewals: true, maxRenewals: 1 }, renew, 64],
    ['consecutive_errors', repeat('business-exit', 10), { maxToolCalls: 18 }, renew, 10],
  ];
  for (const [reason, prior, settings, command, businessCount] of cases) {
    await t.test(reason, async () => {
      const f = fixture([...prior, [command, ...repeat('business-ok', 9)]], settings);
      await f.session.run('Review records');
      assert.equal(f.executions.length, businessCount);
      assert.equal(f.renewals().at(-1).reason, reason);
      assert.equal(f.renewals().at(-1).addedToolCalls, 0);
      assert.equal(f.events.find(({ code }) => code === 'budget_exhausted').remaining, 8);
      assert.equal(f.end().reason, 'budget_exhausted');
    });
  }
});

test('renewal admission respects provider order and reevaluates a segment after a newly locked renewal', async () => {
  const late = fixture([[...repeat('business-ok', 9), renew]], { maxToolCalls: 8 });
  await late.session.run('Review records');
  assert.equal(late.executions.length, 0);
  assert.deepEqual(late.renewals(), []);
  assert.equal(late.events.find(({ code }) => code === 'budget_exhausted').remaining, 8);

  const locked = fixture([...repeat('business-exit', 9), ['business-exit', renew, ...repeat('business-ok', 9)]],
    { maxToolCalls: 18 });
  await locked.session.run('Review records');
  assert.deepEqual(locked.executions.map(({ input }) => input), repeat('business-exit', 10));
  assert.equal(locked.renewals().at(-1).reason, 'consecutive_errors');
  assert.equal(locked.events.find(({ code }) => code === 'budget_exhausted').remaining, 8);
});

test('a known-invalid renewal between business calls cannot split an oversized batch', async () => {
  const f = fixture([['business-ok', 'mcp call harness renew_tool_budget', ...repeat('business-ok', 8)]],
    { maxToolCalls: 8 });
  await f.session.run('Review records');
  assert.equal(f.executions.length, 0);
  assert.equal(f.events.find(({ code }) => code === 'budget_exhausted').remaining, 8);
});

test('an approved renewal still rejects an oversized successor group before any business execution', async () => {
  const f = fixture([[renew, ...repeat('business-ok', 73)]], { maxToolCalls: 8 });
  await f.session.run('Review records');
  assert.deepEqual(f.renewals().map(({ approved, remaining }) => [approved, remaining]), [[true, 72]]);
  assert.deepEqual(f.executions, []);
  assert.equal(f.events.find(({ code }) => code === 'budget_exhausted').remaining, 72);
  assert.equal(f.end().reason, 'budget_exhausted');
});

test('renewal settings are snapshotted per run and a mixed batch can spend an approved renewal immediately', async () => {
  const f = fixture([...repeat('business-ok', 7), ['business-ok', renew, 'business-ok'], renew,
    undefined, renew, renew], { maxToolCalls: 8 });
  await f.session.run('Review records', {
    emit(event) {
      if (event.type === 'task_start') f.session.setToolBudgetRenewals({ limitRenewals: true, maxRenewals: 1 });
      f.events.push(event);
    },
  });
  assert.deepEqual(f.renewals().map(({ reason, remaining }) => [reason, remaining]), [['approved', 64], ['approved', 127]]);
  assert.equal(f.executions.length, 9);
  await f.session.run('Review another batch');
  assert.deepEqual(f.renewals().slice(2).map(({ reason, renewalsUsed }) => [reason, renewalsUsed]),
    [['approved', 1], ['renewal_limit_reached', 1]]);
});

test('budget exhaustion can occur before the error threshold and remains a separate Product outcome', async () => {
  const f = fixture(repeat('business-exit', 8), { maxToolCalls: 8 });
  await f.session.run('Review records');
  assert.equal(TASK_OUTCOME_REASONS.includes('budget_exhausted'), true);
  assert.equal(f.executions.length, 8);
  assert.equal(f.end().reason, 'budget_exhausted');
  assert.deepEqual(f.notices(), []);
});
