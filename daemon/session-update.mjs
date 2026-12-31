import { providerOf } from './providers.mjs'
import { activeTerminalSessions } from './terminal-control.mjs'
import { automationOwnsSession } from './automation.mjs'

function ownsAutomation(session, automations = {}) {
  return Object.values(automations).some(record => automationOwnsSession(record, session))
}

export function bulkUpdateBlockReason(session, {
  busySessionIds = new Set(),
  questionSessionIds = new Set(),
  pendingPermissionChannels = new Set(),
  transitionChannels = new Set(),
  internalSessionIds = new Set(),
  restartingSessionIds = new Set(),
  wakingSessionIds = new Set(),
  pausedSessionIds = new Set(),
  compactingSessionIds = new Set(),
  automations = {},
  conversationMissing = () => false,
} = {}) {
  if (transitionChannels.has(session.channel)) return 'provider switch in progress'
  if (session.teamActiveTaskId) return 'delegated team task in progress'
  if (['active', 'paused'].includes(session.managed?.status) || session.piRouting?.status === 'routing') return 'managed Pi work in progress'
  if (ownsAutomation(session, automations)) return 'automation-owned session'
  if (questionSessionIds.has(session.id)) return 'question awaiting an answer'
  if (pendingPermissionChannels.has(session.channel)) return 'permission awaiting a decision'
  if (internalSessionIds.has(session.id)) return 'private maintenance turn in progress'
  if (restartingSessionIds.has(session.id) || wakingSessionIds.has(session.id)) return 'session already restarting'
  if (busySessionIds.has(session.id) || session.codexTurnStartedAt || session.piTurnStartedAt) return 'turn in progress'
  // Claude summarizes with no turn the bridge can see; a restart would lose it.
  if (compactingSessionIds.has(session.id)) return 'compaction in progress'
  // A held turn a usage limit paused is still that session's turn: the
  // handover or the reset resumes it, and a restart would lose it.
  if (pausedSessionIds.has(session.id)) return 'turn paused at a usage limit'
  // Claude writes a conversation only with its first prompt; until then a
  // restart's `--resume` exits at once and strands the channel.
  if (conversationMissing(session)) return 'no conversation to resume yet'
  return null
}

export const USAGE_LIMIT_RESUME_INTERVAL_MS = 30 * 60000

// Once a paused turn's own account has capacity again, only held work resumes
// by itself: a team task or turn, or an automation. An owner's or
// collaborator's own session waits for their next message, as does a session
// the owner ended. One attempt per interval survives restarts via the session.
export function holdsUsageLimitWork(session, { automationOwned = false } = {}) {
  return Boolean(session && !session.ownerEndedAt &&
    (session.teamActiveTaskId || session.teamStandingTaskId || session.teamTurn || automationOwned))
}

export function usageLimitResumeWanted(session, { now = Date.now(), automationOwned = false } = {}) {
  return holdsUsageLimitWork(session, { automationOwned }) &&
    now - (Number(session.usageLimitResumedAt) || 0) >= USAGE_LIMIT_RESUME_INTERVAL_MS
}

export function planBulkSessionUpdate(state, { pidAlive, provider = null, ...context }) {
  const eligible = []
  const skipped = []
  for (const session of activeTerminalSessions(state, { pidAlive })) {
    // A provider-scoped sweep leaves other providers' sessions out entirely:
    // they are out of scope rather than skipped, so its report stays about the
    // provider that was asked for, and only that provider's CLI is updated.
    if (provider && providerOf(session) !== provider) continue
    const reason = bulkUpdateBlockReason(session, { ...context, automations: state.automations })
    if (reason) skipped.push({ session, reason })
    else eligible.push(session)
  }
  return { eligible, skipped }
}

export function groupUpdateSessions(sessions) {
  const groups = new Map()
  for (const session of sessions) {
    const provider = providerOf(session)
    const group = groups.get(provider) || []
    group.push(session)
    groups.set(provider, group)
  }
  return groups
}

// Native providers can replace their conversation identity in-place (for
// example Claude `/clear`). Runtime maintenance state is keyed by that native
// identity, so carry every not-yet-delivered prompt and lifecycle fence to the
// replacement before the old key is discarded.
export function rebindSessionRuntimeState(fromId, toId, {
  pendingBySession,
  updatingSessionIds,
  restartingSessionIds,
  wakingSessions,
  fenceOwners,
} = {}) {
  if (!fromId || !toId || fromId === toId) return false

  if (pendingBySession?.has(fromId)) {
    const prior = pendingBySession.get(fromId) || []
    const replacement = pendingBySession.get(toId) || []
    if (prior.length || replacement.length) pendingBySession.set(toId, [...prior, ...replacement])
    pendingBySession.delete(fromId)
  }
  for (const ids of [updatingSessionIds, restartingSessionIds]) {
    if (ids?.delete(fromId)) ids.add(toId)
  }
  if (wakingSessions?.has(fromId)) {
    if (!wakingSessions.has(toId)) wakingSessions.set(toId, wakingSessions.get(fromId))
    wakingSessions.delete(fromId)
  }
  if (fenceOwners?.has(fromId)) {
    if (!fenceOwners.has(toId)) fenceOwners.set(toId, fenceOwners.get(fromId))
    fenceOwners.delete(fromId)
  }
  return true
}

