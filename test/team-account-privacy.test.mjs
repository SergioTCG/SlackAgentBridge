import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  TeamError, addTeamWorker, claimTeamTask, coordinatedTeamForChannel, coordinatorPromptContext, createTeam, createTeamTask,
  isActiveTeamTask, isStandingTeamTask, isWorkerBoundTeamTask, markTeamTaskRunning, publicTeamSchedule, publicTeamTask,
  tasksForChannel, tasksPageForChannel, teamAutoRelease, teamById, teamContext, teamDispatchMode, teamMutationForRequest,
  teamTaskReleaseReady,
} from '../daemon/teams.mjs'
import { providerOf } from '../daemon/providers.mjs'

// Agents read their team tasks and summarize them into channels that can
// include guests, so no team view may carry an account. The sentinels stand
// for every kind of account identifier: emails, registry keys, legacy aliases
// and profile names, as an earlier version could have stored them.
const SOURCE = 'owner@example.test', TARGET = 'spare-owner@example.test'
const ACCOUNT_NAMES = /@example\.test|mainkey|sparekey|sparealias|sentinelprofile/i

const daemon = fs.readFileSync(new URL('../daemon/daemon.mjs', import.meta.url), 'utf8')
const declaration = name => {
  const found = new RegExp(`\\n(?:async )?function ${name}\\([\\s\\S]*?\\n\\}\\n`).exec(daemon)?.[0]
  assert.ok(found, `missing function ${name}`)
  return found
}

function teamWithHandovers() {
  const state = { sessions: {}, channels: {} }
  const team = createTeam(state, { id: 'team_privacy', name: 'Privacy', coordinatorChannel: 'C-LEAD', createdBy: 'U-OWNER', now: 1000 })
  addTeamWorker(state, team.id, { channel: 'C-WORKER', alias: 'worker-1', now: 1100 })
  const { task } = createTeamTask(state, { teamId: team.id, sourceChannel: 'C-LEAD', sourceSessionId: 'lead', sourceProvider: 'claude',
    target: 'worker-1', text: 'Do the work.', requestId: 'privacy-1', id: 'task_privacy', now: 2000 })
  claimTeamTask(state, task.id, { targetSessionId: 'worker-sid', targetProvider: 'claude', now: 3000 })
  markTeamTaskRunning(state, task.id, { now: 4000 })
  // As earlier versions stored them, and what a hand-edited record could hold.
  task.accountHandovers = [
    { at: '2026-11-01T10:00:00.000Z', reason: 'usage_limit', fromAccount: SOURCE, toAccount: TARGET, taskStatus: 'running' },
    { at: '2026-11-02T10:00:00.000Z', reason: 'usage_limit', fromAccount: 'sparealias', toAccount: 'sentinelprofile', taskStatus: 'running',
      account: 'mainkey', email: SOURCE },
    { at: SOURCE, reason: 'sparekey', taskStatus: 'sparealias' },
  ]
  // Sessions hold their account binding; no team view may echo it either.
  state.sessions.lead = { id: 'lead', channel: 'C-LEAD', provider: 'claude', account: 'sparealias', accountKind: 'legacy-claude', pid: 10, tmux: 'sab-lead' }
  state.sessions['worker-sid'] = { id: 'worker-sid', channel: 'C-WORKER', provider: 'claude', account: 'sentinelprofile', accountKind: 'claude-profile',
    pid: 11, tmux: 'sab-worker', teamActiveTaskId: task.id }
  state.channels = { 'C-LEAD': 'lead', 'C-WORKER': 'worker-sid' }
  return { state, team, task }
}

test('a task view shows its worker and its coordinator no account, even from records that stored emails', () => {
  const { task } = teamWithHandovers()
  for (const channel of ['C-WORKER', 'C-LEAD']) {
    const view = publicTeamTask(task, channel)
    assert.doesNotMatch(JSON.stringify(view), ACCOUNT_NAMES, `the ${channel} view names an account`)
    // The keys stay for compatibility and are always null.
    assert.deepEqual(view.accountHandovers, [
      { at: '2026-11-01T10:00:00.000Z', reason: 'usage_limit', fromAccount: null, toAccount: null, taskStatus: 'running' },
      { at: '2026-11-02T10:00:00.000Z', reason: 'usage_limit', fromAccount: null, toAccount: null, taskStatus: 'running' },
      { at: null, reason: null, fromAccount: null, toAccount: null, taskStatus: null },
    ])
  }
  // An entry that is not a record at all is left out, instead of breaking the whole view.
  task.accountHandovers.push(null, 'owner@example.test')
  assert.equal(publicTeamTask(task, 'C-LEAD').accountHandovers.length, 3)
  assert.doesNotMatch(JSON.stringify(publicTeamTask(task, 'C-WORKER')), ACCOUNT_NAMES)
})

