import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { stopTestTmuxServers, testEnvironment } from '../scripts/run-tests.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// Values a shell inside a live SAB session carries. None may reach a test or a process a test starts.
const LIVE = {
  TMUX: '/tmp/tmux-0/default,1,0', TMUX_PANE: '%1', TMUX_TMPDIR: '/tmp',
  SLACK_BOT_TOKEN: 'xoxb-not-a-real-token', SLACK_APP_TOKEN: 'xapp-not-a-real-token',
  CCS_BRIDGE: '1', CCS_TMUX: 'sab-claude-1-1', CCS_PROVIDER: 'claude', SAB_TEAM_URL: 'http://127.0.0.1:8877',
  CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CONFIG_DIR: '/tmp/claude-profile',
  CODEX_HOME: '/tmp/codex-profile', PI_CODING_AGENT_DIR: '/tmp/pi-profile',
  ANTHROPIC_API_KEY: 'not-a-real-key', OPENAI_API_KEY: 'not-a-real-key',
}

// What package.json's test script does with one file. The probe runs as a test run of its own, as it
// would from a shell, and not as part of this one.
const npmTest = (file, extra = {}) => {
  const env = { ...process.env, ...extra }
  delete env.NODE_TEST_CONTEXT
  return spawnSync('npm', ['test', '--', file], { cwd: root, encoding: 'utf8', env, timeout: 120_000 })
}

// Names and the few values the checks need. The rest of an environment is never written down.
const REPORT = "e => ({ names: Object.keys(e), HOME: e.HOME, TMUX_TMPDIR: e.TMUX_TMPDIR, KEEP_ME: e.KEEP_ME })"

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
const waitUntil = (check, ms = 3000) => {
  const until = Date.now() + ms
  while (!check() && Date.now() < until) sleep(50)
  return check()
}

test('npm test keeps a live session away from every test and each process a test starts', () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-runner-'))
  try {
    const seen = path.join(temp, 'seen.json')
    const probe = path.join(temp, 'probe.test.mjs')
    fs.writeFileSync(probe, [
      "import test from 'node:test'",
      "import fs from 'node:fs'",
      "import { execFileSync } from 'node:child_process'",
      `const report = ${REPORT}`,
      "test('records what it sees', () => {",
      `  const child = JSON.parse(execFileSync(process.execPath, ['-e', ${JSON.stringify(`process.stdout.write(JSON.stringify((${REPORT})(process.env)))`)}], { encoding: 'utf8' }))`,
      `  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ test: report(process.env), child }))`,
      '})',
    ].join('\n'))
    const run = npmTest(probe, { ...LIVE, KEEP_ME: 'kept' })
    assert.equal(run.status, 0, run.stdout + run.stderr)
    const { test: inTest, child } = JSON.parse(fs.readFileSync(seen, 'utf8'))
    for (const [where, env] of [['the test', inTest], ['its child', child]]) {
      for (const name of Object.keys(LIVE).filter(name => name !== 'TMUX_TMPDIR')) {
        assert.equal(env.names.includes(name), false, `${where} sees ${name}`)
      }
      assert.equal(env.KEEP_ME, 'kept', `${where} lost an unrelated value`)
      assert.notEqual(env.HOME, process.env.HOME, `${where} uses the caller's HOME`)
      assert.ok(env.TMUX_TMPDIR && path.basename(env.TMUX_TMPDIR).startsWith('sab-tmux-'), `${where} has no tmux folder of its own`)
    }
    assert.equal(child.HOME, inTest.HOME)
    assert.equal(child.TMUX_TMPDIR, inTest.TMUX_TMPDIR)
    assert.equal(fs.existsSync(inTest.HOME), false, "the run's HOME outlived it")
    assert.equal(fs.existsSync(inTest.TMUX_TMPDIR), false, "the run's tmux folder outlived it")
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
})

