import test from 'node:test'
import assert from 'node:assert/strict'
import { TEAM_ACCOUNT_MOVE_TTL_MS, createTeamAccountMoves, teamAccountMoveTarget } from '../daemon/team-account-moves.mjs'

const team = { id: 'team_one', coordinatorChannel: 'CLEAD',
  members: { CLEAD: { role: 'coordinator', alias: 'coordinator' }, CWORK: { role: 'worker', alias: 'builder' } } }
const blocked = reason => Object.assign(new Error('account_switch_blocked'), { blockReason: reason })

function fixture({ enabled = true, outcomes = [] } = {}) {
  let time = Date.parse('2026-01-05T10:00:00Z')
  const sessions = { CLEAD: { id: 'lead-session', channel: 'CLEAD' }, CWORK: { id: 'work-session', channel: 'CWORK' } }
  const state = {}
  const owner = [], switches = [], logs = []
  let saves = 0
  const moves = createTeamAccountMoves({
    state, enabled, now: () => time,
    preview: (session, selector) => {
      if (selector === 'elsewhere') throw new Error('account_outside_group')
      return { id: `acct-${selector}`, email: `${selector}@example.test` }
    },
    resolveTarget: (_team, coordinator, { to, self }) => {
      const channel = self ? coordinator.channel : to === 'builder' ? 'CWORK' : null
      if (!channel) throw new Error('peer_not_found')
      return { channel, alias: team.members[channel].alias, session: sessions[channel] }
    },
    currentTarget: (_record, channel) => sessions[channel] ? { session: sessions[channel] } : { reason: 'it is no longer in the team' },
    ownerSwitch: async (session, selector, options) => {
      switches.push({ channel: session.channel, selector, ...options })
      const next = outcomes.shift()
      if (next instanceof Error) throw next
      return next || { status: 'committed' }
    },
    notifyOwner: async message => { owner.push(message) },
    save: () => { saves++ },
    log: (...args) => logs.push(args.join(' ')),
  })
  return { moves, state, sessions, owner, switches, logs, saves: () => saves, advance: ms => { time += ms } }
}

test('a team account move needs the owner opt-in, one named session and an account', async () => {
  const off = fixture({ enabled: false })
  await assert.rejects(off.moves.request({ team, coordinator: off.sessions.CLEAD, self: true, account: 'second' }),
    { code: 'account_moves_disabled', status: 403 })
  assert.equal(await off.moves.run(), undefined)
  const f = fixture()
  await assert.rejects(f.moves.request({ team, coordinator: f.sessions.CLEAD, account: 'second' }), { code: 'invalid_account_move' })
  await assert.rejects(f.moves.request({ team, coordinator: f.sessions.CLEAD, self: true, to: 'builder', account: 'second' }), { code: 'invalid_account_move' })
  await assert.rejects(f.moves.request({ team, coordinator: f.sessions.CLEAD, self: true, account: ' ' }), { code: 'invalid_account_move' })
  await assert.rejects(f.moves.request({ team, coordinator: f.sessions.CLEAD, self: true, account: 'second', requestId: 'bad id' }), { code: 'invalid_request_id' })
  await assert.rejects(f.moves.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', account: 'elsewhere' }),
    { code: 'account_not_permitted', message: /account_outside_group/ })
  assert.deepEqual(f.state.teamAccountMoves || {}, {}, 'nothing was recorded')
  assert.deepEqual(f.owner, [])
})