// Native replacement hooks authenticate through asynchronous PID/tmux checks.
// A queue drain can finish during those checks, so keep an exact snapshot of
// only the prompts which overlap an already-started replacement handler. The
// tracker also implements the WeakMap surface consumed by the drain, allowing
// a hook which starts just before the drain to capture later in-flight prompts.
export function createSessionReplacementHookTracker() {
  const live = new WeakMap()
  const hooks = new WeakMap()
  const addPrompt = (handle, prompt) => {
    if (!handle.prompts.includes(prompt)) handle.prompts.push(prompt)
  }
  const capture = (owner, prompts) => {
    const active = hooks.get(owner)
    if (!active) return
    for (const handle of active) {
      for (const prompt of Array.isArray(prompts) ? prompts : []) addPrompt(handle, prompt)
    }
  }
  return {
    set(owner, prompts) {
      const snapshot = Array.isArray(prompts) ? [...prompts] : []
      live.set(owner, snapshot)
      capture(owner, snapshot)
      return this
    },
    get: owner => live.get(owner),
    has: owner => live.has(owner),
    delete: owner => live.delete(owner),
    begin(owner) {
      if (!owner || typeof owner !== 'object') return null
      const handle = { owner, prompts: [], active: true }
      const active = hooks.get(owner) || new Set()
      active.add(handle)
      hooks.set(owner, active)
      capture(owner, live.get(owner))
      return handle
    },
    finish(handle) {
      if (!handle?.active) return false
      const active = hooks.get(handle.owner)
      active?.delete(handle)
      if (!active?.size) hooks.delete(handle.owner)
      handle.active = false
      handle.prompts = []
      return true
    },
    prompts: handle => handle?.active ? [...handle.prompts] : [],
  }
}

// A retained queue can outlive a failed resurrection. A later owner message is
// the explicit retry signal only when no process, wake, maintenance operation,
// or active drain already owns delivery.
export function shouldRetryDormantSessionWake({
  pending = false,
  providerAlive = false,
  waking = false,
  updating = false,
  draining = false,
} = {}) {
  return Boolean(pending && !providerAlive && !waking && !updating && !draining)
}

// Startup-completion evidence is process-local, but provider processes can
// survive a daemon restart. Snapshot only the exact bindings loaded at boot so
// recovery may reconstruct that evidence once. Any SessionStart observed by
// this daemon revokes the claim; a metadata failure in the current process must
// therefore remain fail-closed until the owner's explicit retry.
export function createBootSessionInputClaims(state) {
  const claims = new WeakMap()
  for (const session of Object.values(state?.sessions || {})) {
    if (!session || typeof session !== 'object') continue
    claims.set(session, {
      id: session.id,
      channel: session.channel,
      pid: session.pid,
      tmux: session.tmux,
      provider: providerOf(session),
    })
  }
  const matches = session => {
    const claim = claims.get(session)
    return Boolean(claim && session?.id === claim.id && session.channel === claim.channel &&
      session.pid === claim.pid && session.tmux === claim.tmux && providerOf(session) === claim.provider)
  }
  return {
    consume(session) {
      if (!matches(session)) return false
      claims.delete(session)
      return true
    },
    revoke: session => claims.delete(session),
  }
}

// A provider can remain alive after a provably failed tmux/channel write. The
// retained queue must then be allowed to reacquire the ordered-input fence once
// the exact authoritative surface is idle. Without this distinction, the
// dormant-wake guard treats "PID exists" as success and strands the queue.
export function shouldRecoverLiveSessionInput({
  pending = false,
  authoritative = false,
  providerAlive = false,
  tmuxAlive = false,
  startupComplete = false,
  surfaceReady = false,
  waking = false,
  updating = false,
  draining = false,
  scheduled = false,
  retryReady = true,
} = {}) {
  return Boolean(pending && authoritative && providerAlive && tmuxAlive &&
    startupComplete && surfaceReady && !waking && !updating && !draining && !scheduled && retryReady)
}

// Startup metadata is allowed to fail without trapping the session behind a
// stale maintenance marker. An active drain retains exclusive ownership; a
// surviving queue remains the direct-input fence but becomes explicitly
// retryable through /sab-update.
export function recoverSessionInputFence(sessionId, {
  pendingBySession,
  updatingSessionIds,
  drainingSessionIds,
  fenceOwners,
  expectedOwner = null,
} = {}) {
  if (!sessionId) return 'released'
  if (expectedOwner && fenceOwners?.get(sessionId) !== expectedOwner) return 'superseded'
  if (drainingSessionIds?.has(sessionId)) return 'draining'
  updatingSessionIds?.delete(sessionId)
  if (!expectedOwner || fenceOwners?.get(sessionId) === expectedOwner) fenceOwners?.delete(sessionId)
  return pendingBySession?.get(sessionId)?.length ? 'retry' : 'released'
}

