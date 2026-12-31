import test from 'node:test'
import assert from 'node:assert/strict'
import { TEAM_COMPACTION_TTL_MS, createTeamCompactions } from '../daemon/team-compactions.mjs'
import { compactCommand } from '../daemon/claude-compaction.mjs'

const team = { id: 'team_one', coordinatorChannel: 'CLEAD', members: {
  CLEAD: { role: 'coordinator', alias: 'coordinator' }, CWORK: { role: 'worker', alias: 'builder' },
  CTEST: { role: 'worker', alias: 'tester' }, CCODEX: { role: 'worker', alias: 'reviewer' } } }

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function fixture({ enabled = true, outcomes = [], inspect = () => null } = {}) {
  let time = Date.parse('2026-01-05T10:00:00Z')
  const sessions = {
    CLEAD: { id: 'lead-session', channel: 'CLEAD' }, CWORK: { id: 'work-session', channel: 'CWORK' },
    CTEST: { id: 'test-session', channel: 'CTEST' }, CCODEX: { id: 'codex-session', channel: 'CCODEX', provider: 'codex' },
  }
  const state = {}
  const blocked = {}
  const posts = [], typed = [], logs = []
  let saves = 0
  const compactions = createTeamCompactions({
    state, enabled, now: () => time,
    resolveTarget: (_team, coordinator, { to, self }) => {
      const channel = self ? coordinator.channel : Object.keys(team.members).find(key => team.members[key].alias === to)
      if (!channel) throw Object.assign(new Error('No unique worker matches that destination.'), { code: 'peer_not_found' })
      return { channel, alias: team.members[channel].alias, session: sessions[channel] }
    },
    currentTarget: (_record, channel) => sessions[channel] ? { session: sessions[channel] } : { reason: 'it is no longer in the team' },
    supported: session => (session.provider || 'claude') === 'claude',
    validate: compactCommand,
    blockReason: session => blocked[session.channel] || null,
    compact: async (session, record, { started }) => {
      const next = outcomes.shift() || { status: 'compacted', preTokens: 412000, postTokens: 31000 }
      if (next.before) throw next.before
      if (next.status === 'hold') return next
      started({ transcriptOffset: 1234 })
      typed.push({ channel: session.channel, command: compactCommand(record.instructions), fenced: compactions.busy(session) })
      if (next.gate) await next.gate
      if (next.after) throw next.after
      return next
    },
    inspect,
    notify: async (channel, message) => { posts.push([channel, message]) },
    save: () => { saves++ },
    log: (...args) => logs.push(args.join(' ')),
  })
  const runAll = async () => { await compactions.run(); await compactions.settled() }
  return { compactions, state, sessions, blocked, posts, typed, logs, runAll, saves: () => saves, advance: ms => { time += ms } }
}

test('a team compaction can be turned off and needs exactly one named Claude session', async () => {
  const off = fixture({ enabled: false })
  await assert.rejects(off.compactions.request({ team, coordinator: off.sessions.CLEAD, self: true }),
    { code: 'compactions_disabled', status: 403 })
  assert.equal(await off.compactions.run(), undefined)
  const f = fixture()
  await assert.rejects(f.compactions.request({ team, coordinator: f.sessions.CLEAD }), { code: 'invalid_compaction' })
  await assert.rejects(f.compactions.request({ team, coordinator: f.sessions.CLEAD, self: true, to: 'builder' }), { code: 'invalid_compaction' })
  await assert.rejects(f.compactions.request({ team, coordinator: f.sessions.CLEAD, self: true, requestId: 'bad id' }), { code: 'invalid_request_id' })
  await assert.rejects(f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', instructions: 'keep @notes.md' }),
    { code: 'invalid_compaction', message: /cannot contain @/ })
  await assert.rejects(f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', instructions: 'x'.repeat(501) }),
    { code: 'invalid_compaction', message: /limited to 500 characters/ })
  await assert.rejects(f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'reviewer' }),
    { code: 'compaction_unsupported', status: 409 })
  await assert.rejects(f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'nobody' }), { code: 'peer_not_found' })
  assert.deepEqual(f.state.teamCompactions || {}, {}, 'nothing was recorded')
  assert.deepEqual(f.posts, [])
})

