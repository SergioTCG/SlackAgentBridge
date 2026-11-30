import test from 'node:test'
import assert from 'node:assert/strict'
import {
  SLACK_UPDATE_TEXT_MAX, channelHasCollaborators, createPayloadAuditUpdater, ensureCoordinatorMessageTargetCard,
  ensureTargetPayloadCard, targetPayloadCardSettled, teamTargetCardSkipped, teamTaskPayloadText, workerStatusCardTask,
} from '../daemon/team-audit.mjs'
import {
  addTeamWorker, claimTeamTaskForSession, createTeam, createTeamTask, replaceQueuedTeamTask,
} from '../daemon/teams.mjs'

// Slack accepts long chat.postMessage text but rejects chat.update text above
// roughly 4,000 characters with msg_too_long.
function fakeSlack({ updateLimit = 4000, failUpdate = null } = {}) {
  const calls = []
  let next = 100
  return {
    calls,
    update: async (channel, ts, text) => {
      calls.push({ op: 'update', channel, ts, text })
      const forced = failUpdate?.({ channel, ts, text })
      if (forced) throw Object.assign(new Error(forced), { data: { error: forced } })
      if (text.length > updateLimit) throw Object.assign(new Error('msg_too_long'), { data: { error: 'msg_too_long' } })
      return { ok: true }
    },
    post: async (channel, payload) => {
      calls.push({ op: 'post', channel, text: payload.text, clientMsgId: payload.client_msg_id })
      return { ts: `${next++}.000100` }
    },
  }
}

function replacedTask(length) {
  const state = { sessions: {}, channels: {} }
  const team = createTeam(state, { id: 'team_t', name: 'lanes', coordinatorChannel: 'C-COORD', createdBy: 'U', now: 1 })
  addTeamWorker(state, team.id, { channel: 'C-WORKER', alias: 'executor-1', now: 2 })
  const { task } = createTeamTask(state, {
    teamId: team.id, sourceChannel: 'C-COORD', sourceSessionId: 'coord', sourceProvider: 'codex',
    target: 'executor-1', text: 'Original instruction.', requestId: 'create', id: 'task_replaced', now: 3,
  })
  task.sourcePayloadSlackTs = '1.000001'
  task.targetPayloadSlackTs = '2.000001'
  task.payloadAuditInstructionVersion = 1
  const revision = 'Revised scope: '.padEnd(length, 'x')
  replaceQueuedTeamTask(state, task.id, { sourceChannel: 'C-COORD', text: revision, requestId: 'replace', now: 4 })
  return { state, task, revision }
}

function updaterFor(slack, clock = { now: 0 }) {
  return createPayloadAuditUpdater({
    update: slack.update, post: slack.post,
    clientId: (task, side) => `${task.id}:${side}`,
    persist: () => {}, now: () => clock.now,
  })
}

test('an oversized replacement is audited by a new card instead of failing forever', async () => {
  const { state, task, revision } = replacedTask(4703)
  assert.ok(teamTaskPayloadText(task, 'source').length > SLACK_UPDATE_TEXT_MAX)
  const slack = fakeSlack()
  const updatePayloadAudit = updaterFor(slack)

  assert.equal(await updatePayloadAudit(task), true)
  assert.equal(task.payloadAuditInstructionVersion, 2)
  const posts = slack.calls.filter(call => call.op === 'post')
  assert.deepEqual(posts.map(call => call.channel), ['C-COORD', 'C-WORKER'])
  assert.ok(posts.every(call => call.text.includes(revision)), 'the full revision is visible in both channels')
  const edits = slack.calls.filter(call => call.op === 'update')
  assert.deepEqual(edits.map(call => call.ts), ['1.000001', '2.000001'], 'the original cards point to the revision')
  assert.ok(edits.every(call => call.text.length < 4000 && /revision 2/.test(call.text)))
  assert.deepEqual(Object.keys(task.payloadRevisionCards), ['source', 'target'])

  // The revised queued task may now be claimed: the dispatch gate is satisfied.
  const worker = { id: 'sid-worker', channel: 'C-WORKER' }
  claimTeamTaskForSession(state, task.id, worker, {
    targetProvider: 'codex', expectedInstructionVersion: 2, expectedAuditInstructionVersion: 2,
  })
  assert.equal(task.status, 'dispatching')

  // Re-running never posts the same revision twice.
  await updatePayloadAudit(task)
  assert.equal(slack.calls.filter(call => call.op === 'post').length, 2)
})

