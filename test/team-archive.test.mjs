import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ARCHIVED_TEXT_MISSING, TEAM_ARCHIVE_GRACE_MS, archiveTaskText, removeTaskArchive, sweepOrphanTaskArchives,
  taskTextArchivable, teamArchiveDir, withArchivedEntryText, withArchivedText,
} from '../daemon/team-archive.mjs'
import {
  addTeamWorker, appendCoordinatorTaskMessage, appendTeamTaskReply, beginCoordinatorTaskMessageDelivery,
  claimTeamTaskForSession, completeCoordinatorTaskMessageDelivery, createTeam, createTeamTask, markTeamTaskRunning,
  publicTeamTask, releaseTeamTask, reportTeamTaskTurn, requestTeamTaskCompletion, teamTaskDeliverySettled,
} from '../daemon/teams.mjs'

const REPLY = 'Halfway through the parser.'
const MESSAGE = 'Also cover the lexer.'
const REPORT = 'Parser and lexer audited; two bugs filed.'

function archiveDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-team-archive-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return teamArchiveDir(root)
}

// A task through its whole life: a worker reply, a coordinator message, the
// worker's completion declaration, a turn report and the coordinator's release,
// with every Slack delivery settled.
function endedTask({ id = 'task_archive' } = {}) {
  const state = { sessions: {}, channels: {} }
  const team = createTeam(state, {
    id: 'team_archive', name: 'Archive', coordinatorChannel: 'C-MASTER', createdBy: 'U-OWNER', now: 1000,
  })
  addTeamWorker(state, team.id, { channel: 'C-WORKER', alias: 'worker', now: 1100 })
  const worker = { id: 'worker-sid', channel: 'C-WORKER' }
  state.sessions[worker.id] = worker
  state.channels[worker.channel] = worker.id
  const { task } = createTeamTask(state, {
    teamId: team.id, sourceChannel: 'C-MASTER', sourceSessionId: 'master', sourceProvider: 'claude',
    target: 'worker', text: 'Audit the parser.', requestId: 'archive-task', id, now: 2000,
  })
  claimTeamTaskForSession(state, task.id, worker, { targetProvider: 'claude', now: 2100 })
  markTeamTaskRunning(state, task.id, { now: 2200 })
  appendTeamTaskReply(state, task.id, { fromChannel: 'C-WORKER', text: REPLY, requestId: 'reply-1', now: 2300 })
  const { message } = appendCoordinatorTaskMessage(state, task.id, {
    sourceChannel: 'C-MASTER', text: MESSAGE, requestId: 'message-1', now: 2400,
  })
  beginCoordinatorTaskMessageDelivery(state, task.id, message.id, { now: 2500 })
  completeCoordinatorTaskMessageDelivery(state, task.id, message.id, { now: 2600 })
  requestTeamTaskCompletion(state, task.id, {
    targetSessionId: worker.id, fromChannel: worker.channel, summary: 'Audit done.', requestId: 'complete-1', now: 2650,
  })
  reportTeamTaskTurn(state, task.id, { targetSessionId: worker.id, result: REPORT, reportKey: 'claude:turn-1', now: 2700 })
  releaseTeamTask(state, task.id, { sourceChannel: 'C-MASTER', requestId: 'release-1', now: 2800 })
  for (const reply of task.replies) reply.textSlackTs = '1700000000.000100'
  for (const report of task.reports) report.deliveryStatus = 'delivered'
  task.completionDeliveryStatus = 'delivered'
  assert.equal(task.status, 'completed')
  assert.equal(teamTaskDeliverySettled(task), true)
  return { state, task, due: Date.parse(task.completedAt) + TEAM_ARCHIVE_GRACE_MS }
}

// The view stamps the time it was made; everything else must match.
const view = task => ({ ...publicTeamTask(task, 'C-MASTER'), observedAt: null })
const withoutTexts = task => JSON.parse(JSON.stringify(task, (key, value) =>
  ['text', 'result', 'textArchived', 'resultArchived'].includes(key) && typeof value !== 'object' ? undefined : value))

