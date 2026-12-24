import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sab = path.join(root, 'bin', 'sab')
const runner = path.join(root, 'scripts', 'run-session.sh')
const claudeConsent = path.join(root, 'scripts', 'claude-consent.sh')

test('sab is the only public session launcher', () => {
  assert.equal(fs.existsSync(sab), true)
  for (const legacy of ['ccs', 'ccs-codex', 'ccs-spawn', 'ccs-window', 'sab-cc', 'sab-codex', 'sab-pi']) {
    assert.equal(fs.existsSync(path.join(root, 'bin', legacy)), false, `${legacy} still exists`)
  }
  const source = fs.readFileSync(sab, 'utf8')
  assert.match(source, /new\).*claude\|codex\|pi/s)
  assert.match(source, /terminal\)/)
  assert.match(source, /team\)/)
  assert.match(source, /node\)/)
  assert.match(source, /__run\)/)
})

test('daemon-created sessions use one detached tmux runner and never require Ghostty', () => {
  const util = fs.readFileSync(path.join(root, 'daemon', 'util.mjs'), 'utf8')
  const daemon = fs.readFileSync(path.join(root, 'daemon', 'daemon.mjs'), 'utf8')
  assert.match(util, /'new-session', '-d'/)
  assert.match(util, /path\.join\(BRIDGE, 'bin', 'sab'\), '__run', provider/)
  const spawnBody = util.slice(util.indexOf('export async function spawnSession'))
  assert.doesNotMatch(spawnBody.split('export async function availableModels')[0], /Ghostty\.app/)
  assert.doesNotMatch(daemon, /CLOSE_GRACE_MS|terminal closed → ending session/)
  assert.match(util, /detach-client', '-s', tname/)
})

test('the private runner exports the authoritative provider and shared bridge identity', () => {
  const source = fs.readFileSync(runner, 'utf8')
  assert.match(source, /export CCS_PROVIDER="\$provider"/)
  assert.match(source, /export CCS_BRIDGE=1/)
  assert.match(source, /run_claude/)
  assert.match(source, /run_codex/)
  assert.match(source, /run_pi/)
})

// Claude Code 2.1.296 registers channel notifications from a server: entry only
// when it is loaded as a development channel; on --channels it is skipped as
// "not on the approved channels allowlist".
test('Claude runner loads its private channel server as a development channel', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-claude-channel-'))
  try {
    const log = path.join(temp, 'claude-argv')
    fs.writeFileSync(path.join(temp, 'claude'), '#!/bin/bash\nprintf "%s\\n" "$@" > "$CLAUDE_TEST_LOG"\n', { mode: 0o755 })
    const run = spawnSync(sab, ['__run', 'claude', '--model', 'opus', '--resume', 'session-id'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${temp}:${process.env.PATH}`,
        CCS_CONFIG_DIR: temp,
        CCS_NO_TMUX: '1',
        TMUX: '',
        CLAUDE_TEST_LOG: log,
      },
    })
    assert.equal(run.status, 0, run.stderr)
    const args = fs.readFileSync(log, 'utf8').trim().split('\n')
    assert.deepEqual(args.slice(0, 4), [
      '--mcp-config', path.join(temp, 'mcp.json'), '--dangerously-load-development-channels', 'server:slack-bridge',
    ])
    assert.deepEqual(args.slice(4), ['--model', 'opus', '--resume', 'session-id'])
    assert.equal(args.includes('--channels'), false)
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
})

// Claude Code stops a resumed conversation at a question in two cases: when it
// continues on another login (2.1.339), and when it is large, has been idle for
// a while and has a prepared summary. Nobody is at a detached session's terminal
// to answer, so the runner turns both questions off.
test('Claude runner resumes a conversation without a question to answer', () => {
  const quiet = { CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1', CLAUDE_CODE_RESUME_TOKEN_THRESHOLD: '1000000000' }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-claude-resume-questions-'))
  try {
    const log = path.join(temp, 'claude-env')
    fs.writeFileSync(path.join(temp, 'claude'), `#!/bin/bash\nprintf "%s\\n" ${Object.keys(quiet).map(name => `"${name}=\${${name}-unset}"`).join(' ')} > "$CLAUDE_TEST_LOG"\n`, { mode: 0o755 })
    const launch = (extra = {}) => {
      const env = {}
      for (const [key, value] of Object.entries(process.env)) {
        // An enclosing SAB or Claude session must not steer the launch under test.
        if (!/^(CCS_|CLAUDE)/.test(key) && key !== 'TMUX') env[key] = value
      }
      Object.assign(env, { PATH: `${temp}:${process.env.PATH}`, CCS_CONFIG_DIR: temp, CCS_NO_TMUX: '1', CLAUDE_TEST_LOG: log, ...extra })
      const run = spawnSync(sab, ['__run', 'claude', '--resume', 'session-id'], { encoding: 'utf8', env })
      assert.equal(run.status, 0, run.stderr)
      return Object.fromEntries(fs.readFileSync(log, 'utf8').trim().split('\n').map(line => line.split('=')))
    }
    assert.deepEqual(launch(), quiet)
    assert.deepEqual(launch({ CCS_POOL_ACCOUNT: '1' }), quiet)
    // An operator who sets a variable keeps that question.
    for (const name of Object.keys(quiet)) assert.deepEqual(launch({ [name]: '0' }), { ...quiet, [name]: '0' })
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
})

test('Claude trust helper selects the affirmative row instead of confirming the default exit', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-claude-trust-'))
  try {
    const log = path.join(temp, 'keys')
    const selected = path.join(temp, 'selected-yes')
    const ended = path.join(temp, 'ended')
    fs.writeFileSync(path.join(temp, 'tmux'), `#!/bin/bash
case "$1" in
  has-session) [ ! -f "$TMUX_TEST_ENDED" ] ;;
  capture-pane)
    printf '%s\\n' 'Quick safety check: Is this a project you created or one you trust?'
    if [ -f "$TMUX_TEST_SELECTED" ]; then
      printf '%s\\n' '  No, exit' ' ❯ Yes, I trust this folder'
    else
      printf '%s\\n' ' ❯ No, exit' '   Yes, I trust this folder'
    fi
    ;;
  send-keys)
    key="\${!#}"
    printf '%s\\n' "$key" >> "$TMUX_TEST_LOG"
    if [ "$key" = Down ]; then : > "$TMUX_TEST_SELECTED"; fi
    if [ "$key" = Enter ]; then : > "$TMUX_TEST_ENDED"; fi
    ;;
esac
`, { mode: 0o755 })
    const run = spawnSync(claudeConsent, ['sab-test'], {
      encoding: 'utf8', timeout: 10000,
      env: {
        ...process.env,
        PATH: `${temp}:${process.env.PATH}`,
        TMUX_TEST_LOG: log,
        TMUX_TEST_SELECTED: selected,
        TMUX_TEST_ENDED: ended,
      },
    })
    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), ['Down', 'Enter'])
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
})

test('local sab new preserves provider argv without evaluating it through a shell', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-local-new-'))
  try {
    const marker = path.join(temp, 'must-not-exist')
    fs.writeFileSync(path.join(temp, 'tmux'), '#!/bin/bash\nprintf "%s\\n" "$@"\n', { mode: 0o755 })
    // With pi found on PATH the runner looks in no install folder, so this stub is the only tmux it starts.
    fs.writeFileSync(path.join(temp, 'pi'), '#!/bin/bash\nexit 0\n', { mode: 0o755 })
    const literal = `--model=literal;touch ${marker}`
    const run = spawnSync(sab, ['new', 'pi', '--cwd', temp, literal, '--thinking=xhigh'], {
      encoding: 'utf8', env: {
        ...process.env, PATH: `${temp}:${process.env.PATH}`, TMUX: '', CCS_TMUX: '', CCS_NO_TMUX: '',
      },
    })
    assert.equal(run.status, 0, run.stderr)
    const args = run.stdout.trim().split('\n')
    assert.equal(args[0], 'new-session')
    assert.ok(args.includes('--'))
    assert.ok(args.includes('env'))
    assert.ok(args.includes('CCS_PROVIDER=pi'))
    assert.ok(args.includes(literal))
    assert.equal(fs.existsSync(marker), false)
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
})

// The runner looks for a provider missing from PATH in the usual install folders. Those folders come
// after PATH: put first, a real program in them would shadow a stub that a test put first on PATH, and
// the test would start it.
test('runner looks for a missing provider after PATH, so it never shadows a program PATH finds', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-path-order-'))
  try {
    const stubs = path.join(temp, 'stubs')
    const home = path.join(temp, 'home')
    const installed = path.join(home, '.local', 'bin')
    fs.mkdirSync(stubs)
    fs.mkdirSync(installed, { recursive: true })
    const log = path.join(temp, 'claude-saw')
    fs.writeFileSync(path.join(stubs, 'tmux'), '#!/bin/bash\necho stub-session\n', { mode: 0o755 })
    // A tmux in the install folder too, which the runner must not reach while PATH has one.
    fs.writeFileSync(path.join(installed, 'tmux'), '#!/bin/bash\necho installed-session\n', { mode: 0o755 })
    // Claude only in the install folder, where the runner still finds it.
    fs.writeFileSync(path.join(installed, 'claude'), '#!/bin/bash\nprintf "%s\\n" "$CCS_TMUX" > "$CLAUDE_TEST_LOG"\n', { mode: 0o755 })
    const run = spawnSync(runner, ['claude'], {
      encoding: 'utf8',
      env: {
        PATH: `${stubs}:/usr/bin:/bin`, HOME: home, CCS_CONFIG_DIR: path.join(temp, 'config'),
        TMUX: 'test-client', CLAUDE_TEST_LOG: log,
      },
    })
    assert.equal(run.status, 0, run.stderr)
    // The runner names its tmux session with the first tmux on its PATH.
    assert.equal(fs.readFileSync(log, 'utf8').trim(), 'stub-session')
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
})

test('Codex runner observes semantic commentary through a loopback App Server proxy', () => {
  const source = fs.readFileSync(runner, 'utf8')
  assert.match(source, /app-server --listen ws:\/\/127\.0\.0\.1:0/)
  assert.match(source, /codex-event-proxy\.mjs/)
  assert.match(source, /codex --remote "\$proxy_url"/)
  assert.match(source, /check_for_update_on_startup=false/)
  assert.match(source, /using the direct TUI/)
})

test('Codex runner lets the event proxy drain before stopping its App Server', () => {
  const source = fs.readFileSync(runner, 'utf8')
  const cleanup = /cleanup_sidecars\(\) \{([\s\S]*?)\n  \}/.exec(source)?.[1] || ''
  const stopProxy = cleanup.indexOf('kill "$proxy_pid"')
  const waitProxy = cleanup.indexOf('wait "$proxy_pid"')
  const stopApp = cleanup.indexOf('kill "$app_pid"')
  const waitApp = cleanup.indexOf('wait "$app_pid"')
  assert.ok(stopProxy >= 0 && waitProxy > stopProxy, 'proxy must be stopped and reaped')
  assert.ok(stopApp > waitProxy, 'App Server must remain alive until the proxy drain completes')
  assert.ok(waitApp > stopApp, 'App Server must be reaped after it is stopped')
})

test('Codex App Server remains live throughout the proxy shutdown drain', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-codex-drain-order-'))
  try {
    const appPid = path.join(temp, 'app.pid')
    const observed = path.join(temp, 'proxy-observed')
    fs.writeFileSync(path.join(temp, 'codex'), `#!/bin/bash
if [ "$1" = app-server ]; then
  printf '%s\n' "$$" > "$CODEX_APP_PID_FILE"
  printf '%s\n' 'listening on: ws://127.0.0.1:45678'
  trap 'exit 0' TERM INT
  while :; do sleep 1; done
fi
exit 0
`, { mode: 0o755 })
    fs.writeFileSync(path.join(temp, 'node'), `#!/bin/bash
printf '%s\n' 'listening on: ws://127.0.0.1:45679'
observe_app() {
  sleep 0.2
  pid="$(cat "$CODEX_APP_PID_FILE")"
  if kill -0 "$pid" 2>/dev/null; then printf '%s\n' alive > "$CODEX_PROXY_OBSERVED"
  else printf '%s\n' dead > "$CODEX_PROXY_OBSERVED"; fi
  exit 0
}
trap observe_app TERM INT
while :; do sleep 1; done
`, { mode: 0o755 })

    const run = spawnSync(sab, ['__run', 'codex'], {
      encoding: 'utf8', timeout: 10000,
      env: {
        ...process.env,
        PATH: `${temp}:${process.env.PATH}`,
        TMPDIR: temp,
        TMUX: 'test-client',
        CCS_TMUX: 'sab-drain-order',
        CODEX_APP_PID_FILE: appPid,
        CODEX_PROXY_OBSERVED: observed,
      },
    })
    assert.equal(run.status, 0, run.stderr)
    assert.equal(fs.readFileSync(observed, 'utf8').trim(), 'alive')
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

test('Codex runner surfaces and propagates an exhausted proxy shutdown drain', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-codex-drain-failure-'))
  try {
    fs.writeFileSync(path.join(temp, 'codex'), `#!/bin/bash
if [ "$1" = app-server ]; then
  printf '%s\n' 'listening on: ws://127.0.0.1:45678'
  trap 'exit 0' TERM INT
  while :; do sleep 1; done
fi
exit 0
`, { mode: 0o755 })
    fs.writeFileSync(path.join(temp, 'node'), `#!/bin/bash
printf '%s\n' 'listening on: ws://127.0.0.1:45679'
trap 'printf "%s\\n" "sab Codex event proxy: shutdown drain timed out; stable final was not delivered" >&2; exit 1' TERM INT
while :; do sleep 1; done
`, { mode: 0o755 })

    const run = spawnSync(sab, ['__run', 'codex'], {
      encoding: 'utf8', timeout: 10000,
      env: {
        ...process.env, PATH: `${temp}:${process.env.PATH}`, TMPDIR: temp,
        TMUX: 'test-client', CCS_TMUX: 'sab-drain-failure',
      },
    })
    assert.notEqual(run.status, 0)
    assert.match(run.stderr, /shutdown drain timed out; stable final was not delivered/)
    assert.match(run.stderr, /Codex response delivery did not drain/)
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

test('Codex runner inserts the transparent event proxy without changing user flags', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-codex-proxy-'))
  try {
    const log = path.join(temp, 'codex-argv')
    const flagsLog = path.join(temp, 'codex-user-flags')
    fs.writeFileSync(path.join(temp, 'codex'), `#!/bin/bash
if [ "$1" = app-server ]; then
  printf '%s\n' 'listening on: ws://127.0.0.1:45678'
  trap 'exit 0' TERM INT
  while :; do sleep 1; done
fi
printf '%s\n' "$@" > "$CODEX_TEST_LOG"
printf '%s\n' "$CCS_FLAGS" > "$CODEX_TEST_FLAGS_LOG"
`, { mode: 0o755 })
    const run = spawnSync(sab, ['__run', 'codex', '--model', 'gpt-test', '--search'], {
      encoding: 'utf8', timeout: 10000,
      env: {
        ...process.env, PATH: `${temp}:${process.env.PATH}`, TMPDIR: temp,
        TMUX: 'test-client', CCS_TMUX: 'sab-test', CODEX_TEST_LOG: log,
        CODEX_TEST_FLAGS_LOG: flagsLog,
      },
    })
    assert.equal(run.status, 0, run.stderr)
    const args = fs.readFileSync(log, 'utf8').trim().split('\n')
    assert.equal(args[0], '--remote')
    assert.match(args[1], /^ws:\/\/127\.0\.0\.1:\d+$/)
    assert.deepEqual(args.slice(2), [
      '-c', 'check_for_update_on_startup=false',
      '-c', 'tui.keymap.chat.interrupt_turn="f12"',
      '--model', 'gpt-test', '--search',
    ])
    assert.equal(fs.readFileSync(flagsLog, 'utf8').trim(), '--model gpt-test --search')
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
})

test('Codex runner falls back to the direct TUI when App Server is unavailable', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-codex-fallback-'))
  try {
    const log = path.join(temp, 'codex-argv')
    fs.writeFileSync(path.join(temp, 'codex'), `#!/bin/bash
if [ "$1" = app-server ]; then exit 1; fi
printf '%s\n' "$@" > "$CODEX_TEST_LOG"
`, { mode: 0o755 })
    const run = spawnSync(sab, ['__run', 'codex', '--search'], {
      encoding: 'utf8', timeout: 10000,
      env: { ...process.env, PATH: `${temp}:${process.env.PATH}`, TMPDIR: temp, TMUX: 'test-client', CCS_TMUX: 'sab-test', CODEX_TEST_LOG: log },
    })
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.stderr, /using the direct TUI/)
    assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'), [
      '-c', 'check_for_update_on_startup=false',
      '-c', 'tui.keymap.chat.interrupt_turn="f12"',
      '--search',
    ])
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
})

test('Pi runner translates validated inline values to native argv pairs', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-pi-argv-'))
  try {
    fs.writeFileSync(path.join(temp, 'pi'), '#!/bin/bash\nprintf "%s\\n" "$@"\n', { mode: 0o755 })
    const run = spawnSync(sab, ['__run', 'pi', '--safe', '--model=qwen38-local/qwen3.8-27b', '--thinking=xhigh', '--provider=local', '--session', 'pi-session-id'], {
      encoding: 'utf8', env: { ...process.env, CCS_NO_TMUX: '1', PATH: `${temp}:${process.env.PATH}` },
    })
    assert.equal(run.status, 0, run.stderr)
    assert.deepEqual(run.stdout.trim().split('\n').slice(2), [
      '--model', 'qwen38-local/qwen3.8-27b', '--thinking', 'xhigh', '--provider', 'local', '--session', 'pi-session-id',
    ])
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
})

// The development-channel confirmation appears on every Claude launch. The
// helper accepts it only for SAB's own server and only on the affirmative row.
function devChannelConsent({ channels = 'server:slack-bridge', selected = 'accept', maxCaptures = 40 } = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-claude-dev-channel-'))
  try {
    const log = path.join(temp, 'keys')
    const state = path.join(temp, 'selection')
    const ended = path.join(temp, 'ended')
    const captures = path.join(temp, 'captures')
    fs.writeFileSync(state, selected)
    fs.writeFileSync(path.join(temp, 'tmux'), `#!/bin/bash
case "$1" in
  has-session)
    [ ! -f "$TMUX_TEST_ENDED" ] && [ "$(wc -l < "$TMUX_TEST_CAPTURES" 2>/dev/null || echo 0)" -lt ${maxCaptures} ] ;;
  capture-pane)
    echo x >> "$TMUX_TEST_CAPTURES"
    printf '%s\\n' '  WARNING: Loading development channels' \\
      '  --dangerously-load-development-channels is for local channel development only.' \\
      '  Channels: ${channels}'
    if [ "$(cat "$TMUX_TEST_STATE")" = accept ]; then
      printf '%s\\n' '  ❯ 1. I am using this for local development' '    2. Exit'
    else
      printf '%s\\n' '    1. I am using this for local development' '  ❯ 2. Exit'
    fi
    printf '%s\\n' '  Enter to confirm · Esc to cancel'
    ;;
  send-keys)
    key="\${!#}"
    printf '%s\\n' "$key" >> "$TMUX_TEST_LOG"
    if [ "$key" = Up ]; then printf accept > "$TMUX_TEST_STATE"; fi
    if [ "$key" = Enter ]; then : > "$TMUX_TEST_ENDED"; fi
    ;;
esac
`, { mode: 0o755 })
    const run = spawnSync(claudeConsent, ['sab-test'], {
      encoding: 'utf8', timeout: 30000,
      env: {
        ...process.env,
        PATH: `${temp}:${process.env.PATH}`,
        TMUX_TEST_LOG: log, TMUX_TEST_STATE: state, TMUX_TEST_ENDED: ended, TMUX_TEST_CAPTURES: captures,
      },
    })
    assert.equal(run.status, 0, run.stderr)
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

test('Claude consent helper confirms the development channel only for SAB\'s own server', () => {
  assert.deepEqual(devChannelConsent(), ['Enter'])
  assert.deepEqual(devChannelConsent({ selected: 'exit' }), ['Up', 'Enter'],
    'a default of Exit is moved to the affirmative row before confirming')
  assert.deepEqual(devChannelConsent({ channels: 'server:other-bridge', maxCaptures: 6 }), [],
    'another development channel is left for a human')
  assert.deepEqual(devChannelConsent({ channels: 'server:slack-bridge, server:other-bridge', maxCaptures: 6 }), [],
    'an extra development channel is left for a human')
  assert.deepEqual(devChannelConsent({ channels: 'server:slack-bridge, server:slack-bridge' }), ['Enter'],
    'SAB\'s own channel listed twice is still only SAB\'s channel')
})
