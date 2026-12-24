#!/usr/bin/env node
// `npm test`. Runs `node --test` so that no test, and no process a test starts, can reach the
// installation the suite was started from. A shell inside a SAB session carries that session's TMUX,
// its CCS_* settings and the live Slack tokens, its HOME holds the live configuration, and a real
// `tmux` started without TMUX talks to the default socket, where the live tmux server runs.
//
// So the suite runs with:
// - none of a live session's values: TMUX and TMUX_PANE, CCS_*, SLACK_*, SAB_*, a provider's own
//   session values and logins (CLAUDECODE, CLAUDE_CODE_*, CLAUDE_CONFIG_DIR, CODEX_*, PI_*,
//   ANTHROPIC_*, OPENAI_*). A test that needs one sets it itself;
// - an empty HOME of its own, so a path found through HOME is never the live ~/.config/ccs, ~/.claude or ~/.codex;
// - a tmux socket folder of its own (TMUX_TMPDIR), so a real tmux a test starts gets a disposable server;
// - no NODE_TEST_CONTEXT, so a run started inside another test run reports as a run of its own.
// Afterwards every tmux server left in that folder is stopped, and both folders are removed.
// Arguments go to `node --test`, for example `npm test -- test/teams.test.mjs`.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const LIVE_VALUE = /^(TMUX|TMUX_PANE|TMUX_TMPDIR|CLAUDECODE|CLAUDE_CONFIG_DIR|NODE_TEST_CONTEXT)$|^(CCS|SLACK|SAB|CLAUDE_CODE|CODEX|PI|ANTHROPIC|OPENAI)_/

export function testEnvironment(env, { home, tmuxDir }) {
  const kept = Object.entries(env).filter(([name]) => !LIVE_VALUE.test(name))
  return { ...Object.fromEntries(kept), HOME: home, TMUX_TMPDIR: tmuxDir }
}

// Stops every tmux server whose socket is in the run's own folder. Only those sockets are named, so
// no other tmux server can be reached.
export function stopTestTmuxServers(tmuxDir, { run = spawnSync } = {}) {
  const stopped = []
  let folders = []
  try { folders = fs.readdirSync(tmuxDir).filter(name => /^tmux-\d+$/.test(name)) } catch { return stopped }
  for (const folder of folders) {
    let names = []
    try { names = fs.readdirSync(path.join(tmuxDir, folder)) } catch { continue }
    for (const name of names) {
      const socket = path.join(tmuxDir, folder, name)
      try { if (!fs.lstatSync(socket).isSocket()) continue } catch { continue }
      run('tmux', ['-S', socket, 'kill-server'], { stdio: 'ignore', env: { PATH: process.env.PATH || '' } })
      stopped.push(socket)
    }
  }
  return stopped
}

function main(args) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-home-'))
  // A tmux socket path must fit in about 100 characters, and TMPDIR can be long. /tmp is where tmux
  // itself puts its sockets.
  const tmuxDir = fs.mkdtempSync(path.join(fs.existsSync('/tmp') ? '/tmp' : os.tmpdir(), 'sab-tmux-'))
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    stopTestTmuxServers(tmuxDir)
    for (const dir of [home, tmuxDir]) {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch (error) {
        console.error(`npm test: could not remove ${dir}: ${error.message}`)
      }
    }
  }
  const child = spawn(process.execPath, ['--test', ...args], {
    stdio: 'inherit', env: testEnvironment(process.env, { home, tmuxDir }),
  })
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => child.kill(signal))
  child.on('error', error => {
    console.error(`npm test: could not start node --test: ${error.message}`)
    cleanup()
    process.exit(1)
  })
  child.on('exit', (code, signal) => {
    cleanup()
    process.exit(code ?? (signal ? 1 : 0))
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) main(process.argv.slice(2))