test("a coordinator's compaction of a worker waits for its safe boundary, fences it and is reported in both channels", async () => {
  const f = fixture()
  const receipt = await f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'builder',
    instructions: ' Keep the open\nreview items. ', requestId: 'compact-1' })
  assert.deepEqual(receipt, { alias: 'builder', status: 'pending', reason: null, instructions: 'Keep the open review items.',
    requestId: 'compact-1', requestedAt: '2026-01-05T10:00:00.000Z', updatedAt: '2026-01-05T10:00:00.000Z',
    expiresAt: '2026-01-05T16:00:00.000Z', startedAt: null, finishedAt: null, preTokens: null, postTokens: null })
  assert.equal(Object.hasOwn(receipt, 'channel'), false, 'a coordinator sees aliases, not channel IDs')
  assert.deepEqual(await f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'builder',
    instructions: 'Keep the open review items.', requestId: 'compact-1' }), receipt, 'the same request ID returns the same receipt')
  await assert.rejects(f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', requestId: 'compact-1' }),
    { code: 'compaction_request_conflict' })
  const savedAfterRequest = f.saves()

  f.blocked.CWORK = 'turn in progress'
  await f.runAll()
  await f.runAll()
  assert.equal(f.state.teamCompactions.CWORK.status, 'pending')
  assert.equal(f.state.teamCompactions.CWORK.reason, 'turn in progress')
  assert.equal(f.saves(), savedAfterRequest, 'waiting writes no state')
  assert.deepEqual(f.logs, ['team compaction waiting CWORK turn in progress'], 'logged once')
  assert.deepEqual(f.typed, [])

  delete f.blocked.CWORK
  await f.runAll()
  assert.deepEqual(f.typed, [{ channel: 'CWORK', command: '/compact Keep the open review items.', fenced: true }],
    'the session is fenced while Claude summarizes')
  assert.equal(f.compactions.busy(f.sessions.CWORK), false, 'and released afterwards')
  const record = f.state.teamCompactions.CWORK
  assert.equal(record.status, 'compacted')
  assert.equal(record.transcriptOffset, 1234)
  assert.deepEqual([record.preTokens, record.postTokens], [412000, 31000])
  assert.equal(f.saves(), savedAfterRequest + 2, 'written when typed and when finished')
  assert.deepEqual(f.posts, [
    ['CWORK', '🗜️ Compacting this conversation, as <#CLEAD> asked. Messages sent meanwhile wait until it is done.'],
    ['CWORK', '🗜️ Compacted this conversation: 412k → 31k tokens.'],
    ['CLEAD', '🗜️ <#CWORK> (`builder`) is compacted: 412k → 31k tokens.'],
  ])
  assert.deepEqual(f.compactions.status(team).map(item => [item.alias, item.status, item.preTokens, item.postTokens]),
    [['builder', 'compacted', 412000, 31000]])
  await f.runAll()
  assert.equal(f.typed.length, 1, 'a finished compaction is never typed again')
})

test("a coordinator's own compaction is typed after its turn and reported only in its channel", async () => {
  const f = fixture({ outcomes: [{ status: 'compacted' }] })
  await f.compactions.request({ team, coordinator: f.sessions.CLEAD, self: true })
  f.blocked.CLEAD = 'turn in progress'
  await f.runAll()
  assert.deepEqual(f.typed, [])
  delete f.blocked.CLEAD
  await f.runAll()
  assert.deepEqual(f.typed.map(item => item.command), ['/compact'])
  assert.deepEqual(f.posts, [
    ['CLEAD', '🗜️ Compacting this conversation, as this session asked. Messages sent meanwhile wait until it is done.'],
    ['CLEAD', '🗜️ Compacted this conversation.'],
  ], 'figures appear only when Claude recorded them')
})

test('a session found not ready just before typing keeps waiting without a state write', async () => {
  const f = fixture({ outcomes: [{ status: 'hold', reason: 'text is typed in its terminal' },
    { before: new Error('tmux is unreachable') }, { status: 'compacted' }] })
  await f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'builder' })
  const saved = f.saves()
  await f.runAll()
  assert.equal(f.state.teamCompactions.CWORK.status, 'pending')
  assert.equal(f.state.teamCompactions.CWORK.reason, 'text is typed in its terminal')
  await f.runAll()
  assert.equal(f.state.teamCompactions.CWORK.reason, 'tmux is unreachable', 'an error before typing is a wait too')
  assert.equal(f.saves(), saved)
  assert.deepEqual(f.posts, [])
  await f.runAll()
  assert.equal(f.state.teamCompactions.CWORK.status, 'compacted')
})

test('a failed or unconfirmed compaction is reported in both channels and never retried', async () => {
  const f = fixture({ outcomes: [{ status: 'failed', reason: 'Claude went back to its prompt without compacting' },
    { status: 'uncertain', reason: 'it had not finished after 30 minutes' }] })
  await f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'builder' })
  await f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'tester' })
  await f.runAll()
  assert.equal(f.state.teamCompactions.CWORK.status, 'failed')
  assert.equal(f.state.teamCompactions.CTEST.status, 'uncertain')
  const failed = '⚠️ The compaction of <#CWORK> (`builder`) failed: Claude went back to its prompt without compacting. It is not tried again.'
  const unconfirmed = '⚠️ The compaction of <#CTEST> (`tester`) did not report back: it had not finished after 30 minutes. It is not tried again.'
  assert.deepEqual(f.posts.filter(([, text]) => text.startsWith('⚠️')).sort(),
    [['CLEAD', failed], ['CLEAD', unconfirmed], ['CTEST', unconfirmed], ['CWORK', failed]].sort())
  await f.runAll()
  assert.equal(f.typed.length, 2, 'neither is typed again')

  const thrown = fixture({ outcomes: [{ after: new Error('tmux went away') }] })
  await thrown.compactions.request({ team, coordinator: thrown.sessions.CLEAD, to: 'builder' })
  await thrown.runAll()
  assert.equal(thrown.state.teamCompactions.CWORK.status, 'failed')
  assert.equal(thrown.state.teamCompactions.CWORK.reason, 'tmux went away')
})