test('a short replacement is still edited in place', async () => {
  const { task, revision } = replacedTask(800)
  const slack = fakeSlack()
  assert.equal(await updaterFor(slack)(task), true)
  assert.deepEqual(slack.calls.map(call => call.op), ['update', 'update'])
  assert.ok(slack.calls.every(call => call.text.includes(revision)))
  assert.equal(task.payloadRevisionCards, undefined)
})

test('a Slack msg_too_long below the local threshold falls back to a revision card', async () => {
  const { task } = replacedTask(1200)
  const slack = fakeSlack({ updateLimit: 1000 })
  assert.equal(await updaterFor(slack)(task), true)
  assert.equal(slack.calls.filter(call => call.op === 'post').length, 2)
  assert.equal(task.payloadAuditInstructionVersion, 2)
})

test('a failed pointer edit is retried without posting the revision again', async () => {
  const { task } = replacedTask(4703)
  let flaky = true
  const slack = fakeSlack({ failUpdate: ({ ts }) => flaky && ts === '2.000001' ? 'ratelimited' : null })
  const clock = { now: 0 }
  const updatePayloadAudit = updaterFor(slack, clock)
  assert.equal(await updatePayloadAudit(task), false)
  assert.equal(task.payloadAuditInstructionVersion, 1, 'a partial update never satisfies the dispatch gate')
  flaky = false
  clock.now += 30_000
  assert.equal(await updatePayloadAudit(task), true)
  assert.equal(slack.calls.filter(call => call.op === 'post').length, 2, 'each side posted its revision once')
})

test('a persistent Slack failure backs off instead of retrying every sweep', async () => {
  const { task } = replacedTask(800)
  const slack = fakeSlack({ failUpdate: () => 'channel_not_found' })
  const clock = { now: 0 }
  const updatePayloadAudit = updaterFor(slack, clock)
  // The reconciler sweeps every 3 s; before the fix each sweep called Slack.
  for (let elapsed = 0; elapsed <= 10 * 60_000; elapsed += 3000) {
    clock.now = elapsed
    assert.equal(await updatePayloadAudit(task), false)
  }
  const attempts = slack.calls.length / 2
  assert.ok(attempts <= 6, `10 minutes of sweeps made ${attempts} attempts, not 200`)
  assert.equal(task.payloadAuditInstructionVersion, 1)

  // A newer revision is tried at once, and success clears the backoff.
  replaceQueuedTeamTask({ teamTasks: { [task.id]: task }, teams: {} }, task.id, {
    sourceChannel: 'C-COORD', text: 'A different revision.', requestId: 'replace-2', now: 5,
  })
  const working = fakeSlack()
  const recovered = createPayloadAuditUpdater({
    update: working.update, post: working.post, clientId: () => 'id', persist: () => {}, now: () => clock.now,
  })
  assert.equal(await recovered(task), true)
  assert.equal(task.payloadAuditInstructionVersion, 3)
})

test('a missing card fails and the recorded version is the one that was rendered', async () => {
  const missing = replacedTask(800).task
  missing.targetPayloadSlackTs = null
  assert.equal(await updaterFor(fakeSlack())(missing), false)
  assert.equal(missing.payloadAuditInstructionVersion, 1)

  const { task } = replacedTask(800)
  const slack = fakeSlack({
    // A concurrent replacement lands while the first card is being edited.
    failUpdate: ({ ts }) => { if (ts === '1.000001') task.instructionVersion = 3; return null },
  })
  assert.equal(await updaterFor(slack)(task), true)
  assert.equal(task.payloadAuditInstructionVersion, 2, 'the newer revision stays unaudited')
})

// A worker channel can include collaborators from outside the team. Its copies
// of the coordinator's task and message cards are skipped; the coordinator's
// channel keeps them, and a channel without collaborators keeps its copies.
function newTask({ collaborators = null } = {}) {
  const state = { sessions: {}, channels: {}, whitelist: {} }
  if (collaborators) state.whitelist['C-WORKER'] = collaborators
  const team = createTeam(state, { id: 'team_g', name: 'lanes', coordinatorChannel: 'C-COORD', createdBy: 'U', now: 1 })
  addTeamWorker(state, team.id, { channel: 'C-WORKER', alias: 'executor-1', now: 2 })
  const { task } = createTeamTask(state, {
    teamId: team.id, sourceChannel: 'C-COORD', sourceSessionId: 'coord', sourceProvider: 'codex',
    target: 'executor-1', text: 'Instruction meant for the worker alone.', requestId: 'create', id: 'task_cards', now: 3,
  })
  return { state, task }
}