// Drain until the queue is observably empty. New input can arrive while an
// earlier paste is awaiting the provider; it remains fenced and is picked up
// by the next loop iteration instead of overtaking the queued prompt.
export async function drainSessionInputQueue(sessionIdentity, {
  pendingBySession,
  updatingSessionIds,
  drainingSessionIds,
  fenceOwners,
  expectedOwner = null,
  inFlightPrompts,
  inFlightOwner = null,
  deliver,
} = {}) {
  const resolveIdentity = typeof sessionIdentity === 'function' ? sessionIdentity : () => sessionIdentity
  let activeId = resolveIdentity()
  if (!activeId || typeof deliver !== 'function') throw new TypeError('session input drain requires an identity and deliver function')
  if (drainingSessionIds?.has(activeId)) return false
  drainingSessionIds?.add(activeId)
  const followReplacement = () => {
    const nextId = resolveIdentity()
    if (!nextId || nextId === activeId) return activeId
    drainingSessionIds?.delete(activeId)
    if (drainingSessionIds?.has(nextId)) throw new Error('replacement session already has an input drain')
    activeId = nextId
    drainingSessionIds?.add(activeId)
    return activeId
  }
  let completed = false
  try {
    while (true) {
      const sessionId = followReplacement()
      const batch = [...(pendingBySession?.get(sessionId) || [])]
      if (!batch.length) break
      pendingBySession.set(sessionId, [])
      for (let index = 0; index < batch.length; index++) {
        if (inFlightPrompts && inFlightOwner) inFlightPrompts.set(inFlightOwner, batch.slice(index))
        try {
          await deliver(batch[index])
          if (inFlightPrompts && inFlightOwner) {
            if (index + 1 < batch.length) inFlightPrompts.set(inFlightOwner, batch.slice(index + 1))
            else inFlightPrompts.delete(inFlightOwner)
          }
        } catch (error) {
          const replacementId = followReplacement()
          const arrived = pendingBySession.get(replacementId) || []
          pendingBySession.set(replacementId, [...batch.slice(index), ...arrived])
          throw error
        }
      }
    }
    const sessionId = followReplacement()
    if (expectedOwner && fenceOwners?.get(sessionId) !== expectedOwner) {
      throw new Error('session input fence ownership changed during delivery')
    }
    pendingBySession?.delete(sessionId)
    updatingSessionIds?.delete(sessionId)
    if (!expectedOwner || fenceOwners?.get(sessionId) === expectedOwner) fenceOwners?.delete(sessionId)
    completed = true
    return true
  } finally {
    drainingSessionIds?.delete(activeId)
    if (inFlightPrompts && inFlightOwner) inFlightPrompts.delete(inFlightOwner)
    // A failed delivery deliberately retains the maintenance fence and queue.
    // Callers may retry, but direct provider input must not overtake it.
    if (!completed && pendingBySession && !pendingBySession.has(activeId)) pendingBySession.set(activeId, [])
  }
}

// Stop every eligible session for one provider before swapping its CLI, then
// resume every session even when the update check itself fails. Callers provide
// all effects so this orchestration can be regression-tested without Slack,
// tmux, provider binaries, or persisted state.
export async function runBulkSessionUpdate(sessions, {
  revalidateSession,
  stopSession,
  updateProvider,
  resumeSession,
}) {
  const providers = []
  const results = []
  for (const [provider, group] of groupUpdateSessions(sessions)) {
    const stopped = []
    for (const session of group) {
      let reason = null
      try { reason = await revalidateSession(session) } catch (error) { reason = String(error?.message || error) }
      if (reason) {
        results.push({ session, provider, status: 'skipped', reason })
        continue
      }
      try {
        const stopResult = await stopSession(session)
        stopped.push({ session, stopResult })
      } catch (error) {
        results.push({ session, provider, status: 'failed', phase: 'stop', error: String(error?.message || error) })
      }
    }
    if (!stopped.length) continue

    let update = null
    let updateError = null
    try { update = await updateProvider(provider) } catch (error) { updateError = String(error?.message || error) }
    providers.push({ provider, update, error: updateError })

    for (const { session, stopResult } of stopped) {
      try {
        await resumeSession(session, { update, updateError }, stopResult)
        results.push({ session, provider, status: 'resumed', update, updateError })
      } catch (error) {
        results.push({ session, provider, status: 'failed', phase: 'resume', error: String(error?.message || error), update, updateError })
      }
    }
  }
  return { providers, results }
}