test("a coordinator's move of a worker is announced to the owner and waits for the worker's next safe boundary", async () => {
  const f = fixture({ outcomes: [blocked('turn in progress'), blocked('turn in progress'), { status: 'committed' }] })
  const move = await f.moves.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', account: 'second', requestId: 'move-1' })
  assert.equal(move.status, 'pending')
  assert.equal(move.channel, 'CWORK')
  assert.equal(move.account, 'second')
  assert.equal(Object.hasOwn(move, 'email'), false, 'the coordinator sees its own selector, not the account email')
  assert.deepEqual(f.owner, ['🔀 <#CLEAD> asked to move <#CWORK> (`builder`) to second@example.test. ' +
    'It moves once it is idle with nothing pending; the request lapses after 6 h.'])
  assert.deepEqual(await f.moves.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', account: 'second', requestId: 'move-1' }), move,
    'the same request ID returns the same receipt')
  await assert.rejects(f.moves.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', account: 'third', requestId: 'move-1' }),
    { code: 'account_request_conflict' })
  assert.equal(f.owner.length, 1)
  const savedAfterRequest = f.saves()

  await f.moves.run()
  await f.moves.run()
  assert.equal(f.state.teamAccountMoves.CWORK.status, 'pending')
  assert.equal(f.state.teamAccountMoves.CWORK.reason, 'turn in progress')
  assert.equal(f.saves(), savedAfterRequest, 'waiting writes no state')
  assert.deepEqual(f.logs, ['team account move waiting CWORK turn in progress'], 'logged once')
  await f.moves.run()
  assert.equal(f.state.teamAccountMoves.CWORK.status, 'moved')
  assert.deepEqual(f.switches.map(item => [item.channel, item.selector, item.expectedSessionId, item.requestId]), [
    ['CWORK', 'second', 'work-session', 'move-1-1'], ['CWORK', 'second', 'work-session', 'move-1-2'], ['CWORK', 'second', 'work-session', 'move-1-3']])
  assert.equal(f.owner.length, 1, 'the switch itself announces a completed move')
  await f.moves.run()
  assert.equal(f.switches.length, 3, 'a finished request is not run again')
  assert.deepEqual(f.moves.status(team).map(item => [item.channel, item.status]), [['CWORK', 'moved']])
  assert.deepEqual(f.moves.status({ id: 'team_other' }), [])
  f.advance(25 * 3600000)
  await f.moves.run()
  assert.deepEqual(f.state.teamAccountMoves, {}, 'a finished request is forgotten after a day')
})

test('a coordinator queues its own move, which runs once its own turn has ended', async () => {
  const f = fixture({ outcomes: [blocked('turn in progress'), { status: 'committed' }] })
  const move = await f.moves.request({ team, coordinator: f.sessions.CLEAD, self: true, account: 'second' })
  assert.equal(move.channel, 'CLEAD')
  assert.equal(move.alias, 'coordinator')
  assert.match(move.requestId, /^team-move-[0-9a-f-]{36}$/)
  await f.moves.run()
  assert.equal(f.state.teamAccountMoves.CLEAD.status, 'pending')
  await f.moves.run()
  assert.equal(f.state.teamAccountMoves.CLEAD.status, 'moved')
  assert.deepEqual(f.switches.map(item => item.channel), ['CLEAD', 'CLEAD'])
})

test('a team account move lapses after six hours and tells the owner why it never ran', async () => {
  const f = fixture({ outcomes: [blocked('delegated team task in progress')] })
  await f.moves.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', account: 'second' })
  await f.moves.run()
  f.advance(TEAM_ACCOUNT_MOVE_TTL_MS)
  await f.moves.run()
  assert.equal(f.state.teamAccountMoves.CWORK.status, 'expired')
  assert.equal(f.switches.length, 1)
  assert.equal(f.owner.at(-1), "⏳ <#CLEAD>'s request to move <#CWORK> (`builder`) to second@example.test lapsed after 6 h: " +
    'delegated team task in progress. Nothing was changed.')
})

test('a team account move ends when its session left, was replaced, or the switch failed', async () => {
  const f = fixture({ outcomes: [new Error('account_handover_uncertain')] })
  await f.moves.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', account: 'second' })
  const workSession = f.sessions.CWORK
  f.sessions.CWORK = { id: 'new-session', channel: 'CWORK' }
  await f.moves.run()
  assert.equal(f.state.teamAccountMoves.CWORK.status, 'failed')
  assert.match(f.owner.at(-1), /no longer applies: its channel now holds another session\. Nothing was changed\.$/)
  f.sessions.CWORK = workSession
  await f.moves.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', account: 'second' })
  delete f.sessions.CWORK
  await f.moves.run()
  assert.match(f.owner.at(-1), /no longer applies: it is no longer in the team\./)
  f.sessions.CWORK = workSession
  await f.moves.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', account: 'second' })
  await f.moves.run()
  assert.equal(f.state.teamAccountMoves.CWORK.status, 'failed')
  assert.equal(f.owner.at(-1), "❌ <#CLEAD>'s request to move <#CWORK> (`builder`) to second@example.test failed: " +
    'account_handover_uncertain. It will not be tried again.')
  await f.moves.run()
  assert.equal(f.switches.length, 1, 'an uncertain switch is never repeated')
})