function cardHarness(state, task) {
  const slack = fakeSlack()
  let saves = 0
  return {
    slack,
    saves: () => saves,
    args: { state, task, post: slack.post, clientId: (t, side) => `${t.id}:${side}`, persist: () => { saves++ } },
  }
}

test('collaborators are read from the channel whitelist', () => {
  assert.equal(channelHasCollaborators({ whitelist: { C1: { U1: 'Guest' } } }, 'C1'), true)
  assert.equal(channelHasCollaborators({ whitelist: { C1: { U1: 'Guest' } } }, 'C2'), false)
  assert.equal(channelHasCollaborators({ whitelist: { C1: {} } }, 'C1'), false)
  assert.equal(channelHasCollaborators({}, 'C1'), false)
  assert.equal(channelHasCollaborators(undefined, 'C1'), false)
})

test('collaborators an automation will invite count before they are invited', () => {
  const pending = { whitelist: {}, automations: { k: { channelId: 'C1', collaborators: [{ userId: 'U1', status: 'pending' }] } } }
  assert.equal(channelHasCollaborators(pending, 'C1'), true)
  assert.equal(channelHasCollaborators(pending, 'C2'), false)
  assert.equal(channelHasCollaborators({ automations: { k: { channelId: 'C1', collaborators: [] } } }, 'C1'), false)
  const unbound = { automations: { k: { channelId: null, collaborators: [{ userId: 'U1', status: 'pending' }] } } }
  assert.equal(channelHasCollaborators(unbound, null), false, 'an automation without a channel yet matches no channel')
  assert.equal(channelHasCollaborators(unbound, undefined), false)
})

test('the worker status card leaves out error and warning text where the task card is withheld', () => {
  const guarded = newTask({ collaborators: { 'U-GUEST': 'Guest' } })
  guarded.task.error = 'Cancelled for a reason in the coordinator\'s words.'
  guarded.task.warning = 'A warning in the coordinator\'s words.'
  const view = workerStatusCardTask(guarded.state, guarded.task)
  assert.notEqual(view, guarded.task, 'the card text is rendered from a copy')
  assert.equal(view.error, null)
  assert.equal(view.warning, null)
  assert.equal(view.id, guarded.task.id)
  assert.equal(view.status, guarded.task.status)
  assert.equal(guarded.task.error, 'Cancelled for a reason in the coordinator\'s words.', 'the task keeps its error')

  // A recorded skip keeps the card short after the collaborators leave.
  guarded.task.targetPayloadSkipped = true
  delete guarded.state.whitelist['C-WORKER']
  assert.equal(workerStatusCardTask(guarded.state, guarded.task).error, null)

  const open = newTask()
  open.task.error = 'Shown in a channel without collaborators.'
  assert.equal(workerStatusCardTask(open.state, open.task), open.task)
})

test('a worker channel with collaborators gets no copy of the task instruction card', async () => {
  const { state, task } = newTask({ collaborators: { 'U-GUEST': 'Guest' } })
  const harness = cardHarness(state, task)
  await ensureTargetPayloadCard(harness.args)
  assert.deepEqual(harness.slack.calls, [], 'nothing is posted in the worker channel')
  assert.equal(task.targetPayloadSkipped, true)
  assert.equal(task.targetPayloadSlackTs, null)
  assert.equal(harness.saves(), 1, 'the skip is saved, so a restart does not post it later')
  assert.equal(targetPayloadCardSettled(task), true, 'dispatch does not wait for a card that is never posted')

  // The skip holds for this task even after the collaborators leave.
  delete state.whitelist['C-WORKER']
  await ensureTargetPayloadCard(harness.args)
  assert.deepEqual(harness.slack.calls, [])
  assert.equal(teamTargetCardSkipped(state, task), true)
})

