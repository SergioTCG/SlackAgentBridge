import test from 'node:test'
import assert from 'node:assert/strict'
import { createCodexSpawnBootstrap } from '../daemon/codex-spawn-bootstrap.mjs'

const identity = { threadId: 'codex-new', cwd: '/Users/test/Code/project' }
const tmux = 'sab-new-test'

function fixture() {
  let time = 100, completed = false
  const state = { sessions: { old: { id: 'old', provider: 'claude', tmux: 'other-tmux', cwd: '/other', channel: 'old-channel' } }, channels: { 'old-channel': 'old' } }
  const options = { state, now: () => time, startupComplete: () => completed }
  const registry = createCodexSpawnBootstrap(options)
  registry.register(tmux, { cwd: identity.cwd, flags: ['--sandbox=workspace-write'], channel: 'origin' })
  function bind() {
    const session = { id: identity.threadId, provider: 'codex', tmux, cwd: identity.cwd, channel: 'new-channel' }
    state.sessions[session.id] = session
    state.channels[session.channel] = session.id
  }
  return { state, registry, options, bind, finish: () => { completed = true }, expire: () => { time += 60_000 } }
}

test('Slack launch creates exactly one Codex binding and leaves the originating Claude channel unchanged', async () => {
  const f = fixture(), old = structuredClone(f.state.sessions.old)
  let calls = 0
  const accept = async record => {
    calls++
    record.validate()
    assert.deepEqual(record.flags, ['--sandbox=workspace-write'])
    f.bind(); f.finish()
  }
  assert.equal(await f.registry.acceptCodexBootstrap(identity, tmux, accept), 'accepted')
  assert.equal(await f.registry.acceptCodexBootstrap(identity, tmux, accept), 'duplicate')
  assert.equal(calls, 1)
  assert.deepEqual(f.state.sessions.old, old)
  assert.equal(f.state.channels['old-channel'], 'old')
  assert.equal(f.state.channels['new-channel'], identity.threadId)
})

test('wrong directory, terminal, colliding identity, expired and restarted claims cannot adopt another session', async () => {
  const f = fixture(), before = structuredClone(f.state)
  const reject = async () => assert.fail('must not call the hook')
  assert.equal(await f.registry.acceptCodexBootstrap({ ...identity, cwd: '/other' }, tmux, reject), 'forbidden')
  assert.equal(await f.registry.acceptCodexBootstrap(identity, 'unrelated', reject), 'ignore')
  assert.equal(await f.registry.acceptCodexBootstrap({ ...identity, threadId: 'old' }, tmux, reject), 'forbidden')
  assert.equal(await createCodexSpawnBootstrap(f.options).acceptCodexBootstrap(identity, tmux, reject), 'ignore')
  f.expire()
  assert.equal(await f.registry.acceptCodexBootstrap(identity, tmux, reject), 'ignore')
  assert.deepEqual(f.state, before)
})

test('a concurrent conflicting root identity cannot steal the pending terminal', async () => {
  const f = fixture()
  let release, calls = 0
  const waiting = new Promise(resolve => { release = resolve })
  const first = f.registry.acceptCodexBootstrap(identity, tmux, async record => {
    calls++; await waiting; record.validate(); f.bind(); f.finish()
  })
  const second = f.registry.acceptCodexBootstrap({ ...identity, threadId: 'intruder' }, tmux, async () => { calls++ })
  const third = f.registry.acceptCodexBootstrap(identity, tmux, async () => { calls++ })
  release()
  assert.deepEqual(await Promise.all([first, second, third]), ['accepted', 'forbidden', 'duplicate'])
  assert.equal(calls, 1)
})

test('a racing native hook uses the same binding; partial metadata remains retryable', async () => {
  const f = fixture()
  f.bind()
  assert.equal(f.registry.registered(tmux), false)
  assert.equal(await f.registry.acceptCodexBootstrap(identity, tmux, async () => {}), 'not_ready')
  f.finish()
  assert.equal(f.registry.registered(tmux), true)
  assert.equal(await f.registry.acceptCodexBootstrap(identity, tmux, async () => assert.fail()), 'duplicate')
  assert.equal(await f.registry.acceptCodexBootstrap({ ...identity, threadId: 'other' }, tmux, async () => assert.fail()), 'forbidden')
})

test('direct native startup without any proxy event does not produce a false timeout', () => {
  const f = fixture()
  assert.equal(f.registry.registered(tmux), false)
  f.bind(); f.finish(); f.expire()
  assert.equal(f.registry.registered(tmux), true)
  assert.equal(f.registry.registered('other-tmux'), false)
  f.state.channels['new-channel'] = 'old'
  assert.equal(f.registry.registered(tmux), false)
})

test('late process proof cannot mutate a rebound or cancelled claim; failed proof can retry', async () => {
  const f = fixture()
  await assert.rejects(f.registry.acceptCodexBootstrap(identity, tmux, async () => { throw new Error('proof failed') }), /proof failed/)
  assert.equal(await f.registry.acceptCodexBootstrap(identity, tmux, async record => {
    record.validate(); f.bind(); f.finish()
  }), 'accepted')
  const g = fixture()
  await assert.rejects(g.registry.acceptCodexBootstrap(identity, tmux, async record => {
    g.registry.forget(tmux)
    record.validate()
    assert.fail('cancelled claim must not reach session mutation')
  }), /identity changed/)
})