test('a switch rejected before teardown is tried again ten minutes later, at most three times', async () => {
  const rejected = () => new Error('account_handover_rejected')
  const f = fixture({ outcomes: [rejected(), rejected(), rejected()] })
  await f.moves.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', account: 'second' })
  await f.moves.run()
  await f.moves.run()
  assert.equal(f.switches.length, 1, 'not again before the retry time')
  assert.equal(f.state.teamAccountMoves.CWORK.reason, 'the switch was rejected before teardown')
  f.advance(10 * 60000)
  await f.moves.run()
  f.advance(10 * 60000)
  await f.moves.run()
  assert.equal(f.switches.length, 3)
  assert.equal(f.state.teamAccountMoves.CWORK.status, 'failed')
  assert.match(f.owner.at(-1), /failed: account_handover_rejected\. It will not be tried again\.$/)
})

test('a dormant session keeps the choice for its next resume; a session already there is left alone', async () => {
  const f = fixture({ outcomes: [{ status: 'selected' }, { status: 'unchanged' }] })
  await f.moves.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', account: 'second' })
  await f.moves.run()
  assert.equal(f.state.teamAccountMoves.CWORK.status, 'selected')
  await f.moves.request({ team, coordinator: f.sessions.CLEAD, self: true, account: 'second' })
  await f.moves.run()
  assert.equal(f.state.teamAccountMoves.CLEAD.status, 'unchanged')
  assert.equal(f.owner.at(-1), '🔀 <#CLEAD> already uses second@example.test, as <#CLEAD> asked.')
})

test('a newer request replaces a waiting one, and none starts while its session is being moved', async () => {
  const f = fixture()
  await f.moves.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', account: 'second' })
  await f.moves.request({ team, coordinator: f.sessions.CLEAD, to: 'builder', account: 'third' })
  assert.match(f.owner.at(-1), /to third@example\.test\. .* It replaces the earlier request for this session\.$/)
  await f.moves.run()
  assert.deepEqual(f.switches.map(item => item.selector), ['third'], 'only the newer request ran')

  let release
  const slow = fixture({ outcomes: [new Promise(resolve => { release = resolve })] })
  await slow.moves.request({ team, coordinator: slow.sessions.CLEAD, self: true, account: 'second' })
  await slow.moves.request({ team, coordinator: slow.sessions.CLEAD, to: 'builder', account: 'second' })
  const running = slow.moves.run()
  await assert.rejects(slow.moves.request({ team, coordinator: slow.sessions.CLEAD, self: true, account: 'third' }),
    { code: 'account_move_in_progress' })
  await slow.moves.run() // a second pass while one runs does nothing
  await slow.moves.request({ team, coordinator: slow.sessions.CLEAD, to: 'builder', account: 'third' })
  release({ status: 'committed' })
  await running
  assert.deepEqual(slow.switches.map(item => [item.channel, item.selector]), [['CLEAD', 'second']],
    'the request replaced during the pass did not run in it')
  await slow.moves.run()
  assert.deepEqual(slow.switches.map(item => [item.channel, item.selector]), [['CLEAD', 'second'], ['CWORK', 'third']])
})

test('only a session of the team, bound to its channel on this machine and not ended by the owner, can move', () => {
  const state = { channels: { CLEAD: 'lead-session', CWORK: 'work-session', COUT: 'out-session' } }
  const sessions = { CLEAD: { id: 'lead-session', channel: 'CLEAD' }, CWORK: { id: 'work-session', channel: 'CWORK' },
    COUT: { id: 'out-session', channel: 'COUT' } }
  const target = (channel, overrides = {}) => teamAccountMoveTarget(state, team, channel,
    { sessionFor: ch => sessions[ch], isLocal: () => true, ...overrides })
  assert.equal(target('CLEAD').session, sessions.CLEAD, "the coordinator's own session")
  assert.equal(target('CWORK').session, sessions.CWORK)
  assert.deepEqual(target('COUT'), { reason: 'it is no longer in the team' })
  assert.deepEqual(target('CWORK', { sessionFor: () => ({ id: 'stale', channel: 'CWORK' }) }), { reason: 'no session is bound to its channel' })
  assert.deepEqual(target('CWORK', { isLocal: () => false }), { reason: 'its session runs on another machine' })
  sessions.CWORK.ownerEndedAt = '2026-01-05T09:00:00Z'
  assert.deepEqual(target('CWORK'), { reason: 'the owner ended it; only the owner resumes it' })
})
