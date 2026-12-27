// A team coordinator's request to move one session of its own team, its own
// included, to a named account: the move `/sab-account` makes for the owner.
// Only an owner who opted in (CCS_TEAM_ACCOUNT_MOVES=1) gets it. A request
// waits for the session's next safe boundary, so a coordinator can also queue
// its own move, and lapses after six hours. The owner's control channel hears
// of every request and of every outcome but success, which the switch itself
// announces there as it does for `/sab-account`. Waiting is kept in memory:
// the large state file is written only when a request starts or ends.
import crypto from 'node:crypto'
import { TeamError } from './teams.mjs'

export const TEAM_ACCOUNT_MOVE_TTL_MS = 6 * 3600000
const KEEP_FINISHED_MS = 24 * 3600000
const REJECTION_RETRY_MS = 10 * 60000
const MAX_REJECTIONS = 3
const REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/
const SELECTOR = /^\S{1,254}$/
// Refusals that left the provider untouched and pass by themselves.
const TRANSIENT = new Set(['account_switch_blocked', 'account_switch_in_progress', 'stale_account_session'])

const iso = ms => Number.isFinite(ms) ? new Date(ms).toISOString() : null

export function publicTeamAccountMove(channel, record) {
  return { channel, alias: record.alias, account: record.account, status: record.status, reason: record.reason || null,
    requestId: record.requestId, requestedAt: iso(record.requestedAt), updatedAt: iso(record.updatedAt), expiresAt: iso(record.expiresAt) }
}

// The session a team account move acts on: the coordinator's own or one of
// its workers', bound to its channel on this machine and not ended by the owner.
export function teamAccountMoveTarget(state, team, channel, { sessionFor, isLocal }) {
  if (channel !== team.coordinatorChannel && team.members?.[channel]?.role !== 'worker') return { reason: 'it is no longer in the team' }
  const session = sessionFor(channel)
  if (!session || state.channels?.[channel] !== session.id || session.channel !== channel) return { reason: 'no session is bound to its channel' }
  if (!isLocal(session)) return { reason: 'its session runs on another machine' }
  if (session.ownerEndedAt) return { reason: 'the owner ended it; only the owner resumes it' }
  return { session }
}