test('the inbox and wait views a worker and its coordinator read carry no account', () => {
  const { state, task } = teamWithHandovers()
  for (const channel of ['C-WORKER', 'C-LEAD']) {
    // The daemon's inbox (both cursors) and its task and wait lookups map every task through publicTeamTask.
    const legacy = tasksForChannel(state, channel, { limit: 20 }).map(item => publicTeamTask(item, channel))
    const page = tasksPageForChannel(state, channel, { limit: 20 }).tasks.map(item => publicTeamTask(item, channel))
    assert.deepEqual([legacy.length, page.length], [1, 1])
    assert.doesNotMatch(JSON.stringify([legacy, page, publicTeamTask(task, channel)]), ACCOUNT_NAMES)
  }
  const service = daemon.slice(daemon.indexOf('const teamService = {'), daemon.indexOf('\nconst sessionMeta = new Map()'))
  assert.ok(service.length > 1000, 'missing the team service')
  const exposed = [...service.matchAll(/\btasks?: ([^\n]*)/g)].map(match => match[1])
  assert.ok(exposed.length >= 10)
  for (const value of exposed) assert.match(value, /publicTeamTask\(/, `a team response returns a task without its public view: ${value}`)
  assert.match(service, /async task\(caller, taskId\) \{[\s\S]{0,200}return publicTeamTask\(teamTask\(state, taskId\), session\.channel\)/)
})

test('a usage-limit handover records no account in the task, and drops those an earlier version recorded', () => {
  const { state, task } = teamWithHandovers()
  task.accountHandovers = task.accountHandovers.slice(0, 2)
  const session = state.sessions['worker-sid']
  session.usageLimitPause = { at: 1, accountId: 'acct' }
  const settle = new Function('deps', `const { state, syncAutomationTmux, saveStateNow } = deps\n${declaration('settleUsageLimitHandover')}\n` +
    'return settleUsageLimitHandover')({ state, syncAutomationTmux: () => false, saveStateNow: () => {} })
  settle(session, { journal: { usageLimit: true, taskMaintenance: { taskId: task.id } }, source: { email: SOURCE, key: 'mainkey' },
    target: { email: TARGET, key: 'sparekey' } })
  assert.equal(session.usageLimitPause, undefined)
  assert.doesNotMatch(JSON.stringify(task), ACCOUNT_NAMES, 'the stored task names an account')
  assert.equal(task.accountHandovers.length, 3)
  assert.deepEqual(task.accountHandovers.slice(0, 2), [
    { at: '2026-11-01T10:00:00.000Z', reason: 'usage_limit', taskStatus: 'running' },
    { at: '2026-11-02T10:00:00.000Z', reason: 'usage_limit', taskStatus: 'running' },
  ])
  const latest = task.accountHandovers.at(-1)
  assert.deepEqual(Object.keys(latest).sort(), ['at', 'reason', 'taskStatus'])
  assert.equal(latest.reason, 'usage_limit')
  assert.equal(latest.taskStatus, 'running')
  assert.equal(latest.at, task.updatedAt)
  // The record stays bounded.
  task.accountHandovers = Array.from({ length: 12 }, (_, i) => ({ at: `2026-11-0${(i % 9) + 1}T10:00:00.000Z`, reason: 'usage_limit', fromAccount: SOURCE, taskStatus: 'running' }))
  settle(session, { journal: { taskMaintenance: { taskId: task.id } }, source: { email: SOURCE }, target: { email: TARGET } })
  assert.equal(task.accountHandovers.length, 8)
  assert.doesNotMatch(JSON.stringify(task), ACCOUNT_NAMES)
})

test('team context, peers, tree, prompts, receipts and schedules carry no account', () => {
  const { state, team, task } = teamWithHandovers()
  team.schedules = [{ id: 'sched_1', kind: 'once', nextAt: '2026-12-01T10:00:00.000Z', expiresAt: '2026-12-02T10:00:00.000Z', note: 'check in', occurrences: 0,
    createdAt: '2026-11-28T10:00:00.000Z' }]
  const views = []
  for (const channel of ['C-LEAD', 'C-WORKER']) views.push(teamContext(state, channel), coordinatorPromptContext(state, channel))
  views.push(teamMutationForRequest(state, 'C-LEAD', 'privacy-1'), team.schedules.map(publicTeamSchedule))
  // The daemon's own `sab team context`/`peers` and `sab team tree` builders, over the same sessions.
  const deps = { state, TeamError, teamContext, teamById, isWorkerBoundTeamTask, providerOf, teamDispatchMode, teamAutoRelease,
    coordinatedTeamForChannel, isActiveTeamTask, isStandingTeamTask, teamTaskReleaseReady, publicTeamSchedule,
    sessionByChannel: channel => state.sessions[state.channels[channel]] || null, pidAlive: () => true,
    teamTargetBusyReasons: session => session.teamActiveTaskId ? [`task ${task.status}`] : [], activeTransition: () => null }
  const build = new Function('deps', `const { ${Object.keys(deps).join(', ')} } = deps\n` +
    `${declaration('requireTeamCallerContext')}\n${declaration('teamRuntimeContext')}\n${declaration('teamTreeNode')}\n` +
    'return { teamRuntimeContext, teamTreeNode }')(deps)
  const lead = state.sessions.lead
  const context = build.teamRuntimeContext(lead)
  assert.equal(context.peers[0].activeTask.id, task.id, 'the fixture reaches the peer view')
  views.push(context, context.peers, build.teamTreeNode(team), build.teamRuntimeContext(state.sessions['worker-sid']))
  assert.doesNotMatch(JSON.stringify(views), ACCOUNT_NAMES)
})
