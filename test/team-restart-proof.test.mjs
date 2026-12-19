import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import * as teams from '../daemon/teams.mjs'
import { taskMaintenancePending } from '../daemon/account-task-maintenance.mjs'
import { targetPayloadCardSettled } from '../daemon/team-audit.mjs'

const daemon = fs.readFileSync(new URL('../daemon/daemon.mjs', import.meta.url), 'utf8')
const between = (from, to) => {
  const start = daemon.indexOf(from), end = daemon.indexOf(to, start)
  assert.ok(start >= 0 && end > start, `not found: ${from}`)
  return daemon.slice(start, end)
}
const STARTED = Date.parse('2026-01-05T10:00:00Z')

// The daemon's own sweep and the step that starts it, on a clock the test moves.
// Two workers were at work when the old daemon stopped, and one task is queued.
function boot() {
  const clock = { now: STARTED }, calls = []
  const task = (id, status) => ({
    id, status, teamId: 'team', targetSessionId: status === 'queued' ? null : `${id}-session`, targetChannel: `C${id.toUpperCase()}`,
    completionPolicy: 'coordinator-release', lifecycleVersion: 1, startedAt: new Date(STARTED - 3600000).toISOString(),
    createdAt: new Date(STARTED - 7200000).toISOString(), expiresAt: new Date(STARTED + 86400000).toISOString(),
  })
  const state = { teams: { team: { id: 'team' } }, teamTasks: { early: task('early', 'running'), late: task('late', 'running'), next: task('next', 'queued') },
    sessions: {}, channels: {} }
  for (const id of ['early', 'late']) {
    state.sessions[`${id}-session`] = { id: `${id}-session`, channel: `C${id.toUpperCase()}`, pid: 42, tmux: `sab-${id}`, teamActiveTaskId: id }
    state.channels[`C${id.toUpperCase()}`] = `${id}-session`
  }
  const nothing = Object.fromEntries(['fireDueTeamSchedules', 'repairDurableTeamBindings', 'saveStateNow', 'noteTeamAvailability', 'stopPoller',
    'clearTeamTurn', 'clearTeamInputReservation', 'persistTeamLifecycle', 'scheduleTeamContinuation', 'discardQueuedTeamTaskPrompt'].map(name => [name, () => {}]))
  let interval
  const deps = { ...teams, ...nothing, taskMaintenancePending, targetPayloadCardSettled, state, log: (...line) => calls.push(line.join(' ')),
    Date: class extends Date { static now() { return clock.now } }, setInterval: run => { interval = run; return {} },
    flushSettledDeferredTeamProviderFinals: async () => new Set(), ensureTeamCompletionDelivery: async () => {}, pidAlive: () => true,
    boundTeamTaskIdFor: session => session.teamActiveTaskId, teamTextArchiver: { sweep() {} },
    dispatchTeamTask: async queued => { calls.push(`dispatch ${queued.id}`) }, ensureTeamTaskAudit: async queued => { calls.push(`send ${queued.id} at once`) } }
  const api = new Function('deps', `const { ${Object.keys(deps).filter(name => name !== 'default').join(', ')} } = deps
    ${between('const TEAM_RECONCILE_MS', 'function recordTeamWorkerProof(')}
    ${between('async function dispatchTeamTask(', '\nfunction ').replace('dispatchTeamTask(', 'sendAtOnce(')}
    ${between('async function reconcileTeamTasks(', 'function matchingContinuationTurn(')}
    return { reconcileTeamTasks, startTeamReconciler, teamTurnProof, sendAtOnce }`)(deps)
  const settled = () => new Promise(resolve => setImmediate(resolve))
  return { ...api, calls, queued: state.teamTasks.next, at: ms => { clock.now = STARTED + ms }, status: () => Object.values(state.teamTasks).map(item => item.status),
    error: id => state.teamTasks[id].error, start: async () => { api.startTeamReconciler(); await settled() }, sweep: async () => { interval(); await settled() } }
}

test('a turn that ends during a long boot does not cost workers that were not looked at yet their tasks', async () => {
  const f = boot()
  f.teamTurnProof.add('early-session') // looked at, and at work
  f.at(18_000)
  await f.reconcileTeamTasks() // what every ended turn asks for
  assert.deepEqual(f.status(), ['running', 'running', 'queued'])
  assert.equal(await f.sendAtOnce(f.queued), false, "a coordinator's new task waits too: a busy worker still looks free")
  assert.deepEqual(f.calls, [])
  f.teamTurnProof.add('late-session')
  f.at(20_000)
  await f.start()
  assert.deepEqual(f.calls, ['dispatch next'], 'the first sweep after it catches up')
  f.at(120_000)
  await f.sweep()
  assert.deepEqual(f.status(), ['running', 'running', 'queued'])
})

test('a worker without a live turn loses its task 15 seconds after the last session was looked at', async () => {
  const f = boot()
  f.teamTurnProof.add('early-session')
  f.at(60_000)
  await f.start()
  f.at(74_999)
  await f.sweep()
  assert.deepEqual(f.status(), ['running', 'running', 'queued'], 'however long the boot took before')
  f.at(75_000)
  await f.sweep()
  assert.deepEqual(f.status(), ['running', 'failed', 'queued'])
  assert.match(f.error('late'), /no live-turn proof returned/)
})
