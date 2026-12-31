// A team coordinator's request to compact the conversation of one session of
// its own team, its own included: the bridge types Claude Code's `/compact`
// into that session's terminal once it is idle with nothing pending, and the
// summary replaces the conversation. The session keeps its model, effort,
// account and task. A request lapses after six hours. Compactions run side by
// side, and each fences its session: the bridge delivers nothing to it and
// moves, restarts or switches nothing while it runs. Waiting is kept in memory:
// the large state file is written only when a request starts, begins
// compacting or ends.
import crypto from 'node:crypto'
import { TeamError } from './teams.mjs'

export const TEAM_COMPACTION_TTL_MS = 6 * 3600000
const KEEP_FINISHED_MS = 24 * 3600000
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/

const iso = ms => Number.isFinite(ms) ? new Date(ms).toISOString() : null
const tokens = count => count >= 1000 ? `${Math.round(count / 1000)}k` : String(count)
const figures = record => Number.isSafeInteger(record.preTokens) && Number.isSafeInteger(record.postTokens)
  ? `: ${tokens(record.preTokens)} → ${tokens(record.postTokens)} tokens` : ''

// What a coordinator sees: its own words and the session's alias, never a channel ID.
export function publicTeamCompaction(record) {
  return { alias: record.alias, status: record.status, reason: record.reason || null,
    instructions: record.instructions || null, requestId: record.requestId,
    requestedAt: iso(record.requestedAt), updatedAt: iso(record.updatedAt), expiresAt: iso(record.expiresAt),
    startedAt: iso(record.startedAt), finishedAt: iso(record.finishedAt),
    preTokens: record.preTokens ?? null, postTokens: record.postTokens ?? null }
}

