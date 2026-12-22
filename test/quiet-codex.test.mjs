import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const proxy = fileURLToPath(new URL('../src/quiet-codex.mjs', import.meta.url));
const update = (data, sessionId = 's') => ({
  jsonrpc: '2.0',
  method: 'session/update',
  params: { sessionId, update: data },
});
const call = (id, fields = {}) =>
  update({
    sessionUpdate: 'tool_call',
    toolCallId: id,
    title: id,
    kind: 'execute',
    status: 'completed',
    ...fields,
  });
const change = (id, fields) =>
  update({ sessionUpdate: 'tool_call_update', toolCallId: id, ...fields });
const text = (value) => ({ type: 'content', content: { type: 'text', text: value } });
const body = (msg) => msg.params.update.content[0].content.text;

// Use a local echo process as the ACP agent, exercising both stdio pipes.
function run(...messages) {
  const result = spawnSync(
    process.execPath,
    [proxy, process.execPath, '-e', 'process.stdin.pipe(process.stdout)'],
    {
      input: messages.map((m) => JSON.stringify(m) + '\n').join(''),
      encoding: 'utf8',
      timeout: 5000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

test('rapid calls share one group and the last update contains all results', () => {
  const out = run(call('one'), call('two'), call('three'));
  assert.equal(out.length, 2);
  const [first, last] = out.map((m) => m.params.update);
  assert.equal(first.sessionUpdate, 'tool_call');
  assert.equal(last.sessionUpdate, 'tool_call_update');
  assert.equal(first.toolCallId, last.toolCallId);
  assert.match(last.title, /Действия модели: 3/);
  assert.match(body(out[1]), /one.*two.*three/s);
});

for (const type of ['agent_message_chunk', 'user_message_chunk']) {
  test(type + ' ends the group and stays visible', () => {
    const question = update({ sessionUpdate: type, content: text('Продолжить?').content });
    const [a, q, b] = run(call('one'), question, call('two'));
    assert.deepEqual(q, question);
    assert.notEqual(a.params.update.toolCallId, b.params.update.toolCallId);
    assert.doesNotMatch(body(b), /one/);
  });
}

test('failed calls, nonzero exits and signals retain diagnostic details', () => {
  const out = run(
    call('read', { kind: 'read', status: 'failed', content: [text('no file')] }),
    call('build', { status: 'in_progress', _meta: { terminal_info: {} } }),
    change('build', {
      _meta: { terminal_output_delta: { data: 'bad input' }, terminal_exit: { exit_code: 2 } },
    }),
    change('build', { status: 'failed' }),
    call('stop', { _meta: { terminal_exit: { signal: 'SIGTERM' } } }),
    call('next'),
  );
  assert.equal(out.length, 2);
  assert.match(out[1].params.update.title, /Действия модели: 4 · ошибок: 3/);
  assert.match(body(out[1]), /no file.*код выхода 2.*bad input.*SIGTERM.*next/s);
});

test('raw exit code survives a successful ACP status', () => {
  const [msg] = run(call('grep', { rawOutput: { exit_code: 1 }, content: [text('no matches')] }));
  assert.match(msg.params.update.title, /ошибок: 1/);
  assert.match(body(msg), /код выхода 1.*no matches/s);
});

test('interactive and structured events pass through unchanged', () => {
  const events = [
    call('mode', { kind: 'switch_mode' }),
    call('edit', { kind: 'edit', content: [{ type: 'diff', path: '/tmp/x', newText: 'new' }] }),
    call('image', {
      content: [
        { type: 'content', content: { type: 'image', data: 'AA==', mimeType: 'image/png' } },
      ],
    }),
    call('input', { _meta: { terminal_input: {} } }),
    call('large', { content: [text('x'.repeat(256000))] }),
    call('pending', { status: 'pending' }),
    { jsonrpc: '2.0', id: 7, method: 'session/request_permission', params: { sessionId: 's' } },
    { jsonrpc: '2.0', id: 8, error: { code: -32603, message: 'internal error' } },
  ];
  assert.deepEqual(run(...events), events);
});

test('plans and thought chunks stay in their own session', () => {
  const thought = (value) =>
    update({ sessionUpdate: 'agent_thought_chunk', content: text(value).content }, 'other');
  const out = run(
    thought('start'),
    call('private'),
    thought(' end'),
    update({ sessionUpdate: 'plan', entries: [{ status: 'pending', content: 'check' }] }, 'other'),
  );
  const last = out.filter((m) => m.params.sessionId === 'other').at(-1);
  assert.match(body(last), /start end.*pending.*check/s);
  assert.doesNotMatch(body(last), /private/);
});

test('prompt response flushes the last update before the next group', () => {
  const prompt = {
    jsonrpc: '2.0',
    id: 42,
    method: 'session/prompt',
    params: { sessionId: 's', prompt: [] },
  };
  const done = { jsonrpc: '2.0', id: 42, result: { stopReason: 'end_turn' } };
  const [echo, first, last, response, next] = run(
    prompt,
    call('one'),
    call('two'),
    done,
    call('three'),
  );
  assert.deepEqual(echo, prompt);
  assert.equal(first.params.update.toolCallId, last.params.update.toolCallId);
  assert.match(body(last), /one.*two/s);
  assert.deepEqual(response, done);
  assert.notEqual(next.params.update.toolCallId, last.params.update.toolCallId);
});

test('terminal exit arriving after completion stays with the failed command', () => {
  const [msg] = run(
    call('build', { content: [{ type: 'terminal', terminalId: 't' }] }),
    change('build', { _meta: { terminal_exit: { exit_code: 127 } } }),
  );
  assert.match(body(msg), /build.*код выхода 127/s);
});

test('a late diff restores all original events in order', () => {
  const events = [
    call('edit', { kind: 'edit', status: 'pending' }),
    change('edit', { status: 'in_progress' }),
    change('edit', { content: [{ type: 'diff', path: '/tmp/x', newText: 'new' }] }),
    change('edit', { status: 'completed' }),
  ];
  assert.deepEqual(run(...events), events);
});

test('a message releases unfinished calls and later updates pass through', () => {
  const events = [
    call('long', { status: 'in_progress' }),
    update({ sessionUpdate: 'agent_message_chunk', content: text('Подождать?').content }),
    change('long', { status: 'completed' }),
  ];
  assert.deepEqual(run(...events), events);
});

test('a code fence in command output stays inside the action', () => {
  const fence = '`'.repeat(4);
  const [result] = run(call('read', { content: [text(fence)] }));
  const outer = '`'.repeat(5);
  assert.equal(body(result), ['', outer, 'read', fence, outer, ''].join('\n'));
});

test('unknown status and orphan updates are forwarded unchanged', () => {
  const events = [call('new', { status: 'unknown' }), change('missing', { status: 'failed' })];
  assert.deepEqual(run(...events), events);
});
