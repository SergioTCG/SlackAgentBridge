import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile as execFileCallback } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { claudeStartupQuestion, claudeTrustQuestion } from '../daemon/claude-terminal.mjs'

const execFile = promisify(execFileCallback)
const script = fileURLToPath(new URL('../scripts/claude-consent.sh', import.meta.url))

// The question as real 80-column terminals showed it, with the folders changed.
// Every screen goes through the daemon's reader and through the script that
// answers a real session, so neither can fall behind the other.
const RULE = '─'.repeat(80)
const screen = (head, yes) => selected => [RULE, ...head, '', ` ${selected === 'no' ? '❯' : ' '} No, exit`, ` ${selected === 'yes' ? '❯' : ' '} ${yes}`, '',
  ' enter to confirm · esc to cancel'].join('\n')
const OLD_HEAD = folder => [' Accessing workspace:', '', ` ${folder}`, '', ' Quick safety check: Is this a project you created or one you trust? (Like your',
  ' own code, a well-known open source project, or work from your team). If not,', " take a moment to review what's in this folder first.", '',
  " Claude Code'll be able to read, edit, and execute files here.", '', ' Files here can run code and change settings without asking.']
const NEW_TAIL = ['', ' Files here can run code without asking.', ' Learn more: https://code.claude.com/docs/en/permissions']
const ANSWERED = {
  '2.1.353, a folder': screen([' Trust this folder?', '', ' │ /home/me/projects/a-new-project-with-a-name-that-wraps-in-this-narrow-te',
    ' │ rminal', ...NEW_TAIL], 'Yes, I trust this folder'),
  '2.1.353, a worktree': screen([' Trust this repository?', '', ' │ /home/me/projects/shop', ' │ Opened from /home/me/projects/shop-worktree-2', ...NEW_TAIL],
    'Yes, I trust this repository'),
  '2.1.351, a folder': screen(OLD_HEAD('/home/me/projects/new'), 'Yes, I trust this folder'),
  '2.1.351, a worktree': screen([...OLD_HEAD('/home/me/projects/shop-worktree-2'), ' This folder is part of the repository at:', ' │ /home/me/projects/shop'],
    'Yes, I trust this folder and its repository'),
}
// Left for a person: a broader question, and text that only quotes one.
const LEFT_ALONE = {
  'a question that includes the home folder': screen([' Trust this repository and your home folder?', '', ' │ /home/me', ...NEW_TAIL],
    'Yes, I trust this repository and my home folder'),
  'a reply that quotes the question': selected => ['⏺ The screen said Trust this folder? and then', screen([' Switch model?'], 'Yes, I trust this folder')(selected)].join('\n'),
}

// Runs the real script against a terminal that moves its selection like
// Claude's, and returns the keys it was sent.
async function answer(render, { selected = 'no', captures = 40 } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-claude-trust-'))
  try {
    for (const row of ['no', 'yes', 'none']) fs.writeFileSync(path.join(temp, `screen-${row}`), `${render(row)}\n`)
    fs.writeFileSync(path.join(temp, 'selected'), selected)
    fs.writeFileSync(path.join(temp, 'tmux'), `#!/bin/bash
cd "$TRUST_TEST" || exit 1
case "$1" in
  has-session) [ ! -f ended ] && [ "$(wc -l < captures 2>/dev/null || echo 0)" -lt ${captures} ] ;;
  capture-pane) echo x >> captures; cat "screen-$(cat selected)" ;;
  send-keys)
    key="\${!#}"
    printf '%s\\n' "$key" >> keys
    if [ "$key" = Down ]; then printf yes > selected; fi
    if [ "$key" = Enter ]; then : > ended; fi ;;
esac
`, { mode: 0o755 })
    await execFile(script, ['sab-test'], { timeout: 30000, env: { ...process.env, PATH: `${temp}:${process.env.PATH}`, TRUST_TEST: temp } })
    return fs.existsSync(path.join(temp, 'keys')) ? fs.readFileSync(path.join(temp, 'keys'), 'utf8').trim().split('\n') : []
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

test("Claude's trust question is recognised in both wordings, with the selected answer", () => {
  for (const [name, render] of Object.entries(ANSWERED)) {
    assert.equal(claudeTrustQuestion(render('no')), 'no', name)
    assert.equal(claudeTrustQuestion(render('yes')), 'yes', name)
    assert.equal(claudeTrustQuestion(render('none')), 'unknown', `${name}, no visible selection`)
  }
  for (const [name, render] of Object.entries(LEFT_ALONE)) assert.equal(claudeTrustQuestion(render('yes')), null, name)
  assert.equal(claudeTrustQuestion(''), null)
})

test('a starting session answers the trust question with Yes, and only once Yes is visibly selected', async () => {
  await Promise.all([
    ...Object.entries(ANSWERED).map(async ([name, render]) => assert.deepEqual(await answer(render), ['Down', 'Enter'], name)),
    ...Object.entries(ANSWERED).map(async ([name, render]) => assert.deepEqual(await answer(render, { selected: 'yes' }), ['Enter'], name)),
    ...Object.entries(ANSWERED).map(async ([name, render]) => assert.deepEqual(await answer(render, { selected: 'none', captures: 3 }), [], name)),
    ...Object.entries(LEFT_ALONE).flatMap(([name, render]) => ['no', 'yes'].map(async selected =>
      assert.deepEqual(await answer(render, { selected, captures: 3 }), [], `${name}, ${selected} selected`))),
  ])
})

test('the question a starting Claude waits at is named by its title, never by conversation text', () => {
  assert.equal(claudeStartupQuestion(ANSWERED['2.1.353, a folder']('no')), 'Trust this folder?')
  assert.equal(claudeStartupQuestion(ANSWERED['2.1.353, a worktree']('yes')), 'Trust this repository?')
  assert.equal(claudeStartupQuestion(`${ANSWERED['2.1.353, a folder']('no')}\n\n\n\n`), 'Trust this folder?', 'trailing blank rows')
  assert.equal(claudeStartupQuestion(['⏺ A private answer.', '▔'.repeat(80), '   What do you want to do?', '', '   ❯ 1. Stop and wait for limit to reset',
    '', '   Enter to confirm · Esc to cancel'].join('\n')), 'What do you want to do?')
  for (const [name, pane] of Object.entries({
    'no rule, so the first row may be conversation': ['⏺ A private answer.', ' ❯ 1. Yes', ' enter to confirm · esc to cancel'].join('\n'),
    'a rule with nothing under it but the footer': ['⏺ A private answer.', RULE, ' enter to confirm · esc to cancel'].join('\n'),
    'an idle prompt': ['⏺ A private answer.', RULE, '❯ ', RULE, '  ⏵⏵ bypass permissions on (shift+tab to cycle)'].join('\n'),
    'a prompt with a status line of several rows': ['⏺ A private answer.', RULE, '❯ ', RULE, '  main', '  ⏵⏵ bypass permissions on · 2 shells', '  ⏺ main'].join('\n'),
    'a reply that quotes the footer': ['⏺ Press enter to confirm · esc to cancel', RULE, '❯ ', RULE].join('\n'),
    'an empty screen': '',
  })) assert.equal(claudeStartupQuestion(pane), null, name)
  assert.equal(claudeStartupQuestion([RULE, ' ' + 'x'.repeat(200), ' ❯ 1. Yes', ' enter to confirm · esc to cancel'].join('\n')).length, 80)
})
