import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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

test('a claim that has not finished keeps its terminal for its own thread', async () => {
  const f = fixture()
  assert.equal(await f.registry.acceptCodexBootstrap(identity, tmux, async () => {}), 'not_ready')
  assert.equal(await f.registry.acceptCodexBootstrap({ ...identity, threadId: 'other' }, tmux, async () => assert.fail()), 'forbidden')
})

test('a terminal or channel that belongs to another session is never taken over', async () => {
  const f = fixture()
  f.bind(); f.finish()
  assert.equal(await f.registry.acceptCodexBootstrap({ ...identity, threadId: 'other' }, tmux, async () => assert.fail()), 'forbidden')
  f.state.channels['new-channel'] = 'old'
  assert.equal(await f.registry.acceptCodexBootstrap(identity, tmux, async () => assert.fail()), 'forbidden')
})

test('a terminal is registered once, and expired launches make room for new ones', () => {
  const f = fixture(), launch = { cwd: identity.cwd, flags: [], channel: 'origin' }
  assert.throws(() => f.registry.register(tmux, launch), /Too many pending/)
  for (let n = 1; n < 128; n++) f.registry.register(`${tmux}-${n}`, launch)
  assert.throws(() => f.registry.register('one-more', launch), /Too many pending/)
  f.expire()
  f.registry.register('one-more', launch)
})

test('the folder may be typed through a link or in another case', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'sab-codex-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const real = path.join(root, 'Project'), linked = path.join(root, 'linked'), lower = path.join(root, 'project')
  fs.mkdirSync(real)
  fs.symlinkSync(real, linked)
  for (const typed of [real, linked, ...(fs.existsSync(lower) ? [lower] : [])]) { // only where case is ignored
    const { options } = fixture(), registry = createCodexSpawnBootstrap(options)
    registry.register(tmux, { cwd: typed, flags: [], channel: 'origin' })
    assert.equal(await registry.acceptCodexBootstrap({ ...identity, cwd: real }, tmux, async () => {}), 'not_ready', typed)
    assert.equal(await registry.acceptCodexBootstrap({ ...identity, cwd: root }, tmux, async () => assert.fail()), 'forbidden')
  }
})

test('a session the native hook registered under another thread needs no notice', async () => {
  const f = fixture()
  assert.equal(await f.registry.acceptCodexBootstrap({ ...identity, threadId: 'first' }, tmux, async () => {}), 'not_ready')
  f.bind(); f.finish()
  assert.equal(f.registry.registered(tmux), true)
  f.state.sessions[identity.threadId].tmux = 'elsewhere'
  assert.equal(f.registry.registered(tmux), false)
})

// The daemon's own launch code, run against fakes.
const daemon = fs.readFileSync(new URL('../daemon/daemon.mjs', import.meta.url), 'utf8')
async function launch(provider, { registered = false, spawn = async () => {}, up = true } = {}) {
  const events = [], timers = [], pending = new Map()
  const deps = {
    process: { env: { HOME: '/Users/test' } }, path, fs: { existsSync: () => true }, isPathWithin: () => true, normalizeProvider: value => value,
    accountPools: { enforcing: false }, defaultNewFlags: () => [], normalizeRemoteLaunchFlags: (value, flags) => flags, state: { control: 'CONTROL' },
    crypto: { randomBytes: () => Buffer.from('abc') }, pendingSpawnChannels: new Map(), newSessionLaunchAccount: () => null,
    spawnNotice: () => ({ channel: 'spawning', owner: null }), providerCommand: value => value, postOwnerNotice: async () => {},
    post: async (channel, text) => { events.push(['post', channel, text]) }, log: (...line) => events.push(['log', line[0]]),
    codexSpawnBootstrap: {
      register(name, record) { pending.set(name, record); events.push(['register', name, record]) },
      registered: () => registered,
      forget(name) { const record = pending.get(name); pending.delete(name); return record },
    },
    executionNodes: { spawn: async (node, options) => { events.push(['spawn', options.tmuxName]); return spawn() }, tmuxAlive: async () => up },
    LOCAL_NODE_ID: 'local', sleep: async () => {}, slackCommand: (value, command) => `/sab-${command} ${value}`,
    setTimeout: (run, ms) => { timers.push({ run, ms }); return { unref() {} } },
  }
  const source = /^async function spawnNew\([\s\S]*?^}$/m.exec(daemon)[0]
  const spawnNew = new Function('deps', `const { ${Object.keys(deps).join(', ')} } = deps\n${source}\nreturn spawnNew`)(deps)
  const error = await spawnNew('ORIGIN', '/Users/test/Code/project', ['--sandbox=read-only'], provider).then(() => null, reason => reason)
  return { events, timers, pending, error, posts: () => events.filter(([kind]) => kind === 'post').slice(1) }
}