// resolveTarget(team, coordinator, { to, self }) → { channel, alias, session } or throws a TeamError.
// currentTarget(record, channel) → { session } or { reason } when the request can no longer apply.
// supported(session) → whether its provider can be compacted.
// validate(instructions) → the command to type, or throws with the reason.
// blockReason(session) → why it cannot be compacted now, or null.
// compact(session, record, { started }) → { status: 'compacted' | 'failed' | 'uncertain' | 'hold', reason, ...figures };
//   it calls started({ transcriptOffset }) once the command is typed.
// inspect(record) → the figures of a compaction that finished while the bridge was down, or null.
export function createTeamCompactions({ state, enabled = true, resolveTarget, currentTarget, supported = () => true,
  validate = () => '/compact', blockReason = () => null, compact, inspect = () => null,
  notify = async () => {}, save = () => {}, log = () => {}, now = Date.now } = {}) {
  const compactions = () => (state.teamCompactions ||= {})
  const active = new Map() // channel → { sessionId, operation } of a compaction under way
  let scanning = false
  const say = (channel, message) => Promise.resolve().then(() => notify(channel, message)).catch(() => {})
  const label = (channel, record) => `<#${channel}> (\`${record.alias}\`)`
  const settle = (record, status, reason = null, result = {}) => {
    Object.assign(record, { status, reason, updatedAt: now() })
    if (status !== 'pending') record.finishedAt = record.updatedAt
    for (const key of ['preTokens', 'postTokens']) if (Number.isSafeInteger(result[key])) record[key] = result[key]
    save()
  }
  const hold = (channel, record, reason) => {
    if (record.reason === reason) return
    record.reason = reason
    record.updatedAt = now()
    log('team compaction waiting', channel, reason)
  }
  // The outcome, in the compacted session's channel and in its coordinator's.
  const report = async (channel, record) => {
    const own = channel === record.coordinatorChannel
    if (record.status === 'compacted') {
      await say(channel, `🗜️ Compacted this conversation${figures(record)}.`)
      if (!own) await say(record.coordinatorChannel, `🗜️ ${label(channel, record)} is compacted${figures(record)}.`)
      return
    }
    const text = record.status === 'uncertain'
      ? `⚠️ The compaction of ${label(channel, record)} did not report back: ${record.reason}. It is not tried again.`
      : `⚠️ The compaction of ${label(channel, record)} failed: ${record.reason}. It is not tried again.`
    await say(channel, text)
    if (!own) await say(record.coordinatorChannel, text)
  }

  const request = async ({ team, coordinator, to = null, self = false, instructions = '', requestId = null } = {}) => {
    if (!enabled) throw new TeamError('compactions_disabled', 'The owner has turned off compactions for team coordinators.', 403)
    if (Boolean(self) === Boolean(to)) throw new TeamError('invalid_compaction', 'Name exactly one session: a worker alias with --to, or --self.')
    if (requestId != null && !REQUEST_ID.test(String(requestId))) throw new TeamError('invalid_request_id', 'The request ID is invalid.')
    const words = String(instructions ?? '').replace(/\s+/g, ' ').trim()
    try { validate(words) } catch (error) { throw new TeamError('invalid_compaction', String(error?.message || error)) }
    const target = resolveTarget(team, coordinator, { to, self })
    if (!supported(target.session)) {
      throw new TeamError('compaction_unsupported', 'Only a Claude session can be compacted through the bridge.', 409)
    }
    const prior = compactions()[target.channel]
    if (prior && requestId != null && prior.requestId === String(requestId)) {
      if ((prior.instructions || '') !== words) throw new TeamError('compaction_request_conflict', 'That request ID was used for another compaction.', 409)
      return publicTeamCompaction(prior)
    }
    if (active.has(target.channel)) throw new TeamError('compaction_in_progress', 'That session is being compacted right now.', 409)
    const at = now()
    const record = { requestId: String(requestId ?? `team-compact-${crypto.randomUUID()}`), teamId: team.id,
      coordinatorChannel: team.coordinatorChannel, sessionId: target.session.id, alias: target.alias,
      instructions: words, status: 'pending', reason: null, requestedAt: at, updatedAt: at, expiresAt: at + TEAM_COMPACTION_TTL_MS }
    compactions()[target.channel] = record
    save()
    return publicTeamCompaction(record)
  }

  // The session is fenced from here on. The record turns `compacting`, and is
  // written, only just before the command is typed: a session that turns out
  // not to be ready costs no state write, and a restart never types it twice.
  const begin = (channel, record, session) => {
    const entry = { sessionId: session.id, operation: null }
    active.set(channel, entry)
    let typed = false
    const started = ({ transcriptOffset = null } = {}) => {
      typed = true
      Object.assign(record, { status: 'compacting', reason: null, startedAt: now(), updatedAt: now() })
      if (Number.isSafeInteger(transcriptOffset)) record.transcriptOffset = transcriptOffset
      save()
      void say(channel, channel === record.coordinatorChannel
        ? '🗜️ Compacting this conversation, as this session asked. Messages sent meanwhile wait until it is done.'
        : `🗜️ Compacting this conversation, as <#${record.coordinatorChannel}> asked. Messages sent meanwhile wait until it is done.`)
    }
    entry.operation = (async () => {
      let result
      try { result = await compact(session, record, { started }) }
      catch (error) { result = { status: typed ? 'failed' : 'hold', reason: String(error?.message || error).slice(0, 160) } }
      if (!typed) {
        // Nothing was typed: the session only turned out not to be ready.
        hold(channel, record, result?.reason || 'it is not ready')
        return
      }
      const status = ['compacted', 'failed', 'uncertain'].includes(result?.status) ? result.status : 'failed'
      settle(record, status, status === 'compacted' ? null : String(result?.reason || 'no outcome was reported').slice(0, 160), result || {})
      await report(channel, record)
    })().finally(() => { if (active.get(channel) === entry) active.delete(channel) })
    return entry.operation
  }

  const run = async () => {
    if (!enabled || scanning) return
    scanning = true
    try {
      for (const [channel, record] of Object.entries(compactions())) {
        if (compactions()[channel] !== record || active.has(channel)) continue
        if (record.status === 'compacting') {
          // The bridge stopped while this compaction ran; Claude kept going.
          const found = inspect(record)
          settle(record, found ? 'compacted' : 'uncertain', found ? null : 'the bridge restarted while it ran', found || {})
          await report(channel, record)
          continue
        }
        if (record.status !== 'pending') {
          if (now() - record.updatedAt > KEEP_FINISHED_MS) delete compactions()[channel] // saved with the next write
          continue
        }
        const asked = `<#${record.coordinatorChannel}>'s request to compact ${label(channel, record)}`
        if (now() >= record.expiresAt) {
          settle(record, 'expired', record.reason)
          await say(record.coordinatorChannel, `⏳ ${asked} lapsed after 6 h${record.reason ? `: ${record.reason}` : ''}. Nothing was changed.`)
          continue
        }
        const current = currentTarget(record, channel)
        const gone = !current?.session ? current?.reason || 'no session is bound to its channel'
          : current.session.id !== record.sessionId ? 'its channel now holds another session'
            : !supported(current.session) ? 'it is no longer a Claude session' : null
        if (gone) {
          settle(record, 'failed', gone)
          await say(record.coordinatorChannel, `❌ ${asked} no longer applies: ${record.reason}. Nothing was changed.`)
          continue
        }
        const blocked = blockReason(current.session)
        if (blocked) { hold(channel, record, blocked); continue }
        void begin(channel, record, current.session)
      }
    } finally { scanning = false }
  }

  const sessionIds = () => new Set([...active.values()].map(entry => entry.sessionId))
  const busy = session => Boolean(session?.id) && sessionIds().has(session.id)
  const status = team => Object.values(compactions()).filter(record => record.teamId === team.id).map(publicTeamCompaction)
  // Resolves once every compaction now running has ended.
  const settled = () => Promise.all([...active.values()].map(entry => entry.operation))

  return Object.freeze({ enabled, request, run, status, busy, sessionIds, settled })
}
