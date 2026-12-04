import fs from 'node:fs'
import path from 'node:path'
import { isTerminalTeamTask, teamTaskDeliverySettled } from './teams.mjs'

// An ended task stays in state.json until it expires, up to 30 days after its
// last activity, and every state save rewrites it. Its texts (worker replies,
// coordinator messages and turn reports) are most of that file, and once every
// delivery has settled only task views read them. They then move to one private
// file per task. Every other field stays in state: request IDs and payload
// hashes keep retries idempotent, and delivery states and Slack timestamps keep
// reconciliation, expiry and cards unchanged. The instruction stays for the
// task's Slack card.
//
// Active tasks are not archived: account maintenance digests a held task's
// whole record and refuses a switch when that record changes. An ended task
// keeps its texts for an hour, while its coordinator usually still reads them.
export const TEAM_ARCHIVE_GRACE_MS = 60 * 60 * 1000
export const ARCHIVED_TEXT_MISSING = '[SAB archived this text, but its archive file is missing.]'
const FIELDS = [['replies', 'text'], ['messages', 'text'], ['reports', 'result']]
const TASK_ID = /^task_[A-Za-z0-9_-]{1,64}$/
const ARCHIVE_NAME = /^(task_[A-Za-z0-9_-]{1,64})\.json(?:\.tmp)?$/

export const teamArchiveDir = configDir => path.join(configDir, 'team-archive')
const archiveFile = (dir, taskId) => path.join(dir, `${taskId}.json`)
const flagOf = field => `${field}Archived`
const fieldOf = list => FIELDS.find(([name]) => name === list)?.[1] || null
const hasArchivedText = task => FIELDS.some(([list, field]) =>
  Array.isArray(task?.[list]) && task[list].some(entry => entry?.[flagOf(field)] === true))

// Runs for every task on every reconciliation sweep, cheapest checks first.
export function taskTextArchivable(task, now = Date.now()) {
  if (!isTerminalTeamTask(task) || !TASK_ID.test(String(task.id || ''))) return false
  const ended = Date.parse(task.completedAt || task.updatedAt || '')
  if (!Number.isFinite(ended) || now - ended < TEAM_ARCHIVE_GRACE_MS) return false
  return FIELDS.some(([list, field]) => Array.isArray(task[list]) &&
    task[list].some(entry => entry?.id && typeof entry[field] === 'string')) && teamTaskDeliverySettled(task)
}

function readArchive(dir, taskId) {
  if (!dir || !TASK_ID.test(String(taskId || ''))) return null
  try {
    const value = JSON.parse(fs.readFileSync(archiveFile(dir, taskId), 'utf8'))
    return value?.taskId === taskId && value.texts && typeof value.texts === 'object' ? value : null
  } catch { return null }
}

// The archive file is complete and synced to disk before any text leaves the
// task, so neither a crash nor a power loss in between can lose a text: at
// worst the texts stay in state for a later sweep. Each synced write costs
// about 11 ms on an internal Mac SSD (Node's fsync is F_FULLFSYNC there).
// Returns how many texts moved.
export function archiveTaskText(task, { dir, now = Date.now() } = {}) {
  if (!dir) throw new Error('team_archive_dir_required')
  if (!taskTextArchivable(task, now)) return 0
  const prior = readArchive(dir, task.id)?.texts || {}
  const texts = {}
  const moved = []
  for (const [list, field] of FIELDS) {
    texts[list] = { ...(prior[list] || {}) }
    for (const entry of Array.isArray(task[list]) ? task[list] : []) {
      if (!entry?.id || typeof entry[field] !== 'string') continue
      texts[list][entry.id] = entry[field]
      moved.push([entry, field])
    }
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(dir, 0o700) } catch {}
  const file = archiveFile(dir, task.id)
  const tmp = `${file}.tmp`
  const fd = fs.openSync(tmp, 'w', 0o600)
  try {
    fs.writeFileSync(fd, JSON.stringify({
      version: 1, taskId: task.id, teamId: task.teamId || null, archivedAt: new Date(now).toISOString(), texts,
    }))
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, file)
  try { fs.chmodSync(file, 0o600) } catch {}
  syncDirectory(dir)
  for (const [entry, field] of moved) {
    delete entry[field]
    entry[flagOf(field)] = true
  }
  return moved.length
}

