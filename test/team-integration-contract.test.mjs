import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const daemon = fs.readFileSync(new URL('../daemon/daemon.mjs', import.meta.url), 'utf8')
// The UserPromptSubmit handler the daemon delegates to.
const promptHookModule = fs.readFileSync(new URL('../daemon/prompt-submit.mjs', import.meta.url), 'utf8')
const cli = fs.readFileSync(new URL('../scripts/sab-team.mjs', import.meta.url), 'utf8')
const claudeHook = fs.readFileSync(new URL('../hooks/hook.sh', import.meta.url), 'utf8')
const teamModules = ['teams.mjs', 'team-auth.mjs', 'team-files.mjs', 'team-http.mjs']
  .map(file => fs.readFileSync(new URL(`../daemon/${file}`, import.meta.url), 'utf8'))
  .join('\n')

test('all provider-stable final paths report the exact delegated team task', () => {
  for (const fn of ['finalizeTurn', 'finalizeCodexTurn', 'finalizePiTurn']) {
    const body = new RegExp(`async function ${fn}\\([\\s\\S]*?\\n}`, 'm').exec(daemon)?.[0] || ''
    assert.match(body, /finishTeamTaskForSession/, `${fn} lost team final correlation`)
    assert.match(body, /finishTeamTaskForSession\(session,[\s\S]*observedAt:/,
      `${fn} lost provider-event ordering at task report insertion`)
  }
  assert.match(daemon, /await failTeamTaskForSession\(session, 'The worker session ended/)
  assert.match(daemon, /session\.teamActiveTaskId.*delegated team task in progress|teamActiveTaskId/s)
  assert.match(daemon, /codexFinalDeliveries\.has\(deliveryKey\)[\s\S]*codexFinalDeliveries\.set\(deliveryKey, delivery\)/)
})

test('team tools remain provider-neutral and cannot acquire Slack credentials or history', () => {
  assert.doesNotMatch(cli, /SLACK_(?:BOT|APP)_TOKEN|channel_id/)
  assert.doesNotMatch(teamModules, /conversations\.history|SLACK_(?:BOT|APP)_TOKEN/)
  assert.match(daemon, /validTeamCallerBinding/)
  assert.match(daemon, /beginCollaboratorTeamTurn/)
  assert.match(daemon, /beginOwnerTeamTurn/)
  assert.match(daemon, /handleTeamHttp\(req, res, url, teamService\)/)
})

test('team task injection is journal-first and uncertain claims are not replayed', () => {
  const claim = daemon.indexOf('claimTeamTaskForSession(state, task.id')
  const persist = daemon.indexOf('saveStateNow(state)', claim)
  const inject = daemon.indexOf('injectText(target, prompt', claim)
  assert.ok(claim > 0 && persist > claim && inject > persist)
  assert.match(daemon, /Delivery became uncertain[\s\S]*SAB did not retry it to avoid duplicate work/)
  assert.match(daemon, /startTeamReconciler\(\) \/\/ status adoption must fence workers/)
  const dispatchBody = /async function dispatchTeamTask\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  assert.doesNotMatch(dispatchBody, /markTeamTaskRunning/)
  assert.match(promptHookModule, /teamTaskId && session\.teamActiveTaskId === teamTaskId[\s\S]*markTeamTaskRunning/)
  assert.match(daemon, /providerInputUncertain[\s\S]*refusing retry/)
  const injection = daemon.slice(daemon.indexOf('async function injectText('), daemon.indexOf('async function downloadSlackFile('))
  const tmuxWrite = injection.indexOf('await tmuxPaste')
  const transportTry = injection.lastIndexOf('try {', tmuxWrite)
  const transportCatchEnd = injection.indexOf('// Only a provably failed tmux write', tmuxWrite)
  assert.doesNotMatch(injection.slice(transportTry, transportCatchEnd), /acceptExpectedTeamTurn/,
    'post-write lifecycle persistence must not be caught by the transport fallback')
  assert.match(injection.slice(transportTry, transportCatchEnd),
    /exactDelivery[\s\S]*uncertainTeamProviderInput/,
    'an exact delegated tmux rejection is uncertain and must not reach another transport')
  assert.match(injection, /const exactDelivery = Boolean\(options\.expectedTeamTaskId\)/,
    'every exact team delivery, standing or exclusive, is one transport attempt')
  const acceptedBoundary = injection.indexOf('if (tmuxAccepted)', tmuxWrite)
  const acceptancePersist = injection.indexOf('acceptExpectedTeamTurn()', acceptedBoundary)
  assert.ok(tmuxWrite > 0 && acceptedBoundary > tmuxWrite && acceptancePersist > acceptedBoundary)
})

test('team file relay journals an in-flight claim before every Slack upload', () => {
  for (const marker of ['task.fileDeliveryStatus = \'uploading\'', 'reply.fileDeliveryStatus = \'uploading\'']) {
    const claim = daemon.indexOf(marker)
    const persist = daemon.indexOf('saveStateNow(state)', claim)
    const upload = daemon.indexOf('await uploadTeamFiles(', claim)
    assert.ok(claim > 0 && persist > claim && upload > persist)
  }
  assert.match(daemon, /outcome became uncertain during daemon restart; SAB did not retry it to avoid duplicate delivery/g)
  assert.match(daemon, /teamTaskFileDeliveries\.get\(task\.id\)/)
  assert.match(daemon, /teamReplyDeliveries\.get\(reply\.id\)/)
})

test('team lifecycle recovery cannot rebind, lose finals, or fence a worker indefinitely', () => {
  assert.match(daemon, /session\.teamActiveTaskId[\s\S]*worker native session identity changed/)
  assert.doesNotMatch(daemon, /task\.targetSessionId = sid/)
  assert.doesNotMatch(daemon, /if \(!delivery\.suppress\) await finishTeamTaskForSession/)
  assert.match(daemon, /TEAM_RESTART_PROOF_GRACE_MS/)
  assert.match(daemon, /no live-turn proof returned/)
  assert.match(daemon, /exceeded its seven-day lifetime/)
  assert.match(daemon, /task\.status === 'dispatching' && task\.replies\?\.some\(reply => reply\.origin\?\.kind !== 'peer'\)[\s\S]*markTeamTaskRunning\(state, task\.id/)
  assert.match(daemon, /const workerProof = !isStandingTeamTask\(task\) && \(appended\.accepted[\s\S]*session\.teamActiveTaskId === task\.id[\s\S]*recordTeamWorkerProof\(session, task\)/)
  assert.match(daemon, /const startCodexStatus = !isStandingTeamTask\(task\) && recordTeamWorkerProof\(session, task\)[\s\S]*saveStateNow\(state\)[\s\S]*updateTeamTaskAudit\(task\)/)
  assert.match(daemon, /target\.teamActiveTaskId !== task\.id/)
  assert.match(daemon, /claimTeamTaskForSession\(state, task\.id, target[\s\S]*saveStateNow\(state\)[\s\S]*injectText\(target, prompt/)
  assert.match(daemon, /teamInputReservation/)
  assert.match(daemon, /InputError[\s\S]*clearTeamInputReservation\(session\)/)
  assert.match(daemon, /dispatchClaimedAt[\s\S]*discardQueuedTeamTaskPrompt\(target, task\.id\)/)
  assert.match(daemon, /abandonedInput = clearTeamInputReservation\(s\)/)
  assert.match(promptHookModule, /markTeamTaskRunning\(state, teamTaskId\)[\s\S]*updateTeamTaskAudit\(task\)/)
})

test('hookless successful workers report with warning and cannot race an authenticated final', () => {
  const start = daemon.indexOf('function startCodexPoller(')
  const end = daemon.indexOf('function startPiPoller(', start)
  const poller = daemon.slice(start, end)
  assert.match(poller, /await validProviderRootClaim[\s\S]*teamProviderPollerObservationCurrent\(p, observation\)[\s\S]*finishTeamTaskWithWarningForSession/)
  assert.match(poller, /finishTeamTaskWithWarningForSession\(session, task\.status === 'running'/)
  assert.match(poller, /omitted its acknowledgement and completion hooks/)
  assert.match(poller, /warning-bearing turn report[\s\S]*task remains reserved until explicit release/)
  assert.doesNotMatch(poller, /SAB completed the task with a warning/)
  assert.match(daemon, /reportTeamTaskTurn/)
})

test('team task control is journal-first, exact-task scoped, and drain-aware', () => {
  assert.match(daemon, /appendCoordinatorTaskMessage\(state, task\.id[\s\S]*saveStateNow\(state\)[\s\S]*ensureCoordinatorTaskMessageDelivery/)
  assert.match(daemon, /boundTeamTaskIdFor\(target, task\) !== task\.id[\s\S]*target_authority_lost/)
  assert.match(daemon, /providerDeliveryStatus = 'delivering'[\s\S]*saveStateNow\(state\)[\s\S]*injectCoordinatorTaskMessageOnce/)
  assert.match(daemon, /teamDispatchMode\(team\) === 'draining'/)
  assert.match(daemon, /tasksPageForChannel/)
})

test('restart re-adoption proves active turns but fails closed for already-idle historical tasks', () => {
  const readopt = daemon.slice(daemon.indexOf('async function readoptStatus('), daemon.indexOf('// ---- transcript mirroring'))
  const piReadopt = readopt.slice(readopt.indexOf("providerOf(s) === 'pi'"), readopt.indexOf("providerOf(s) === 'codex'"))
  assert.doesNotMatch(piReadopt, /teamTurnProof\.add|startPiPoller/)
  assert.match(piReadopt, /awaiting post-restart Pi activity proof/)
  const piStatus = daemon.slice(daemon.indexOf("provider === 'pi' && (ev === 'Status'"), daemon.indexOf("provider === 'pi' && ev === 'AgentStart'"))
  assert.match(piStatus, /session\.piTurnStartedAt && !piPollers\.has\(session\.id\)[\s\S]*startPiPoller\(session\)/)
  assert.match(piStatus, /session\.teamActiveTaskId[\s\S]*teamTurnProof\.add\(session\.id\)/)
  const piReady = daemon.slice(daemon.indexOf("provider === 'pi' && ev === 'StreamReady'"), daemon.indexOf("provider === 'pi' && ev === 'InputError'"))
  assert.match(piReady, /body\.idle[\s\S]*trackedProviderTurn: 'pi'/)
  assert.doesNotMatch(piReady, /delete session\.piTurnStartedAt/)
  assert.match(fs.readFileSync(new URL('../pi/sab-extension.ts', import.meta.url), 'utf8'),
    /event: "StreamReady", idle: ctx\.isIdle\(\)/)
  for (const provider of ['Codex', 'Claude Code', 'Pi']) {
    assert.match(daemon, new RegExp(`releaseIdleReadoptedTeamTaskIfStillIdle\\(s, idleTask, '${provider}'\\)`))
  }
  assert.match(daemon, /historical worker turn could not be proven complete and was released without replay/)
  assert.match(daemon, /let teamRecoveryComplete = false/)
  assert.match(daemon, /function scheduleTeamContinuation[\s\S]*if \(!teamRecoveryComplete\) return/)
  assert.match(daemon, /function startTeamReconciler[\s\S]*teamRecoveryComplete = true/)
  assert.ok(daemon.lastIndexOf('await readoptStatus()') < daemon.lastIndexOf('await recoverInterruptedTeamContinuations()'))
  assert.ok(daemon.lastIndexOf('await recoverInterruptedTeamContinuations()') < daemon.lastIndexOf('startTeamReconciler()'))
})

test('reviewed lifecycle races revalidate exact state at the last safe boundary', () => {
  const continuation = daemon.slice(
    daemon.indexOf('async function runTeamContinuation('),
    daemon.indexOf('function teamTaskStatusText('),
  )
  const claim = continuation.indexOf('const event = claimContinuation(team)')
  assert.ok(claim > 0)
  assert.ok(continuation.lastIndexOf("teamDispatchMode(team) === 'draining'", claim) > 0)

  const readopt = daemon.slice(daemon.indexOf('async function readoptStatus('), daemon.indexOf('// ---- transcript mirroring'))
  assert.match(readopt, /const idleTask = readoptedTeamTaskFingerprint\(s\)[\s\S]*releaseIdleReadoptedTeamTaskIfStillIdle/)
  assert.doesNotMatch(readopt, /releaseIdleReadoptedTeamTaskIfStillIdle\(s[\s\S]*clearTeamInputReservation\(s\)/)
  assert.match(daemon, /function releaseIdleReadoptedTeamTaskIfStillIdle[\s\S]*validProviderRootClaim[\s\S]*readoptedTeamTaskStillIdle[\s\S]*clearTeamTurn[\s\S]*clearTeamInputReservation/)

  const messageDelivery = daemon.slice(
    daemon.indexOf('function coordinatorTaskMessageTargetMatches('),
    daemon.indexOf('function ensureCoordinatorTaskMessageDelivery('),
  )
  assert.match(messageDelivery, /Object\.freeze\(\{[\s\S]*pid: target\.pid[\s\S]*tmux: target\.tmux/)
  assert.match(messageDelivery, /validProviderRootClaim\(expected\.pid, expected\.tmux, expected\.provider\)/)
  assert.match(messageDelivery, /await tmuxPaste\(expected\.tmux, prompt\)[\s\S]*coordinatorTaskMessageTargetMatches/)
  assert.doesNotMatch(messageDelivery, /injectText\(/)

  assert.match(messageDelivery, /!qforms\.has\(expected\.sid\) && !hasPendingPerm\(target\)/)
  assert.match(messageDelivery, /forgetInjected\(expected\.sid, prompt\)[\s\S]*knownUndeliveredTeamMessage/)
  assert.match(daemon, /teamMessageFailureDisposition\(\{ providerAttempted, error \}\)[\s\S]*failure\.retryable/)

  const audit = fs.readFileSync(new URL('../daemon/team-audit.mjs', import.meta.url), 'utf8')
  assert.match(audit, /if \(!ts\)[\s\S]*failure \|\|=/)
  assert.match(audit, /const instructionVersion[\s\S]*teamTaskPayloadText\(task, side\)[\s\S]*payloadAuditInstructionVersion = instructionVersion/)
  assert.match(daemon, /const performTeamTaskPayloadAuditUpdate = createPayloadAuditUpdater\(\{/)
  assert.match(daemon, /teamPayloadAuditTails\.get\(task\.id\)[\s\S]*teamPayloadAuditTails\.set\(task\.id, operation\)/)

  const dispatch = daemon.slice(daemon.indexOf('async function dispatchTeamTask('), daemon.indexOf('async function reconcileTeamTasks('))
  assert.match(dispatch, /expectedInstructionVersion[\s\S]*expectedAuditInstructionVersion[\s\S]*claimTeamTaskForSession/)
  assert.match(dispatch, /task_revision_changed[\s\S]*task_audit_stale/)
  assert.match(daemon, /stopPoller\(target\)[\s\S]*clearTeamTurn\(target\)[\s\S]*no live-turn proof returned; SAB released it/)
})

test('an interrupted automatic coordinator wake is recovered without uncertain replay', () => {
  const tracked = daemon.slice(
    daemon.indexOf('function providerTurnTracked('),
    daemon.indexOf('async function liveInterruptedContinuationTurn('),
  )
  assert.match(tracked, /pollers\.has\(session\.id\)/)
  assert.match(tracked, /codexPollers\.has\(session\.id\)/)
  assert.match(tracked, /piPollers\.has\(session\.id\)/)
  assert.doesNotMatch(tracked, /codexTurnStartedAt|piTurnStartedAt/,
    'persisted timestamps are not post-restart proof that a coordinator turn is live')
  const recovery = daemon.slice(
    daemon.indexOf('async function recoverInterruptedTeamContinuations('),
    daemon.indexOf('async function finishTeamTaskForSession('),
  )
  assert.match(recovery, /liveInterruptedContinuationTurn[\s\S]*settleContinuation\(team, event\.id, \{ status: 'succeeded' \}\)/)
  assert.match(recovery, /status: 'needs_owner'/)
  assert.match(recovery, /did not replay/)
  assert.match(recovery, /matchingContinuationTurn[\s\S]*clearTeamTurn\(coordinator\)[\s\S]*clearTeamInputReservation\(coordinator\)/)
  assert.doesNotMatch(recovery, /deferContinuation|injectText|queueContinuation/)
})

test('automatic continuation recovers a hookless idle Codex coordinator without replaying backlog', () => {
  assert.match(daemon, /validProviderRootClaim\(expected\.pid, expected\.tmux, 'codex'\)/)
  assert.match(daemon, /observeIdleCodexCoordinator\(coordinator/)
  assert.match(daemon, /observeIdleCodexCoordinator\(coordinator, \{\s*ready:[^\n]+\n\s*pane,/)
  assert.match(daemon, /stopPoller\(coordinator\)[\s\S]*clearTeamTurn\(coordinator\)[\s\S]*clearTeamInputReservation\(coordinator\)/)
  assert.match(daemon, /coalesceContinuations\(team\)[\s\S]*claimContinuation\(team\)/)
  assert.match(daemon, /Team continuation is queued while the coordinator remains busy/)
})

test('hookless resumed Codex workers release stale owner fences before queued dispatch', () => {
  assert.match(daemon, /observeIdleCodexTurn\(session,/)
  assert.match(daemon, /observeIdleCodexTurn\(session, \{[\s\S]*?\n\s*pane,\n\s*previous: p\.idleObservation/)
  assert.match(daemon, /allowDelegatedTask: true/)
  assert.match(daemon, /Codex delegated task fallback completed with warning \(Stop hook missing\)/)
  assert.match(daemon, /omitted its acknowledgement and completion hooks[\s\S]*did not replay it/)
  assert.match(daemon, /Codex idle fallback released owner turn \(Stop hook missing\)/)
  assert.match(daemon, /state\.sessions\?\.\[expected\.sid\] !== session[\s\S]*state\.channels\?\.\[session\.channel\] !== expected\.sid/)
  assert.match(daemon, /validProviderRootClaim\(expected\.pid, expected\.tmux, 'codex'\)/)
  assert.match(daemon, /clearTeamInputReservation\(session\)[\s\S]*saveStateNow\(state\)[\s\S]*reconcileTeamTasks\(\)/)
  assert.match(daemon, /function teamTargetBusyReasons[\s\S]*session\.teamActiveTaskId[\s\S]*teamInputReservation[\s\S]*codexPollers\.has\(session\.id\)/)
  assert.match(daemon, /reconcileTeamSessionBindings\(state/)
})

test('automatic continuation renews exhausted dispatch authority before task side effects', () => {
  assert.match(daemon, /beginContinuationTeamTurn\(coordinator, \{ teamId: team\.id, eventId: event\.id \}/)
  const claim = daemon.indexOf('const renewed = claimContinuationDispatchAuthority(team, session)')
  const persist = daemon.indexOf('saveStateNow(state)', claim)
  const create = daemon.indexOf('result = createTeamTask(state', claim)
  assert.ok(claim > 0 && persist > claim && create > persist)
  assert.match(daemon, /consumeCoordinatorDispatch\(session, authority\)/)
})

test('completion, pruning, and retry side effects remain durable and idempotent', () => {
  assert.match(daemon, /completionDeliveryStatus = 'delivering'[\s\S]*client_msg_id: teamAuditClientId\(task, 'completion'\)/)
  assert.match(daemon, /ensureTeamCompletionDelivery\(task\)/)
  assert.match(daemon, /for \(const removed of result\.pruned \|\| \[\]\) removeTeamTaskFiles\(removed\)/)
  assert.match(daemon, /const priorReply = task\.replies\.find[\s\S]*boundTeamTaskIdFor\(session, task\) !== task\.id/)
  assert.match(cli, /timeout: 10 \* 60_000/)
  assert.match(cli, /retry safely with --request-id/)
  assert.match(daemon, /!Object\.hasOwn\(task, 'completionDeliveryStatus'\)[\s\S]*completionDeliveryStatus = 'delivered'/)
  assert.doesNotMatch(daemon, /updateTeamTaskAudit\(task, \{ strict: true \}\)/)
  const persistPrune = daemon.indexOf('for (const removed of result.pruned || []) removeTeamTaskFiles(removed)')
  assert.ok(daemon.lastIndexOf('saveStateNow(state)', persistPrune) < persistPrune)
})

test('worker lifecycle transitions and coordinator wakes share one atomic state write', () => {
  const stageStart = daemon.indexOf('function stageTeamContinuation(')
  const persistStart = daemon.indexOf('function persistTeamLifecycle(', stageStart)
  const nextFunction = daemon.indexOf('function teamContinuationBusyReason(', persistStart)
  const stage = daemon.slice(stageStart, persistStart)
  const persist = daemon.slice(persistStart, nextFunction)
  assert.match(stage, /queueContinuation\(team/)
  assert.match(persist, /stageTeamContinuation\(task[\s\S]*saveStateNow\(state\)[\s\S]*scheduleTeamContinuation/)

  const completion = daemon.slice(
    daemon.indexOf('async function finishTeamTaskForSession('),
    daemon.indexOf('async function finishTeamTaskWithWarningForSession('),
  )
  assert.match(completion, /reportTeamTaskTurn\(state[\s\S]*persistTeamLifecycle\(task\)[\s\S]*ensureTeamReportDelivery/)

  const reply = /async reply\(caller, request\) \{[\s\S]*?\n  },\n  async checkpoint/.exec(daemon)?.[0] || ''
  assert.match(reply, /appendTeamTaskReply[\s\S]*stageTeamContinuation\(task[\s\S]*saveStateNow\(state\)[\s\S]*scheduleTeamContinuation/)
})

test('provider turn reporting preserves task and process ownership until explicit release', () => {
  const completion = daemon.slice(
    daemon.indexOf('async function finishTeamTaskForSession('),
    daemon.indexOf('async function finishTeamTaskWithWarningForSession('),
  )
  assert.match(completion, /reportTeamTaskTurn/)
  assert.match(completion, /expectedTeamTaskTurn[\s\S]*teamTaskProviderWorkGeneration\(task\)[\s\S]*ignored stale team task final/)
  assert.match(completion, /const taskId = expectedTeamTaskTurn\?\.taskId/)
  assert.doesNotMatch(completion, /expectedTeamTaskTurn\?\.taskId \|\| session\.teamActiveTaskId/)
  assert.match(completion, /reported\.stale[\s\S]*!reported\.created/)
  assert.match(completion, /if \(isTerminalTeamTask\(task\)\) \{[\s\S]*delete session\.teamActiveTaskId/)
  assert.doesNotMatch(completion, /process\.kill|tmuxKill/)
  assert.match(daemon, /task\.status === 'awaiting_release'[\s\S]*Preserve[\s\S]*task reservation/)
  assert.match(daemon, /providerMissing && task\.status !== 'awaiting_release'/)
  assert.match(daemon, /SessionEnd[\s\S]*failTeamTaskForSession\(session,[\s\S]*preserveReported: true/)
  assert.match(daemon, /preserveReported && existingTask\?\.status === 'awaiting_release'/)
  assert.match(daemon, /releaseTeamTask\(state[\s\S]*releaseTeamTaskBinding\(target, task\)[\s\S]*persistTeamLifecycle\(task, \{ enqueueContinuation: false \}\)/)
  assert.match(/function releaseTeamTaskBinding\([\s\S]*?\n}/.exec(daemon)?.[0] || '', /delete target\.teamActiveTaskId/)
  assert.match(daemon, /beginCoordinatorTaskMessageDelivery\(state[\s\S]*saveStateNow\(state\)[\s\S]*injectCoordinatorTaskMessageOnce/)
  assert.match(daemon, /injectCoordinatorTaskMessageOnce[\s\S]*completeCoordinatorTaskMessageDelivery\(state[\s\S]*saveStateNow\(state\)/)
  assert.match(daemon, /const teamTaskTurn = currentTeamTaskProviderTurn\(session, body\)[\s\S]*completePrivateTurn[\s\S]*finalizeTurn\(session, \{[\s\S]*teamTaskTurn,[\s\S]*deferredFinal: matchingDeferredTeamProviderFinal/)
  assert.match(daemon, /stageTeamProviderTurn\(target,[\s\S]*saveStateNow\(state\)[\s\S]*injectCoordinatorTaskMessageOnce/)
  assert.match(daemon, /injectCoordinatorTaskMessageOnce[\s\S]*activateTeamProviderTurn\(target[\s\S]*ensureCodexTurnStarted\(target/)
  assert.match(daemon, /currentTeamTaskProviderTurn\(session, body\)/)
  const promptHook = promptHookModule.slice(promptHookModule.indexOf('return async function handlePromptSubmit('))
  const submittedTurnSnapshot = promptHook.indexOf('const submittedTeamTaskTurn =')
  const recoveredTurnActivation = promptHook.indexOf('activateTeamProviderTurn(session')
  const auditAwait = promptHook.indexOf('await updateTeamTaskAudit(task)')
  assert.ok(submittedTurnSnapshot >= 0 && auditAwait > submittedTurnSnapshot,
    'prompt generation must be captured before an audit await can admit a follow-up')
  assert.ok(recoveredTurnActivation > submittedTurnSnapshot && recoveredTurnActivation < auditAwait,
    'a recovered prompt turn must become durable before Slack audit delivery yields')
  assert.match(promptHook, /acknowledgedTurn[\s\S]*submittedTeamTaskTurn/)
  assert.match(promptHook, /providerPromptTurnMarker\(p\)[\s\S]*pendingPromptTeamTurn[\s\S]*pendingTeamProviderTurn/)
  assert.match(promptHook,
    /providerPromptAcknowledgesTask\(session,[\s\S]*promptTurn: promptTeamTurn[\s\S]*pending: Boolean\(pendingPromptTeamTurn\)/,
    'a durable exact pending generation must acknowledge coordinator input after restart')
  assert.match(promptHook,
    /currentGeneration: pendingPromptTeamTurn\?\.providerWorkGeneration \?\?[\s\S]*teamTaskProviderWorkGeneration\(task\)/,
    'an exact pending follow-up hook must not be compared with the preceding task generation')
  assert.match(claudeHook, /UserPromptSubmit[\s\S]*observed_at[\s\S]*--argjson observed_at/)
  assert.match(daemon, /failure\.retryable[\s\S]*deferCoordinatorTaskMessageDelivery\(state/)
  const claudeFinal = /async function finalizeTurn\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  assert.match(claudeFinal, /claudeFinalDeliveries\.has\(deliveryKey\)[\s\S]*stopPoller\(session\)[\s\S]*waitTranscriptSettle/)
  assert.match(claudeFinal,
    /teamTaskTurnOwnsCurrentLifecycle[\s\S]*stopPoller[\s\S]*waitTranscriptSettle[\s\S]*teamTaskTurnOwnsCurrentLifecycle[\s\S]*readNewAssistantText/)
  assert.match(claudeFinal,
    /!teamTaskTurnOwnsCurrentLifecycle[\s\S]*discardStaleClaudeTeamTurnTranscript[\s\S]*return false/)
  const firstStaleCheck = claudeFinal.indexOf('if (!teamTaskTurnOwnsCurrentLifecycle(session, teamTaskTurn))')
  const firstStaleSettle = claudeFinal.indexOf('await waitTranscriptSettle', firstStaleCheck)
  const firstStaleDiscard = claudeFinal.indexOf('discardStaleClaudeTeamTurnTranscript', firstStaleCheck)
  assert.ok(firstStaleCheck >= 0 && firstStaleSettle > firstStaleCheck &&
    firstStaleDiscard > firstStaleSettle,
  'a stale Claude Stop must settle its transcript before advancing past the old generation')
  assert.ok(claudeFinal.indexOf('teamTaskTurnOwnsCurrentLifecycle') < claudeFinal.indexOf('readNewAssistantText'),
    'a stale Claude final must be rejected before transcript consumption')
  assert.match(claudeFinal, /readNewAssistantText\(session, teamTaskTurn, \{/,
    'Claude final output must be selected from the exact task generation')
  const codexFinal = /async function finalizeCodexTurn\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  assert.match(codexFinal,
    /teamTaskTurnOwnsCurrentLifecycle\(session, teamTaskTurn\)[\s\S]*if \(ownsLifecycle\)[\s\S]*stopPoller/)
  assert.match(daemon,
    /beginTeamProviderPollerObservation[\s\S]*teamProviderPollerObservationCurrent/)
  const completionDeclaration = /async complete\(caller, request\) \{[\s\S]*?\n  },\n  async release/.exec(daemon)?.[0] || ''
  assert.match(completionDeclaration, /task\.status === 'awaiting_release'[\s\S]*stageTeamContinuation\(task[\s\S]*saveStateNow\(state\)[\s\S]*scheduleTeamContinuation/)
  assert.match(completionDeclaration,
    /invalid_work_generation[\s\S]*requestTeamTaskCompletion\(state[\s\S]*expectedProviderWorkGeneration:\s*request\.providerWorkGeneration/,
  'completion must validate and carry the immutable generation observed by the worker')
  assert.ok(completionDeclaration.indexOf('priorRequest') < completionDeclaration.indexOf('boundTeamTaskIdFor(session, task) !== task.id'),
    'an exact completion retry must be recovered before the released session binding is rejected')
  assert.match(completionDeclaration,
    /requestTeamTaskCompletion\(state[\s\S]*recordTeamWorkerProof\(session, task\)[\s\S]*saveStateNow\(state\)/)
  assert.match(daemon,
    /function recordTeamWorkerProof[\s\S]*activatePendingTeamProviderTurn\(session[\s\S]*refreshTeamTaskPoller/,
    'authenticated worker proof must promote uncertain accepted provider input')
  const deferredFinalFlush = /async function flushDeferredTeamProviderFinal\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  assert.match(deferredFinalFlush,
    /!activeTask \|\| activeTask\.id !== deferred\.taskId \|\|[\s\S]*teamTaskProviderWorkGeneration\(activeTask\) > deferred\.providerWorkGeneration/,
    'a deferred final from another task must not contaminate the next task at the same local generation')

  const continuation = /async continue\(caller, request\) \{[\s\S]*?\n  },\n  async reply/.exec(daemon)?.[0] || ''
  assert.match(continuation, /to: previous\.targetChannel/)
  assert.doesNotMatch(continuation, /to: previous\.targetAlias/)
  assert.ok(continuation.indexOf('teamTaskForRequest') < continuation.indexOf('teamTask(state, request.taskId)'),
    'an accepted continuation retry must resolve before its bounded parent history is loaded')
})

test('App Server finals defer behind unresolved Codex team input', () => {
  const codexFinal = /async function finalizeCodexTurn\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  assert.match(codexFinal,
    /if \(!teamTaskTurn && deferFinalAcrossPendingTeamSubmission\(session, 'codex', body\)\) return true[\s\S]*currentTeamTaskProviderTurn\(session, body\)/,
    'App Server finals must use the same staged-input deferral as Codex Stop hooks')
})

test('delayed older-generation team prompt hooks cannot fail newer work', () => {
  const promptHook = promptHookModule.slice(promptHookModule.indexOf('return async function handlePromptSubmit('))
  const stalePromptGuard = promptHook.indexOf('const staleSameTaskPrompt =')
  const stalePromptBranch = promptHook.indexOf('else if (staleSameTaskPrompt)')
  const localPromptFailure = promptHook.indexOf("if (localPromptEffect === 'fail_task')")
  assert.ok(stalePromptGuard >= 0 && stalePromptBranch > stalePromptGuard &&
    localPromptFailure > stalePromptBranch,
  'a delayed older-generation prompt for the active task must be ignored before local-input failure')
})

test('accepted continuation retries re-persist recovered state', () => {
  const continuation = /async continue\(caller, request\) \{[\s\S]*?\n  },\n  async reply/.exec(daemon)?.[0] || ''
  const continuationRetry = continuation.indexOf('if (prior)')
  const continuationRetryPersist = continuation.indexOf('saveStateNow(state)', continuationRetry)
  const continuationRetryReturn = continuation.indexOf('return {', continuationRetry)
  assert.ok(continuationRetry >= 0 && continuationRetryPersist > continuationRetry &&
    continuationRetryReturn > continuationRetryPersist,
  'an accepted continuation retry must re-persist recovered in-memory state before success')
})

test('coordinator wait returns actionable release state and dormant message retries stay quiet', () => {
  assert.match(cli, /\['awaiting_release', 'completed', 'completed_with_warning', 'failed', 'cancelled'\]\.includes\(task\.status\)/)
  const reconciliation = daemon.slice(
    daemon.indexOf('async function reconcileTeamTasks('),
    daemon.indexOf('function startTeamReconciler('),
  )
  assert.match(reconciliation,
    /task\.status === 'awaiting_release'[\s\S]*pidAlive\(target\.pid\)[\s\S]*tmuxAlive\(target\.tmux\)[\s\S]*continue/)
  assert.match(reconciliation,
    /\['worker_dormant', 'worker_not_idle', 'task_message_predecessor_pending'\]\.includes\(error\?\.code\)[\s\S]*return/)
})

test('task status cards use the canonical release-readiness predicate', () => {
  const status = /function teamTaskStatusText\(task\) \{[\s\S]*?\n}/.exec(daemon)?.[0] || ''
  assert.match(status, /teamTaskReleaseReady\(task\)/)
  assert.doesNotMatch(status, /task\.completionRequest\s*\?\s*['"] — ready for coordinator release/)
})

test('stale Pi finals cannot clear a newer provider turn', () => {
  const piFinal = /async function finalizePiTurn\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  const firstGuard = piFinal.indexOf('if (!stillCurrent())')
  const stop = piFinal.indexOf('stopPoller(session)')
  const post = piFinal.indexOf('await postProviderOutput')
  const secondGuard = piFinal.indexOf("if (!stillCurrent({ afterStop: true }))")
  const finish = piFinal.indexOf('await finishTeamTaskForSession')
  const usage = piFinal.indexOf('recordPiUsage(session, body)')
  assert.ok(firstGuard >= 0 && stop > firstGuard && post > stop && secondGuard > post &&
    finish > secondGuard && usage > finish)
})

test('coordinator follow-ups serialize and coordinator release does not mint worker authority', () => {
  const delivery = daemon.slice(
    daemon.indexOf('function ensureCoordinatorTaskMessageDelivery('),
    daemon.indexOf('async function resolveTeamCaller('),
  )
  assert.match(delivery, /teamMessageDeliveryTails\.get\(task\.id\)/)
  assert.match(delivery, /await prior\.catch/)
  assert.match(delivery, /undeliveredTeamMessagePredecessor\(task, message\)/)
  assert.ok(delivery.indexOf('await prior.catch') < delivery.indexOf('performCoordinatorTaskMessageDelivery(task, message)'))

  const release = /async release\(caller, request\) \{[\s\S]*?\n  },\n  async cancel/.exec(daemon)?.[0] || ''
  assert.match(release, /persistTeamLifecycle\(task, \{ enqueueContinuation: false \}\)/)
  assert.doesNotMatch(release, /stageTeamContinuation/)
  assert.match(daemon, /function refreshTeamTaskPoller[\s\S]*refreshTeamProviderPollerTurn\(claude, snapshot\)[\s\S]*refreshTeamProviderPollerTurn\(codex, snapshot\)/)
  assert.match(daemon, /injectCoordinatorTaskMessageOnce[\s\S]*refreshTeamTaskPoller\(target, activeTurn\)/)
})

test('reported-worker dormancy is re-evaluated after Slack message audit delivery', () => {
  const delivery = daemon.slice(
    daemon.indexOf('async function performCoordinatorTaskMessageDelivery('),
    daemon.indexOf('function ensureCoordinatorTaskMessageDelivery('),
  )
  // The worker channel's copy is posted, or its skip recorded, by this helper.
  const targetPost = delivery.indexOf('await ensureCoordinatorMessageTargetCard({')
  const validation = delivery.indexOf('await validateCoordinatorTaskMessageTarget', targetPost)
  const durableRecheck = delivery.indexOf('durableAwaitingTarget()', validation)
  assert.ok(targetPost > 0 && validation > targetPost && durableRecheck > validation)
  assert.match(delivery, /durableAwaitingTarget\(\)[\s\S]*worker_dormant/)
  assert.match(delivery, /durableAwaitingTarget\(\)[\s\S]*knownUndeliveredTeamMessage/)
})

test('reported dormant workers can be resumed and deferred follow-ups remain visible and proved', () => {
  const inbound = /async function handleSlackMessage\([\s\S]*?\/\/ Collaborators may only send prompts/.exec(daemon)?.[0] || ''
  assert.match(inbound, /managedSession\?\.teamActiveTaskId[\s\S]*activeTeamTask\?\.status === 'awaiting_release'[\s\S]*!sender[\s\S]*pidAlive[\s\S]*resurrect\(managedSession\)/)

  const delivery = /async function performCoordinatorTaskMessageDelivery\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  const sourceAudit = delivery.indexOf("message.sourceSlackTs")
  const targetAudit = delivery.indexOf("ensureCoordinatorMessageTargetCard(")
  const dormant = delivery.indexOf("worker_dormant")
  const injection = delivery.indexOf("injectCoordinatorTaskMessageOnce")
  const proof = delivery.indexOf("recordTeamWorkerProof")
  assert.ok(sourceAudit >= 0 && targetAudit > sourceAudit && dormant > targetAudit,
    'both Slack audit copies must precede dormant provider deferral')
  assert.ok(injection >= 0 && proof > injection,
    'an exactly delivered follow-up must establish fresh live-turn proof')

  assert.match(teamModules, /function delegatedTaskPrompt[\s\S]*teamTaskCompletionPolicy\(task\)/)
  assert.match(teamModules,
    /beginCoordinatorTaskMessageDelivery[\s\S]*message\.resumesTask = task\.status === 'awaiting_release'[\s\S]*if \(message\.resumesTask\)[\s\S]*invalidateCompletionRequest/)
})

test('authenticated coordinator-message acknowledgement wins a late uncertain transport result', () => {
  const promptHook = promptHookModule.slice(promptHookModule.indexOf('return async function handlePromptSubmit('))
  assert.match(promptHook,
    /acknowledgeCoordinatorTaskMessageDelivery\(state, task\.id,[\s\S]*providerWorkGeneration: acknowledgedTurn\.providerWorkGeneration/)
  const acknowledgedCodexStart = promptHook.indexOf("if (provider === 'codex' && acknowledgedTurnStillCurrent")
  const acknowledgedPersist = promptHook.indexOf('saveStateNow(state)', acknowledgedCodexStart)
  const acknowledgementAudit = promptHook.indexOf('await updateTeamTaskAudit(task)')
  assert.ok(acknowledgedCodexStart >= 0 && acknowledgedPersist > acknowledgedCodexStart &&
    acknowledgementAudit > acknowledgedPersist,
  'Codex lifecycle tracking must begin and persist before acknowledgement audit I/O can admit Stop')
  assert.match(promptHook,
    /else if \(provider === 'codex' && !acknowledgedTurn &&[\s\S]*!codexFinalAlreadyClaimed\(session, body\.turn_id\)/,
  'the post-audit path must not recreate a Codex turn already tracked before the audit')

  const delivery = daemon.slice(
    daemon.indexOf('async function performCoordinatorTaskMessageDelivery('),
    daemon.indexOf('function ensureCoordinatorTaskMessageDelivery('),
  )
  const catchStart = delivery.indexOf('catch (error)')
  const persistedGuard = delivery.indexOf('persistedCoordinatorMessageAcks.has(message)', catchStart)
  const acceptedGuard = delivery.indexOf("message.providerDeliveryStatus === 'delivered'", persistedGuard)
  const failureDisposition = delivery.indexOf('teamMessageFailureDisposition', catchStart)
  const pendingDiscard = delivery.indexOf('discardPendingTeamProviderTurn', catchStart)
  assert.ok(catchStart >= 0 && persistedGuard > catchStart && acceptedGuard > persistedGuard &&
    failureDisposition > acceptedGuard,
  'only a separately persisted authenticated acknowledgement may win a racing transport error')
  assert.ok(pendingDiscard > failureDisposition,
    'only a classified known-undelivered result may discard the recovery marker')
  assert.match(delivery, /if \(failure\.retryable && !standing\)[\s\S]*discardPendingTeamProviderTurn/)
  assert.match(daemon, /const persistedCoordinatorMessageAcks = new WeakSet\(\)/)
  assert.ok(promptHook.indexOf('saveStateNow(state)') <
    promptHook.indexOf('persistedCoordinatorMessageAcks.add(acknowledgedCoordinatorMessage.message)'),
  'hook acknowledgement proof must be recorded only after its state write succeeds')

  const release = /async release\(caller, request\) \{[\s\S]*?\n  \},\n  async cancel/.exec(daemon)?.[0] || ''
  const acceptedRetry = release.indexOf("if (accepted.kind !== 'release')")
  const retryPersist = release.indexOf('saveStateNow(state)', acceptedRetry)
  const retryReturn = release.indexOf('return { task: publicTeamTask', acceptedRetry)
  assert.ok(acceptedRetry >= 0 && retryPersist > acceptedRetry && retryReturn > retryPersist,
  'an accepted release retry must persist the already-mutated journal before confirming success')
})

test('fast provider finals retain pre-submit ordering and delayed Codex hooks cannot restart lifecycle', () => {
  const injection = daemon.slice(
    daemon.indexOf('async function injectText('),
    daemon.indexOf('const RETIRED_CMDS', daemon.indexOf('async function injectText(')),
  )
  assert.match(injection,
    /const expectedTeamTurnStartedAt = Date\.now\(\)[\s\S]*stageTeamProviderTurn\(session, expectedTeamTurn, \{[\s\S]*now: expectedTeamTurnStartedAt,[\s\S]*prompt:/)
  assert.match(injection,
    /activatePendingTeamProviderTurn\(session, expectedTeamTurn, \{ acceptedAt \}\)[\s\S]*startedAt: expectedTeamTurnStartedAt[\s\S]*acceptedAt/)

  const messageInjection = daemon.slice(
    daemon.indexOf('async function injectCoordinatorTaskMessageOnce('),
    daemon.indexOf('function ensureCoordinatorTaskMessageDelivery('),
  )
  assert.match(messageInjection,
    /providerTurnStartedAt[\s\S]*activatePendingTeamProviderTurn\(target, providerTurn/)
  assert.match(messageInjection,
    /stageTeamProviderTurn\(target, providerTurn, \{[\s\S]*now: providerTurnStartedAt,[\s\S]*prompt: providerPrompt,[\s\S]*\}\)/)

  const promptHook = promptHookModule.slice(promptHookModule.indexOf('return async function handlePromptSubmit('))
  assert.match(promptHook,
    /const acknowledgedTurnStillCurrent[\s\S]*activeTurn\.taskId === acknowledgedTurn\.taskId[\s\S]*activeTurn\.providerWorkGeneration === acknowledgedTurn\.providerWorkGeneration/)
  assert.match(promptHook,
    /provider === 'codex' && acknowledgedTurnStillCurrent[\s\S]*!codexFinalAlreadyClaimed\(session, body\.turn_id\)[\s\S]*beginCodexTurn\(session, activation\.startedAt, body\.turn_id \|\| null\)/)
  assert.match(promptHook,
    /providerPromptAcknowledgesTask\(session,[\s\S]*currentGeneration: pendingPromptTeamTurn\?\.providerWorkGeneration \?\?[\s\S]*teamTaskProviderWorkGeneration\(task\)/,
  'provider prompt acknowledgements must match the exact accepted or pending generation')
  assert.match(promptHook,
    /providerPromptAcknowledgesTask\(session,[\s\S]*prompt: p,[\s\S]*injected/,
  'provider prompt acknowledgements must compare the full prompt with bridge delivery evidence')
  assert.match(promptHook,
    /if \(p && !acknowledgedTurn && !promptTeamTurn[\s\S]*\) reserveTeamInput/,
  'recognized stale or released team prompt markers must never create an owner input reservation')
  assert.match(daemon,
    /claudePendingTeamTurnEvidence[\s\S]*deferPendingTeamProviderFinal[\s\S]*flushDeferredTeamProviderFinal/,
  'a final racing staged provider submission must be retained until promotion settles')
})

test('restart flushes settled deferred finals before idle re-adoption can fail their tasks', () => {
  const boot = daemon.slice(daemon.lastIndexOf(";(async () => {"))
  const bindingRepair = boot.indexOf('repairDurableTeamBindings(')
  const socketStart = boot.indexOf('await socketCoordinator.start()')
  const flush = boot.indexOf('await flushSettledDeferredTeamProviderFinals()')
  const readopt = boot.indexOf('await readoptStatus()')
  assert.ok(socketStart >= 0 && bindingRepair >= 0 && bindingRepair < socketStart,
    'durable task authority must be restored before Slack ingress starts')
  assert.ok(bindingRepair >= 0 && flush > bindingRepair && readopt > flush,
    'exact task bindings must be repaired before deferred finals and boot-time idle handling')

  const helper = daemon.slice(
    daemon.indexOf('async function flushSettledDeferredTeamProviderFinals('),
    daemon.indexOf('function scheduleDeferredTeamProviderFinal('),
  )
  assert.match(helper, /deferredTeamProviderFinal\(session\)[\s\S]*pendingTeamProviderTurn\(session, deferred\)[\s\S]*continue/)
  assert.match(helper, /await flushDeferredTeamProviderFinal\(session, deferred\)/,
    'boot must await the durable final rather than scheduling it behind re-adoption')
  assert.match(helper,
    /const retained = new Set\(\)[\s\S]*deferredTeamProviderFinal\(session, deferred\)[\s\S]*retained\.add\(remaining\.taskId\)[\s\S]*return retained/,
  'a transient flush failure must return a durable task fence')

  const reconcile = daemon.slice(
    daemon.indexOf('async function reconcileTeamTasks('),
    daemon.indexOf('function startTeamReconciler('),
  )
  assert.match(reconcile,
    /const deferredFinalFences = await flushSettledDeferredTeamProviderFinals\(\)[\s\S]*if \(deferredFinalFences\.has\(task\.id\)\) continue/,
  'authority-loss reconciliation must not discard a durably captured final after a transient flush failure')
})

test('deferred final settlement survives a crash after its durable provider claim', () => {
  const flush = daemon.slice(
    daemon.indexOf('async function flushDeferredTeamProviderFinal('),
    daemon.indexOf('async function flushSettledDeferredTeamProviderFinals('),
  )
  assert.match(flush, /deferredFinal: deferred/g,
    'each provider finalizer must own settlement of the exact retained record')
  assert.doesNotMatch(flush, /if \(finalized && deferredTeamProviderFinal[\s\S]*clearDeferredTeamProviderFinal/,
    'deferred cleanup must not live in a crash window after provider finalization returns')

  for (const provider of ['finalizeTurn', 'finalizeCodexTurn', 'finalizePiTurn']) {
    const finalizer = new RegExp(`async function ${provider}\\([\\s\\S]*?\\n}`, 'm').exec(daemon)?.[0] || ''
    const claim = finalizer.indexOf('claimDeferredTeamProviderFinal')
    const post = finalizer.indexOf('await postProviderOutput')
    const finish = finalizer.indexOf('finishTeamTaskForSession')
    const clear = finalizer.lastIndexOf('clearDeferredTeamProviderFinal')
    const persist = finalizer.lastIndexOf('saveStateNow(state)')
    assert.ok(claim >= 0 && post > claim && finish > post && clear > finish && persist > clear,
      `${provider} must journal, avoid uncertain replay, finish the task, and atomically clear the fence`)
    assert.match(finalizer, /recoveringDeferredOutput/)
    assert.match(finalizer, /!recoveringDeferredOutput[\s\S]*finishTeamTaskForSession/,
      `${provider} must skip only uncertain Slack output while retaining lifecycle recovery`)
  }

  const codexFinal = /async function finalizeCodexTurn\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  assert.match(codexFinal,
    /finalAlreadyClaimed[\s\S]*deferredFinal[\s\S]*claimDeferredTeamProviderFinal[\s\S]*recoveringDeferredOutput/,
  'a durable Codex native-turn claim must resume retained task settlement rather than reject it as a duplicate')
  const piFinal = /async function finalizePiTurn\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  assert.match(piFinal,
    /session\.lastMirroredTurn === turnId[\s\S]*clearSettledDeferredTeamProviderFinal/,
  'a fully persisted Pi final must clear its surviving deferred fence idempotently')
})

test('Claude interim streaming persists and reuses its exact transcript generation boundary', () => {
  const preTool = daemon.slice(
    daemon.indexOf("if (ev === 'PreToolUse')"),
    daemon.indexOf("if (ev === 'Stop')"),
  )
  assert.match(preTool,
    /interimTeamTaskProviderTurn\(state, session, body, observedAt\)[\s\S]*session\.teamActiveTaskId && !teamTaskTurn\s*\? ''\s*: readNewAssistantText\(session, teamTaskTurn, \{ onSkipped: skipped => older\.push\(skipped\) \}\)/,
  'PreToolUse must stream only the exact provider work generation, and never read a task it cannot place')
  assert.match(preTool, /const shown = \[\.\.\.older, text\]\.filter\(Boolean\)\.join\('\\n\\n'\)/,
    'text from before a marker still reaches the channel')
  const claudeFinal = /async function finalizeTurn\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  assert.match(claudeFinal, /readNewAssistantText\(session, teamTaskTurn, \{\s*onSkipped: skipped => older\.push\(skipped\), stopObservedAt: reportObservedAt,\s*\}\)/)
  assert.match(claudeFinal, /if \(older\.length && !recoveringDeferredOutput\) \{\s*await postProviderOutput\(session\.channel, older\.join/,
    'a Stop posts older text to the channel')
  assert.ok(!/older/.test(claudeFinal.slice(claudeFinal.indexOf('finishTeamTaskForSession('))),
    'and never passes it to the report')
  assert.match(preTool,
    /claudeTranscriptOffsetTurn[\s\S]*saveStateNow\(state\)/,
  'the transcript generation at the advanced offset must survive daemon restart')
})

test('restored durable task bindings refresh poller lifecycle snapshots', () => {
  const reconcile = daemon.slice(
    daemon.indexOf('function repairDurableTeamBindings('),
    daemon.indexOf('function providerTurnTracked(', daemon.indexOf('async function reconcileTeamTasks(')),
  )
  assert.match(reconcile,
    /repair\.reason === 'restored_durable_task_binding'[\s\S]*const taskTurn = currentTeamTaskProviderTurn\(session\)[\s\S]*refreshTeamTaskPoller\(session, taskTurn\)/,
  'a poller created before binding repair must adopt the restored task generation')
})

test('team mutation responses carry the journaled receipt from the original authority check', () => {
  const accepted = /function acceptedTeamMutation\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  assert.match(accepted, /teamMutationForRequest/)
  assert.match(accepted, /saveStateNow\(state\)[\s\S]*return mutation/,
    'idempotent POST retries must re-persist an accepted in-memory mutation before acknowledging it')
  assert.match(daemon, /mutation: acceptedTeamMutation\(session, result\.task, request\.requestId\)/)
  const lookup = daemon.slice(
    daemon.indexOf('async mutation(caller, requestId, taskId = null)'),
    daemon.indexOf('async send(caller, request)', daemon.indexOf('async mutation(caller, requestId, taskId = null)')),
  )
  assert.match(lookup,
    /teamMutationForRequest\([\s\S]*saveStateNow\(state\)[\s\S]*return mutation/,
    'a recovery lookup must durably re-persist the accepted mutation before confirming it')
  assert.match(cli, /verify acceptance with sab team mutation --request-id/)
  assert.match(teamModules, /result\?\.mutation \|\| await service\.mutation/)
})

test('idempotent checkpoint recovery is persisted before Slack side effects', () => {
  const reply = /async reply\(caller, request\) \{[\s\S]*?\n  },\n  async checkpoint/.exec(daemon)?.[0] || ''
  const retry = reply.slice(reply.indexOf('if (priorReply)'), reply.indexOf('if (session.teamActiveTaskId'))
  const append = retry.indexOf('const appended = append(')
  const persist = retry.indexOf('saveStateNow(state)', append)
  const audit = retry.indexOf('await updateTeamTaskAudit', append)
  const delivery = retry.indexOf('await ensureTeamReplyDelivery', append)
  assert.ok(append >= 0 && persist > append,
    'a recovered reply/checkpoint must be synchronously journaled')
  assert.ok(audit > persist && delivery > persist,
    'the recovered journal must precede every Slack audit or reply delivery side effect')
  assert.match(retry,
    /const continuationTeamId = [\s\S]*?: null\s+(?:\/\/[^\n]*\n\s*)*saveStateNow\(state\)\s+if \(startCodexStatus\)/,
    'retry recovery must persist unconditionally, even when no new acceptance or wake was staged')
})

test('completion and default cancellation receipts use the caller-observed request identity', () => {
  const completion = /async complete\(caller, request\) \{[\s\S]*?\n  },\n  async release/.exec(daemon)?.[0] || ''
  assert.match(completion,
    /expectedProviderWorkGeneration:\s*request\.providerWorkGeneration/,
    'completion must carry the generation observed by the worker instead of deriving mutable daemon state')
  assert.doesNotMatch(completion, /const ingressTask|expectedProviderWorkGeneration = ingressTask/)

  const cancel = /async cancel\(caller, request\) \{[\s\S]*?\n  },\n  async replace/.exec(daemon)?.[0] || ''
  assert.match(cancel, /effectiveRequestId\s*=\s*request\.requestId\s*\|\|\s*`cancel:\$\{request\.taskId\}`/)
  assert.match(cancel, /acceptedTeamMutation\(session, task, effectiveRequestId\)/)
})

test('Claude fallback polling cannot leak evidence or retain a revoked task poller', () => {
  const start = daemon.indexOf('function startPoller(session)')
  const end = daemon.indexOf('// Codex does not expose', start)
  const poller = daemon.slice(start, end)
  assert.match(poller, /peekNewAssistantText\(session, observation\.teamTaskTurn\)/,
    'terminal failures must be selected from the exact observed task generation')
  assert.match(poller,
    /const finalized = await finalizeTurn\([\s\S]*if \(!finalized\) retireClaudePollerIfCurrent\(session, p\)/,
    'a rejected stale fallback must remove its exact stopped poller entry')
  assert.match(daemon,
    /function retireClaudePollerIfCurrent\(session, expected\)[\s\S]*pollers\.get\(session\.id\) !== expected[\s\S]*pollers\.delete\(session\.id\)/,
    'stale cleanup must never remove a replacement poller')
})

test('nested provider utilities are not registered as SAB sessions', () => {
  assert.match(daemon, /validProviderRootClaim/)
  assert.match(daemon, /rejected nested provider claim/)
})

test('only a provably unstaged tmux write fails delegated input as undelivered', () => {
  const injection = daemon.slice(daemon.indexOf('async function injectText('), daemon.indexOf('async function downloadSlackFile('))
  assert.equal(injection.split('await tmuxPaste(').length, 2, 'one tmux transport attempt per injection')
  const transportCatch = injection.slice(injection.indexOf('await tmuxPaste('),
    injection.indexOf('// Only a provably failed tmux write'))
  assert.match(transportCatch,
    /if \(exactDelivery && !e\?\.inputNotDelivered\) \{[\s\S]*?throw uncertainTeamProviderInput\(/,
    'a write that may have reached the provider stays uncertain and is never retried')
  assert.match(transportCatch,
    /forgetInjected\(session\.id, delivered\)\s*if \(exactDelivery\) \{[\s\S]*?discardExpectedTeamTurn\(\)\s*throw new TeamError\('provider_input_rejected'/,
    'an unstaged delegated write releases its staged turn and fails definitively')
  assert.ok(transportCatch.indexOf("throw new TeamError('provider_input_rejected'") <
    transportCatch.indexOf('falling back to channel event'),
  'exact delegated input must never reach a second transport')

  const dispatchBody = /async function dispatchTeamTask\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  assert.match(dispatchBody,
    /if \(error\?\.providerInputUncertain\) \{[\s\S]*?return true\s*\}\s*if \(standing\) \{[\s\S]*?delete target\.teamStandingTaskId[\s\S]*?\} else delete target\.teamActiveTaskId[\s\S]*?failTeamTask\(state, task\.id, `Provider injection failed:/,
    'a definite injection failure fails the task immediately instead of expiring as uncertain')

  const coordinatorMessage = /async function injectCoordinatorTaskMessageOnce\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  assert.equal(coordinatorMessage.split('await tmuxPaste(').length, 2, 'one coordinator-message transport attempt')
  assert.match(coordinatorMessage,
    /if \(!error\?\.inputNotDelivered\) throw error\s*forgetInjected\(expected\.sid, prompt\)\s*throw knownUndeliveredTeamMessage\(error\.message\)/,
    'an unstaged coordinator message is a known non-delivery, safe to defer and retry')
})

test('single-entry team responses never depend on the bounded task view', () => {
  assert.doesNotMatch(daemon, /publicTeamTask\([^)]*\)\.(?:replies|messages)\b/,
    'a reply or message response must map its exact entry, which may be older than the view window')
  assert.match(daemon, /reply: publicTeamReply\(task, appended\.reply, task\.sourceChannel\)/)
  assert.match(daemon, /message: publicTeamMessage\(result\.message, task\)/)
})

test('worker channels with collaborators skip only the worker-side task and message cards', () => {
  const ensureAudit = /async function ensureTeamTaskAudit\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  // The coordinator's cards and the worker's status card are still posted as before.
  assert.match(ensureAudit, /if \(!task\.sourcePayloadSlackTs\)[\s\S]*teamTaskPayloadText\(task, 'source'\)/)
  assert.match(ensureAudit, /if \(!task\.sourceSlackTs\)/)
  // The helpers read the daemon's own state: anything else turns the skip off.
  assert.match(ensureAudit, /await ensureTargetPayloadCard\(\{\s*state, task, post: postSlackMessage,[\s\S]*if \(!task\.targetSlackTs\)/)
  assert.doesNotMatch(ensureAudit, /teamTaskPayloadText\(task, 'target'\)/, 'the worker copy goes through the helper')
  // The worker's status card is rendered without the error or warning text there.
  assert.match(ensureAudit, /if \(!task\.targetSlackTs\)[\s\S]*teamTaskStatusText\(workerStatusCardTask\(state, task\)\)/)
  const updateAudit = /async function updateTeamTaskAudit\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  assert.match(updateAudit, /: `\$\{teamTaskStatusText\(workerStatusCardTask\(state, task\)\)\}\\n/)
  assert.equal((daemon.match(/teamTaskStatusText\(workerStatusCardTask\(state, task\)\)/g) || []).length, 2)

  const delivery = /async function performCoordinatorTaskMessageDelivery\([\s\S]*?\n}/.exec(daemon)?.[0] || ''
  assert.match(delivery,
    /if \(!message\.sourceSlackTs\)[\s\S]*Coordinator message to[\s\S]*await ensureCoordinatorMessageTargetCard\(\{\s*state, task, message, post: postSlackMessage,/)
  assert.doesNotMatch(delivery, /postSlackMessage\(task\.targetChannel/)
  // A durable message's 409 says where it is visible.
  assert.match(delivery, /const visible = message\.targetSlackSkipped \? "visible in the coordinator's channel" : 'visible in both channels'/)
  assert.equal((delivery.match(/The coordinator message is durable, \$\{visible\}, and will be delivered/g) || []).length, 2)
  assert.doesNotMatch(daemon, /durable, visible in both channels/)

  const dispatch = daemon.slice(daemon.indexOf('async function dispatchTeamTask('), daemon.indexOf('async function reconcileTeamTasks('))
  assert.match(dispatch, /!targetPayloadCardSettled\(task\)/, 'a recorded skip does not hold dispatch back')
  assert.doesNotMatch(dispatch, /!task\.targetPayloadSlackTs/)
  assert.match(daemon, /task\.sourcePayloadSlackTs && targetPayloadCardSettled\(task\) &&/)
  assert.match(daemon, /createPayloadAuditUpdater\(\{[\s\S]*?skipTarget: task => teamTargetCardSkipped\(state, task\),[\s\S]*?\}\)/)

  const audit = fs.readFileSync(new URL('../daemon/team-audit.mjs', import.meta.url), 'utf8')
  assert.match(audit, /if \(side === 'target' && skipTarget\(task\)\) continue/)
  assert.match(audit, /state\?\.whitelist\?\.\[channel\]/, 'collaborators are the channel whitelist')
  assert.match(audit, /record\?\.channelId === channel && Array\.isArray\(record\.collaborators\)/,
    'and those an automation for the channel will invite')
})

test('reconciliation saves an ended task\'s coordinator message only when it first fails', () => {
  const reconcile = daemon.slice(daemon.indexOf('async function reconcileTeamTasks('), daemon.indexOf('function startTeamReconciler('))
  assert.match(reconcile,
    /if \(!isWorkerBoundTeamTask\(task\)\) \{\s*(?:\/\/[^\n]*\n\s*)*if \(failEndedTaskMessage\(message\)\) saveStateNow\(state\)\s*continue\s*\}/)
  assert.doesNotMatch(reconcile, /message\.deliveryStatus = 'failed'/,
    'the sweep no longer marks a message itself, so it cannot save an unchanged one')
})
