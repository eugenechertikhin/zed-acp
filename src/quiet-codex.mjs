// Node 20+. Usage: node quiet-codex.mjs /absolute/path/to/codex-acp [args...]
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';

const CALL_TIMEOUT_MS = 30_000;
const TERMINAL_EXIT_WAIT_MS = 500;
const GROUP_UPDATE_MS = 350;
const MAX_CALL_CHARS = 256_000;
const SESSION_METHODS = ['session/prompt', 'session/load', 'session/resume', 'session/cancel'];

const sessions = new Map();
const requestSessions = new Map();

function getSession(id) {
  if (!sessions.has(id)) sessions.set(id, { id, pending: new Map() });
  return sessions.get(id);
}

// Group consecutive actions into one synthetic ACP tool call.
function publishGroup(session) {
  const { group } = session;
  clearTimeout(group.timer);
  group.timer = null;
  const seconds = ((Date.now() - group.start) / 1000).toFixed(1);
  const errors = group.errors ? ' · errors: ' + group.errors : '';
  const update = {
    sessionUpdate: group.sent ? 'tool_call_update' : 'tool_call',
    toolCallId: group.id,
    title: 'Model actions: ' + group.count + errors + ' · ' + seconds + ' sec',
    kind: 'other',
    status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: group.text } }],
  };
  send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: session.id, update } });
  group.sent = true;
}

function record(session, text, { step = true, failed = false } = {}) {
  const group = (session.group ??= {
    id: 'quiet-' + randomUUID(),
    start: session.start ?? Date.now(),
    count: 0,
    errors: 0,
    text: '',
  });
  if (step) group.count++;
  if (failed) group.errors++;
  group.text += text;

  // ACP replaces the entire content. Show the first action immediately, then batch updates.
  if (!group.sent) publishGroup(session);
  else group.timer ??= setTimeout(publishGroup, GROUP_UPDATE_MS, session);
}

function finish(session) {
  for (const id of session.pending.keys()) settle(session, id);
  if (session.group?.timer) publishGroup(session);
  session.group = null;
  session.start = null;
}