const tmuxBinary = spawnSync('tmux', ['-V'], { encoding: 'utf8' })
test('a tmux server a test leaves running is stopped when the run ends', {
  skip: tmuxBinary.status === 0 ? false : 'tmux is not installed',
}, () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-runner-'))
  let pid = null
  try {
    const seen = path.join(temp, 'seen.json')
    const probe = path.join(temp, 'probe.test.mjs')
    fs.writeFileSync(probe, [
      "import test from 'node:test'",
      "import fs from 'node:fs'",
      "import path from 'node:path'",
      "import { execFileSync } from 'node:child_process'",
      "test('leaves a tmux server behind', () => {",
      "  // Never the default socket: without a tmux folder of the run's own, this probe starts nothing.",
      '  const dir = process.env.TMUX_TMPDIR',
      "  if (process.env.TMUX || !dir || !path.basename(dir).startsWith('sab-tmux-')) throw new Error('no tmux folder of its own')",
      "  execFileSync('tmux', ['-f', '/dev/null', 'new-session', '-d', '-s', 'left-behind', 'sleep 120'])",
      "  const pid = Number(execFileSync('tmux', ['display-message', '-p', '-t', 'left-behind', '#{pid}'], { encoding: 'utf8' }).trim())",
      `  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ pid, dir }))`,
      '})',
    ].join('\n'))
    const run = npmTest(probe)
    assert.equal(run.status, 0, run.stdout + run.stderr)
    const recorded = JSON.parse(fs.readFileSync(seen, 'utf8'))
    pid = recorded.pid
    const gone = () => { try { process.kill(pid, 0); return false } catch (error) { return error.code === 'ESRCH' } }
    assert.equal(waitUntil(gone), true, 'the tmux server still runs')
    assert.equal(fs.existsSync(recorded.dir), false)
  } finally {
    // If this test fails, the server it found was started by this test's own probe.
    if (pid) try { process.kill(pid, 'SIGTERM') } catch {}
    fs.rmSync(temp, { recursive: true, force: true })
  }
})

test("the test environment drops only a live session's values, and the run gets its own HOME and tmux folder", () => {
  const unrelated = {
    PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', CI: 'true', GITHUB_ACTIONS: 'true', npm_lifecycle_event: 'test',
    NODE_OPTIONS: '--max-old-space-size=4096', TMUX_LIKE: 'kept', CLAUDE: 'kept', CODEXISH: 'kept', PIP_NO_CACHE: 'kept',
  }
  const env = testEnvironment({ ...LIVE, ...unrelated, HOME: '/Users/someone', NODE_TEST_CONTEXT: 'child-v8' },
    { home: '/tmp/run-home', tmuxDir: '/tmp/run-tmux' })
  assert.deepEqual(env, { ...unrelated, HOME: '/tmp/run-home', TMUX_TMPDIR: '/tmp/run-tmux' })
})

test("stopping the run's tmux servers names only sockets in the run's own folder", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sab-stop-'))
  const servers = []
  const listen = file => new Promise((resolve, reject) => {
    const server = net.createServer().once('error', reject)
    server.listen(file, () => { servers.push(server); resolve() })
  })
  try {
    const own = path.join(dir, 'tmux-501')
    fs.mkdirSync(own)
    await listen(path.join(own, 'default'))
    await listen(path.join(own, 'named'))
    fs.writeFileSync(path.join(own, 'not-a-socket'), '')
    fs.mkdirSync(path.join(dir, 'elsewhere'))
    await listen(path.join(dir, 'elsewhere', 'default'))
    const calls = []
    const stopped = stopTestTmuxServers(dir, { run: (command, args) => calls.push([command, ...args].join(' ')) })
    assert.deepEqual(calls.sort(), [
      `tmux -S ${path.join(own, 'default')} kill-server`, `tmux -S ${path.join(own, 'named')} kill-server`,
    ])
    assert.deepEqual(stopped.sort(), [path.join(own, 'default'), path.join(own, 'named')])
    assert.deepEqual(stopTestTmuxServers(path.join(dir, 'missing'), { run: () => assert.fail('nothing to stop') }), [])
  } finally {
    for (const server of servers) server.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