test('a Codex launch from Slack is registered before it starts, and reported when nothing came of it', async () => {
  const l = await launch('codex')
  const [register, spawned] = ['register', 'spawn'].map(kind => l.events.findIndex(event => event[0] === kind))
  assert.ok(register >= 0 && register < spawned)
  assert.equal(l.events[register][1], l.events[spawned][1], 'under the name of its terminal')
  assert.deepEqual(l.events[register][2], { cwd: '/Users/test/Code/project', flags: ['--sandbox=read-only'], channel: 'ORIGIN' })
  assert.deepEqual(l.timers.map(timer => timer.ms), [60_000])
  assert.deepEqual(l.posts(), [])
  l.timers[0].run()
  assert.equal(l.posts().length, 1)
  assert.equal(l.posts()[0][1], 'ORIGIN')
  assert.match(l.posts()[0][2], /^⚠️ Codex started but did not register a Slack session within 60 seconds\./)
  assert.equal(l.pending.size, 0)
})

test('a launch that registered, failed or never came up gets no late notice, and keeps no claim', async () => {
  const fine = await launch('codex', { registered: true })
  fine.timers[0].run()
  assert.deepEqual(fine.posts(), [])
  assert.equal(fine.pending.size, 0)

  const failed = await launch('codex', { spawn: async () => { throw new Error('no terminal') } })
  assert.equal(failed.error?.message, 'no terminal')
  assert.equal(failed.pending.size, 0)
  failed.timers[0].run()
  assert.deepEqual(failed.posts(), [])

  const down = await launch('codex', { up: false })
  assert.equal(down.pending.size, 0)
  down.timers[0].run()
  assert.equal(down.posts().length, 1)
  assert.match(down.posts()[0][2], /did not initialize/)
})

test('only Codex launches are registered', async () => {
  const l = await launch('claude')
  assert.equal(l.events.some(([kind]) => kind === 'register'), false)
  assert.deepEqual(l.timers, [])
})

test('the daemon hands its Slack launches to the bootstrap endpoint', () => {
  const part = pattern => pattern.exec(daemon)?.[0] || assert.fail(`not found: ${pattern}`)
  assert.match(part(/await handleCodexBootstrapHttp\(req, res, url, \{[\s\S]*?\}\)/), /\bspawns: codexSpawnBootstrap\b/)
  const completedSessionStartTmux = new Map([['done', 'sab-one']])
  const options = new Function('createCodexSpawnBootstrap', 'state', 'completedSessionStartTmux',
    `${part(/const codexSpawnBootstrap = createCodexSpawnBootstrap\(\{[\s\S]*?\n\}\)/)}\nreturn codexSpawnBootstrap`)(value => value, 'state', completedSessionStartTmux)
  assert.equal(options.state, 'state')
  assert.equal(options.startupComplete({ id: 'done', tmux: 'sab-one' }), true)
  assert.equal(options.startupComplete({ id: 'done', tmux: 'sab-two' }), false)
  assert.equal(options.startupComplete({ id: 'starting', tmux: 'sab-one' }), false)
})