test('compactions of different sessions run side by side; a second request waits for a running one', async () => {
  const first = deferred(), second = deferred()
  const f = fixture({ outcomes: [{ status: 'compacted', gate: first.promise }, { status: 'compacted', gate: second.promise }] })
  await f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'builder' })
  await f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'tester' })
  await f.compactions.run()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(f.typed.map(item => item.channel), ['CWORK', 'CTEST'])
  assert.deepEqual([...f.compactions.sessionIds()].sort(), ['test-session', 'work-session'])
  assert.equal(f.state.teamCompactions.CWORK.status, 'compacting')
  await assert.rejects(f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'builder' }),
    { code: 'compaction_in_progress', status: 409 })
  await f.compactions.run()
  assert.equal(f.typed.length, 2, 'a running compaction is not started again')
  first.resolve()
  second.resolve()
  await f.compactions.settled()
  assert.deepEqual([f.state.teamCompactions.CWORK.status, f.state.teamCompactions.CTEST.status], ['compacted', 'compacted'])
  assert.equal(f.compactions.sessionIds().size, 0)
})

test('a waiting compaction lapses after six hours, and one whose session left no longer applies', async () => {
  const f = fixture()
  await f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'builder' })
  await f.compactions.request({ team, coordinator: f.sessions.CLEAD, to: 'tester' })
  f.blocked.CWORK = 'delegated team task in progress'
  f.sessions.CTEST = { id: 'replacement-session', channel: 'CTEST' }
  await f.runAll()
  assert.equal(f.state.teamCompactions.CTEST.status, 'failed')
  assert.equal(f.state.teamCompactions.CTEST.reason, 'its channel now holds another session')
  f.advance(TEAM_COMPACTION_TTL_MS)
  await f.runAll()
  assert.equal(f.state.teamCompactions.CWORK.status, 'expired')
  assert.deepEqual(f.posts, [
    ['CLEAD', "❌ <#CLEAD>'s request to compact <#CTEST> (`tester`) no longer applies: its channel now holds another session. Nothing was changed."],
    ['CLEAD', "⏳ <#CLEAD>'s request to compact <#CWORK> (`builder`) lapsed after 6 h: delegated team task in progress. Nothing was changed."],
  ])
  assert.deepEqual(f.typed, [])
  f.advance(24 * 3600000 + 1)
  await f.runAll()
  assert.deepEqual(f.state.teamCompactions, {}, 'finished requests are dropped after a day')
})

test('a compaction the bridge typed before it restarted is settled from the transcript, never typed again', async () => {
  const records = { CWORK: { requestId: 'r1', teamId: 'team_one', coordinatorChannel: 'CLEAD', sessionId: 'work-session', alias: 'builder',
    instructions: '', status: 'compacting', transcriptOffset: 1234, requestedAt: 1, updatedAt: 1, expiresAt: Date.parse('2026-01-05T16:00:00Z') },
  CTEST: { requestId: 'r2', teamId: 'team_one', coordinatorChannel: 'CLEAD', sessionId: 'test-session', alias: 'tester',
    instructions: '', status: 'compacting', transcriptOffset: 99, requestedAt: 1, updatedAt: 1, expiresAt: Date.parse('2026-01-05T16:00:00Z') } }
  const inspected = []
  const f = fixture({ inspect: record => {
    inspected.push([record.sessionId, record.transcriptOffset])
    return record.sessionId === 'work-session' ? { preTokens: 300000, postTokens: 20000, durationMs: 1 } : null
  } })
  f.state.teamCompactions = records
  await f.runAll()
  assert.deepEqual(inspected, [['work-session', 1234], ['test-session', 99]])
  assert.equal(records.CWORK.status, 'compacted')
  assert.equal(records.CTEST.status, 'uncertain')
  assert.equal(records.CTEST.reason, 'the bridge restarted while it ran')
  assert.deepEqual(f.typed, [])
  const unconfirmed = '⚠️ The compaction of <#CTEST> (`tester`) did not report back: the bridge restarted while it ran. It is not tried again.'
  assert.deepEqual(f.posts, [
    ['CWORK', '🗜️ Compacted this conversation: 300k → 20k tokens.'],
    ['CLEAD', '🗜️ <#CWORK> (`builder`) is compacted: 300k → 20k tokens.'],
    ['CTEST', unconfirmed],
    ['CLEAD', unconfirmed],
  ])
})