test('a settled ended task keeps its texts in a private file and every view of it stays the same', t => {
  const dir = archiveDir(t)
  const { task, due } = endedTask()
  const before = view(task)
  const record = withoutTexts(task)
  assert.equal(taskTextArchivable(task, due - 1), false, 'the coordinator keeps an hour of in-memory reads')
  assert.equal(taskTextArchivable(task, due), true)

  assert.equal(archiveTaskText(task, { dir, now: due }), 3)
  assert.equal(task.replies[0].text, undefined)
  assert.equal(task.replies[0].textArchived, true)
  assert.equal(task.messages[0].text, undefined)
  assert.equal(task.messages[0].textArchived, true)
  assert.equal(task.reports[0].result, undefined)
  assert.equal(task.reports[0].resultArchived, true)
  assert.equal(task.instruction, 'Audit the parser.', 'the instruction stays for the task card')
  assert.equal(task.result, REPORT, 'the task result is not an entry text and stays')
  assert.deepEqual(withoutTexts(task), record, 'request IDs, hashes, delivery states and Slack timestamps stay')
  assert.equal(teamTaskDeliverySettled(task), true)

  const file = path.join(dir, `${task.id}.json`)
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
  assert.equal(fs.statSync(file).mode & 0o777, 0o600)
  const archive = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.equal(archive.taskId, task.id)
  assert.deepEqual(archive.texts, {
    replies: { [task.replies[0].id]: REPLY },
    messages: { [task.messages[0].id]: MESSAGE },
    reports: { [task.reports[0].id]: REPORT },
  })
  assert.equal(fs.existsSync(`${file}.tmp`), false)

  assert.deepEqual(view(withArchivedText(task, { dir })), before)
  assert.equal(task.replies[0].text, undefined, 'a view never puts texts back into state')
  assert.equal(withArchivedEntryText(task, 'replies', task.replies[0], { dir }).text, REPLY)
  assert.equal(withArchivedEntryText(task, 'messages', task.messages[0], { dir }).text, MESSAGE)
  assert.equal(withArchivedEntryText(task, 'reports', task.reports[0], { dir }).result, REPORT)
  assert.equal(Object.hasOwn(withArchivedEntryText(task, 'replies', task.replies[0], { dir }), 'textArchived'), false)

  assert.equal(taskTextArchivable(task, due), false)
  assert.equal(archiveTaskText(task, { dir, now: due }), 0)
  const live = endedTask({ id: 'task_unarchived' }).task
  assert.equal(withArchivedText(live, { dir }), live, 'a task without archived texts is returned as is')
})

test('only a settled ended task past its grace hour has texts to archive', t => {
  const dir = archiveDir(t)
  const cases = {
    running: task => { task.status = 'running' },
    awaitingRelease: task => { task.status = 'awaiting_release' },
    unsentReply: task => { task.replies[0].textSlackTs = null },
    pendingReport: task => { task.reports[0].deliveryStatus = 'pending' },
    pendingMessage: task => { task.messages[0].deliveryStatus = 'pending' },
    pendingCompletion: task => { task.completionDeliveryStatus = 'pending' },
    unsafeId: task => { task.id = 'task_../../escape' },
    noTexts: task => {
      for (const entry of [...task.replies, ...task.messages]) delete entry.text
      for (const report of task.reports) delete report.result
    },
  }
  for (const [name, change] of Object.entries(cases)) {
    const { task, due } = endedTask()
    change(task)
    const record = JSON.stringify(task)
    assert.equal(taskTextArchivable(task, due), false, name)
    assert.equal(archiveTaskText(task, { dir, now: due }), 0, name)
    assert.equal(JSON.stringify(task), record, name)
  }
  assert.equal(fs.existsSync(dir), false, 'nothing was written')
  const { task, due } = endedTask()
  task.status = 'completed_with_warning'
  assert.equal(taskTextArchivable(task, due), true)
  assert.throws(() => archiveTaskText(task, { now: due }), /team_archive_dir_required/)
})

