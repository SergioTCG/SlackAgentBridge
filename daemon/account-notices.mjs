// Session channels can include collaborators and outside guests, so what SAB
// posts there about accounts names none: no email, alias, profile, key or
// group. Each builder returns that neutral text as `channel`, and as `owner`
// the owner's copy, which carries the details and the session channel's link.
// The owner's copy goes only to the control channel. Without one it is
// dropped; it is never posted to the session channel instead.

const link = channelId => `<#${channelId}>`
const RESUME = 'resuming the same conversation with its current settings…'
const LEGACY_ATTESTED = ' Legacy token identity is owner-attested only; this does not authorize automatic switching.'

// The restart that moves a session to another account. An automatic move posts
// only the owner's copy of this and of its completion.
export function handoverStartNotice({ channelId, source = null, target, usageLimit = false, taskId = null }) {
  if (!usageLimit) {
    return { channel: `🔐 Switching subscription; ${RESUME}`, owner: `🔐 ${link(channelId)}: Switching subscription to ${target.email}; ${RESUME}` }
  }
  const task = taskId ? ` Team task \`${taskId}\` continues unchanged.` : ''
  return {
    channel: `🔐 This session's account has reached its usage limit. Switching subscription; ${RESUME}${task}`,
    owner: `🔐 ${link(channelId)}: ${source?.email || 'This account'} has reached its usage limit. Switching subscription to ${target.email}; ${RESUME}${task}`,
  }
}

// A committed handover. The resume note and the team task name no account.
export function handoverCompleteNotice({ channelId, source = null, target, group, usageLimit = false, taskId = null, note = '', identityVerified = true }) {
  const task = taskId ? `; team task \`${taskId}\` continues unchanged` : ''
  const rest = `${note ? ` ${note}` : ''}${identityVerified ? '' : LEGACY_ATTESTED}`
  return {
    channel: `Account handover complete.${usageLimit ? ` The previous account had reached its usage limit${task}.` : ''}${rest}`,
    owner: `${link(channelId)}: Account handover complete: ${target.email} (${group}).` +
      `${usageLimit ? ` ${source?.email || 'The previous account'} had reached its usage limit${task}.` : ''}${rest}`,
  }
}

// An owner's choice for a dormant session, applied at its next resume.
export function selectionSavedNotice({ channelId, target }) {
  const applies = 'It will apply on the next owner-requested resume.'
  return { channel: `Account selection saved. ${applies}`, owner: `${link(channelId)}: Account selection saved: ${target.email}. ${applies}` }
}

// Held work paused at its account's usage limit.
export function usageLimitPauseNotice({ channelId, provider, email }) {
  const label = provider === 'codex' ? 'Codex' : 'Claude'
  const paused = 'SAB paused this turn: it moves to an account with capacity, or resumes here once the limit resets.'
  return { channel: `⏸️ ${label} hit its account's usage limit. ${paused}`, owner: `⏸️ ${link(channelId)}: ${label} hit the usage limit on ${email}. ${paused}` }
}

// The legacy named-subscription switch; no name means the Mac's own login.
export function subscriptionSwitchNotice({ channelId, name = null }) {
  const label = name ? `\`${name}\`` : "this machine's own login"
  return {
    channel: '🔐 *Switching subscription.* Restarting and resuming this conversation…',
    owner: `🔐 ${link(channelId)}: *Switching subscription* → ${label}. Restarting and resuming this conversation…`,
  }
}

// `/sab-new` answers where it was typed. The control channel keeps its notice
// as it was; anywhere else the new session's account is the owner's to see.
export function spawnNotice({ channelId, command, cwd, account = null, email = null, inControl = false }) {
  const spawning = `🚀 Spawning \`${command}\` in \`${cwd}\``
  const on = account ? ` under \`${account}\`` : email ? ` on ${email}` : ''
  if (inControl || !on) return { channel: `${spawning}${on}…`, owner: null }
  return { channel: `${spawning}…`, owner: `${spawning} from ${link(channelId)}${on}…` }
}

// The reply in a session channel when account details were asked for there.
export function accountDetailsPointer({ controlAvailable = true, lead = null } = {}) {
  const where = controlAvailable ? 'Account details are shown only in the bridge control channel; SAB posted them there.'
    : 'Account details are shown only in the bridge control channel, which is unavailable right now.'
  return lead ? `${lead} ${where}` : `🔒 ${where}`
}