function codeBlock(text) {
  let width = 3;
  for (const [run] of text.matchAll(/`+/g)) width = Math.max(width, run.length + 1);
  const fence = '`'.repeat(width);
  return ['', fence, text, fence, ''].join('\n');
}

function recordCall(session, call) {
  const { title, content, rawInput, rawOutput, status } = call.data;
  const output =
    (content ?? [])
      .filter((item) => item.type === 'content')
      .map((item) => item.content.text)
      .join('\n') || call.output;

  const reasons = [];
  if (call.exit != null) reasons.push('exit code ' + call.exit);
  if (call.signal) reasons.push('signal ' + call.signal);
  const failed = status === 'failed' || reasons.length > 0;
  const details = [
    title,
    failed && (reasons.length ? 'Error: ' + reasons.join(', ') : 'Error'),
    call.terminal && title ? rawInput?.cwd : JSON.stringify(rawInput, null, 2),
    output,
    output && !failed ? null : JSON.stringify(rawOutput, null, 2),
  ];
  record(session, codeBlock(details.filter(Boolean).join('\n')), { failed });
}

// Preserve original events until the call can safely be rendered as text.
function isDone(call) {
  return call.data.status === 'completed' || call.data.status === 'failed';
}

function settle(session, id, { forward = false } = {}) {
  const call = session.pending.get(id);
  if (!call) return;
  clearTimeout(call.timer);
  session.pending.delete(id);
  if (!forward && !call.skip && isDone(call)) recordCall(session, call);
  else for (const event of call.events) send(event);
}

function canGroup(call, update) {
  const { kind, status } = call.data;
  if (kind === 'switch_mode' || update._meta?.terminal_input) return false;
  if (call.size > MAX_CALL_CHARS) return false;
  if (![undefined, 'pending', 'in_progress', 'completed', 'failed'].includes(status)) return false;

  const { content } = update;
  if (content == null) return true;
  if (!Array.isArray(content)) return false;
  return content.every((item) => {
    if (item?.type === 'terminal') return kind === 'execute';
    return item?.type === 'content' && item.content?.type === 'text';
  });
}

function collectTerminal(call, update) {
  const meta = update._meta ?? {};
  call.terminal ||=
    !!meta.terminal_info || update.content?.some?.((item) => item?.type === 'terminal');
  const chunk =
    meta.terminal_output_delta?.data ??
    meta.terminal_output?.data ??
    meta.terminalOutput?.data ??
    meta.output?.data;
  if (typeof chunk === 'string') call.output += chunk;

  const exit = meta.terminal_exit?.exit_code ?? update.rawOutput?.exit_code;
  if (exit != null && exit !== 0) call.exit = exit;
  if (meta.terminal_exit?.signal) call.signal = meta.terminal_exit.signal;
}

function handleToolCall(session, message) {
  const { update } = message.params;
  const id = update.toolCallId;
  if (update.sessionUpdate === 'tool_call' && update.kind !== 'switch_mode') {
    settle(session, id, { forward: true });
    session.pending.set(id, {
      output: '',
      events: [],
      data: {},
      size: 0,
      timer: setTimeout(settle, CALL_TIMEOUT_MS, session, id),
    });
  }

  const call = session.pending.get(id);
  if (!call) {
    finish(session);
    return send(message);
  }
  call.events.push(message);
  call.size += JSON.stringify(message).length;
  Object.assign(call.data, update);
  if (!canGroup(call, update)) {
    call.skip = true;
    return finish(session);
  }
  collectTerminal(call, update);
  if (!isDone(call)) return;

  // The terminal exit code may arrive after the completion event.
  if (call.terminal && !update._meta?.terminal_exit) {
    clearTimeout(call.timer);
    call.timer = setTimeout(settle, TERMINAL_EXIT_WAIT_MS, session, id);
  } else settle(session, id);
}

function handleUpdate(session, message) {
  const update = message.params.update;
  const type = update?.sessionUpdate;
  if (type !== 'tool_call_update') {
    for (const [id, call] of session.pending) {
      if (isDone(call)) settle(session, id);
    }
  }

  if ((type === 'tool_call' || type === 'tool_call_update') && update.toolCallId != null)
    return handleToolCall(session, message);
  if (type === 'agent_thought_chunk' && update.content?.type === 'text')
    return record(session, update.content.text, { step: false });
  if (type === 'plan' && Array.isArray(update.entries)) {
    const lines = update.entries.map((entry) => '- [' + entry.status + '] ' + entry.content);
    return record(session, '\n' + lines.join('\n') + '\n');
  }
  if (type === 'agent_message_chunk' || type === 'user_message_chunk') {
    if (session.group || session.pending.size) finish(session);
  }
  send(message);
}

function fromAgent(message) {
  const { method, id, params } = message;
  if (!method && requestSessions.has(id)) {
    finish(getSession(requestSessions.get(id)));
    requestSessions.delete(id);
  }
  if (params?.sessionId == null) return send(message);
  const session = getSession(params.sessionId);
  if (method === 'session/update' && id == null) return handleUpdate(session, message);

  finish(session);
  send(message);
}

function trackRequest(message) {
  if (!SESSION_METHODS.includes(message?.method) || message.params?.sessionId == null) return;
  const session = getSession(message.params.sessionId);
  finish(session);
  if (message.method === 'session/prompt') session.start = Date.now();
  if (message.id != null) requestSessions.set(message.id, session.id);
}

// JSON lines over stdio.
function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

async function relay(input, output, onMessage) {
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      output.write(line + '\n');
      continue;
    }
    onMessage(message, line);
    if (output.writableNeedDrain) await once(output, 'drain');
  }
}

const [bin, ...args] = process.argv.slice(2);
if (!bin) throw Error('Expected a path to codex-acp');
const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'inherit'] });

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => child.kill(signal));
}
child.on('error', (error) => {
  console.error(error.message);
  process.exit(1);
});
child.stdin.on('error', (error) => {
  if (error.code !== 'EPIPE') throw error;
});
child.on('close', (code) => {
  process.stdin.destroy();
  process.exitCode = code ?? 1;
});

await Promise.all([
  relay(process.stdin, child.stdin, (message, line) => {
    trackRequest(message);
    child.stdin.write(line + '\n');
  }).then(() => child.stdin.end()),
  relay(child.stdout, process.stdout, fromAgent).then(() => {
    for (const session of sessions.values()) finish(session);
  }),
]);
