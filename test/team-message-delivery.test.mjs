import test from 'node:test'
import assert from 'node:assert/strict'
import {
  failEndedTaskMessage,
  knownUndeliveredTeamMessage,
  recoverInterruptedTeamMessage,
  teamReportLifecycleNotice,
  teamMessageFailureDisposition,
  undeliveredTeamMessagePredecessor,
} from '../daemon/team-message-delivery.mjs'

test('a disconnected Pi stream remains retryable when no provider write occurred', () => {
  const error = knownUndeliveredTeamMessage('Pi input stream is disconnected')
  assert.deepEqual(teamMessageFailureDisposition({ providerAttempted: true, error }), {
    providerDeliveryStatus: null,
    deliveryStatus: 'pending',
    retryable: true,
  })
})

test('a possibly completed provider write remains uncertain and is never replayed', () => {
  assert.deepEqual(teamMessageFailureDisposition({
    providerAttempted: true,
    error: new Error('tmux write outcome unknown'),
  }), {
    providerDeliveryStatus: 'uncertain',
    deliveryStatus: 'failed',
    retryable: false,
  })
})

test('restart recovery makes an interrupted provider write durably uncertain exactly once', () => {
  const message = {
    providerDeliveryStatus: 'delivering',
    deliveryStatus: 'pending',
    deliveryError: null,
  }
  assert.equal(recoverInterruptedTeamMessage(message), true)
  assert.deepEqual(message, {
    providerDeliveryStatus: 'uncertain',
    deliveryStatus: 'failed',
    deliveryError: 'Provider delivery outcome became uncertain during daemon restart; SAB did not replay this task message.',
  })
  assert.equal(recoverInterruptedTeamMessage(message), false)
})

test('an ended task fails each queued coordinator message once, then leaves it unchanged', () => {
  const ended = 'The task ended before this coordinator message could be delivered.'
  const queued = { id: 'message_a', deliveryStatus: 'pending', deliveryError: null }
  assert.equal(failEndedTaskMessage(queued), true)
  assert.deepEqual(queued, { id: 'message_a', deliveryStatus: 'failed', deliveryError: ended })
  assert.equal(failEndedTaskMessage(queued), false, 'a failed message is final, so a later sweep has nothing to save')
  assert.deepEqual(queued, { id: 'message_a', deliveryStatus: 'failed', deliveryError: ended })

  const authorityLost = { id: 'message_b', deliveryStatus: 'failed', deliveryError: 'The exact active worker session is no longer authoritative.' }
  assert.equal(failEndedTaskMessage(authorityLost), false)
  assert.equal(authorityLost.deliveryError, 'The exact active worker session is no longer authoritative.', 'an earlier reason is kept')

  const unexplained = { id: 'message_c', deliveryStatus: 'failed' }
  assert.equal(failEndedTaskMessage(unexplained), true, 'a failure without its reason is completed once')
  assert.equal(unexplained.deliveryError, ended)
  assert.equal(failEndedTaskMessage(unexplained), false)

  const delivered = { id: 'message_d', deliveryStatus: 'delivered', providerDeliveryStatus: 'delivered' }
  assert.equal(failEndedTaskMessage(delivered), false)
  assert.deepEqual(delivered, { id: 'message_d', deliveryStatus: 'delivered', providerDeliveryStatus: 'delivered' })
  assert.equal(failEndedTaskMessage(null), false)
})

test('repeated sweeps over a cancelled task with many queued messages save only on the first', () => {
  // 2026-12-04: a cancelled task left 111 queued messages; every three-second
  // sweep then rewrote the 38.8 MB state file once per message.
  const messages = Array.from({ length: 111 }, (_, index) => ({
    id: `message_${index}`,
    deliveryStatus: index < 100 ? 'pending' : 'failed',
    deliveryError: index < 100 ? null : 'The exact active worker session is no longer authoritative.',
  }))
  let saves = 0
  const sweep = () => { for (const message of messages) if (failEndedTaskMessage(message)) saves++ }
  sweep()
  assert.equal(saves, 100)
  for (let round = 0; round < 5; round++) sweep()
  assert.equal(saves, 100)
  assert.ok(messages.every(message => message.deliveryStatus === 'failed' && message.deliveryError))
})

test('coordinator messages remain ordered behind every unsettled predecessor', () => {
  const first = { id: 'message-1', deliveryStatus: 'pending', providerDeliveryStatus: null }
  const second = { id: 'message-2', deliveryStatus: 'pending', providerDeliveryStatus: null }
  const task = { messages: [first, second] }
  assert.equal(undeliveredTeamMessagePredecessor(task, first), null)
  assert.equal(undeliveredTeamMessagePredecessor(task, second), first)
  first.deliveryStatus = 'delivered'
  first.providerDeliveryStatus = 'delivered'
  assert.equal(undeliveredTeamMessagePredecessor(task, second), null)
})

test('delayed worker reports require a post-declaration report before release advice', () => {
  assert.match(teamReportLifecycleNotice({
    status: 'awaiting_release', completionRequest: {
      requestId: 'ready', workGeneration: 1, lifecycleVersion: 5,
      requestedAt: new Date(5000).toISOString(),
    },
    pendingGates: [], workGeneration: 1, providerWorkGeneration: 1,
    reports: [{
      workGeneration: 1, lifecycleVersion: 6, observedAt: new Date(6000).toISOString(),
    }], messages: [],
  }), /may release/)
  assert.doesNotMatch(teamReportLifecycleNotice({
    status: 'awaiting_release', completionRequest: {
      requestId: 'ready', workGeneration: 1, lifecycleVersion: 5,
      requestedAt: new Date(5000).toISOString(),
    },
    pendingGates: [], workGeneration: 1, providerWorkGeneration: 1,
    reports: [{
      workGeneration: 1, lifecycleVersion: 7, observedAt: new Date(4000).toISOString(),
    }], messages: [],
  }), /may release/)
  assert.match(teamReportLifecycleNotice({
    status: 'awaiting_release', completionRequest: null, pendingGates: [],
  }), /remains reserved/)
  assert.match(teamReportLifecycleNotice({
    status: 'running', completionRequest: { requestId: 'stale' }, pendingGates: [],
  }), /currently `running`/)
  assert.doesNotMatch(teamReportLifecycleNotice({
    status: 'running', completionRequest: { requestId: 'stale' }, pendingGates: [],
  }), /may release/)
  for (const status of ['completed', 'completed_with_warning', 'failed', 'cancelled']) {
    const notice = teamReportLifecycleNotice({
      status, completionRequest: { requestId: 'stale' }, pendingGates: [],
    })
    assert.match(notice, /no release action is pending/)
    assert.doesNotMatch(notice, /remains reserved|may release/)
  }
})