test('a failed archive write leaves every text in state', t => {
  const dir = archiveDir(t)
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  fs.writeFileSync(dir, 'not a directory')
  const { task, due } = endedTask()
  const record = JSON.stringify(task)
  assert.throws(() => archiveTaskText(task, { dir, now: due }))
  assert.equal(JSON.stringify(task), record)
})

test('a missing, damaged or foreign archive shows a marker, never another text', t => {
  const dir = archiveDir(t)
  const { task, due } = endedTask()
  const other = endedTask({ id: 'task_other' })
  archiveTaskText(task, { dir, now: due })
  archiveTaskText(other.task, { dir, now: other.due })
  const file = path.join(dir, `${task.id}.json`)
  const texts = restored => [restored.replies[0].text, restored.messages[0].text, restored.reports[0].result]

  // Another task's file, even one naming the same entry IDs, is never read as this task's.
  const own = JSON.parse(fs.readFileSync(file, 'utf8'))
  const foreign = JSON.stringify({ ...own, taskId: 'task_other', texts: JSON.parse(JSON.stringify(own.texts).replace(/"[^"]*"(?=[,}])/g, '"FOREIGN"')) })
  assert.match(foreign, /FOREIGN/)
  fs.writeFileSync(file, foreign)
  assert.deepEqual(texts(withArchivedText(task, { dir })), Array(3).fill(ARCHIVED_TEXT_MISSING))
  fs.copyFileSync(path.join(dir, 'task_other.json'), file)
  assert.deepEqual(texts(withArchivedText(task, { dir })), Array(3).fill(ARCHIVED_TEXT_MISSING))
  fs.writeFileSync(file, '{"taskId": "task_archive", "texts": ')
  assert.deepEqual(texts(withArchivedText(task, { dir })), Array(3).fill(ARCHIVED_TEXT_MISSING))
  fs.rmSync(file)
  assert.deepEqual(texts(withArchivedText(task, { dir })), Array(3).fill(ARCHIVED_TEXT_MISSING))
  assert.equal(withArchivedEntryText(task, 'replies', task.replies[0], { dir }).text, ARCHIVED_TEXT_MISSING)
  assert.deepEqual(texts(withArchivedText(other.task, { dir })), [REPLY, MESSAGE, REPORT])
})

test('archiving again keeps the texts archived before, e.g. after a crash before the state save', t => {
  const dir = archiveDir(t)
  const { task, due } = endedTask()
  const unsaved = JSON.parse(JSON.stringify(task))
  assert.equal(archiveTaskText(task, { dir, now: due }), 3)

  // The state file still held every text: the next sweep archives them again.
  assert.equal(archiveTaskText(unsaved, { dir, now: due }), 3)
  assert.deepEqual(view(withArchivedText(unsaved, { dir })), view(withArchivedText(task, { dir })))

  // Texts that reach state after an archive join the same file.
  task.replies.push({ ...task.replies[0], id: 'reply_late', requestId: 'reply-late', text: 'One late note.' })
  delete task.replies[1].textArchived
  assert.equal(archiveTaskText(task, { dir, now: due }), 1)
  const restored = withArchivedText(task, { dir })
  assert.deepEqual(restored.replies.map(reply => reply.text), [REPLY, 'One late note.'])
  assert.equal(restored.messages[0].text, MESSAGE)
})

test('retries of archived entries stay idempotent and return the archived text', t => {
  const dir = archiveDir(t)
  const { state, task, due } = endedTask()
  archiveTaskText(task, { dir, now: due })
  const retry = appendTeamTaskReply(state, task.id, { fromChannel: 'C-WORKER', text: REPLY, requestId: 'reply-1', now: due })
  assert.equal(retry.created, false)
  assert.equal(retry.reply, task.replies[0])
  assert.equal(withArchivedEntryText(task, 'replies', retry.reply, { dir }).text, REPLY)
  assert.throws(() => appendTeamTaskReply(state, task.id, {
    fromChannel: 'C-WORKER', text: 'Different text.', requestId: 'reply-1', now: due,
  }), error => error.code === 'request_conflict')
  const message = appendCoordinatorTaskMessage(state, task.id, {
    sourceChannel: 'C-MASTER', text: MESSAGE, requestId: 'message-1', now: due,
  })
  assert.equal(message.created, false)
  assert.equal(withArchivedEntryText(task, 'messages', message.message, { dir }).text, MESSAGE)
})

test('a task archive is removed with its task, and orphans only while the journal holds tasks', t => {
  const dir = archiveDir(t)
  const { task, due } = endedTask()
  archiveTaskText(task, { dir, now: due })
  const file = path.join(dir, `${task.id}.json`)
  fs.writeFileSync(`${file}.tmp`, '{}')
  assert.equal(removeTaskArchive('task_../../escape', { dir }), false)
  assert.equal(removeTaskArchive(task.id, { dir }), true)
  assert.equal(fs.existsSync(file), false)
  assert.equal(fs.existsSync(`${file}.tmp`), false)
  assert.equal(removeTaskArchive(task.id, { dir }), true, 'removing a missing archive is not an error')

  for (const name of ['task_kept.json', 'task_gone.json', 'task_gone.json.tmp', 'notes.txt']) fs.writeFileSync(path.join(dir, name), '{}')
  assert.equal(sweepOrphanTaskArchives({ teamTasks: {} }, { dir }), 0)
  assert.equal(sweepOrphanTaskArchives({}, { dir }), 0)
  assert.equal(fs.readdirSync(dir).length, 4, 'an empty journal leaves every archive in place')
  assert.equal(sweepOrphanTaskArchives({ teamTasks: { task_kept: {} } }, { dir }), 2)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['notes.txt', 'task_kept.json'])
  assert.equal(sweepOrphanTaskArchives({ teamTasks: { task_kept: {} } }, { dir: path.join(dir, 'missing') }), 0)
})

test('the daemon archives on every sweep, removes archives with tasks and builds every view through them', () => {
  const daemon = fs.readFileSync(new URL('../daemon/daemon.mjs', import.meta.url), 'utf8')
  assert.match(daemon, /const publicTeamTask = \(task, callerChannel\) =>\n {2}publicTeamTaskView\(withArchivedText\(task, \{ dir: TEAM_ARCHIVE_DIR \}\), callerChannel\)/)
  assert.match(daemon, /publicTeamReplyView\(task, withArchivedEntryText\(task, 'replies', reply, \{ dir: TEAM_ARCHIVE_DIR \}\), callerChannel\)/)
  assert.match(daemon, /publicTeamMessageView\(task \? withArchivedEntryText\(task, 'messages', message, \{ dir: TEAM_ARCHIVE_DIR \}\) : message\)/)
  for (const name of ['publicTeamTaskView', 'publicTeamReplyView', 'publicTeamMessageView']) {
    assert.equal(daemon.split(`${name}(`).length - 1, 1, `${name} is called only by its archive-aware wrapper`)
  }
  assert.match(daemon, /message: publicTeamMessage\(result\.message, task\)/)
  assert.match(daemon, /\n {4}archiveEndedTaskTexts\(now\)\n {2}\} finally \{ teamReconcileRunning = false \}/)
  assert.match(daemon, /if \(taskMaintenancePending\(state, task\) \|\| !taskTextArchivable\(task, now\)\) continue/)
  assert.match(daemon, /function removeTeamTaskFiles\(task\) \{[^}]+\}[^}]+\}\n {2}try \{ removeTaskArchive\(task\?\.id, \{ dir: TEAM_ARCHIVE_DIR \}\) \}/)
  const daemonDir = new URL('../daemon/', import.meta.url)
  for (const name of fs.readdirSync(daemonDir).filter(name => name.endsWith('.mjs') && !['daemon.mjs', 'teams.mjs'].includes(name))) {
    assert.doesNotMatch(fs.readFileSync(new URL(name, daemonDir), 'utf8'), /\bpublicTeam(?:Task|Reply|Message)\b/, `${name} builds no task view of its own`)
  }
})
