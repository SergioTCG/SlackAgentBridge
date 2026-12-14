import { escapeText } from './slackout.mjs'

// A question for approval can wait unseen for hours: its card is one message
// among many, and while it is open SAB holds the session's team tasks and
// account moves back. Once it has been open for an hour, its channel gets one
// reminder. Codex and Pi questions expire after 9.5 minutes, so in practice
// only Claude's stay open that long.

export const PERMISSION_REMINDER_AFTER_MS = 60 * 60_000

// The open questions due for their one reminder, by channel.
export function duePermissionReminders(perms, now = Date.now()) {
  const due = new Map()
  for (const [rid, request] of Object.entries(perms || {})) {
    const askedAt = Number(request?.ts) * 1000
    if (!request?.channel || request.remindedAt || !(askedAt > 0) || now - askedAt < PERMISSION_REMINDER_AFTER_MS) continue
    if (!due.has(request.channel)) due.set(request.channel, [])
    due.get(request.channel).push({ rid, request })
  }
  return due
}

const agentName = provider => provider === 'codex' ? 'Codex' : provider === 'pi' ? 'Pi' : 'Claude'
const toolName = tool => `\`${escapeText(String(tool || 'a tool').replace(/[`|]/g, ''))}\``

// questions: [{ request, link }], where link is the card's permalink or null.
// "Open" rather than "waiting": a card whose call SAB could not identify may
// already have been answered in the terminal.
export function permissionReminderText(questions) {
  const agent = agentName(questions[0]?.request?.provider)
  if (questions.length === 1) {
    const [{ request, link }] = questions
    return `⏰ A question for approval has been open for over an hour: ${agent} wants to use ${toolName(request.tool)}.` +
      (link ? ` <${link}|Open it>` : '')
  }
  return `⏰ ${questions.length} questions for approval have been open for over an hour: ${agent} wants to use ` +
    questions.map(({ request, link }) => toolName(request.tool) + (link ? ` (<${link}|open>)` : '')).join(', ') + '.'
}
