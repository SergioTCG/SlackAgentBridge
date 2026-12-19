// Claude can terminate a turn before its spinner is observable and without
// emitting Stop. Keep the pane/transcript failure grammar in this adapter so
// the shared daemon lifecycle does not accumulate provider-specific checks.

export const CLAUDE_FAILURE_DEDUPE_MS = 5 * 60_000

const clean = value => String(value || '').replace(/\s+/g, ' ').trim()

function classifyFailureParagraph(value) {
  const text = clean(value)
  if (/^Login expired\s*[·•]\s*Please run\s+\/login\.?$/i.test(text)) {
    return { kind: 'auth', text }
  }
  if (/^API Error:\s*529\s+Overloaded\b.*$/i.test(text) ||
      /^(?:Claude(?: Code)?|Anthropic(?: API)?)\s+is\s+(?:currently\s+)?overloaded\b.*$/i.test(text)) {
    return { kind: 'overloaded', text }
  }
  return null
}

// Only classify a whole failure-only batch. An ordinary answer may discuss or
// quote these errors; treating a substring match as terminal would truncate a
// legitimate response before its normal Stop hook arrives.
export function claudeTerminalFailureBatch(value) {
  const paragraphs = String(value || '').trim().split(/\n\s*\n/).map(clean).filter(Boolean)
  if (!paragraphs.length) return null
  const failures = paragraphs.map(classifyFailureParagraph)
  if (failures.some(value => !value)) return null

  const unique = []
  const seen = new Set()
  for (const failure of failures) {
    if (seen.has(failure.kind)) continue
    seen.add(failure.kind)
    unique.push(failure)
  }
  return {
    key: unique.map(failure => failure.kind).join('|'),
    kinds: unique.map(failure => failure.kind),
    text: unique.map(failure => failure.text).join('\n\n'),
  }
}

export function claudePollerDecision({
  spinner = false,
  newAssistantText = '',
  hasForm = false,
  sawSpinner = false,
  idleTicks = 0,
  pendingPermission = false,
} = {}) {
  if (spinner) return { action: 'working', idleTicks: 0 }

  const failure = claudeTerminalFailureBatch(newAssistantText)
  if (failure) return { action: 'failure', idleTicks, failure }
  if (hasForm) return { action: 'form', idleTicks: 0 }

  if (sawSpinner && !pendingPermission) {
    const nextIdle = idleTicks + 1
    return { action: nextIdle >= 4 ? 'finalize' : 'wait', idleTicks: nextIdle }
  }
  return { action: 'wait', idleTicks }
}

// A coordinator follow-up starts a distinct durable work generation even when
// Claude keeps the same native session and poller. Spinner disappearance from
// the preceding generation is not evidence that the follow-up completed.
export function resetClaudePollerEvidence(poller) {
  if (!poller) return null
  poller.sawSpinner = false
  poller.idle = 0
  return poller
}

export function prepareClaudeTerminalDelivery(text, previousFailure = null, now = Date.now()) {
  const raw = String(text || '').trim()
  const batch = claudeTerminalFailureBatch(raw)
  if (!batch) return { text: raw, suppress: false, failure: null }

  const failure = { key: batch.key, at: now }
  const suppress = previousFailure?.key === batch.key &&
    now - Number(previousFailure?.at || 0) < CLAUDE_FAILURE_DEDUPE_MS
  return { text: batch.text, suppress, failure }
}

// Claude asks whether it may trust a folder before it starts there, once per
// login. Claude Code 2.1.353 reworded the question. Both wordings count, and a
// question about more than the folder or its repository does not. The answer is
// the visibly selected row: 'yes', 'no', or 'unknown' when neither is. Keep in
// step with scripts/claude-consent.sh, which answers it for a real session.
const TRUST_QUESTION = /you created or one you trust|^[ \t]*Trust this (?:folder|repository)\?[ \t]*$/m

export function claudeTrustQuestion(pane) {
  const text = String(pane || '')
  if (!TRUST_QUESTION.test(text)) return null
  if (/^[ \t]*(?:❯|>)[ \t]*Yes, I trust this (?:folder|repository)/m.test(text)) return 'yes'
  return /^[ \t]*(?:❯|>)[ \t]*No, exit/m.test(text) ? 'no' : 'unknown'
}

// The title of the dialog a starting Claude waits at, to name it in the log and
// to the owner. Only a screen that ends in Claude's own confirm footer counts,
// and only the first row under the rule that opens the dialog: whatever stands
// above that rule may be conversation text.
const DIALOG_RULE = /^\s*[─▔]{8,}\s*$/