// resolveTarget(team, coordinator, { to, self }) → { channel, alias, session } or throws a TeamError.
// currentTarget(record, channel) → { session } or { reason } when the move can no longer apply.
// preview(session, selector) → { id, email } of the account a switch would use, or throws.
export function createTeamAccountMoves({ state, enabled = false, ownerSwitch, preview, resolveTarget, currentTarget,
  notifyOwner = async () => {}, save = () => {}, log = () => {}, now = Date.now } = {}) {
  const moves = () => (state.teamAccountMoves ||= {})
  const moving = new Set()
  let running = false
  const owner = message => Promise.resolve().then(() => notifyOwner(message)).catch(() => {})
  const settle = (record, status, reason = null) => {
    Object.assign(record, { status, reason, updatedAt: now() })
    delete record.retryAt
    save()
  }
  const hold = (channel, record, reason, retryAt = null) => {
    const changed = record.reason !== reason
    record.reason = reason
    if (retryAt) record.retryAt = retryAt
    else delete record.retryAt
    if (!changed) return
    record.updatedAt = now()
    log('team account move waiting', channel, reason)
  }

  const request = async ({ team, coordinator, to = null, self = false, account, requestId = null } = {}) => {
    if (!enabled) throw new TeamError('account_moves_disabled', 'The owner has not allowed team coordinators to move sessions between accounts.', 403)
    if (Boolean(self) === Boolean(to)) throw new TeamError('invalid_account_move', 'Name exactly one session: a worker alias with --to, or --self.')
    const selector = String(account ?? '').trim()
    if (!SELECTOR.test(selector)) throw new TeamError('invalid_account_move', 'Name the account to move to.')
    if (requestId != null && !REQUEST_ID.test(String(requestId))) throw new TeamError('invalid_request_id', 'The request ID is invalid.')
    const target = resolveTarget(team, coordinator, { to, self })
    const prior = moves()[target.channel]
    if (prior && requestId != null && prior.requestId === String(requestId)) {
      if (prior.account !== selector) throw new TeamError('account_request_conflict', 'That request ID was used for another move.', 409)
      return publicTeamAccountMove(target.channel, prior)
    }
    if (moving.has(target.channel)) throw new TeamError('account_move_in_progress', 'That session is being moved right now.', 409)
    let chosen
    try { chosen = preview(target.session, selector) }
    catch (error) {
      const code = /^[a-z_]{1,60}$/.test(String(error?.message)) ? ` (${error.message})` : ''
      throw new TeamError('account_not_permitted', `That account cannot serve this session${code}.`, 409)
    }
    const at = now()
    const record = { requestId: String(requestId ?? `team-move-${crypto.randomUUID()}`), teamId: team.id,
      coordinatorChannel: team.coordinatorChannel, sessionId: target.session.id, alias: target.alias, account: selector, accountId: chosen.id, email: chosen.email,
      status: 'pending', reason: null, attempts: 0, rejections: 0, requestedAt: at, updatedAt: at, expiresAt: at + TEAM_ACCOUNT_MOVE_TTL_MS }
    moves()[target.channel] = record
    save()
    const replaced = prior?.status === 'pending' ? ' It replaces the earlier request for this session.' : ''
    await owner(`🔀 <#${team.coordinatorChannel}> asked to move <#${target.channel}> (\`${target.alias}\`) to ${chosen.email}. ` +
      `It moves once it is idle with nothing pending; the request lapses after 6 h.${replaced}`)
    return publicTeamAccountMove(target.channel, record)
  }

  const run = async () => {
    if (!enabled || running) return
    running = true
    try {
      for (const [channel, record] of Object.entries(moves())) {
        // An earlier move in this pass may have taken minutes; a newer request replaced this one.
        if (moves()[channel] !== record) continue
        if (record.status !== 'pending') {
          if (now() - record.updatedAt > KEEP_FINISHED_MS) delete moves()[channel] // saved with the next write
          continue
        }
        const asked = `<#${record.coordinatorChannel}>'s request to move <#${channel}> (\`${record.alias}\`) to ${record.email || record.account}`
        if (now() >= record.expiresAt) {
          settle(record, 'expired', record.reason)
          await owner(`⏳ ${asked} lapsed after 6 h${record.reason ? `: ${record.reason}` : ''}. Nothing was changed.`)
          continue
        }
        if (record.retryAt && now() < record.retryAt) continue
        const current = currentTarget(record, channel)
        const gone = !current?.session ? current?.reason || 'no session is bound to its channel'
          : current.session.id !== record.sessionId ? 'its channel now holds another session' : null
        if (gone) {
          settle(record, 'failed', gone)
          await owner(`❌ ${asked} no longer applies: ${record.reason}. Nothing was changed.`)
          continue
        }
        record.attempts++
        moving.add(channel)
        try {
          const result = await ownerSwitch(current.session, record.account,
            { expectedSessionId: current.session.id, requestId: `${record.requestId}-${record.attempts}` })
          // A dormant session keeps the choice for its next resume ('selected').
          settle(record, ['unchanged', 'selected'].includes(result?.status) ? result.status : 'moved')
          if (result?.status === 'unchanged') await owner(`🔀 <#${channel}> already uses ${record.email || record.account}, as <#${record.coordinatorChannel}> asked.`)
        } catch (error) {
          const reason = String(error?.blockReason || error?.message || error).slice(0, 160)
          if (error?.blockReason || TRANSIENT.has(error?.message)) hold(channel, record, reason)
          else if (error?.message === 'account_handover_rejected' && ++record.rejections < MAX_REJECTIONS) {
            hold(channel, record, 'the switch was rejected before teardown', now() + REJECTION_RETRY_MS)
          } else {
            settle(record, 'failed', reason)
            await owner(`❌ ${asked} failed: ${reason}. It will not be tried again.`)
          }
        } finally { moving.delete(channel) }
      }
    } finally { running = false }
  }

  const status = team => Object.entries(moves()).filter(([, record]) => record.teamId === team.id)
    .map(([channel, record]) => publicTeamAccountMove(channel, record))

  return Object.freeze({ enabled, request, run, status })
}