// Makes the rename itself durable. A filesystem that cannot sync a folder says
// so with EINVAL or ENOTSUP; the file itself is already synced then, and
// failing would only rewrite the same archive on every sweep.
function syncDirectory(dir) {
  const fd = fs.openSync(dir, 'r')
  try { fs.fsyncSync(fd) }
  catch (error) { if (!['EINVAL', 'ENOTSUP'].includes(error?.code)) throw error }
  finally { fs.closeSync(fd) }
}

function restored(entry, field, archive, list) {
  if (entry?.[flagOf(field)] !== true) return entry
  const text = archive?.texts?.[list]?.[entry.id]
  const copy = { ...entry, [field]: typeof text === 'string' ? text : ARCHIVED_TEXT_MISSING }
  delete copy[flagOf(field)]
  return copy
}

// A copy of the task with its archived texts put back, for views. The task in
// state is not touched, and a task without archived texts is returned as is.
export function withArchivedText(task, { dir } = {}) {
  if (!task || !hasArchivedText(task)) return task
  const archive = readArchive(dir, task.id)
  const copy = { ...task }
  for (const [list, field] of FIELDS) {
    if (Array.isArray(task[list])) copy[list] = task[list].map(entry => restored(entry, field, archive, list))
  }
  return copy
}

// One entry of a task with its archived text put back, e.g. an idempotent retry's reply.
export function withArchivedEntryText(task, list, entry, { dir } = {}) {
  const field = fieldOf(list)
  if (!field || entry?.[flagOf(field)] !== true) return entry
  return restored(entry, field, readArchive(dir, task?.id), list)
}

export function removeTaskArchive(taskId, { dir } = {}) {
  if (!dir || !TASK_ID.test(String(taskId || ''))) return false
  fs.rmSync(archiveFile(dir, taskId), { force: true })
  fs.rmSync(`${archiveFile(dir, taskId)}.tmp`, { force: true })
  return true
}

// Archive files whose task has left state, e.g. one removed by a path that
// does not clean up its files. An empty task journal is more likely a lost
// state file than a finished one, so its archives stay.
export function sweepOrphanTaskArchives(state, { dir } = {}) {
  if (!Object.keys(state?.teamTasks || {}).length) return 0
  let names
  try { names = fs.readdirSync(dir) } catch { return 0 }
  let removed = 0
  for (const name of names) {
    const match = ARCHIVE_NAME.exec(name)
    if (!match || state?.teamTasks?.[match[1]]) continue
    fs.rmSync(path.join(dir, name), { force: true })
    removed++
  }
  return removed
}

// The reconciler's archiving, once per sweep. At most `batch` tasks are tried,
// whose synced writes block the event loop for about 11 ms each, with one
// deferred state save for them all: each archive file is already on disk, and
// a lost save only leaves texts for a later sweep. A failure is the disk's,
// not the task's, so it ends the sweep's batch and is logged once until an
// archive succeeds again. A task held by account maintenance is skipped.
export const TEAM_ARCHIVE_BATCH = 10
export const TEAM_ARCHIVE_ORPHAN_SWEEP_MS = 60 * 60 * 1000
export function createTeamTextArchiver({
  dir, log, save, held = () => false, batch = TEAM_ARCHIVE_BATCH, orphanSweepMs = TEAM_ARCHIVE_ORPHAN_SWEEP_MS,
}) {
  if (!dir || typeof log !== 'function' || typeof save !== 'function') throw new Error('team_archiver_dependencies_required')
  let failing = false
  let orphanSweepAt = -Infinity
  return {
    sweep(state, now = Date.now()) {
      let attempts = 0, archived = 0
      for (const task of Object.values(state?.teamTasks || {})) {
        if (attempts >= batch) break
        if (held(task) || !taskTextArchivable(task, now)) continue
        attempts++
        try {
          if (archiveTaskText(task, { dir, now })) archived++
          failing = false
        } catch (error) {
          if (!failing) log('team task text archive deferred', task.id, String(error?.code || error?.message || error))
          failing = true
          break
        }
      }
      if (archived) save()
      if (now - orphanSweepAt >= orphanSweepMs) {
        orphanSweepAt = now
        try { sweepOrphanTaskArchives(state, { dir }) }
        catch (error) { log('team task archive sweep failed', String(error?.code || error?.message || error)) }
      }
      return archived
    },
  }
}