test('a worker channel without collaborators still gets the full task instruction card', async () => {
  const { state, task } = newTask()
  const harness = cardHarness(state, task)
  assert.equal(targetPayloadCardSettled(task), false)
  await ensureTargetPayloadCard(harness.args)
  assert.equal(harness.slack.calls.length, 1)
  const [card] = harness.slack.calls
  assert.equal(card.channel, 'C-WORKER')
  assert.equal(card.text, teamTaskPayloadText(task, 'target'))
  assert.match(card.text, /Instruction meant for the worker alone\./)
  assert.equal(card.clientMsgId, 'task_cards:target-payload')
  assert.equal(task.targetPayloadSlackTs, '100.000100')
  assert.equal(task.targetPayloadSkipped, undefined)
  assert.equal(targetPayloadCardSettled(task), true)
  assert.equal(teamTargetCardSkipped(state, task), false)

  await ensureTargetPayloadCard(harness.args)
  assert.equal(harness.slack.calls.length, 1, 'the card is posted once')
})

test('a coordinator message reaches the worker channel only when it has no collaborators', async () => {
  const guarded = newTask({ collaborators: { 'U-GUEST': 'Guest' } })
  const guardedMessage = { id: 'msg_1', text: 'Follow-up meant for the worker alone.', targetSlackTs: null }
  const first = cardHarness(guarded.state, guarded.task)
  await ensureCoordinatorMessageTargetCard({ ...first.args, message: guardedMessage })
  assert.deepEqual(first.slack.calls, [])
  assert.equal(guardedMessage.targetSlackSkipped, true)
  assert.equal(guardedMessage.targetSlackTs, null)
  assert.equal(first.saves(), 1)
  await ensureCoordinatorMessageTargetCard({ ...first.args, message: guardedMessage })
  assert.deepEqual(first.slack.calls, [], 'a retried delivery does not post it either')

  const open = newTask()
  const openMessage = { id: 'msg_2', text: 'Follow-up for an internal lane.', targetSlackTs: null }
  const second = cardHarness(open.state, open.task)
  await ensureCoordinatorMessageTargetCard({ ...second.args, message: openMessage })
  assert.equal(second.slack.calls.length, 1)
  assert.equal(second.slack.calls[0].channel, 'C-WORKER')
  assert.equal(second.slack.calls[0].text, '📨 *Coordinator message* · `task_cards`\n\nFollow-up for an internal lane.')
  assert.equal(second.slack.calls[0].clientMsgId, 'task_cards:msg_2:target')
  assert.equal(openMessage.targetSlackTs, '100.000100')
  assert.equal(openMessage.targetSlackSkipped, undefined)
  await ensureCoordinatorMessageTargetCard({ ...second.args, message: openMessage })
  assert.equal(second.slack.calls.length, 1, 'the card is posted once')
})

test('a revision for a worker channel with collaborators edits only the coordinator card', async () => {
  const skipping = (slack, state) => createPayloadAuditUpdater({
    update: slack.update, post: slack.post, clientId: (task, side) => `${task.id}:${side}`,
    persist: () => {}, now: () => 0, skipTarget: task => teamTargetCardSkipped(state, task),
  })
  // The worker card was never posted.
  const never = replacedTask(800)
  never.task.targetPayloadSlackTs = null
  never.task.targetPayloadSkipped = true
  const first = fakeSlack()
  assert.equal(await skipping(first, never.state)(never.task), true, 'the revision is settled without a worker card')
  assert.deepEqual(first.calls.map(call => [call.op, call.channel]), [['update', 'C-COORD']])
  assert.ok(first.calls[0].text.includes(never.revision))
  assert.equal(never.task.payloadAuditInstructionVersion, 2)
  claimTeamTaskForSession(never.state, never.task.id, { id: 'sid-worker', channel: 'C-WORKER' }, {
    targetProvider: 'codex', expectedInstructionVersion: 2, expectedAuditInstructionVersion: 2,
  })
  assert.equal(never.task.status, 'dispatching', 'the revised task can still be dispatched')

  // The worker card was posted before collaborators joined: it is left as it was,
  // and an oversized revision is not posted there either.
  const earlier = replacedTask(4703)
  earlier.state.whitelist = { 'C-WORKER': { 'U-GUEST': 'Guest' } }
  const second = fakeSlack()
  assert.equal(await skipping(second, earlier.state)(earlier.task), true)
  assert.ok(second.calls.every(call => call.channel === 'C-COORD'), 'nothing is posted or edited in the worker channel')
  assert.deepEqual(Object.keys(earlier.task.payloadRevisionCards), ['source'])
})
