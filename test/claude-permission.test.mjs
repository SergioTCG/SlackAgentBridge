import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createPermissionWatch } from '../daemon/claude-permission.mjs'

const daemon = fs.readFileSync(new URL('../daemon/daemon.mjs', import.meta.url), 'utf8')
const SESSION = '00000000-0000-4000-8000-000000000001'
const COMMAND = { command: 'f=$(ls docs); for x in ${(f)f}; do echo "$x"; done', description: 'List the docs' }
// Claude relays the input as JSON with a space after each brace, colon and comma.
const preview = input => JSON.stringify(input, null, 1).replace(/\n\s*/g, ' ')

const called = (id, input = COMMAND) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input }] } })
const result = (id, text = 'done', error = false) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: text, is_error: error, tool_use_id: id }] } })

function fixture(t, { perms = {}, at = 1_000_000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-permission-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const main = path.join(dir, `${SESSION}.jsonl`)
  fs.mkdirSync(path.join(dir, SESSION, 'subagents'), { recursive: true })
  const clock = { now: at }
  const closed = []
  const watchAgain = () => createPermissionWatch({
    perms: () => perms, now: () => clock.now,
    close: (rid, request) => { assert.equal(perms[rid], request); delete perms[rid]; closed.push(rid) },
  })
  const f = {
    dir, main, perms, clock, closed, watch: watchAgain(), watchAgain,
    transcript: agent => agent ? path.join(dir, SESSION, 'subagents', `agent-${agent}.jsonl`) : main,
    write: (agent, ...rows) => fs.appendFileSync(f.transcript(agent), rows.map(row => JSON.stringify(row) + '\n').join('')),
    hook: (id, { agent, input = COMMAND, tool = 'Bash', session = SESSION, ...more } = {}) => f.watch.noteCall({
      hook_event_name: 'PreToolUse', session_id: session, transcript_path: main, tool_name: tool, tool_input: input,
      tool_use_id: id, ...(agent ? { agent_id: agent, agent_type: 'general-purpose' } : {}), ...more,
    }),
    ask: (rid, { input = COMMAND, tool = 'Bash', shown = preview(input), session = SESSION } = {}) => {
      const calls = f.watch.callsFor(session, { request_id: rid, tool_name: tool, description: 'List the docs', input_preview: shown })
      perms[rid] = { pid: 10, channel: 'C1', ts: '1.0', tool, ...(calls.length ? { calls } : {}) }
      return calls
    },
  }
  return f
}

test('a card closes once the exact call it asked about has a result', async t => {
  for (const [name, row] of Object.entries({
    approved: result('toolu_a', 'one\ntwo'),
    declined: result('toolu_a', 'Permission for this tool use was denied.', true),
    'agent stopped': result('toolu_a', "The user doesn't want to proceed with this tool use.", true),
  })) {
    const f = fixture(t)
    f.hook('toolu_a', { agent: 'a1' })
    f.write('a1', called('toolu_a'))
    assert.deepEqual(f.ask('abcde').map(call => [call.id, call.transcript]), [['toolu_a', f.transcript('a1')]])
    await f.watch.sweep()
    assert.deepEqual(f.closed, [], `${name}: still open while the question waits`)
    f.write('a1', row)
    await f.watch.sweep()
    assert.deepEqual(f.closed, ['abcde'], name)
    assert.deepEqual(f.perms, {})
  }
})

test('rows that only mention an open call do not close its card', async t => {
  const f = fixture(t)
  f.hook('toolu_a', { agent: 'a1' })
  f.ask('abcde')
  f.write('a1', called('toolu_a'),
    { type: 'data-flow-records', v: 1, agentId: 'a1', records: [{ tool_use_id: 'toolu_a' }] },
    { type: 'api-request-blob', message: result('toolu_a').message },
    { type: 'user', message: { role: 'user', content: 'toolu_a is still waiting' } },
    result('toolu_b', 'mentions toolu_a'))
  await f.watch.sweep()
  assert.deepEqual(f.closed, [])
  // The main conversation working on is no answer to its agent's question either.
  f.write(null, called('toolu_m'), result('toolu_m'))
  await f.watch.sweep()
  assert.deepEqual(f.closed, [])
})

test('a question of the main conversation closes from its own transcript', async t => {
  const f = fixture(t)
  f.write(null, called('toolu_old'), result('toolu_old'))
  f.hook('toolu_a')
  assert.deepEqual(f.ask('abcde').map(call => call.transcript), [f.main])
  await f.watch.sweep()
  assert.deepEqual(f.closed, [])
  f.write(null, called('toolu_a'), result('toolu_a')) // Claude writes both rows only when it ends
  await f.watch.sweep()
  assert.deepEqual(f.closed, ['abcde'])
})

test('two open questions close one by one, each with its own call', async t => {
  const f = fixture(t)
  const other = { command: 'ls src', description: 'List the sources' }
  f.hook('toolu_a', { agent: 'a1' })
  f.hook('toolu_b', { agent: 'b1', input: other })
  f.ask('first')
  f.ask('other', { input: other })
  f.write('b1', called('toolu_b', other), result('toolu_b'))
  await f.watch.sweep()
  assert.deepEqual(f.closed, ['other'])
  f.write('a1', called('toolu_a'), result('toolu_a'))
  await f.watch.sweep()
  assert.deepEqual(f.closed, ['other', 'first'])
})

test('when two agents ask for the same call, neither card closes before both calls have ended', async t => {
  for (const order of [['a1', 'b1'], ['b1', 'a1']]) {
    const f = fixture(t)
    f.hook('toolu_a1', { agent: 'a1' })
    f.hook('toolu_b1', { agent: 'b1' })
    assert.deepEqual(f.ask('first').map(call => call.id), ['toolu_a1', 'toolu_b1'])
    f.ask('other')
    f.write(order[0], called(`toolu_${order[0]}`), result(`toolu_${order[0]}`))
    await f.watch.sweep()
    assert.deepEqual(f.closed, [], `${order[0]} ended first`)
    f.write(order[1], called(`toolu_${order[1]}`), result(`toolu_${order[1]}`))
    await f.watch.sweep()
    assert.deepEqual(f.closed.sort(), ['first', 'other'])
  }
})

test('a button pressed in Slack while the transcript is read settles the card alone', async t => {
  const f = fixture(t)
  f.hook('toolu_a', { agent: 'a1' })
  f.ask('abcde')
  f.write('a1', called('toolu_a'), result('toolu_a'))
  const sweep = f.watch.sweep()
  delete f.perms.abcde
  await sweep
  assert.deepEqual(f.closed, [])
})

test('an agent that asks again for a call it was just refused closes with the second call', async t => {
  const f = fixture(t)
  f.hook('toolu_a', { agent: 'a1' })
  f.write('a1', called('toolu_a'), result('toolu_a', 'denied', true), { type: 'attachment', text: 'x'.repeat(200_000) })
  f.hook('toolu_b', { agent: 'a1' })
  f.write('a1', called('toolu_b'))
  f.ask('again')
  await f.watch.sweep()
  assert.deepEqual(f.closed, [])
  f.write('a1', result('toolu_b'))
  await f.watch.sweep()
  assert.deepEqual(f.closed, ['again'])
})

test('a call that was just made many times closes with the last one', async t => {
  const f = fixture(t)
  for (let n = 1; n <= 20; n++) {
    f.hook(`toolu_${n}`, { agent: 'a1' })
    f.write('a1', called(`toolu_${n}`), ...(n < 20 ? [result(`toolu_${n}`), { type: 'attachment', text: 'x'.repeat(90_000) }] : []))
  }
  assert.deepEqual(f.ask('abcde').map(call => call.id), Array.from({ length: 16 }, (_, n) => `toolu_${n + 5}`))
  await f.watch.sweep()
  assert.deepEqual(f.closed, [])
  f.write('a1', result('toolu_20'))
  await f.watch.sweep()
  assert.deepEqual(f.closed, ['abcde'])
})

test('a question that fits no recent call keeps its card until Slack answers it', async t => {
  const f = fixture(t)
  f.hook('toolu_a', { agent: 'a1' })
  f.write('a1', called('toolu_a'), result('toolu_a'))
  assert.deepEqual(f.ask('tool', { tool: 'Write' }), [])
  assert.deepEqual(f.ask('input', { input: { command: 'ls' } }), [])
  assert.deepEqual(f.ask('empty', { shown: '' }), [])
  assert.deepEqual(f.ask('session', { session: 'another-session' }), [])
  f.clock.now += 2 * 60_000 + 1
  assert.deepEqual(f.ask('late'), [])
  await f.watch.sweep()
  assert.deepEqual(f.closed, [])
  assert.equal(Object.keys(f.perms).length, 5)
})

test('a long input matches its relayed preview, whole or cut', t => {
  const f = fixture(t)
  const input = { file_path: '/tmp/numbers.txt', content: Array.from({ length: 3000 }, (_, n) => `line ${n}`).join('\n') }
  f.hook('toolu_a', { tool: 'Write', input })
  const whole = preview(input)
  const elided = head => `${whole.slice(0, head)}\n⋯ ${whole.length - head - 1500} code points elided ⋯\n${whole.slice(-1500)}`
  for (const shown of [whole, whole.slice(0, 200), `${whole.slice(0, 200)}…`, `${whole.slice(0, 5000)}...`, elided(2160), elided(300)]) {
    assert.equal(f.ask('abcde', { tool: 'Write', shown }).length, 1, `${shown.length} characters`)
  }
  assert.equal(f.ask('abcde', { tool: 'Write', shown: `${whole.slice(0, 200)}another file` }).length, 0)
})

test('a card survives a daemon restart and closes from the next one', async t => {
  const f = fixture(t)
  f.hook('toolu_a', { agent: 'a1' })
  f.write('a1', called('toolu_a'))
  f.ask('abcde')
  const perms = JSON.parse(JSON.stringify(f.perms))
  const next = fixture(t, { perms })
  await next.watch.sweep()
  assert.deepEqual(next.closed, [])
  f.write('a1', result('toolu_a'))
  await next.watch.sweep()
  assert.deepEqual(next.closed, ['abcde'])
})

test('a result is read only once its line is complete, however long it is', async t => {
  const f = fixture(t)
  f.hook('toolu_a', { agent: 'a1' })
  f.ask('abcde')
  await f.watch.sweep() // the transcript does not exist yet
  const line = Buffer.from(JSON.stringify(result('toolu_a', 'č'.repeat(150_000))) + '\n')
  f.write('a1', called('toolu_a'))
  for (const [from, to] of [[0, 70_001], [70_001, line.length - 1]]) {
    fs.appendFileSync(f.transcript('a1'), line.subarray(from, to))
    await f.watch.sweep()
    assert.deepEqual(f.closed, [])
  }
  fs.appendFileSync(f.transcript('a1'), line.subarray(line.length - 1))
  await f.watch.sweep()
  assert.deepEqual(f.closed, ['abcde'])
})

test('a transcript that has not changed is not read again', async t => {
  const f = fixture(t)
  f.hook('toolu_a', { agent: 'a1' })
  f.write('a1', called('toolu_a'))
  f.ask('abcde')
  const read = t.mock.method(fs, 'createReadStream')
  for (let n = 0; n < 5; n++) await f.watch.sweep()
  assert.equal(read.mock.callCount(), 1)
  f.write('a1', { type: 'attachment' })
  await f.watch.sweep()
  assert.equal(read.mock.callCount(), 2)
  assert.ok(read.mock.calls[1].arguments[1].start > 0, 'and only its new rows are')
})

test('an agent name cannot lead the watch out of the session’s folder', t => {
  const f = fixture(t)
  f.hook('toolu_a', { agent: '../../other/agent' })
  f.hook('toolu_b', { transcript_path: 'relative.jsonl' })
  f.hook('toolu_c', { transcript_path: undefined })
  assert.deepEqual(f.ask('abcde'), [])
})

test('cards of other providers and cards without a known call are left alone', async t => {
  const perms = { codex: { pid: 1, channel: 'C1', provider: 'codex', tool: 'shell' }, old: { pid: 2, channel: 'C2', tool: 'Bash' } }
  const f = fixture(t, { perms })
  await f.watch.sweep()
  assert.deepEqual(f.closed, [])
  assert.deepEqual(Object.keys(perms), ['codex', 'old'])
})

test('the daemon ties a relayed question to its call, and lets the session go when it ends in the terminal', async t => {
  const f = fixture(t)
  const part = pattern => pattern.exec(daemon)?.[0] || assert.fail(`not found: ${pattern}`)
  const updates = [], saves = [], seen = []
  const state = { perms: {} }
  const bridge = new Function('createPermissionWatch', 'state', 'saveState', 'log', 'web', 'setInterval', 'onHook', 'resolveClaudePid', 'sessionByPid', 'postPermissionPrompt', `
    ${part(/function closePermissionCard\([\s\S]*?\n\}\n/)}
    ${part(/const permissionWatch = createPermissionWatch\(\{[\s\S]*?\n\}\)\n/)}
    ${part(/setInterval\(\(\) => permissionWatch\.sweep\(\)[\s\S]*?\.unref\?\.\(\)\n/)}
    ${part(/const hasPendingPerm = .*\n/)}
    return { hasPendingPerm, handle: async (url, req, res) => {
      ${part(/  if \(url\.pathname === '\/hook' && [\s\S]*?\n  \}\n/)}
      ${part(/  if \(url\.pathname === '\/permission-request' && [\s\S]*?\n  \}\n/)}
    } }`)
  let sweep
  const { handle, hasPendingPerm } = bridge(createPermissionWatch, state, () => saves.push(Object.keys(state.perms)), () => {},
    { chat: { update: async update => { updates.push(update) } } },
    run => { sweep = run; return {} },
    hook => { seen.push(hook); return new Promise(() => {}) }, async () => 10, () => ({ id: SESSION, channel: 'C1' }),
    async () => { await new Promise(resolve => setImmediate(resolve)); return '1.0' })
  const post = (pathname, body, headers = {}) => handle(new URL(`http://127.0.0.1${pathname}?ppid=9&tmux=sab-1`),
    { method: 'POST', headers, async * [Symbol.asyncIterator]() { yield JSON.stringify(body) } }, { end() {} })
  const call = id => ({
    hook_event_name: 'PreToolUse', session_id: SESSION, transcript_path: f.main, agent_id: 'a1',
    tool_name: 'Bash', tool_input: COMMAND, tool_use_id: id,
  })
  const question = rid => ({ request_id: rid, tool_name: 'Bash', description: 'List the docs', input_preview: preview(COMMAND) })

  void post('/hook', call('toolu_codex'), { 'x-ccs-provider': 'codex' }) // another provider's hook is no Claude call
  void post('/hook', call('toolu_a'), { 'x-ccs-account-profile': 'work' }) // and is still being handled when the question comes
  await post('/permission-request', question('abcde'))
  assert.deepEqual(seen.map(hook => [hook.tool_use_id, hook.sab_account_profile]), [['toolu_codex', undefined], ['toolu_a', 'work']])
  assert.deepEqual(state.perms.abcde, {
    pid: 10, channel: 'C1', ts: '1.0', tool: 'Bash', calls: [{ id: 'toolu_a', transcript: f.transcript('a1'), offset: 0 }],
  })
  const settled = async () => { await sweep(); await new Promise(resolve => setImmediate(resolve)) }
  f.write('a1', called('toolu_a'))
  await settled()
  assert.equal(hasPendingPerm({ channel: 'C1' }), true, 'an open question still holds the session')

  f.write('a1', result('toolu_a'))
  await settled()
  assert.equal(hasPendingPerm({ channel: 'C1' }), false)
  assert.deepEqual(saves, [['abcde'], []])
  assert.deepEqual(updates.map(({ channel, ts, text }) => ({ channel, ts, text })),
    [{ channel: 'C1', ts: '1.0', text: '⌛ Permission request closed (answered or cancelled in the terminal)' }])
  assert.doesNotMatch(JSON.stringify(updates[0].blocks), /perm_allow|perm_deny/)

  await post('/permission-request', { ...question('fghij'), tool_name: 'Write' }) // fits no call: as before
  assert.deepEqual(state.perms.fghij, { pid: 10, channel: 'C1', ts: '1.0', tool: 'Write' })
})