export function claudeStartupQuestion(pane) {
  const rows = String(pane || '').split('\n').filter(row => row.trim())
  if (!/^\s*enter to confirm\b/i.test(rows.at(-1) || '')) return null
  const rule = rows.findLastIndex(row => DIALOG_RULE.test(row))
  const title = rule < 0 ? '' : clean(rows[rule + 1])
  return title && rule + 1 < rows.length - 1 ? title.slice(0, 80) : null
}

// Claude ends a turn at a usage limit with "You've hit your … limit" and, when
// it can sell extra usage, a chooser whose last option buys credits on the
// exhausted account. Report that surface only while the notice is the latest
// output, so an old notice never hides a newer prompt, answer or spinner.
// Claude renders the notice as its own result row (`⎿`) under the turn, and the
// chooser as numbered option rows above its "Enter to confirm" footer; a reply
// that merely quotes either is a `⏺` paragraph and does not count.
const USAGE_LIMIT_NOTICE = /^\s*⎿\s+.*?\b(?:You['’]ve hit your (?:[\w-]+ )*limit|(?:usage|session|weekly|daily|5-hour) limit reached)\b/i
const USAGE_LIMIT_MENU_OPTION = /^\s*(?:❯\s*)?1\.\s+Stop and wait for (?:the )?limit to reset\s*$/i
const USAGE_LIMIT_MENU_FOOTER = /^\s*Enter to confirm\s*·\s*Esc to cancel\s*$/i
const CLAUDE_SPINNER = /[A-Za-z][A-Za-z ]*…\s*\(.*?\)/
// Claude prints a row of its own when background work ends or reports, with the
// same `⏺` as an answer. At a usage limit no answer follows it, so the limit
// still describes the turn. A turn it did start shows a spinner, at first
// without the elapsed time in parentheses.
const BACKGROUND_NOTICE = /^\s*⏺\s+(?:(?:Background command|Monitor event:|Monitor|Agent) "|Background shell command didn['’]t finish\b|\d+ background shell command tasks didn['’]t finish\b|No completion record was found for this background shell command\b)/
const STARTING_SPINNER = /^\s*[·✢✳✶✻✽*]\s+[A-Za-z][A-Za-z' -]*…/

// Claude Code 2.1.318 instead ends the turn with a "⚠ … limit reached" banner
// in the status area under the input box, and no notice row. A reply prints
// above the box, so only a banner under the rule that closes the box counts,
// and only while the box is empty (typed input is newer) and no spinner
// follows the last `⏺` row (a newer turn runs). It is 'ended', never 'menu':
// its Escape cancels only Claude's own automatic continuation.
const USAGE_LIMIT_BANNER = /^\s*⚠\uFE0F?\s+(?:You['’]ve hit your (?:[\w-]+ )*limit|(?:[\w-]+ )?(?:usage|session|weekly|daily|5-hour) limit reached)\b/i
const INPUT_BOX_RULE = /^\s*─{8,}\s*$/

function claudeUsageLimitBanner(lines) {
  const prompt = lines.findLastIndex(line => /^\s*❯/.test(line))
  if (prompt < 0 || !/^\s*❯\s*$/.test(lines[prompt])) return null
  // The next row that is not blank must close the box; anything else there
  // is typed input.
  const under = lines.slice(prompt + 1).filter(line => line.trim())
  if (!INPUT_BOX_RULE.test(under[0] || '') || !under.slice(1).some(line => USAGE_LIMIT_BANNER.test(line))) return null
  const output = lines.findLastIndex(line => /^\s*⏺/.test(line))
  return lines.slice(output + 1).some(line => CLAUDE_SPINNER.test(line)) ? null : 'ended'
}

// The rule that closes the input box ends the conversation. Below it is
// Claude's status area, whose list of running agents marks one with `⏺` too.
function aboveStatusArea(lines) {
  const prompt = lines.findLastIndex(line => /^\s*❯/.test(line))
  const next = prompt < 0 ? -1 : lines.findIndex((line, index) => index > prompt && line.trim())
  return next > 0 && INPUT_BOX_RULE.test(lines[next]) ? lines.slice(0, next) : lines
}

export function claudeUsageLimitSurface(pane) {
  const lines = String(pane || '').split('\n')
  let notice = -1
  for (let i = lines.length - 1; i >= 0 && notice < 0; i--) if (USAGE_LIMIT_NOTICE.test(lines[i])) notice = i
  if (notice < 0) return claudeUsageLimitBanner(lines)
  const later = aboveStatusArea(lines).slice(notice + 1)
  const option = later.findIndex(line => USAGE_LIMIT_MENU_OPTION.test(line))
  const menu = option >= 0 && later.slice(option + 1).some(line => USAGE_LIMIT_MENU_FOOTER.test(line))
  // Newer output, a newer or typed prompt, or a live spinner means the limit
  // no longer describes the current turn. The chooser's own cursor row is not
  // a prompt. A banner below may still show a newer limit.
  const reported = later.findIndex(line => BACKGROUND_NOTICE.test(line))
  if (reported >= 0 && later.slice(reported + 1).some(line => STARTING_SPINNER.test(line))) return claudeUsageLimitBanner(lines)
  if (later.some(line => /^\s*⏺/.test(line) && !BACKGROUND_NOTICE.test(line) || CLAUDE_SPINNER.test(line) ||
      /^\s*[>❯]\s*\S/.test(line) && !(menu && /^\s*❯\s*\d\.\s/.test(line)))) return claudeUsageLimitBanner(lines)
  return menu ? 'menu' : 'ended'
}

// The chooser's last option buys credits on the exhausted account. Send one
// Escape, which cancels it and cannot select any option, then require the
// chooser gone; never a digit, never Enter, never a second key.
export async function dismissClaudeUsageLimitMenu({ capture, sendKey, sleep, attempts = 20, intervalMs = 250 }) {
  let pane = await capture()
  if (claudeUsageLimitSurface(pane) !== 'menu') return { pane, dismissed: false }
  await sendKey('Escape')
  for (let attempt = 0; attempt < attempts && claudeUsageLimitSurface(pane) === 'menu'; attempt++) {
    await sleep(intervalMs)
    pane = await capture()
  }
  if (claudeUsageLimitSurface(pane) === 'menu') throw new Error('account_limit_menu_not_dismissed')
  return { pane, dismissed: true }
}

export const USAGE_LIMIT_RESUME_PROMPT = 'Your account was switched after a usage limit; resume your task where you left off.'

// Re-deliver what the limit interrupted, exactly once: queued input if there
// is any, otherwise one short line. Shells the restart stopped are always
// named, so an idle agent waiting on one is not left waiting forever.
export function usageLimitResumeInput({ interrupted = false, shells = [], queued = 0 } = {}) {
  const parts = []
  if (interrupted && !queued) parts.push(USAGE_LIMIT_RESUME_PROMPT)
  else if (shells.length) parts.push('Your account was switched after a usage limit.')
  if (shells.length) {
    parts.push(`The restart stopped ${shells.length === 1 ? 'the background shell' : `these ${shells.length} background shells`} you had running:\n` +
      shells.slice(0, 8).map(shell => `- ${shell.command}`).join('\n') + (shells.length > 8 ? `\n- and ${shells.length - 8} more` : '') +
      '\nRestart any you still need.')
  }
  const notes = []
  if (interrupted) notes.push(queued ? 'Its queued input resumes the interrupted turn.' : 'The interrupted turn was asked to resume.')
  if (shells.length) notes.push(`${shells.length} background shell${shells.length === 1 ? ' was' : 's were'} stopped, and the agent was given ${shells.length === 1 ? 'its command' : 'their commands'} to restart.`)
  return { prompt: parts.length ? parts.join('\n\n') : null, note: notes.join(' ') }
}

// Claude's Bash tool runs each command as `<shell> -c source <snapshot> … &&
// eval '<command>' < /dev/null && pwd -P >| <file>`. Recover the command from
// exactly that shape; any other process is not a Bash-tool shell.
const BASH_TOOL_SHELL = /^\S*\/(?:zsh|bash|sh) -c source \S*\/shell-snapshots\/snapshot-\S+ .* && eval '((?:[^']|'"'"')*)' < \/dev\/null && pwd -P >\| \S+$/s

export function claudeBackgroundShellCommand(argv) {
  const match = BASH_TOOL_SHELL.exec(String(argv || ''))
  if (!match) return null
  const command = match[1].replace(/'"'"'/g, "'").replace(/\s+/g, ' ').trim()
  if (!command) return null
  return command.length > 300 ? `${command.slice(0, 299)}…` : command
}
