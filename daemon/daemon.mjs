#!/usr/bin/env node
// Slack Agent Bridge daemon. Owns the Socket Mode connection and bridge logic.
import http from 'node:http'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  BRIDGE, CONFIG_DIR, log, sleep, loadEnv, loadState, saveState, saveStateNow, takeStateWriteStats,
  resolveClaudePid, resolveAgentPid, pidAlive, gitInfo, gitStatusText, gitBranch, channelName,
  tmuxSendCommand, tmuxAlive, tmuxKill, tmuxCapture, tmuxCaptureStyled, tmuxInterrupt, tmuxPaste,
  spawnSession, clearKillOnClose, execFile, availableModels, tmuxTitle, safeAccount,
  tmuxClientPids, openTmuxTerminal, closeTmuxTerminal,
  createInjectedTextCache,
} from './util.mjs'
import { enqueue, mdToMessages, reportSlashFailure, unescapeSlack, escapeText } from './slackout.mjs'
import {
  CODEX_DANGEROUS_FLAG, CODEX_EFFORTS, PI_EFFORTS, PROVIDERS, acceptHookSettings, allowedFlags,
  claudeModelPickerOptions,
  codexFlagsWithoutInitialPrompt, codexModelFromArgs, codexPermissionDecision, codexStatusRecoveryDecision,
  defaultNewFlagsFor, displayFlagsFor, executableCacheKey,
  isPathWithin, isSupersededHook, normalizeLaunchFlag, normalizeProvider,
  normalizeRemoteLaunchFlags,
  updateTargetProvider,
  parsePiStreamCapabilities, parseSlackCommand, piMutableControlAllowed,
  providerCommand, providerLabel, providerOf, resolveCodexEffort, resumeArgsFor, slackCommand,
  submitTargetValidation, switchActionBlocks, switchTargetLaunch, targetStartupState, waitForTargetSessionClaim,
  waitForCodexInterrupt,
} from './providers.mjs'
import { CONTROL_CHANNEL_NAME, findControlChannel, prunePermissionsOnBoot } from './identity.mjs'
import { createSessionChannelGate, pruneSessionChannelAliases } from './channel-binding.mjs'
import { createTopicSync } from './topic.mjs'
import { createStatusMessages, recoverCodexTurnStartedAt } from './status.mjs'
import {
  claimCodexCommentary, claimCodexFinal, codexCommentaryDisposition,
  codexFinalLifecycleFingerprint, codexFinalLifecycleStillCurrent,
  commentaryFromAppServerMessage, releaseCodexCommentary, releaseCodexFinal,
} from './codex-commentary.mjs'
import { handleCodexFinalHttp } from './codex-final-http.mjs'
import { handleCodexBootstrapHttp } from './codex-bootstrap-http.mjs'
import { createCodexSpawnBootstrap } from './codex-spawn-bootstrap.mjs'
import {
  codexTerminalFailure, codexTerminalFailureDecision, codexUsageLimitSurface, recordCodexPromptTurnStart,
  recordCodexTransportTurnStart, resetCodexPollerEvidence,
} from './codex-terminal.mjs'
import { codexFooterSettings, codexSettingsMismatch, shouldPromoteCodexFooter } from './codex-footer.mjs'
import {
  ArtifactUploadError, artifactDeliveryInstruction, artifactGrantTokensFromPrompts,
  createArtifactGrantStore, fulfillArtifactUpload, redactArtifactGrants,
  slackArtifactUploadOptions,
} from './artifacts.mjs'
import {
  codexProjectUsage, codexSessionUsage, codexTokenSnapshot, formatCodexWorkingStatus,
  formatPiWorkingStatus, formatTokens, normalizePiUsage, piUsageRows, usageCost, usageDate, usageRows,
} from './usage.mjs'
import {
  beginTransition, commitTransition, defaultSwitchTarget, deleteLineage, enqueueTransitionItem, ensureLineage, lineageFor,
  rebindLineageSession, recoveryDecision, rollbackTransition, setTransitionPhase, transitionForSession, transitionForTarget,
  standbyForSession,
} from './lineage.mjs'
import {
  deleteHandoffs, handoffPrompt, readHandoff, targetBootstrapPrompt, validateBootstrapReply, writeHandoff,
} from './handoffs.mjs'
import { archivedTeams, dormantChannelCandidates, idleTeamWorkers, orphanSessionIds } from './stale-records.mjs'
import {
  normalizeManagedPolicy, parseManagedRunCommand, sanitizeManagedSnapshot, sanitizeRoutingSnapshot,
} from '../pi/managed-core.mjs'
import {
  CLAUDE_FAILURE_DEDUPE_MS, claudeBackgroundShellCommand, claudePollerDecision, claudeStartupQuestion, claudeTrustQuestion, claudeUsageLimitSurface,
  dismissClaudeUsageLimitMenu, prepareClaudeTerminalDelivery, resetClaudePollerEvidence, usageLimitResumeInput,
} from './claude-terminal.mjs'
import {
  claudeAssistantTextSinceOffset, notePeerMessageRecords, staleTeamTurnTranscriptPrefixBytes, teamTurnAssistantTranscript,
} from './claude-transcript.mjs'
import { createPermissionWatch } from './claude-permission.mjs'
import { duePermissionReminders, permissionReminderText } from './permission-reminder.mjs'
import {
  nextStructuredQuestion, questionBlocks, questionFormFromPane, questionFormMatches, questionFormsFromHook,
} from './claude-question.mjs'
import {
  buildInstructionDocuments, buildInstructionPatch, deterministicWrapperPatch, fingerprintsMatch,
  inspectInstructions, instructionDocumentsPrompt, instructionProgressText, instructionProposalTimeout,
  parseInstructionDocuments,
  readInstructionProposal, sanitizedAuxiliaryEnv, validateInstructionPatch, validateInstructionResult,
  writeInstructionProposal,
} from './instructions.mjs'
import { automationOwnsSession, automationSetupBlockReason, createAutomationLifecycle, proveAutomationReleaseProcess, shouldFenceAutomationHook, waitForProviderInput } from './automation.mjs'
import { handleAutomationHttp } from './automation-http.mjs'
import {
  automationSetupPending, bootstrapTaskHold, createAutomationTeamBootstrap, detachAutomationTeams,
  preparedAutomationChannel,
} from './team-automation.mjs'
import { inviteAndResolveCollaborator, inviteAndWhitelistCollaborator } from './collaborators.mjs'
import { createTerminalControl } from './terminal-control.mjs'
import { handleTerminalHttp } from './terminal-http.mjs'
import { createAccountPoolRuntime } from './account-pool-runtime.mjs'
import { createTeamAccountMoves, teamAccountMoveTarget } from './team-account-moves.mjs'
import { createTeamCompactions } from './team-compactions.mjs'
import {
  claudeInputState, claudePaneBusy, compactCommand, createCompactionScanner, waitForClaudeCompaction,
} from './claude-compaction.mjs'
import { accountDetailsPointer, handoverStartNotice, spawnNotice, subscriptionSwitchNotice, usageLimitPauseNotice } from './account-notices.mjs'
import { handleAccountPoolHttp } from './account-pool-http.mjs'
import { readAccountIdentity, readAccountQuota, verifyClaudeLaunchIdentity } from './account-telemetry.mjs'
import { claudeLoginState } from './account-claude-auth.mjs'
import { accountRegistryDigest } from './account-registry.mjs'
import { readAccountRegistry, readPrivateAccountFile, manageAccountRegistry } from './account-registry-store.mjs'
import { accountCredentialReference, claudeNativeConfigFile, claudeProfileHome, seedClaudeFirstRunState, sessionOnClaudeLogin } from './account-profiles.mjs'
import { assertTaskMaintenance, taskMaintenancePending, taskMaintenanceClaimAllowed, proveIdleTaskProcessTree } from './account-task-maintenance.mjs'
import { handleTeamHttp } from './team-http.mjs'
import { startEventLoopWatch } from './event-loop-watch.mjs'
import {
  failEndedTaskMessage, knownUndeliveredTeamMessage, recoverInterruptedTeamMessage, teamMessageFailureDisposition,
  teamReportLifecycleNotice, undeliveredTeamMessagePredecessor,
} from './team-message-delivery.mjs'
import {
  activatePendingTeamProviderTurn, activateTeamProviderTurn, beginTeamProviderPollerObservation,
  boundTeamTaskProviderTurn, interimTeamTaskProviderTurn, claimDeferredTeamProviderFinal, clearDeferredTeamProviderFinal,
  deferPendingTeamProviderFinal, deferredTeamProviderFinal,
  discardPendingTeamProviderTurn, pendingTeamProviderTurn,
  refreshTeamProviderPollerTurn, releaseDeferredTeamProviderFinalClaim,
  stageTeamProviderTurn, teamPromptDigest, teamProviderPollerObservationCurrent, teamTaskTurnOwnsLifecycle,
} from './team-provider-turn.mjs'
import { createPromptSubmitHandler } from './prompt-submit.mjs'
import {
  createPayloadAuditUpdater, ensureCoordinatorMessageTargetCard, ensureTargetPayloadCard, targetPayloadCardSettled,
  teamTargetCardSkipped, teamTaskPayloadText, workerStatusCardTask,
} from './team-audit.mjs'
import { validTeamCallerBinding } from './team-auth.mjs'
import { isNestedProviderClaim } from './process-claims.mjs'
import {
  removeTeamFiles as deleteTeamFiles, removeTeamTaskFiles as deleteTeamTaskFiles,
  stageTeamFiles as stagePrivateTeamFiles, teamSourceFileMetadata,
} from './team-files.mjs'
import {
  LEGACY_COMPLETION_POLICY, TeamError, activeTeamForChannel, activeTeams, addTeamWorker, appendCoordinatorTaskMessage, appendTeamTaskCheckpoint,
  appendTeamTaskReply, beginDelegatedTeamTurn, boundTeamTaskIdFor, coordinatedTeamForChannel, isStandingTeamTask,
  parentTeamForChannel, setTeamAutoRelease, teamAutoRelease, addTeamSchedule, publicTeamSchedule, removeTeamSchedule,
  takeDueTeamSchedules, teamDepth, clearTeamSchedules, pruneOrphanedTeamSchedules,
  assertCoordinatorDispatch, assertCoordinatorTaskControl, assertTeamTaskRetry, beginCollaboratorTeamTurn,
  PEER_TURN_WARNING, assertPeerTurnAllows, beginContinuationTeamTurn, beginOwnerTeamTurn, cancelQueuedTeamTask, claimTeamTaskForSession, clearPeerTurn, clearTeamTurn,
  peerTurnHolds, takePeerTurn, teamTaskPeerReportCoversCompletion,
  beginCoordinatorTaskMessageDelivery,
  completeCoordinatorTaskMessageDelivery, closeTeam,
  consumeCoordinatorDispatch, coordinatorPromptContext,
  coordinatorTaskMessagePrompt, createTeam, createTeamTask, delegatedTaskPrompt, failTeamTask, markTeamTaskRunning,
  normalizeTeamAlias,
  isActiveTeamTask, isTerminalTeamTask, isWorkerBoundTeamTask,
  publicTeamMessage as publicTeamMessageView, publicTeamReply as publicTeamReplyView, publicTeamTask as publicTeamTaskView,
  reconcileTeamSessionBindings,
  deferCoordinatorTaskMessageDelivery, releaseTeamTask, removeTeamWorker, replaceQueuedTeamTask, reportTeamTaskTurn,
  requestTeamTaskCompletion,
  resolveTeamPeer, setTeamDispatchMode,
  setTeamWorkerFiles, tasksForChannel, tasksPageForChannel, teamById, teamContext,
  teamDispatchMode, teamMutationForRequest, teamTask, teamTaskDeliverySettled, teamTaskForRequest,
  teamTaskCompletionPolicy, teamTaskProviderWorkGeneration, teamTaskReleaseReady,
  withoutDelegatedTaskPrompt,
} from './teams.mjs'
import {
  claimContinuation, claimContinuationDispatchAuthority, clearContinuationWaiting, coalesceContinuations, deferContinuation,
  noteContinuationWaiting, observeIdleCodexCoordinator, observeIdleCodexTurn, queueContinuation, setContinuationMode,
  settleContinuation, shouldWakeForTeamReply,
} from './team-continuation.mjs'
import { createExecutionNodeRouter, createLocalExecutionNode } from './execution-nodes.mjs'
import { LOCAL_NODE_ID, localSessionByChannel, localSessionByPid, nodeIdForSession } from './nodes.mjs'
import { createDirectSlackRuntime } from './slack-runtime.mjs'
import { createSocketModeCoordinator } from './coordinator.mjs'
import { ensureCoordinatorId } from './node-auth.mjs'
import { createNodeInvitationStore } from './node-enrollment.mjs'
import { handleNodeHttp } from './node-http.mjs'
import { createNodeManagement, NodeManagementError } from './node-management.mjs'
import { createNodeRegistry } from './node-registry.mjs'
import { readNodeListenerConfiguration } from './node-runtime.mjs'
import { createCoordinatorNodeTransport, listenForNodeConnections } from './node-transport.mjs'
import {
  bulkUpdateBlockReason, createBootSessionInputClaims, createSessionReplacementHookTracker,
  drainSessionInputQueue, planBulkSessionUpdate,
  rebindSessionRuntimeState, recoverSessionInputFence, runBulkSessionUpdate,
  holdsUsageLimitWork, shouldRecoverLiveSessionInput, shouldRetryDormantSessionWake, usageLimitResumeWanted,
} from './session-update.mjs'
import {
  applyHooklessCodexClaim, codexAppServerProcessPid, hooklessAuthoritativeCodexSessions,
  tmuxCodexProcessPid, waitForCodexResumeClaim,
} from './codex-resume.mjs'
import { waitForClaudeResumeClaim, tmuxClaudeResumeProcessPid } from './claude-resume.mjs'
import {
  accountPickerBlocks, authoritativeManagementBinding, bridgeDashboardBlocks, modelPickerBlocks, newSessionBlocks,
  parseManagementActionId, sessionDashboardBlocks,
  settingPickerBlocks, switchPickerBlocks, teamPickerBlocks, terminalPickerBlocks, updatePickerBlocks,
} from './management-ui.mjs'
import {
  APP_HOME_CALLBACK, APP_HOME_NEW_CALLBACK, appHomeOverviewView, appHomeSessionView,
  newSessionModal, parseAppHomeActionId, parseNewSessionSubmission, validateNewSessionSelection,
} from './app-home.mjs'
import {
  AUTOMATION_TMUX_LAUNCH_ATTEMPTS,
  AUTOMATION_TMUX_POLL_INTERVAL_MS,
  detachAutomationState,
  terminateAutomationTmux,
  validateAutomationStopTarget,
} from './automation-stop.mjs'
import {
  createTeamTextArchiver, removeTaskArchive, teamArchiveDir, withArchivedEntryText, withArchivedText,
} from './team-archive.mjs'

// Ended tasks' texts live in one file per task (team-archive.mjs). Every view
// puts them back, so callers see the same task either way.
const TEAM_ARCHIVE_DIR = teamArchiveDir(CONFIG_DIR)
const teamTextArchiver = createTeamTextArchiver({
  dir: TEAM_ARCHIVE_DIR, log, save: () => saveState(state), held: task => taskMaintenancePending(state, task),
})
const publicTeamTask = (task, callerChannel) =>
  publicTeamTaskView(withArchivedText(task, { dir: TEAM_ARCHIVE_DIR }), callerChannel)
const publicTeamReply = (task, reply, callerChannel) =>
  publicTeamReplyView(task, withArchivedEntryText(task, 'replies', reply, { dir: TEAM_ARCHIVE_DIR }), callerChannel)
const publicTeamMessage = (message, task = null) =>
  publicTeamMessageView(task ? withArchivedEntryText(task, 'messages', message, { dir: TEAM_ARCHIVE_DIR }) : message)

loadEnv()
let USER = process.env.SLACK_USER_ID // unset on fresh installs until /sab-claim
const TEAM = process.env.SLACK_TEAM_ID
const slackRuntime = createDirectSlackRuntime({
  botToken: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
})
const { web } = slackRuntime
const syncTopic = createTopicSync(web)
const artifactGrants = createArtifactGrantStore()
const state = loadState()
// SAB's own hidden launch check of a Claude login: Claude starts with no
// prompt in a throwaway terminal, from the same profile seeding a session
// gets, and either reaches its prompt or shows what would stop a session.
// Nothing reaches the model, and without CCS_BRIDGE its hooks never reach SAB.
const CLAUDE_LAUNCH_BLOCKERS = [
  ['login', /Select login method|Please run \/login|Not logged in|Invalid API key/i],
  ['terms', /Consumer Terms|updated (?:our )?(?:Consumer )?Terms|Terms of Service/i],
  ['onboarding', /Choose the text style/i],
  ['chrome', /Claude in Chrome extension detected/i],
  ['permissions', /Bypass Permissions mode[\s\S]*Yes, I accept/i],
]
// Claude logins a launch check is using, by profile name or MAC_LOGIN for the
// Mac's own login: renewals wait.
const probingProfiles = new Set()
const MAC_LOGIN = Symbol('mac-login')
async function probeClaudeLaunch(account) {
  const ref = accountCredentialReference(account)
  if (account.provider !== 'claude' || !['claude-profile', 'native-default'].includes(ref?.kind)) return { ok: false, reason: 'failed' }
  let directory = null
  if (ref.kind === 'claude-profile') {
    // A renewal or sign-in holds the profile: not a failure, try again later.
    try { directory = claudeProfileHome(CONFIG_DIR, ref.profile) } catch { return { skipped: true } }
    try { seedClaudeFirstRunState(directory, claudeNativeConfigFile({}, os.homedir())) } catch {}
  }
  const cwd = path.join(CONFIG_DIR, 'login-probe')
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 })
  const name = `ccs-probe-${crypto.randomBytes(5).toString('hex')}`
  const env = { HOME: os.homedir(), PATH: `${path.join(os.homedir(), '.local/bin')}:${process.env.PATH || '/usr/bin:/bin'}`,
    LANG: process.env.LANG || 'en_US.UTF-8', TERM: 'xterm-256color', DISABLE_AUTOUPDATER: '1',
    ...(process.env.USER ? { USER: process.env.USER } : {}), ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ...(directory ? { CLAUDE_CONFIG_DIR: directory } : {}) }
  const probing = directory ? ref.profile : MAC_LOGIN
  probingProfiles.add(probing)
  try {
    try {
      await execFile('tmux', ['new-session', '-d', '-s', name, '-x', '200', '-y', '50', '-c', cwd, 'env', '-i',
        ...Object.entries(env).map(([key, value]) => `${key}=${value}`), 'claude', '--dangerously-skip-permissions'], { timeout: 10000 })
    } catch { return { ok: false, reason: 'failed' } }
    let last = null, trusted = false, trustLooks = 0
    for (let attempt = 0; attempt < 120; attempt++) {
      await sleep(500)
      let pane
      try { pane = (await execFile('tmux', ['capture-pane', '-p', '-t', name], { timeout: 5000 })).stdout } catch { return { ok: false, reason: 'failed' } }
      // A blocking dialog can carry the same words as the prompt's footer (the
      // bypass-permissions one does), so it rules out "ready" whatever else shows.
      const blocker = CLAUDE_LAUNCH_BLOCKERS.find(([, pattern]) => pattern.test(pane))?.[0] || null
      if (!blocker && targetStartupState('claude', pane) === 'ready' && /⏵⏵\s*bypass permissions on/i.test(pane)) return { ok: true }
      // Trust the probe's own folder as claude-consent.sh does: Enter once, and
      // only on a visibly selected "Yes", never a guess.
      const trust = trusted ? null : claudeTrustQuestion(pane)
      if (trust) {
        if (trust === 'yes') {
          await execFile('tmux', ['send-keys', '-t', name, 'Enter']).catch(() => {})
          trusted = true
          await sleep(1000)
        } else if (trust === 'no') await execFile('tmux', ['send-keys', '-t', name, 'Down']).catch(() => {})
        else if (++trustLooks >= 10) return { ok: false, reason: 'trust' }
        continue
      }
      // A blocking screen counts once it has stayed for two looks.
      const lasting = attempt < 6 ? null : blocker
      if (lasting && lasting === last) return { ok: false, reason: lasting }
      last = lasting
    }
    return { ok: false, reason: 'timeout' }
  } finally {
    await execFile('tmux', ['kill-session', '-t', name], { timeout: 5000 }).catch(() => {})
    probingProfiles.delete(probing)
  }
}
// Only SAB's launch check names terminals ccs-probe-*. One a daemon restart cut
// short would otherwise keep its Claude running forever.
async function removeOrphanedLaunchProbes() {
  let names = []
  try { names = (await execFile('tmux', ['list-sessions', '-F', '#{session_name}'], { timeout: 5000 })).stdout.split('\n') } catch { return }
  for (const name of names.filter(item => /^ccs-probe-[0-9a-f]{10}$/.test(item))) {
    await execFile('tmux', ['kill-session', '-t', name], { timeout: 5000 }).catch(() => {})
    log('removed a launch check terminal left by a restart', name)
  }
}
// The account the Mac's own Claude login is signed in to, from Claude's own
// config, which holds no token. Parsed again only when the file changes.
let nativeIdentityCache = null
function readNativeClaudeIdentity() {
  const file = claudeNativeConfigFile({}, os.homedir())
  let stat
  try { stat = fs.statSync(file) } catch { return null }
  if (stat.size > 32 << 20) return null
  if (nativeIdentityCache?.mtimeMs === stat.mtimeMs && nativeIdentityCache.size === stat.size) return nativeIdentityCache.identity
  let identity = null
  try {
    const email = JSON.parse(fs.readFileSync(file, 'utf8'))?.oauthAccount?.emailAddress
    identity = typeof email === 'string' && email ? { email } : null
  } catch { return null }
  nativeIdentityCache = { mtimeMs: stat.mtimeMs, size: stat.size, identity }
  return identity
}
const accountPools = createAccountPoolRuntime({
  state, mode: process.env.CCS_ACCOUNT_POOLS || 'off',
  readRegistry: () => {
    const value = readAccountRegistry(CONFIG_DIR)
    if (value && value.sourceDigest !== accountRegistryDigest(readPrivateAccountFile(path.join(CONFIG_DIR, 'accounts'), { missing: '' }))) {
      throw new Error('legacy_credentials_changed')
    }
    return value
  },
  persist: () => saveStateNow(state),
  writeRegistry: (input, usage) => manageAccountRegistry(CONFIG_DIR, input, {
    usage, legacyAccounts: readPrivateAccountFile(path.join(CONFIG_DIR, 'accounts'), { missing: '' }),
  }),
  // `profile: null` asks about the Mac's own Claude login.
  readQuota: account => readAccountQuota(account, { configDir: CONFIG_DIR, isProfileInactive: async (provider, profile) => {
    if (provider === 'claude' && probingProfiles.has(profile ?? MAC_LOGIN)) return false
    for (const candidate of Object.values(state.sessions || {})) {
      if (providerOf(candidate) !== provider || (provider === 'claude' ? !sessionOnClaudeLogin(candidate, profile) : candidate.account !== profile)) continue
      if (candidate.pid && pidAlive(candidate.pid) || candidate.tmux && await tmuxAlive(candidate.tmux)) return false
    }
    return true
  } }),
  isDormant: async session => !(session.pid && pidAlive(session.pid)) && !(session.tmux && await tmuxAlive(session.tmux)),
  // Reconcile only: bind the exact Claude replacement whose SessionStart a
  // daemon restart lost. Nothing is launched, restarted or replayed here.
  adoptReplacement: async session => {
    if (providerOf(session) !== 'claude') return null
    const pid = await tmuxClaudeResumeProcessPid(session.tmux, session.id, { execFile })
    return pid && pidAlive(pid) && await validProviderRootClaim(pid, session.tmux, 'claude') ? pid : null
  },
  blockReason: session => accountPoolBlockReason(session),
  verifyIdentity: async (session, account, { stage }) => {
    const expected = { id: session.id, pid: session.pid, tmux: session.tmux }
    if (stage === 'replacement') {
      if (!await validProviderRootClaim(expected.pid, expected.tmux, account.provider)) return 'credential-unavailable'
      const ref = accountCredentialReference(account)
      const alias = ref.kind === 'legacy-claude' ? ref.alias : ref.kind.endsWith('-profile') ? ref.profile : null
      if ((session.account || null) !== alias || ref.kind === 'claude-profile' && session.accountKind !== ref.kind) return 'identity-mismatch'
      await waitForAutomationInput(session)
      const journal = state.accountPools?.switches?.[session.channel]
      const checkpoint = journal?.taskMaintenance
      if (checkpoint || journal?.usageLimit) {
        // A long conversation takes a while to load. Nothing is delivered to
        // the replacement before it shows its idle prompt.
        let ready = false
        for (let attempt = 0; attempt < 240; attempt++) {
          if (checkpoint) assertTaskMaintenance(state, session, checkpoint)
          const pane = await tmuxCapture(expected.tmux)
          if (targetStartupState(account.provider, pane) === 'ready' && !(account.provider === 'claude' && extractSpinner(pane))) { ready = true; break }
          await sleep(250)
        }
        if (!ready) return 'credential-unavailable'
      }
    }
    const identity = await readAccountIdentity(account, { configDir: CONFIG_DIR })
    if (account.provider === 'claude' && !await verifyClaudeLaunchIdentity(account, { cwd: session.cwd, configDir: CONFIG_DIR })) return 'identity-mismatch'
    if (session.id !== expected.id || session.pid !== expected.pid || session.tmux !== expected.tmux ||
        stage === 'replacement' && !await validProviderRootClaim(expected.pid, expected.tmux, account.provider)) return 'credential-unavailable'
    return identity
  },
  restart: async (session, alias, options) => {
    let preflightPassed = false, usageLimit = null
    // A chosen switch says in the session channel that its account changes; which
    // accounts, only the owner hears. An automatic move is quiet there: the pool
    // speaks up if it goes wrong.
    const notices = handoverStartNotice({ channelId: session.channel, source: options.source, target: options.account,
      usageLimit: options.usageLimit, taskId: options.taskMaintenance?.taskId || null })
    try { await restartSessionWithMutation(session, {
    expectedSessionId: options.expectedSessionId,
    notice: options.automatic ? null : notices.channel,
    ownerNotice: notices.owner,
    quiet: Boolean(options.automatic),
    beforeMutation: async () => {
      options.authorize()
      if (options.usageLimit) {
        usageLimit = await prepareUsageLimitRestart(session, options.taskMaintenance)
        options.authorize()
        preflightPassed = true
        return
      }
      if (accountPoolBlockReason(session, true, options.taskMaintenance)) throw new Error('account_switch_blocked')
      const expected = { id: session.id, pid: session.pid, tmux: session.tmux, provider: providerOf(session) }
      const childProof = options.taskMaintenance ? await proveIdleTaskProcessTree(session, { execFile, bridge: BRIDGE }) : null
      const pane = await tmuxCapture(expected.tmux)
      if (targetStartupState(expected.provider, pane) !== 'ready' || expected.provider === 'claude' && extractSpinner(pane)) throw new Error('account_switch_not_proven_idle')
      await sleep(250)
      const repeated = await tmuxCapture(expected.tmux)
      if (repeated !== pane || targetStartupState(expected.provider, repeated) !== 'ready' ||
          !await validProviderRootClaim(expected.pid, expected.tmux, expected.provider) ||
          session.id !== expected.id || session.pid !== expected.pid || session.tmux !== expected.tmux ||
          accountPoolBlockReason(session, true, options.taskMaintenance)) throw new Error('account_switch_not_proven_idle')
      if (options.taskMaintenance && childProof !== await proveIdleTaskProcessTree(session, { execFile, bridge: BRIDGE })) throw new Error('account_background_process_changed')
      options.authorize()
      preflightPassed = true
    },
    mutate: current => { current.account = alias; current.accountKind = accountCredentialReference(options.account).kind },
    afterStop: () => usageLimit?.shells.length ? stopClaudeBackgroundShells(usageLimit.shells) : null,
    resumesTurn: Boolean(options.usageLimit),
    }) } catch (error) {
      // A failed idle/child-process/authority proof never reached mutation or
      // teardown. Do not strand an untouched task behind a recovery fence.
      if (!preflightPassed) error.accountPreflightRejected = true
      throw error
    }
    return usageLimit ? queueUsageLimitResume(session, usageLimit) : null
  },
  notify: (channel, message) => post(channel, message),
  notifyOwner: message => {
    if (!state.control) throw new Error('no_control_channel') // tried again at the next reading
    return post(state.control, message)
  },
  log: (...args) => log(...args),
  usageLimitBlockReason: (session, taskMaintenance) => usageLimitBlockReason(session, taskMaintenance),
  resumeAfterLimit: session => resumeSessionAfterLimit(session),
  markLimitPause: (session, accountId) => markSessionLimitPause(session, accountId),
  // The Mac's own Claude login: its keychain item and private file only, never a profile.
  nativeLoginState: () => claudeLoginState({ env: process.env }),
  nativeLoginIdentity: async () => readNativeClaudeIdentity(),
  probeLaunch: account => probeClaudeLaunch(account),
  holdsWork: session => holdsUsageLimitWork(session, { automationOwned: ownsAutomationRecord(session) }),
  // A coordinator's standing team task keeps wake-up timers and background
  // agents that a restart ends without telling it. Only its owner's switch or
  // a usage-limit handover, which names the stopped jobs, moves it.
  automaticMoveBlockReason: session => session.teamStandingTaskId ? 'standing team task' : null,
  // An owner's switch takes the usage-limit path only for a turn visibly
  // stopped at the limit: a pause marker, or the limit notice as its pane's latest output.
  atUsageLimit: async session => Boolean(session.pid && pidAlive(session.pid) && session.tmux) && (Boolean(session.usageLimitPause) ||
    Boolean(usageLimitSurface(providerOf(session), await tmuxCapture(session.tmux)))),
  onSettled: (session, settled) => {
    if (settled?.journal?.usageLimit) {
      try { settleUsageLimitHandover(session, settled) }
      catch (error) { log('usage-limit handover annotation failed', session.id.slice(0, 8), String(error?.message || error)) }
    }
    scheduleSessionInputDrain(session, providerOf(session), session.tmux, 0)
  },
})
// When the owner allows it (CCS_TEAM_ACCOUNT_MOVES=1), a coordinator may ask
// for the move /sab-account makes: one session of the team it coordinates,
// its own included, to a named account, at that session's next safe boundary.
const teamAccountMoves = createTeamAccountMoves({
  state, enabled: accountPools.enforcing && process.env.CCS_TEAM_ACCOUNT_MOVES === '1', // manual or auto pools only
  ownerSwitch: (session, selector, options) => accountPools.ownerSwitch(session, selector, options),
  preview: (session, selector) => accountPools.preview(session, selector),
  resolveTarget: (team, coordinator, target) => resolveTeamActionTarget(team, coordinator, target, 'move'),
  currentTarget: (record, channel) => currentTeamActionTarget(record, channel),
  notifyOwner: message => {
    if (!state.control) throw new Error('no_control_channel')
    return post(state.control, message)
  },
  save: () => saveStateNow(state),
  log: (...args) => log(...args),
})
// A coordinator may also have the bridge compact the conversation of a Claude
// session of the team it coordinates, its own included: `/compact`, typed at
// that session's next safe boundary. On unless CCS_TEAM_COMPACTIONS=0.
const teamCompactions = createTeamCompactions({
  state, enabled: process.env.CCS_TEAM_COMPACTIONS !== '0',
  resolveTarget: (team, coordinator, target) => resolveTeamActionTarget(team, coordinator, target, 'be compacted'),
  currentTarget: (record, channel) => currentTeamActionTarget(record, channel),
  supported: session => providerOf(session) === 'claude',
  validate: compactCommand,
  blockReason: session => teamCompactionBlockReason(session),
  compact: (session, record, options) => compactClaudeSession(session, record, options),
  inspect: record => inspectClaudeCompaction(record),
  notify: (channel, message) => post(channel, message),
  save: () => saveStateNow(state),
  log: (...args) => log(...args),
})
const bootSessionInputClaims = createBootSessionInputClaims(state)
const isNoSpaceError = error => error?.code === 'ENOSPC' || /no space left on device/i.test(String(error?.message || error))
if (!state.perms) state.perms = {} // open permission prompts, survive daemon restarts
if (!state.whitelist) state.whitelist = {} // channel → { userId: name }: collaborators allowed to post
if (!state.channelTmux) state.channelTmux = {} // channel → tmux name last seen owning it (rebinding aid)
const executionNodes = createExecutionNodeRouter({ nodes: [createLocalExecutionNode({
  spawnSession, pidAlive, tmuxAlive, tmuxClientPids, openTmuxTerminal, closeTmuxTerminal,
})] })
const BOOT_TS = Date.now()

// Remote-node infrastructure is opt-in. Merely upgrading preserves the exact
// all-in-one runtime: no node listener, key, invitation, or state migration is
// created until an administrator uses `sab node` or configures a listener.
let nodeServices = null
let nodeListener = null
let nodeListenerConfiguration = null
function configuredNodeListener() {
  if (!nodeListenerConfiguration) nodeListenerConfiguration = readNodeListenerConfiguration(process.env)
  return nodeListenerConfiguration
}
function nodeListenerStatus() {
  const configuration = configuredNodeListener()
  return configuration.enabled
    ? { enabled: true, listening: Boolean(nodeListener), publicUrl: configuration.publicUrl }
    : { enabled: false, listening: false, publicUrl: null }
}
async function resolveNodeOperator(userId) {
  let response
  try { response = await web.users.info({ user: userId }) }
  catch (error) { throw Object.assign(new Error(error?.data?.error || 'users_info_failed'), { code: error?.data?.error || 'users_info_failed' }) }
  const user = response?.user
  if (!user || user.deleted || user.is_bot || user.is_app_user) {
    throw Object.assign(new Error('Slack user is deleted, a bot, or unavailable'), { code: 'operator_unavailable' })
  }
  return { id: user.id, name: user.profile?.display_name || user.real_name || user.name || user.id }
}
function getNodeServices() {
  if (nodeServices) return nodeServices
  if (!USER) throw new NodeManagementError('bridge_unclaimed', 'claim the bridge before managing execution nodes', 409)
  const coordinatorId = ensureCoordinatorId(state, { persist: () => saveStateNow(state) })
  let transport = null
  const registry = createNodeRegistry({
    state,
    adminUserId: USER,
    localName: os.hostname(),
    persist: () => saveStateNow(state),
    isConnected: nodeId => Boolean(transport?.connections().some(connection => connection.nodeId === nodeId)),
  })
  const invitations = createNodeInvitationStore({ state, persist: () => saveStateNow(state) })
  transport = createCoordinatorNodeTransport({
    coordinatorId,
    registry,
    invitations,
    onEnvelope: async envelope => log('ignored unsupported remote node envelope', envelope.nodeId, envelope.kind, envelope.id),
    log,
  })
  const management = createNodeManagement({
    coordinatorId,
    adminUserId: USER,
    registry,
    invitations,
    transport,
    resolveOperator: resolveNodeOperator,
    listenerStatus: nodeListenerStatus,
  })
  nodeServices = Object.freeze({ coordinatorId, invitations, management, registry, transport })
  return nodeServices
}
function getNodeManagement() {
  return getNodeServices().management
}
async function startConfiguredNodeListener() {
  const configuration = configuredNodeListener()
  if (!configuration.enabled) return
  const services = getNodeServices()
  nodeListener = await listenForNodeConnections({
    transport: services.transport,
    host: configuration.host,
    port: configuration.port,
    tls: configuration.tls,
  })
  log('execution node listener ready', configuration.publicUrl)
}

// A Codex permission request is a held HTTP response and cannot survive a daemon
// restart. Claude requests use MCP and remain recoverable only if their PID is
// still alive. Prune dead entries so status/pollers never wait on stale prompts.
const prunedPermissions = prunePermissionsOnBoot(state.perms, pidAlive)
const prunedChannelAliases = pruneSessionChannelAliases(state)
if (prunedPermissions || prunedChannelAliases) saveState(state)
if (prunedChannelAliases) log('pruned stale session channel aliases', prunedChannelAliases)

// Safety net: a single Slack API error (e.g. posting to an archived channel from
// a timer) must never crash the long-running daemon.
process.on('unhandledRejection', e => log('unhandledRejection:', e?.data?.error || e?.stack || String(e)))
process.on('uncaughtException', e => log('uncaughtException:', e?.stack || String(e)))

// pid → { res } live SSE connections from channel servers
const streams = new Map()
const piControlWaiters = new Map() // request id → bounded settings/status command resolver
const pendingSpawnChannels = new Map() // tmux → Slack channel that requested a not-yet-registered Pi spawn
const codexSpawnBootstrap = createCodexSpawnBootstrap({
  state,
  startupComplete: session => completedSessionStartTmux.get(session.id) === session.tmux,
})

// sid → texts injected from Slack, awaiting their UserPromptSubmit echo (dedup)
const injectedText = createInjectedTextCache()
function rememberInjected(sid, text) { injectedText.remember(sid, text) }
function forgetInjected(sid, text) { injectedText.forget(sid, text) }
function consumeInjected(sid, prompt) { return injectedText.consume(sid, prompt) }
// ---- Claude Code binary: version, update, model list ------------------------
const restarting = new Set() // session ids intentionally restarting (suppress the "ended" notice)
const updatingSessions = new Set() // sessions whose provider binary/relaunch maintenance is in progress
const drainingSessionInput = new Set() // exact sessions serially flushing input queued across a wake/restart
const sessionInputDrainOwners = new WeakSet() // stable session objects reserve one scheduler across native id replacement
const sessionInputRecoveryAfter = new WeakMap() // stable session objects back off after a failed automatic retry
const sessionReplacementHooks = createSessionReplacementHookTracker()
const sessionInputDrainPrompts = sessionReplacementHooks // stable session object → exact queue remainder temporarily owned by its drain
const sessionInputFenceOwners = new Map() // native id → opaque owner; stale async failures cannot release a newer fence
let sessionInputFenceGeneration = 0

function beginSessionInputFence(sessionId) {
  const owner = Object.freeze({ generation: ++sessionInputFenceGeneration })
  updatingSessions.add(sessionId)
  sessionInputFenceOwners.set(sessionId, owner)
  return owner
}

function ensureSessionInputFence(sessionId) {
  if (updatingSessions.has(sessionId) && sessionInputFenceOwners.has(sessionId)) {
    return sessionInputFenceOwners.get(sessionId)
  }
  return beginSessionInputFence(sessionId)
}
const pendingSessionStartTmux = new Map() // sid → tmux while Slack/startup metadata is still being established
const completedSessionStartTmux = new Map() // sid → tmux only after startup metadata is safe for input
let bulkUpdateRunning = false
function claudeBin() {
  const local = path.join(process.env.HOME, '.local', 'bin', 'claude') // native-install symlink
  return fs.existsSync(local) ? local : 'claude'
}
async function claudeVersion() {
  try { return (await execFile(claudeBin(), ['--version'])).stdout.trim().split(/\s+/)[0] } catch { return '?' }
}
function codexBin() {
  const homebrew = '/opt/homebrew/bin/codex'
  return fs.existsSync(homebrew) ? homebrew : 'codex'
}
async function codexVersion() {
  try {
    const out = (await execFile(codexBin(), ['--version'])).stdout.trim()
    return out.match(/\b\d+\.\d+\.\d+\b/)?.[0] || out || '?'
  } catch { return '?' }
}
function piBin() {
  const homebrew = '/opt/homebrew/bin/pi'
  return fs.existsSync(homebrew) ? homebrew : 'pi'
}
async function piVersion() {
  try { return (await execFile(piBin(), ['--version'])).stdout.trim() || '?' } catch { return '?' }
}
const agentVersion = provider => provider === 'codex' ? codexVersion() : provider === 'pi' ? piVersion() : claudeVersion()
let modelCache = { key: null, list: [] }
async function getModels() {
  const bin = claudeBin()
  const key = executableCacheKey(bin)
  if (modelCache.key === key) return modelCache.list
  const list = await availableModels(bin)
  if (list.length) modelCache = { key, list } // keyed by version path; refreshes after an update
  return list
}
let codexModelCache = { key: null, list: [] }
async function getCodexModels() {
  const bin = codexBin()
  const key = executableCacheKey(bin)
  if (codexModelCache.key === key) return codexModelCache.list
  try {
    const { stdout } = await execFile(bin, ['debug', 'models', '--bundled'], {
      timeout: 15000, maxBuffer: 32 << 20,
    })
    const parsed = JSON.parse(stdout)
    const list = (parsed.models || []).filter(m => m.visibility !== 'hide').map(m => ({
      alias: m.slug, id: m.slug, name: m.display_name || m.slug,
      efforts: (m.supported_reasoning_levels || []).map(e => e.effort),
    }))
    if (list.length) codexModelCache = { key, list }
    return list
  } catch (e) {
    log('codex model catalog unavailable', String(e?.message || e))
    return []
  }
}
const PERM_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i

// ---- session/channel helpers -----------------------------------------------
function sessionByPid(pid) {
  return localSessionByPid(state, pid)
}
function sessionByChannel(ch) {
  return localSessionByChannel(state, ch)
}
const switchingSids = new Set() // suppress lifecycle noise from a leg intentionally being replaced
const internalTurns = new Map() // sid → private handoff/proposal turn resolver
const targetValidationWaiters = new Map() // transition id → private target readiness resolver

function activeTransition(channel) {
  return lineageFor(state, channel)?.transition || null
}

function queueDuringTransition(channel, item) {
  const transition = activeTransition(channel)
  const position = enqueueTransitionItem(transition, item)
  saveStateNow(state)
  return position
}
// ---- collaborators: a per-channel whitelist of Slack users allowed to post ---
const nameCache = new Map()
async function resolveUserName(userId) {
  if (nameCache.has(userId)) return nameCache.get(userId)
  let name = userId
  try {
    const u = (await web.users.info({ user: userId })).user || {}
    name = u.profile?.display_name || u.real_name || u.name || userId
  } catch (e) { log('users.info failed', userId, e?.data?.error || String(e)) }
  nameCache.set(userId, name)
  return name
}
const inviteSlackCollaborator = (channel, userId) => inviteAndResolveCollaborator({
  channel,
  userId,
  invite: (target, user) => web.conversations.invite({ channel: target, users: user }),
  resolveUserName,
})
const collaborators = ch => state.whitelist[ch] || {}
const whitelistedName = (ch, userId) => collaborators(ch)[userId] || null
async function postSlackMessage(channel, payload, { waitForBump = true } = {}) {
  const safe = typeof payload?.text === 'string'
    ? { ...payload, text: redactArtifactGrants(payload.text) }
    : payload
  const result = await enqueue(channel, () => web.chat.postMessage({ channel, ...safe }))
  const reanchor = bumpStatusForChannel(channel, result?.ts)
  if (waitForBump) await reanchor
  else reanchor.catch(error => log('deferred status bump error', String(error?.message || error)))
  return result
}
function post(channel, text) {
  return postSlackMessage(channel, { text, unfurl_links: false })
}
// The owner's copy of an account notice carries the accounts a session channel
// never shows. Only the control channel gets it; without one it is dropped.
async function postOwnerNotice(text) {
  if (!text || !state.control) return
  await post(state.control, text).catch(error => log('owner account notice failed', String(error?.data?.error || error?.message || error)))
}
const MAX_INLINE = 6000 // longer responses upload as a file instead of many messages
async function postMd(channel, md, { waitForBump = true, reanchor = true } = {}) {
  md = redactArtifactGrants(md)
  if (md.length > MAX_INLINE) {
    let activityTs = null
    let posted = false
    try {
      await enqueue(channel, () => web.files.uploadV2({
        channel_id: channel,
        content: md,
        filename: 'response.md',
        title: 'response.md',
        initial_comment: `📄 Long response (${md.length.toLocaleString()} chars) — attached:`,
      }))
      posted = true
    } catch (e) {
      log('file upload failed, falling back to inline', String(e))
      for (const m of mdToMessages(md)) {
        const result = await enqueue(channel, () => web.chat.postMessage({ channel, ...m, unfurl_links: false }))
        activityTs = result?.ts || activityTs
        posted = true
      }
    }
    if (posted && reanchor) {
      const bumped = bumpStatusForChannel(channel, activityTs)
      if (waitForBump) await bumped
      else bumped.catch(error => log('deferred status bump error', String(error?.message || error)))
    }
    return
  }
  let activityTs = null
  for (const m of mdToMessages(md)) {
    const result = await enqueue(channel, () => web.chat.postMessage({ channel, ...m, unfurl_links: false }))
    activityTs = result?.ts || activityTs
  }
  if (activityTs && reanchor) {
    const bumped = bumpStatusForChannel(channel, activityTs)
    if (waitForBump) await bumped
    else bumped.catch(error => log('deferred status bump error', String(error?.message || error)))
  }
}

// Provider prose/finals are critical traffic. A cosmetic timer edit or delete
// may be rate-limited for minutes, but must never hold the provider HTTP hook
// open or prevent the actual response from reaching Slack.
function postProviderOutput(channel, md, { keepStatus = false } = {}) {
  return postMd(channel, md, { waitForBump: false, reanchor: keepStatus })
}

// Every accepted Slack prompt receives a short-lived, one-use upload capability.
// The agent sees how to invoke it, but never gets to choose the destination:
// the daemon binds the opaque grant to this session, channel, provider, sender,
// and workspace. Unused grants expire in memory and are pruned on later use.
function artifactDeliveryContext(session, request) {
  if (!request?.userId || !session?.channel || !session?.cwd) return ''
  try {
    const { token } = artifactGrants.issue({
      sessionId: session.id,
      channelId: session.channel,
      provider: providerOf(session),
      userId: request.userId,
      messageTs: request.messageTs,
      // Stay in an existing Slack thread, but do not force ordinary channel
      // messages into newly-created threads.
      threadTs: request.threadTs,
      workspaceRoot: session.cwd,
    })
    return artifactDeliveryInstruction(token)
  } catch (error) {
    log('artifact grant unavailable', session.id.slice(0, 8), error?.code || String(error))
    return ''
  }
}

function withArtifactDelivery(session, text, request) {
  return text + artifactDeliveryContext(session, request)
}

function beginSlackTeamTurn(session, sender, request) {
  // The owner has spoken, so what another session's message touched is settled.
  if (!sender) clearPeerTurn(session)
  if (!session?.channel || !activeTeamForChannel(state, session.channel)) {
    clearTeamTurn(session)
    return ''
  }
  if (sender) {
    beginCollaboratorTeamTurn(session, request, { sender })
    saveStateNow(state)
    return ''
  }
  beginOwnerTeamTurn(session, request)
  saveStateNow(state)
  return coordinatorPromptContext(state, session.channel)
}

function ownerPromptPrivateContext(session, request) {
  return artifactDeliveryContext(session, request) + beginSlackTeamTurn(session, null, request)
}

const ensureSessionChannel = createSessionChannelGate()

// A named or team-bound automation created its channel before launch; its
// first SessionStart binds exactly that channel and never mints another.
async function bindPreparedAutomationChannel(session, channel) {
  const { branch, worktree } = await gitInfo(session.cwd)
  session.channel = channel
  session.worktree = worktree
  state.channels[channel] = session.id
  saveState(state)
  log('bound prepared automation channel', channel, 'for', session.id.slice(0, 8), 'via terminal', session.tmux)
  const provider = providerOf(session)
  await post(channel, `🟢 *Session started*\n\`${session.cwd}\`\nBranch: \`${branch || '—'}\` · Session \`${session.id.slice(0, 8)}\`` +
    (provider === 'codex' ? ` · Provider: *${providerLabel(provider)}*` : ''))
  return channel
}

async function createSessionChannel(session) {
  // A binding can be lost (state edited out from under the daemon, a botched
  // migration, a manual repair). Before minting a duplicate channel for a
  // terminal that already has one, reclaim it — a terminal maps to one channel.
  const prior = session.tmux && Object.entries(state.channelTmux).find(([, t]) => t === session.tmux)?.[0]
  if (preparedAutomationChannel(state, session, prior)) return bindPreparedAutomationChannel(session, prior)
  if (prior && !sessionByChannel(prior)) {
    try {
      const info = await web.conversations.info({ channel: prior })
      if (!info.channel?.is_archived) {
        session.channel = prior
        state.channels[prior] = session.id
        saveState(state)
        log('reclaimed channel', prior, 'for', session.id.slice(0, 8), 'via terminal', session.tmux)
        await post(prior, '🔄 *Reconnected* — this channel is bound to the session again.')
        return prior
      }
    } catch (e) { log('channel reclaim check failed', e?.data?.error || String(e)) }
  }
  const { repo, branch, worktree } = await gitInfo(session.cwd)
  const name = channelName(repo, branch, worktree)
  let created
  try {
    created = await web.conversations.create({ name, is_private: true })
  } catch (e) {
    if (e?.data?.error === 'name_taken') created = await web.conversations.create({ name: name + '-' + Math.floor(Math.random() * 99), is_private: true })
    else throw e
  }
  const ch = created.channel.id
  session.channel = ch
  session.worktree = worktree
  state.channels[ch] = session.id
  saveState(state)
  try { await web.conversations.invite({ channel: ch, users: USER }) } catch {}
  await updateTopic(session)
  const provider = providerOf(session)
  await post(ch, `🟢 *Session started*\n\`${session.cwd}\`\nBranch: \`${branch || '—'}\` · Session \`${session.id.slice(0, 8)}\`` +
    (provider === 'codex' ? ` · Provider: *${providerLabel(provider)}*` : ''))
  return ch
}
const ensureChannel = session => ensureSessionChannel(session, () => createSessionChannel(session))

// Reactive channel topic: folder · branch · model · effort. The synchronizer
// hydrates Slack's existing value after daemon boot, so an unchanged restart
// does not emit a noisy conversations.setTopic event in every channel.
const lastTopicAt = new Map() // channel → last rebuild time
async function updateTopic(session) {
  if (!session.channel) return
  const meta = sessionMeta.get(session.id) || {}
  const branch = await gitBranch(session.cwd)
  // Fall back to persisted values — the in-memory meta is empty right after a
  // daemon restart, and pushing a degraded topic would wipe model/effort from
  // the channel (and the window title) until the session next reports in.
  const prettify = m => m ? String(m).replace(/^claude-/, '').replace(/-(\d)/g, ' $1').replace(/^\w/, c => c.toUpperCase()) : m
  const model = meta.model || session.model || prettify(readModel(session))
  const effort = meta.effort || session.effort
  const topic = [
    session.cwd,
    branch || 'no-branch',
    session.worktree ? 'wt:' + session.worktree : '',
    model, effort,
  ].filter(Boolean).join(' · ')
  if (session.tmux) tmuxTitle(session.tmux, topic) // window title mirrors the channel topic
  const startedAt = (Date.now() / 1000).toFixed(6)
  try {
    const changed = await syncTopic(session.channel, topic)
    if (changed) await bumpStatus(session, { afterTs: startedAt })
  }
  catch (e) { log('setTopic error', e?.data?.error || String(e)) }
}

// ---- status line (edit in place, re-anchor after newer channel activity) ----
// Slack message timestamps are immutable: an edit cannot move a status below a
// new message or topic notice. Status mutations are serialized per session; a
// bump posts the current text at the bottom, then removes the superseded copy.
const liveStatuses = createStatusMessages(web, {
  log,
  // Slack applies chat.update limits across the workspace. Status pollers run
  // independently for every provider session, so serialize their mutations
  // through one conservative workspace-wide budget. The status module drops
  // superseded edits before this queue, keeping long-running sessions bounded.
  // Keep comfortably below Slack's chat.update tier even when several
  // non-status updates share the workspace budget.
  minIntervalMs: 3000,
  postMessage: (channel, text, options) =>
    enqueue(channel, () => web.chat.postMessage({ channel, text }), options),
})
const setStatus = (session, text) => liveStatuses.set(session, text)
const clearStatus = session => liveStatuses.clear(session)
const bumpStatus = (session, options) => liveStatuses.bump(session, options)
function clearStatusDeferred(session) {
  void clearStatus(session).catch(error => log('deferred status clear error', String(error?.message || error)))
}
async function bumpStatusForChannel(channel, afterTs = null) {
  const session = sessionByChannel(channel)
  return session ? bumpStatus(session, { afterTs }) : false
}

// ---- live status poller -----------------------------------------------------
// While a turn runs, mirror the terminal's spinner line (verb + elapsed + tokens)
// into the edit-in-place status message. Reads rendered pane output, not internals.
const pollers = new Map() // sid → { timer, last }
const claudeFinalDeliveries = new Map() // exact lifecycle → one Stop/poller finalization
const claudeTerminalFailures = new Map() // sid → { key, at }; bounded duplicate suppression
function retireClaudePollerIfCurrent(session, expected) {
  if (!session || !expected || pollers.get(session.id) !== expected) return false
  expected.stopped = true
  clearInterval(expected.timer)
  pollers.delete(session.id)
  return true
}
function rememberClaudeTerminalFailure(sid, failure) {
  claudeTerminalFailures.set(sid, failure)
  const timer = setTimeout(() => {
    const current = claudeTerminalFailures.get(sid)
    if (current?.key === failure.key && current?.at === failure.at) claudeTerminalFailures.delete(sid)
  }, CLAUDE_FAILURE_DEDUPE_MS)
  timer.unref?.()
}
function extractSpinner(pane) {
  const lines = pane.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    // e.g. "✶ Newspapering… (8s · ↓ 487 tokens · thought for 1s)"
    const m = lines[i].match(/([A-Za-z][A-Za-z ]*…\s*\(.*?\))/)
    if (m) return '⚙️ ' + m[1].replace(/\s+/g, ' ').trim()
  }
  return null
}
// ---- interactive question forms → Slack --------------------------------------
// Structured AskUserQuestion hook input is authoritative for visible question
// text, labels, descriptions, and previews. Pane parsing remains a bounded
// fallback for restart recovery and Claude versions without structured input;
// tmux remains the answer transport in both cases.
const qforms = new Map() // sid → { ts, form, options, source, sequence, index, ... }
async function relayQuestionForm(session, form, context = {}) {
  const prev = qforms.get(session.id)
  if (prev && prev.hash === form.hash) return // unchanged screen
  if (form.planPath && prev?.planFor !== form.hash) {
    try {
      const pf = form.planPath.replace(/^~/, process.env.HOME)
      const md = fs.readFileSync(pf, 'utf8')
      await postMd(session.channel, `📋 *Claude's plan* (\`${path.basename(pf)}\`):\n\n${md}`)
    } catch (e) { log('plan relay failed', String(e?.message || e)) }
  }
  const blocks = questionBlocks(session.id, form)
  if (!blocks.length) return
  let ts = prev?.ts
  try {
    if (ts) await web.chat.update({ channel: session.channel, ts, text: '❓ Claude asks a question', blocks })
    else ts = (await postSlackMessage(session.channel, { text: '❓ Claude asks a question', blocks }, { waitForBump: false })).ts
  } catch (e) { log('qform relay error', e?.data?.error || String(e)); return }
  qforms.set(session.id, {
    ts,
    hash: form.hash,
    form,
    options: form.options,
    source: context.source || form.source || 'pane',
    sequence: context.sequence || null,
    index: Number.isInteger(context.index) ? context.index : 0,
    at: Date.now(),
    planFor: form.planPath ? form.hash : prev?.planFor,
  })
  log('qform relayed', session.id.slice(0, 8), JSON.stringify(form.question.slice(0, 60)))
}
async function answerQuestionForm(session, n, label) {
  const q = qforms.get(session.id)
  await execFile('tmux', ['send-keys', '-t', session.tmux, String(n)]) // digit selects + advances
  if (q) {
    if (q.form?.multiSelect) {
      q.at = Date.now()
      log('qform option toggled', session.id.slice(0, 8), n, JSON.stringify(label.slice(0, 50)))
      return
    }
    q.hash = 'answered:' + Date.now() // next screen (if any) updates the same message
    q.answeredAt = Date.now()
    try { await web.chat.update({ channel: session.channel, ts: q.ts, text: `✅ ${label}`, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `❓ → ✅ *${escapeText(label)}*` } }] }) } catch {}
    const next = nextStructuredQuestion(q)
    if (next) {
      await sleep(350)
      await relayQuestionForm(session, next.form, {
        source: 'structured', sequence: q.sequence, index: next.index,
      })
    }
  }
  log('qform answered', session.id.slice(0, 8), n, JSON.stringify(label.slice(0, 50)))
}
async function clearQuestionForm(session) {
  const q = providerOf(session) === 'claude' ? qforms.get(session.id) : null
  if (!q) return
  qforms.delete(session.id)
  try { await web.chat.update({ channel: session.channel, ts: q.ts, text: '✅ Question answered', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: '❓ → ✅ _answered — the turn continues_' } }] }) } catch {}
}

const limitPauseNotices = new Map() // session → when the owner last heard of its pause
function startPoller(session) {
  if (pollers.has(session.id)) return
  const p = {
    timer: null, last: '', stopped: false, sawSpinner: false, idle: 0,
    teamTaskTurn: currentTeamTaskProviderTurn(session),
    teamTaskRevision: 0,
  }
  p.timer = setInterval(async () => {
    if (p.stopped || !session.tmux || !(session.pid && pidAlive(session.pid))) return
    const observation = beginTeamProviderPollerObservation(p)
    const pane = await tmuxCapture(session.tmux)
    const line = extractSpinner(pane)
    if (!teamProviderPollerObservationCurrent(p, observation)) return
    const paneForm = line ? null : questionFormFromPane(pane)
    const openForm = qforms.get(session.id)
    let form = paneForm
    let formContext = {}
    let holdAnsweredForm = false
    if (!line && openForm?.source === 'structured') {
      if (!openForm.answeredAt) {
        if (!paneForm || questionFormMatches(openForm.form, paneForm)) {
          form = openForm.form
          formContext = { source: 'structured', sequence: openForm.sequence, index: openForm.index }
        } else if (Array.isArray(openForm.sequence)) {
          const nextIndex = openForm.sequence.findIndex((candidate, index) =>
            index > openForm.index && questionFormMatches(candidate, paneForm))
          if (nextIndex >= 0) {
            form = openForm.sequence[nextIndex]
            formContext = { source: 'structured', sequence: openForm.sequence, index: nextIndex }
          }
        }
      } else if (Date.now() - openForm.answeredAt < 4000 &&
          (!paneForm || questionFormMatches(openForm.form, paneForm))) {
        // The selected screen can remain painted briefly after tmux receives
        // the digit. Do not replace the semantic form with that stale pane.
        form = null
        holdAnsweredForm = true
      }
    }
    // Login expiry and provider overload can finish before the 3-second poller
    // ever observes a spinner, and Claude emits no Stop for either. Inspect only
    // NEW transcript records so stale errors in terminal scrollback cannot end a
    // later healthy turn.
    const newAssistantText = line ? '' : peekNewAssistantText(session, observation.teamTaskTurn)
    // A usage limit can end the turn before this poller ever saw a spinner, and
    // Claude sends no Stop for it, so the turn would read as running forever.
    // Held work on an account the pool can act on is paused rather than
    // reported, as Codex's is: the handover, or the limit's reset, resumes it.
    // Any other turn is simply over.
    const limit = line || form || holdAnsweredForm ? null : claudeUsageLimitSurface(pane)
    if (limit) {
      // The limit proves the turn ran: once nothing below holds it open, the
      // idle rule finalizes it, even if no spinner was ever seen.
      p.sawSpinner = true
      const heldTask = session.teamActiveTaskId ? state.teamTasks?.[session.teamActiveTaskId] : null
      const settled = !session.teamProviderTurnPending && heldTask?.status !== 'dispatching'
      const exhaustion = settled && holdsUsageLimitWork(session, { automationOwned: ownsAutomationRecord(session) })
        ? accountPools.measuredExhaustion(session) : null
      if (exhaustion) {
        // Held work the pool can move: pause it, as Codex turns are; the
        // handover, or the reset, resumes it. A handover already underway
        // stops this poller itself.
        if (restarting.has(session.id) || !teamProviderPollerObservationCurrent(p, observation)) return
        p.stopped = true
        stopPoller(session)
        recordLimitPause(session, exhaustion.accountId)
        saveStateNow(state)
        await clearStatus(session)
        // An answered form left behind would read as a question awaiting an answer.
        void clearQuestionForm(session).catch(error => log('paused question clear error', String(error?.message || error)))
        log('Claude turn paused at a usage limit', session.id.slice(0, 8))
        if (Date.now() - (limitPauseNotices.get(session.id) || 0) > 30 * 60000) {
          limitPauseNotices.set(session.id, Date.now())
          // The session's own channel hears from the pool's monitor, and only if the pause lasts.
          await postOwnerNotice(usageLimitPauseNotice({ channelId: session.channel, provider: 'claude', email: exhaustion.email }).owner)
        }
        return
      }
      // Claude 2.1.318 schedules its own continuation ("Continuing automatically
      // at …"), so held work it shows that for is not over: report nothing
      // early. Without that promise (an older notice, the chooser, or a
      // continuation the owner cancelled) the turn ends as it always did.
      if (settled && limit === 'ended' && /Continuing automatically\b/i.test(pane) &&
          holdsUsageLimitWork(session, { automationOwned: ownsAutomationRecord(session) })) {
        if (Date.now() - (limitPauseNotices.get(session.id) || 0) > 30 * 60000) {
          limitPauseNotices.set(session.id, Date.now())
          await clearStatus(session)
          await post(session.channel, '⏳ Claude hit its usage limit and continues this turn by itself when the limit resets. SAB reports nothing for it until then.').catch(() => {})
        }
        return
      }
    }
    const decision = claudePollerDecision({
      spinner: Boolean(line), newAssistantText, hasForm: Boolean(form) || holdAnsweredForm,
      sawSpinner: p.sawSpinner, idleTicks: p.idle,
      pendingPermission: hasPendingPerm(session),
    })
    if (!teamProviderPollerObservationCurrent(p, observation)) return
    p.idle = decision.idleTicks
    if (decision.action === 'working') {
      p.sawSpinner = true
      if (qforms.has(session.id)) await clearQuestionForm(session) // answered (Slack or terminal) — turn resumed
      if (!teamProviderPollerObservationCurrent(p, observation)) return
      if (line !== p.last) { p.last = line; await setStatus(session, line) }
      return
    }
    if (decision.action === 'form') {
      if (form) await relayQuestionForm(session, form, formContext)
      return // waiting on the user, not finished
    }
    if (decision.action === 'failure') {
      if (!teamProviderPollerObservationCurrent(p, observation)) return
      p.stopped = true
      log('poller failure finalize (Stop hook missing)', session.id.slice(0, 8), decision.failure.key)
      const finalized = await finalizeTurn(session, {
        terminalFailure: decision.failure, teamTaskTurn: observation.teamTaskTurn,
      })
      if (!finalized) retireClaudePollerIfCurrent(session, p)
      return
    }
    if (decision.action === 'finalize') {
      // The spinner vanished for ~12s after a turn was running: the turn ended.
      // Normally the Stop hook finalizes; if it never arrives (a missed hook, or a
      // long/compacted turn), do it here so the response is never silently lost.
      if (!teamProviderPollerObservationCurrent(p, observation)) return
      p.stopped = true
      log('poller finalize (Stop hook missing)', session.id.slice(0, 8))
      const finalized = await finalizeTurn(session, { teamTaskTurn: observation.teamTaskTurn })
      if (!finalized) retireClaudePollerIfCurrent(session, p)
    }
  }, 3000)
  pollers.set(session.id, p)
}

// Codex does not expose Claude's whimsical spinner metadata through hooks.
// Build a stable equivalent from hook timing plus ccusage's maintained Codex
// adapter. The expensive transcript scan is bounded to once every 12 seconds;
// the Slack timer continues to update every 3 seconds in the same message.
const codexPollers = new Map() // sid → { timer, baseline, current, ... }
const codexFinalDeliveries = new Map() // sid + turn → one shared Stop/App Server delivery
const CODEX_USAGE_REFRESH_MS = 12000

function refreshTeamTaskPoller(session, teamTaskTurn) {
  if (!teamTaskTurn) return
  const snapshot = Object.freeze({
    taskId: teamTaskTurn.taskId,
    providerWorkGeneration: teamTaskTurn.providerWorkGeneration,
  })
  const claude = pollers.get(session.id)
  if (claude) {
    refreshTeamProviderPollerTurn(claude, snapshot)
    resetClaudePollerEvidence(claude)
  }
  const codex = codexPollers.get(session.id)
  if (codex) {
    refreshTeamProviderPollerTurn(codex, snapshot)
    resetCodexPollerEvidence(codex)
  }
}

async function reconcileCodexFooter(session, pane = null) {
  if (!session?.channel || providerOf(session) !== 'codex' ||
      state.channels[session.channel] !== session.id || !(session.pid && pidAlive(session.pid)) || !session.tmux) return false
  const footer = codexFooterSettings(pane ?? await tmuxCapture(session.tmux))
  if (!footer) return false
  const operatorChangedWhileIdle = shouldPromoteCodexFooter({
    turnStartedAt: session.codexTurnStartedAt,
    pollerActive: codexPollers.has(session.id),
    restarting: restarting.has(session.id),
    updating: updatingSessions.has(session.id),
    explicitChange: footer.explicitChange,
  })
  const actualUnchanged = session.model === footer.model && session.effort === footer.effort
  const intentUnchanged = session.requestedModel === footer.model && session.requestedEffort === footer.effort
  if (actualUnchanged && (!operatorChangedWhileIdle || intentUnchanged)) return false
  session.model = footer.model
  session.effort = footer.effort
  if (operatorChangedWhileIdle) {
    // Promote only Codex's explicit native-picker confirmation to durable
    // resume intent. A plain footer mismatch can be a capacity fallback and
    // must never overwrite the requested settings (or become permanent on
    // the next /sab-update).
    session.requestedModel = footer.model
    session.requestedEffort = footer.effort
  }
  sessionMeta.set(session.id, { ...(sessionMeta.get(session.id) || {}), model: footer.model, effort: footer.effort })
  await updateTopic(session)
  await reportCodexModelMismatch(session)
  saveState(state)
  return true
}

async function codexUsageForSession(session) {
  const report = await ccusageJson('codex', 'session', ['--offline', '--no-cost'])
  return codexTokenSnapshot(codexSessionUsage(report, session.id))
}

function startCodexPoller(session) {
  if (codexPollers.has(session.id)) return
  const p = {
    timer: null,
    stopped: false,
    running: false,
    last: '',
    nextUsageAt: 0,
    baseline: codexTokenSnapshot(session.codexUsageBaseline),
    current: null,
    failureKey: null,
    failureConfirmations: 0,
    idleObservation: null,
    turnStartedAt: session.codexTurnStartedAt,
    teamTaskTurn: currentTeamTaskProviderTurn(session),
    teamTaskRevision: 0,
  }
  const tick = async () => {
    if (p.stopped || p.running || !(session.pid && pidAlive(session.pid))) return
    p.running = true
    try {
      const observation = beginTeamProviderPollerObservation(p)
      const now = Date.now()
      const pane = session.tmux ? await tmuxCapture(session.tmux) : ''
      if (!teamProviderPollerObservationCurrent(p, observation)) return
      await reconcileCodexFooter(session, pane)
      if (!teamProviderPollerObservationCurrent(p, observation)) return
      const failureDecision = codexTerminalFailureDecision({
        pane,
        ready: targetStartupState('codex', pane) === 'ready',
        previousKey: p.failureKey,
        confirmations: p.failureConfirmations,
      })
      p.failureKey = failureDecision.key
      p.failureConfirmations = failureDecision.confirmations
      if (failureDecision.action === 'failure') {
        if (!teamProviderPollerObservationCurrent(p, observation)) return
        p.stopped = true
        log('Codex terminal failure finalize (Stop hook missing)', session.id.slice(0, 8), failureDecision.failure.key)
        await finalizeCodexTerminalFailure(session, failureDecision.failure, p.turnStartedAt, observation.teamTaskTurn)
        return
      }
      const idleDecision = observeIdleCodexTurn(session, {
        // A pending approval is an active provider turn even if the TUI has
        // already painted its input footer. Leave the permission relay in
        // control until Codex emits its lifecycle completion.
        ready: targetStartupState('codex', pane) === 'ready' && !hasPendingPerm(session),
        pane,
        previous: p.idleObservation,
        allowProviderTurn: true,
        allowDelegatedTask: true,
      })
      if (!teamProviderPollerObservationCurrent(p, observation)) return
      p.idleObservation = idleDecision.observation
      const exhaustion = idleDecision.action === 'release' && codexUsageLimitSurface(pane)
        ? accountPools.measuredExhaustion(session) : null
      const heldTask = session.teamActiveTaskId ? state.teamTasks?.[session.teamActiveTaskId] : null
      if (exhaustion && (session.teamActiveTaskId || session.teamStandingTaskId || session.teamTurn) &&
          !session.teamProviderTurnPending && heldTask?.status !== 'dispatching') {
        // A usage limit ended this turn unfinished, on an account the pool can
        // act on. Pause it rather than report it: the automatic handover, or
        // the limit's reset, resumes it. Only the native turn ends here; the
        // task, turn authority and reservation stay.
        p.stopped = true
        stopPoller(session)
        recordLimitPause(session, exhaustion.accountId)
        saveStateNow(state)
        await clearStatus(session)
        log('Codex turn paused at a usage limit', session.id.slice(0, 8))
        await postOwnerNotice(usageLimitPauseNotice({ channelId: session.channel, provider: 'codex', email: exhaustion.email }).owner)
        return
      }
      if (idleDecision.action === 'release' && session.teamActiveTaskId) {
        // A worker can return to the Codex input surface without Stop. Keep the
        // task journal authoritative: stable idle proves only that the injected
        // provider turn ended, so report it with a warning and retain the task
        // reservation. Never replay it or imply task release.
        const task = state.teamTasks?.[session.teamActiveTaskId]
        const expected = {
          sid: session.id,
          pid: session.pid,
          tmux: session.tmux,
          turn: p.turnStartedAt,
          taskId: session.teamActiveTaskId,
        }
        if (!task || !isWorkerBoundTeamTask(task) || task.targetSessionId !== expected.sid ||
            task.targetChannel !== session.channel || state.channels?.[session.channel] !== expected.sid ||
            !Number.isFinite(expected.turn) || expected.turn <= 0 || session.codexTurnStartedAt !== expected.turn ||
            !(expected.pid > 1) || !expected.tmux || state.sessions?.[expected.sid] !== session ||
            !(await validProviderRootClaim(expected.pid, expected.tmux, 'codex'))) {
          p.idleObservation = null
          return
        }
        if (!teamProviderPollerObservationCurrent(p, observation)) return
        p.stopped = true
        stopPoller(session)
        await finishTeamTaskWithWarningForSession(session, task.status === 'running'
          ? 'Codex returned to idle without its lifecycle completion hook. The accepted worker turn completed, but SAB could not authenticate a stable final response.'
          : 'Codex returned to idle after the injected worker turn, but omitted its acknowledgement and completion hooks. SAB recorded a warning-bearing turn report and did not replay the work; the task remains reserved until explicit release.',
        observation.teamTaskTurn, `codex-idle:${p.turnStartedAt}`, Date.now())
        clearTeamInputReservation(session)
        saveStateNow(state)
        await clearStatus(session)
        log('Codex delegated task fallback completed with warning (Stop hook missing)',
          expected.sid.slice(0, 8), expected.taskId)
        return
      }
      if (idleDecision.action === 'release' && !session.teamActiveTaskId &&
          !session.teamInputReservation && session.codexTurnStartedAt) {
        // A restart can lose the Slack/team fence while the exact Codex turn
        // timestamp survives through re-adoption. Clear that provider-only
        // turn after two identical ready observations so its status cannot
        // remain stuck forever. A late Stop hook may still deliver its stable
        // final text; this fallback never fabricates one from terminal output.
        const expected = { sid: session.id, pid: session.pid, tmux: session.tmux, turn: p.turnStartedAt }
        if (!Number.isFinite(expected.turn) || expected.turn <= 0 || !(expected.pid > 1) || !expected.tmux ||
            session.codexTurnStartedAt !== expected.turn || state.sessions?.[expected.sid] !== session ||
            !session.channel || state.channels?.[session.channel] !== expected.sid ||
            !(await validProviderRootClaim(expected.pid, expected.tmux, 'codex'))) {
          p.idleObservation = null
          return
        }
        if (!teamProviderPollerObservationCurrent(p, observation)) return
        p.stopped = true
        stopPoller(session)
        saveStateNow(state)
        await clearStatus(session)
        await post(session.channel,
          '⚠️ Codex returned to idle without its lifecycle completion hook. SAB cleared the stale working status; the final response was not available from the stable hook.').catch(() => {})
        return
      }
      if (idleDecision.action === 'release' && !session.teamActiveTaskId && session.teamInputReservation) {
        // A resumed ordinary owner turn can omit Codex's Stop hook. Never let
        // that stale poller fence a worker forever: require the exact current
        // turn, channel mapping, and provider root before releasing it, then
        // wake the reconciler so queued work can claim the worker once.
        const expected = {
          sid: session.id,
          pid: session.pid,
          tmux: session.tmux,
          teamTurn: session.teamTurn?.startedAt || null,
          input: session.teamInputReservation?.acceptedAt || null,
          turn: p.turnStartedAt,
        }
        if (!Number.isFinite(expected.turn) || expected.turn <= 0 || !(expected.pid > 1) || !expected.tmux ||
            session.codexTurnStartedAt !== expected.turn ||
            (session.teamTurn?.startedAt || null) !== expected.teamTurn ||
            (session.teamInputReservation?.acceptedAt || null) !== expected.input ||
            state.sessions?.[expected.sid] !== session ||
            !session.channel || state.channels?.[session.channel] !== expected.sid ||
            !(await validProviderRootClaim(expected.pid, expected.tmux, 'codex'))) {
          p.idleObservation = null
          return
        }
        if (session.codexTurnStartedAt !== expected.turn || session.pid !== expected.pid || session.tmux !== expected.tmux ||
            (session.teamTurn?.startedAt || null) !== expected.teamTurn ||
            (session.teamInputReservation?.acceptedAt || null) !== expected.input ||
            session.teamActiveTaskId || !session.teamInputReservation) {
          p.idleObservation = null
          return
        }
        if (!teamProviderPollerObservationCurrent(p, observation)) return
        p.stopped = true
        stopPoller(session)
        clearTeamTurn(session)
        clearTeamInputReservation(session)
        saveStateNow(state)
        log('Codex idle fallback released owner turn (Stop hook missing)', session.id.slice(0, 8))
        setImmediate(() => reconcileTeamTasks().catch(error => log('team follow-up dispatch failed', String(error))))
        await clearStatus(session)
        return
      }
      if (now >= p.nextUsageAt) {
        p.nextUsageAt = now + CODEX_USAGE_REFRESH_MS
        try {
          p.current = await codexUsageForSession(session)
          if (!teamProviderPollerObservationCurrent(p, observation)) return
          if (!p.baseline) {
            // A brand-new session has no ccusage row yet. Zero is the correct
            // baseline there, so its first completed model call still appears
            // as first-turn usage instead of being swallowed as initialization.
            p.baseline = p.current || codexTokenSnapshot({})
            session.codexUsageBaseline = p.baseline
            saveState(state)
          }
        } catch (e) { log('Codex live usage unavailable', String(e?.message || e)) }
      }
      if (!teamProviderPollerObservationCurrent(p, observation)) return
      const text = formatCodexWorkingStatus({
        startedAt: session.codexTurnStartedAt,
        baseline: p.baseline,
        current: p.current,
        now,
      })
      if (text !== p.last) { p.last = text; await setStatus(session, text) }
    } finally { p.running = false }
  }
  p.timer = setInterval(() => tick().catch(e => log('Codex status poller error', String(e))), 3000)
  codexPollers.set(session.id, p)
  tick().catch(e => log('Codex status poller error', String(e)))
}

function beginCodexTurn(session, startedAt = Date.now(), turnId = null) {
  if (!recordCodexPromptTurnStart(session, { startedAt, turnId })) return false
  stopPoller(session, { preserveCodexTurn: true })
  delete session.codexUsageBaseline
  saveState(state)
  startCodexPoller(session)
  return true
}

// Codex occasionally accepts tmux input without emitting UserPromptSubmit.
// Mark bridge-injected input at the transport boundary so the status poller
// cannot depend on a provider hook that may never arrive. A later hook remains
// authoritative and may refresh the timestamp in the normal path.
function ensureCodexTurnStarted(session, startedAt = Date.now()) {
  if (providerOf(session) !== 'codex' || !recordCodexTransportTurnStart(session, startedAt)) return false
  stopPoller(session, { preserveCodexTurn: true })
  delete session.codexUsageBaseline
  saveState(state)
  startCodexPoller(session)
  return true
}

function codexFinalAlreadyClaimed(session, turnId) {
  const nativeId = String(turnId || '')
  if (!nativeId) return false
  return session?.lastMirroredTurn === nativeId ||
    session?.codexFinalTurns?.includes(nativeId) ||
    codexFinalDeliveries.has(`${session.id}\u0000${nativeId}`)
}

const piPollers = new Map()
function startPiPoller(session) {
  if (piPollers.has(session.id)) return
  const p = { timer: null, stopped: false, last: '' }
  const tick = async () => {
    if (p.stopped || !(session.pid && pidAlive(session.pid))) return
    const text = formatPiWorkingStatus({
      startedAt: session.managed?.status === 'active' ? session.managed.startedAt
        : session.piRouting?.status === 'routing' ? session.piRouting.startedAt
          : session.piTurnStartedAt,
      usage: normalizePiUsage(session.piTurnUsage, session.piContextUsage),
      managed: session.managed?.status === 'active' ? session.managed : null,
      routing: session.piRouting?.status === 'routing' ? session.piRouting : null,
    })
    if (text !== p.last) { p.last = text; await setStatus(session, text) }
  }
  p.timer = setInterval(() => tick().catch(error => log('Pi status poller error', String(error))), 3000)
  piPollers.set(session.id, p)
  tick().catch(error => log('Pi status poller error', String(error)))
}

function beginPiTurn(session) {
  stopPoller(session)
  session.piTurnStartedAt = Date.now()
  session.piTurnUsage = null
  saveState(state)
  startPiPoller(session)
}

function stopPoller(session, { preserveCodexTurn = false } = {}) {
  const p = pollers.get(session.id)
  if (p) { p.stopped = true; clearInterval(p.timer); pollers.delete(session.id) }
  const codex = codexPollers.get(session.id)
  if (codex) { codex.stopped = true; clearInterval(codex.timer); codexPollers.delete(session.id) }
  const pi = piPollers.get(session.id)
  if (pi) { pi.stopped = true; clearInterval(pi.timer); piPollers.delete(session.id) }
  if (!preserveCodexTurn && (session.codexTurnStartedAt || session.codexUsageBaseline ||
      session.codexTurnId || session.codexTurnAwaitingPromptHook)) {
    delete session.codexTurnStartedAt
    delete session.codexUsageBaseline
    delete session.codexTurnId
    delete session.codexTurnAwaitingPromptHook
    saveState(state)
  }
  if (session.piTurnStartedAt) {
    delete session.piTurnStartedAt
    saveState(state)
  }
}
const hasPendingPerm = session => Object.values(state.perms).some(p => p.channel === session.channel)

function currentTeamTaskProviderTurn(session, body = null) {
  return boundTeamTaskProviderTurn(state, session, body)
}

function claudePendingTeamTurnEvidence(session, expected, observedAt) {
  if (!expected) return false
  const offsetTurn = session.claudeTranscriptOffsetTurn
  if (offsetTurn?.taskId === expected.taskId &&
      Number(offsetTurn.providerWorkGeneration) === expected.providerWorkGeneration) {
    const boundaryObservedAt = Number(offsetTurn.observedAt)
    const finalObservedAt = Number(observedAt)
    return !Number.isSafeInteger(boundaryObservedAt) || boundaryObservedAt <= 0 ||
      (Number.isSafeInteger(finalObservedAt) && finalObservedAt >= boundaryObservedAt)
  }
  const transcript = session.transcript
  if (!transcript || !fs.existsSync(transcript)) return false
  const from = Number(session.offset) || 0
  let buffer
  try {
    const size = fs.statSync(transcript).size
    if (size <= from) return false
    const fd = fs.openSync(transcript, 'r')
    buffer = Buffer.alloc(size - from)
    try { fs.readSync(fd, buffer, 0, buffer.length, from) }
    finally { fs.closeSync(fd) }
  } catch { return false }
  const text = buffer.toString('utf8')
  const lastNewline = text.lastIndexOf('\n')
  if (lastNewline < 0) return false
  const selected = teamTurnAssistantTranscript(
    text.slice(0, lastNewline + 1), expected, offsetTurn,
  )
  // A Stop for this pending turn must have produced stable assistant output.
  // Seeing only the staged prompt is insufficient: the preceding turn could
  // have ended during tmuxPaste's journaled pre-submit window.
  const promptObservedAt = Number(selected?.promptObservedAt)
  const finalObservedAt = Number(observedAt)
  if (Number.isSafeInteger(promptObservedAt) && promptObservedAt > 0 &&
      (!Number.isSafeInteger(finalObservedAt) || finalObservedAt < promptObservedAt)) return false
  return Boolean(selected?.text)
}

function deferFinalAcrossPendingTeamSubmission(session, provider, body) {
  const pending = pendingTeamProviderTurn(session)
  const turn = deferPendingTeamProviderFinal(session, {
    provider,
    providerTurnId: body?.turn_id || null,
    observedAt: body?.observed_at || null,
    lastAssistantMessage: body?.last_assistant_message || '',
    usage: body?.usage || null,
    contextUsage: body?.context_usage || null,
    pendingPromptObserved: provider === 'claude' && pending
      ? claudePendingTeamTurnEvidence(session, pending, body?.observed_at)
      : false,
  })
  if (!turn) return null
  saveStateNow(state)
  log('deferred provider final across unresolved team input',
    session.id.slice(0, 8), turn.taskId, turn.providerWorkGeneration)
  return turn
}

function matchingDeferredTeamProviderFinal(session, provider, teamTaskTurn, body = null) {
  if (!teamTaskTurn) return null
  const deferred = deferredTeamProviderFinal(session, teamTaskTurn)
  if (!deferred || deferred.provider !== provider) return null
  const incomingTurnId = body?.turn_id ? String(body.turn_id) : null
  if (incomingTurnId && deferred.providerTurnId && incomingTurnId !== deferred.providerTurnId) return null
  return deferred
}

function clearSettledDeferredTeamProviderFinal(session, deferred) {
  if (!deferred || !clearDeferredTeamProviderFinal(session, deferred)) return false
  saveStateNow(state)
  return true
}

async function flushDeferredTeamProviderFinal(session, expected = null) {
  const deferred = deferredTeamProviderFinal(session, expected)
  if (!deferred || pendingTeamProviderTurn(session, deferred)) return false
  const key = `${session.id}\u0000${deferred.taskId}\u0000${deferred.providerWorkGeneration}`
  if (teamDeferredFinalFlushes.has(key)) return false
  teamDeferredFinalFlushes.add(key)
  try {
    const taskTurn = currentTeamTaskProviderTurn(session, {
      turn_id: deferred.providerTurnId,
      observed_at: deferred.observedAt,
    })
    if (!taskTurn || taskTurn.taskId !== deferred.taskId ||
        taskTurn.providerWorkGeneration !== deferred.providerWorkGeneration) {
      // A newer exact generation has superseded this retained final. It must not
      // mutate that lifecycle, and keeping it would fence reconciliation forever.
      const activeTask = session.teamActiveTaskId ? state.teamTasks?.[session.teamActiveTaskId] : null
      if (!activeTask || activeTask.id !== deferred.taskId ||
          teamTaskProviderWorkGeneration(activeTask) > deferred.providerWorkGeneration) {
        clearDeferredTeamProviderFinal(session, deferred)
        saveStateNow(state)
      }
      return false
    }
    const body = {
      turn_id: deferred.providerTurnId,
      observed_at: deferred.observedAt,
      last_assistant_message: deferred.lastAssistantMessage,
      usage: deferred.usage,
      context_usage: deferred.contextUsage,
    }
    let finalized = false
    if (deferred.provider === 'codex') {
      finalized = await finalizeCodexTurn(session, body, taskTurn, { deferredFinal: deferred })
    } else if (deferred.provider === 'pi') {
      finalized = await finalizePiTurn(session, body, taskTurn, { deferredFinal: deferred })
    } else {
      finalized = await finalizeTurn(session, {
        teamTaskTurn: taskTurn, deferredFinal: deferred, observedAt: deferred.observedAt,
      })
    }
    if (finalized && !deferredTeamProviderFinal(session, deferred)) {
      log('flushed deferred provider final', session.id.slice(0, 8), deferred.taskId,
        deferred.providerWorkGeneration)
    }
    return Boolean(finalized)
  } finally {
    teamDeferredFinalFlushes.delete(key)
  }
}

async function flushSettledDeferredTeamProviderFinals() {
  const retained = new Set()
  for (const session of Object.values(state.sessions || {})) {
    const deferred = deferredTeamProviderFinal(session)
    if (!deferred || pendingTeamProviderTurn(session, deferred)) continue
    try {
      await flushDeferredTeamProviderFinal(session, deferred)
    } catch (error) {
      // Keep the durable final intact and let reconciliation retry it. Most
      // importantly, readoptStatus() also sees this record and will not fail or
      // re-anchor the task while its exact native final remains recoverable.
      log('settled deferred team final flush failed', session.id.slice(0, 8),
        deferred.taskId, String(error?.message || error))
    }
    const remaining = deferredTeamProviderFinal(session, deferred)
    if (remaining && !pendingTeamProviderTurn(session, remaining)) retained.add(remaining.taskId)
  }
  return retained
}

function scheduleDeferredTeamProviderFinal(session, expected = null) {
  if (!deferredTeamProviderFinal(session, expected)) return
  setImmediate(() => flushDeferredTeamProviderFinal(session, expected).catch(error =>
    log('deferred team provider final flush failed', session.id.slice(0, 8), String(error?.message || error))))
}

function teamTaskTurnOwnsCurrentLifecycle(session, expected) {
  return teamTaskTurnOwnsLifecycle(state, session, expected)
}

// Mirror a turn's final assistant text and clear its live status. Called by the
// Stop hook and, as a fallback, by the poller when a turn ends without a Stop.
// Idempotent: readNewAssistantText advances the read offset, so a second caller
// (whichever of Stop / poller runs later) reads nothing and posts nothing.
async function finalizeTurn(session, { terminalFailure = null, teamTaskTurn = currentTeamTaskProviderTurn(session), deferredFinal = null, observedAt = null } = {}) {
  // Capture provider-event order before transcript settling or Slack delivery
  // can delay journal insertion beyond a later completion declaration.
  const reportObservedAt = Number(observedAt || deferredFinal?.observedAt) || Date.now()
  const deliveryKey = teamTaskTurn
    ? `${session.id}\u0000${teamTaskTurn.taskId}\u0000${teamTaskTurn.providerWorkGeneration}`
    : `${session.id}\u0000${session.transcript || ''}\u0000${Number(session.offset) || 0}`
  if (claudeFinalDeliveries.has(deliveryKey)) return claudeFinalDeliveries.get(deliveryKey)
  const finalization = (async () => {
    if (!teamTaskTurnOwnsCurrentLifecycle(session, teamTaskTurn)) {
      log('ignored stale Claude final before lifecycle mutation', session.id.slice(0, 8), teamTaskTurn?.providerWorkGeneration)
      // Claude may emit Stop before its final transcript line is complete. If
      // the lifecycle already advanced, settle that old line before moving the
      // offset to the next generation marker; otherwise the newer finalizer can
      // consume and report both generations together.
      if (session.transcript) await waitTranscriptSettle(session.transcript)
      if (teamTaskTurn && discardStaleClaudeTeamTurnTranscript(session, teamTaskTurn)) saveStateNow(state)
      clearSettledDeferredTeamProviderFinal(session, deferredFinal)
      return false
    }
    const deferredSettlement = deferredFinal
      ? claimDeferredTeamProviderFinal(session, deferredFinal)
      : null
    if (deferredSettlement && !deferredSettlement.recovered) saveStateNow(state)
    const recoveringDeferredOutput = Boolean(deferredSettlement?.recovered)
    // Claim this exact lifecycle before transcript settling. Otherwise the Stop
    // hook and missing-Stop poller can both consume/report one native final.
    stopPoller(session)
    if (session.transcript) await waitTranscriptSettle(session.transcript)
    // Transcript settling yields. A coordinator follow-up may have advanced the
    // task generation meanwhile; reject that older final before consuming any
    // of the newer turn's transcript bytes or clearing its status.
    if (!teamTaskTurnOwnsCurrentLifecycle(session, teamTaskTurn)) {
      log('ignored stale Claude final after transcript settle', session.id.slice(0, 8), teamTaskTurn?.providerWorkGeneration)
      if (teamTaskTurn && discardStaleClaudeTeamTurnTranscript(session, teamTaskTurn)) saveStateNow(state)
      clearSettledDeferredTeamProviderFinal(session, deferredFinal)
      return false
    }
    clearStatusDeferred(session)
    void clearQuestionForm(session).catch(error => log('deferred question clear error', String(error?.message || error)))
    delete session.usageLimitPause // a turn that completed is past any pause before it
    const older = []
    const rawText = readNewAssistantText(session, teamTaskTurn, {
      onSkipped: skipped => older.push(skipped), stopObservedAt: reportObservedAt,
    })
    // Take this before anything below yields, because the next turn's reads can move the mark on.
    const peerTurn = takePeerTurn(session)
    const delivery = prepareClaudeTerminalDelivery(
      rawText || terminalFailure?.text || '',
      claudeTerminalFailures.get(session.id),
    )
    const finalText = delivery.text || String(deferredSettlement?.lastAssistantMessage || '').trim()
    if (delivery.failure) rememberClaudeTerminalFailure(session.id, delivery.failure)
    else if (finalText) claudeTerminalFailures.delete(session.id) // a successful answer resets suppression
    try {
      // Text from before this generation's marker reaches the channel, not its report.
      if (older.length && !recoveringDeferredOutput) {
        await postProviderOutput(session.channel, older.join('\n\n'))
      }
      if (finalText && !delivery.suppress && !recoveringDeferredOutput) {
        await postProviderOutput(session.channel, finalText)
      }
    } catch (error) {
      if (deferredSettlement && !deferredSettlement.recovered) {
        releaseDeferredTeamProviderFinalClaim(session, deferredFinal)
        saveStateNow(state)
      }
      throw error
    }
    if (delivery.suppress) log('suppressed duplicate Claude terminal failure', session.id.slice(0, 8), delivery.failure?.key)
    const taskFailure = terminalFailure
      ? String(terminalFailure.text || 'The worker turn failed in the terminal.').slice(0, 2000)
      : delivery.failure?.text || null
    const reportKey = teamTaskTurn
      ? `claude:${crypto.createHash('sha256').update(JSON.stringify([
          session.transcript || '', Number(session.offset) || 0,
        ])).digest('base64url')}`
      : null
    const finalizedTask = await finishTeamTaskForSession(session, finalText, taskFailure, {
      expectedTeamTaskTurn: teamTaskTurn, reportKey, observedAt: reportObservedAt, peerTurn,
    })
    // Slack delivery above can yield while a coordinator follow-up enters the
    // same Claude process. Never clear that newer input reservation.
    if (!teamTaskTurn || (finalizedTask && (!session.teamActiveTaskId ||
        teamTaskTurnOwnsCurrentLifecycle(session, teamTaskTurn)))) {
      clearTeamInputReservation(session)
    }
    if (deferredFinal && teamTaskTurn && !finalizedTask &&
        teamTaskTurnOwnsCurrentLifecycle(session, teamTaskTurn)) {
      // The final bytes and their uncertain-output claim remain the recovery
      // source until the exact task report is durably accepted.
      saveStateNow(state)
      return false
    }
    if (deferredFinal) clearDeferredTeamProviderFinal(session, deferredFinal)
    saveStateNow(state)
    // Plan-approval (and similar) dialogs render AFTER the Stop hook, when no
    // poller is watching — check once, shortly after, and hand off to a poller.
    setTimeout(async () => {
      try {
        if (!(session.pid && pidAlive(session.pid) && session.tmux && (await tmuxAlive(session.tmux)))) return
        const form = questionFormFromPane(await tmuxCapture(session.tmux))
        if (form) { await relayQuestionForm(session, form); startPoller(session) }
      } catch (e) { log('post-stop form check failed', String(e?.message || e)) }
    }, 5000)
    return true
  })()
  claudeFinalDeliveries.set(deliveryKey, finalization)
  try {
    return await finalization
  } finally {
    if (claudeFinalDeliveries.get(deliveryKey) === finalization) claudeFinalDeliveries.delete(deliveryKey)
  }
}

// Codex exposes stable final text on Stop and on the supported App Server's
// successful turn completion. Both enter here; JSONL and terminal output never do.
async function finalizeCodexTurn(session, body, teamTaskTurn = null, { deferredFinal = null } = {}) {
  // The App Server fallback enters here directly rather than through the Stop
  // hook. A final can therefore overtake the async transport that is promoting
  // a staged team generation. Retain it behind that exact durable intent and
  // let the normal post-promotion flush own finalization.
  if (!teamTaskTurn && deferFinalAcrossPendingTeamSubmission(session, 'codex', body)) return true
  teamTaskTurn ||= currentTeamTaskProviderTurn(session, body)
  deferredFinal ||= matchingDeferredTeamProviderFinal(session, 'codex', teamTaskTurn, body)
  const reportObservedAt = Number(body.observed_at || deferredFinal?.observedAt) || Date.now()
  const turnId = body.turn_id || null
  const deliveryKey = turnId ? `${session.id}\u0000${turnId}` : null
  if (deliveryKey && codexFinalDeliveries.has(deliveryKey)) return codexFinalDeliveries.get(deliveryKey)
  const delivery = (async () => {
    const finalAlreadyClaimed = Boolean(turnId && codexFinalAlreadyClaimed(session, turnId))
    let claimedFinalNow = false
    if (turnId && !finalAlreadyClaimed) {
      if (!claimCodexFinal(session, turnId)) return false
      claimedFinalNow = true
    } else if (turnId && !deferredFinal) {
      return false
    }
    const deferredSettlement = deferredFinal
      ? claimDeferredTeamProviderFinal(session, deferredFinal)
      : null
    const recoveringDeferredOutput = Boolean(deferredSettlement?.recovered || finalAlreadyClaimed)
    // Claim before Slack or team side effects. App Server completion and a late
    // Stop hook can race; only one may own this exact native turn.
    if (turnId || (deferredSettlement && !deferredSettlement.recovered)) {
      try { saveStateNow(state) }
      catch (error) {
        if (claimedFinalNow) releaseCodexFinal(session, turnId)
        if (deferredSettlement && !deferredSettlement.recovered) {
          releaseDeferredTeamProviderFinalClaim(session, deferredFinal)
        }
        throw error
      }
    }
    const expected = codexFinalLifecycleFingerprint(session, { observedAt: body.observed_at })
    // App Server delivery can sit behind Slack backoff while the user starts a
    // newer turn. Its proxy observation timestamp proves whether this final
    // completed before the currently tracked turn began. Never let an older
    // final stop the newer poller or clear its lifecycle authority.
    const ownsLifecycle = teamTaskTurnOwnsCurrentLifecycle(session, teamTaskTurn) &&
      codexFinalLifecycleStillCurrent(session, expected, { beforeStop: true })
    if (ownsLifecycle) {
      stopPoller(session)
      clearStatusDeferred(session)
    }
    const text = String(body.last_assistant_message || '').trim()
    try {
      if (text && session.channel && !recoveringDeferredOutput) {
        await postProviderOutput(session.channel, text, { keepStatus: !ownsLifecycle })
      }
    } catch (error) {
      // A known Slack failure remains retryable by the App Server proxy.
      if (claimedFinalNow) releaseCodexFinal(session, turnId)
      if (deferredSettlement && !deferredSettlement.recovered) {
        releaseDeferredTeamProviderFinalClaim(session, deferredFinal)
      }
      saveStateNow(state)
      throw error
    }
    let finalizedTask = true
    if (ownsLifecycle && teamTaskTurnOwnsCurrentLifecycle(session, teamTaskTurn) &&
        codexFinalLifecycleStillCurrent(session, expected)) {
      finalizedTask = await finishTeamTaskForSession(session, text, null, {
        expectedTeamTaskTurn: teamTaskTurn,
        observedAt: reportObservedAt,
        reportKey: turnId
          ? `codex:${turnId}`
          : `codex-start:${expected.turnStartedAt || expected.observedAt}`,
      })
      clearTeamInputReservation(session)
    } else {
      log('Codex final arrived after a newer turn started; preserved newer lifecycle state', session.id.slice(0, 8), turnId)
    }
    if (deferredFinal && teamTaskTurn && !finalizedTask &&
        teamTaskTurnOwnsCurrentLifecycle(session, teamTaskTurn)) {
      saveStateNow(state)
      return false
    }
    if (deferredFinal) clearDeferredTeamProviderFinal(session, deferredFinal)
    saveStateNow(state)
    return true
  })()
  if (deliveryKey) codexFinalDeliveries.set(deliveryKey, delivery)
  try {
    return await delivery
  } finally {
    if (deliveryKey && codexFinalDeliveries.get(deliveryKey) === delivery) codexFinalDeliveries.delete(deliveryKey)
  }
}

async function finalizeCodexTerminalFailure(session, failure, expectedStartedAt,
  expectedTeamTaskTurn = currentTeamTaskProviderTurn(session)) {
  // Claim only the turn observed by this poller. A newer UserPromptSubmit may
  // already have replaced it while tmux capture or Slack I/O was in flight.
  if (!expectedStartedAt || session.codexTurnStartedAt !== expectedStartedAt) return false
  stopPoller(session)
  clearStatusDeferred(session)
  const text = String(failure?.text || 'Codex could not start this turn.').slice(0, 2000)
  if (session.channel) await postProviderOutput(session.channel, `⚠️ *Codex turn failed:* ${text}`)
  await finishTeamTaskForSession(session, '', text, {
    expectedTeamTaskTurn,
    reportKey: `codex-terminal:${expectedStartedAt}:${failure?.key || 'failure'}`,
  })
  clearTeamInputReservation(session)
  saveState(state)
  return true
}

async function finalizePiTurn(session, body, teamTaskTurn = currentTeamTaskProviderTurn(session), { deferredFinal = matchingDeferredTeamProviderFinal(session, 'pi', teamTaskTurn, body) } = {}) {
  const turnId = body.turn_id || null
  if (turnId && session.lastMirroredTurn === turnId) {
    if (deferredFinal) clearSettledDeferredTeamProviderFinal(session, deferredFinal)
    return Boolean(deferredFinal)
  }
  const expectedStartedAt = session.piTurnStartedAt || null
  const observedAt = Number(body.observed_at) || null
  const reportObservedAt = observedAt || Date.now()
  const stillCurrent = ({ afterStop = false } = {}) =>
    teamTaskTurnOwnsCurrentLifecycle(session, teamTaskTurn) &&
    (!expectedStartedAt || !observedAt || observedAt >= expectedStartedAt) &&
    (afterStop ? !session.piTurnStartedAt : session.piTurnStartedAt === expectedStartedAt)
  if (!stillCurrent()) {
    log('ignored stale Pi final before lifecycle mutation', session.id.slice(0, 8), turnId)
    return false
  }
  const deferredSettlement = deferredFinal
    ? claimDeferredTeamProviderFinal(session, deferredFinal)
    : null
  if (deferredSettlement && !deferredSettlement.recovered) saveStateNow(state)
  const recoveringDeferredOutput = Boolean(deferredSettlement?.recovered)
  stopPoller(session)
  clearStatusDeferred(session)
  const text = String(body.last_assistant_message || '').trim()
  try {
    if (text && session.channel && !recoveringDeferredOutput) {
      await postProviderOutput(session.channel, text)
    }
  } catch (error) {
    if (deferredSettlement && !deferredSettlement.recovered) {
      releaseDeferredTeamProviderFinalClaim(session, deferredFinal)
      saveStateNow(state)
    }
    throw error
  }
  // Slack delivery yields. A follow-up may have started a newer Pi turn; its
  // poller, timestamps, usage, and task generation must survive the older final.
  if (!stillCurrent({ afterStop: true })) {
    log('ignored stale Pi final after Slack delivery', session.id.slice(0, 8), turnId)
    clearSettledDeferredTeamProviderFinal(session, deferredFinal)
    return false
  }
  const finalizedTask = await finishTeamTaskForSession(session, text, null, {
    expectedTeamTaskTurn: teamTaskTurn,
    observedAt: reportObservedAt,
    reportKey: turnId ? `pi:${turnId}` : `pi-start:${expectedStartedAt || observedAt}`,
  })
  if (session.piTurnStartedAt || (teamTaskTurn && !finalizedTask)) {
    if (session.piTurnStartedAt || !teamTaskTurnOwnsCurrentLifecycle(session, teamTaskTurn)) {
      clearSettledDeferredTeamProviderFinal(session, deferredFinal)
    } else {
      saveStateNow(state)
    }
    return false
  }
  clearTeamInputReservation(session)
  recordPiUsage(session, body)
  if (turnId) session.lastMirroredTurn = turnId
  if (deferredFinal) clearDeferredTeamProviderFinal(session, deferredFinal)
  saveStateNow(state)
  return true
}

function recordPiUsage(session, body) {
  const usage = normalizePiUsage(body.usage, body.context_usage)
  if (usage) {
    session.piUsage = usage
    state.piUsage ||= []
    state.piUsage.push({
      at: Date.now(), sessionId: session.id, cwd: session.cwd,
      model: session.model || 'unknown', ...usage,
    })
    if (state.piUsage.length > 10000) state.piUsage.splice(0, state.piUsage.length - 10000)
  }
}

// Recover live status after a daemon restart. The poller and each status
// message's ts live only in memory, so a restart mid-turn freezes the status —
// the daemon can neither update it nor, on Stop, clear it. On boot we re-adopt:
// if a live session still shows a spinner, find its frozen status message and
// resume the poller on it; if the turn already ended, delete the stale message.
async function findStatusContext(channel) {
  if (!channel) return { statusMessage: null, latestPromptTs: null }
  try {
    const r = await web.conversations.history({ channel, limit: 15 })
    // Slack returns the emoji as its :gear: shortcode in `text`, not the literal ⚙️.
    const messages = r.messages || []
    const statusMessage = messages.find(m => typeof m.text === 'string' && /^(:gear:|⚙️)/.test(m.text)) || null
    const latestPrompt = messages.find(m => !m.subtype && m.user &&
      (m.user === USER || whitelistedName(channel, m.user)))
    return { statusMessage, latestPromptTs: latestPrompt?.ts || null }
  } catch (e) {
    log('findStatusContext error', e?.data?.error || String(e))
    return { statusMessage: null, latestPromptTs: null }
  }
}
async function readoptStatus() {
  for (const s of Object.values(state.sessions)) {
    if (!(s.pid && pidAlive(s.pid) && s.tmux && (await tmuxAlive(s.tmux)))) {
      const abandonedInput = clearTeamInputReservation(s)
      if (abandonedInput && !s.teamActiveTaskId && s.channel) {
        await post(s.channel,
          '⚠️ The bridge restarted before a queued input reached this dormant provider. It was not retried; please resend it.').catch(() => {})
      }
      continue
    }
    // Records written before this was kept may still name the terminal from
    // before a resume or reboot; heal them here, before any stop can need them.
    if (s.channel && state.channels?.[s.channel] === s.id && syncAutomationTmux(s)) {
      log('automation terminal record follows its session', s.id.slice(0, 8))
    }
    const deferred = deferredTeamProviderFinal(s)
    if (deferred && !pendingTeamProviderTurn(s, deferred)) {
      // Boot flush runs before re-adoption. If a transient side effect prevented
      // it from settling, preserve the exact final and task boundary for the
      // reconciler instead of declaring the worker's idle surface a failure (or
      // advancing Claude's transcript offset past the retained response).
      log('deferred team final retained across status re-adoption', s.id.slice(0, 8),
        deferred.taskId, deferred.providerWorkGeneration)
      continue
    }
    if (providerOf(s) === 'pi') {
      const { statusMessage } = await findStatusContext(s.channel)
      const ts = statusMessage?.ts || null
      if (s.piTurnStartedAt) {
        if (ts) liveStatuses.adopt(s.id, ts)
        // A persisted start timestamp proves only that Pi was active before the
        // daemon stopped. Wait for a new native Status/AgentStart event before
        // restoring the poller or worker proof; an idle Pi emits neither and
        // must fail closed rather than remain busy forever.
        log('awaiting post-restart Pi activity proof', s.id.slice(0, 8), ts ? '(status adopted)' : '')
      } else {
        const idleTask = readoptedTeamTaskFingerprint(s)
        if (ts) { try { await web.chat.delete({ channel: s.channel, ts }) } catch {} }
        if (idleTask) await releaseIdleReadoptedTeamTaskIfStillIdle(s, idleTask, 'Pi')
      }
      continue
    }
    if (providerOf(s) === 'codex') {
      const context = await findStatusContext(s.channel)
      const ts = context.statusMessage?.ts || null
      const pane = await tmuxCapture(s.tmux)
      const terminalFailure = targetStartupState('codex', pane) === 'ready'
        ? codexTerminalFailure(pane)
        : null
      if (terminalFailure && (s.codexTurnStartedAt || ts)) {
        if (!s.codexTurnStartedAt) {
          s.codexTurnStartedAt = recoverCodexTurnStartedAt({
            statusMessage: context.statusMessage,
            latestPromptTs: context.latestPromptTs,
          })
        }
        if (ts) liveStatuses.adopt(s.id, ts)
        await finalizeCodexTerminalFailure(s, terminalFailure, s.codexTurnStartedAt)
        log('recovered Codex terminal failure', s.id.slice(0, 8), terminalFailure.key)
        continue
      }
      const recovery = hasPendingPerm(s) ? 'resume' : codexStatusRecoveryDecision(s, pane)
      if (recovery === 'resume') {
        if (!s.codexTurnStartedAt) {
          s.codexTurnStartedAt = recoverCodexTurnStartedAt({
            persistedStartedAt: s.codexTurnStartedAt,
            statusMessage: context.statusMessage,
            latestPromptTs: context.latestPromptTs,
          })
          saveState(state)
          log('reconstructed live Codex turn start', s.id.slice(0, 8), new Date(s.codexTurnStartedAt).toISOString())
        }
        if (ts) liveStatuses.adopt(s.id, ts)
        startCodexPoller(s)
        if (s.teamActiveTaskId) teamTurnProof.add(s.id)
        log('re-adopted live Codex turn', s.id.slice(0, 8), ts ? '(resumed status)' : '(fresh status)')
      } else {
        const hadTurnState = !!s.codexTurnStartedAt
        if (ts) liveStatuses.adopt(s.id, ts)
        stopPoller(s)
        const idleTask = readoptedTeamTaskFingerprint(s)
        await clearStatus(s)
        if (accountPools.mode === 'auto' && usageLimitSurface('codex', pane) || accountMaintenanceHoldsTask(s)) {
          // Paused by a usage limit or owned by an account handover: kept, as
          // for Claude, for the handover or the limit's reset to resume.
          if (s.teamActiveTaskId) teamTurnProof.add(s.id)
          markBootLimitPause(s)
          if (idleTask) log('re-adopted Codex session paused for its account', s.id.slice(0, 8))
        } else if (idleTask) await releaseIdleReadoptedTeamTaskIfStillIdle(s, idleTask, 'Codex')
        if (ts || hadTurnState) log('cleared stale Codex turn status', s.id.slice(0, 8))
      }
      continue
    }
    // The pane grammar below remains Claude-specific. Codex re-adoption above
    // uses only persisted hook state and ccusage, not terminal or JSONL parsing.
    const pane = await tmuxCapture(s.tmux)
    const spinning = !!extractSpinner(pane)
    const waitingForm = !spinning && !!questionFormFromPane(pane)
    const { statusMessage } = await findStatusContext(s.channel)
    const ts = statusMessage?.ts || null
    if (waitingForm) {
      startPoller(s) // poller relays the form and manages the answer
      if (s.teamActiveTaskId) teamTurnProof.add(s.id)
      log('re-adopted session waiting at a question form', s.id.slice(0, 8))
    } else if (spinning) {
      if (ts) liveStatuses.adopt(s.id, ts) // resume editing the existing (frozen) message
      startPoller(s)
      if (s.teamActiveTaskId) teamTurnProof.add(s.id)
      log('re-adopted live turn', s.id.slice(0, 8), ts ? '(resumed status)' : '(fresh status)')
    } else {
      // Idle: nothing to mirror. Re-anchor the read offset to EOF so a stale or
      // lost offset from before the restart doesn't strand mirroring behind, and
      // clear any status left frozen by the restart.
      const idleTask = readoptedTeamTaskFingerprint(s)
      try { const sz = fs.statSync(s.transcript).size; if (Number.isFinite(sz) && sz !== s.offset) { s.offset = sz; log('re-anchored idle session', s.id.slice(0, 8), 'offset→EOF') } } catch {}
      if (ts) { try { await web.chat.delete({ channel: s.channel, ts }) } catch {} }
      if (accountPools.mode === 'auto' && claudeUsageLimitSurface(pane) || accountMaintenanceHoldsTask(s)) {
        // A usage limit ended this turn unfinished and the conversation is
        // intact: it is paused, not lost, and the automatic handover resumes
        // it, as it does a turn an account handover already owns. Its task, turn
        // authority and input reservation stay.
        if (s.teamActiveTaskId) teamTurnProof.add(s.id)
        markBootLimitPause(s)
        if (idleTask) log('re-adopted session paused for its account', s.id.slice(0, 8))
      } else if (idleTask) await releaseIdleReadoptedTeamTaskIfStillIdle(s, idleTask, 'Claude Code')
      // Idle and not paused: the turn another session's message reached is over.
      if (!s.usageLimitPause && !accountMaintenanceHoldsTask(s)) clearPeerTurn(s)
    }
  }
  saveState(state)
}

// ---- transcript mirroring ---------------------------------------------------
// The Stop hook can fire a beat before Claude flushes its final assistant text
// to the transcript. onHook runs AFTER the hook returns "ok" (TUI never waits),
// so we can settle-wait on the file size before reading.
async function waitTranscriptSettle(file, maxMs = 4000) {
  let last = -1, stable = 0
  const start = Date.now()
  while (Date.now() - start < maxMs) {
    let size = 0
    try { size = fs.statSync(file).size } catch {}
    if (size === last) { if (++stable >= 2) return }
    else { stable = 0; last = size }
    await sleep(150)
  }
}

function assistantTextSinceOffset(session, advance = false, expectedTeamTurn = null, options = {}) {
  if (providerOf(session) !== 'claude') return ''
  return claudeAssistantTextSinceOffset(session, advance, expectedTeamTurn, options)
}

const peekNewAssistantText = (session, expectedTeamTurn = null) =>
  assistantTextSinceOffset(session, false, expectedTeamTurn)
const readNewAssistantText = (session, expectedTeamTurn = null, options = {}) =>
  assistantTextSinceOffset(session, true, expectedTeamTurn, options)

function discardStaleClaudeTeamTurnTranscript(session, expected) {
  if (providerOf(session) !== 'claude' || !session.transcript || !fs.existsSync(session.transcript)) return false
  const size = fs.statSync(session.transcript).size
  const from = Number(session.offset) || 0
  if (size <= from) return false
  const fd = fs.openSync(session.transcript, 'r')
  const buffer = Buffer.alloc(size - from)
  try { fs.readSync(fd, buffer, 0, buffer.length, from) }
  finally { fs.closeSync(fd) }
  const consumed = staleTeamTurnTranscriptPrefixBytes(
    buffer.toString('utf8'), expected, session.claudeTranscriptOffsetTurn,
  )
  if (consumed <= 0) return false
  notePeerMessageRecords(session, buffer.subarray(0, consumed).toString('utf8'))
  session.offset = from + consumed
  session.claudeTranscriptOffsetTurn = {
    taskId: expected.taskId,
    providerWorkGeneration: expected.providerWorkGeneration,
  }
  return true
}

async function privateAssistantText(session, body = {}) {
  stopPoller(session)
  clearStatusDeferred(session)
  void clearQuestionForm(session).catch(error => log('deferred question clear error', String(error?.message || error)))
  if (providerOf(session) === 'codex' || providerOf(session) === 'pi') {
    const turnId = body.turn_id || null
    if (providerOf(session) === 'pi') recordPiUsage(session, body)
    if (turnId) session.lastMirroredTurn = turnId
    return String(body.last_assistant_message || '').trim()
  }
  if (session.transcript) await waitTranscriptSettle(session.transcript)
  return readNewAssistantText(session).trim()
}

async function completePrivateTurn(session, body, targetClaim = null) {
  const direct = internalTurns.get(session.id)
  const target = targetClaim && targetValidationWaiters.get(targetClaim.transition.id)
  const waiter = direct || target
  if (!waiter) return false
  const text = await privateAssistantText(session, body)
  if (direct) internalTurns.delete(session.id)
  else targetValidationWaiters.delete(targetClaim.transition.id)
  clearTimeout(waiter.timer)
  waiter.resolve(text)
  saveState(state)
  return true
}

function failPrivateTurn(session, error, targetClaim = null) {
  const direct = internalTurns.get(session.id)
  const target = targetClaim && targetValidationWaiters.get(targetClaim.transition.id)
  const waiter = direct || target
  if (!waiter) return false
  if (direct) internalTurns.delete(session.id)
  else targetValidationWaiters.delete(targetClaim.transition.id)
  clearTimeout(waiter.timer)
  waiter.reject(error instanceof Error ? error : new Error(String(error)))
  return true
}

// ---- hook handling ----------------------------------------------------------
// A session's tmux claim is only trusted if the claiming claude process really
// lives inside that tmux (its pid descends from one of the session's panes).
// Inherited CCS_TMUX env leaks made new sessions claim ANOTHER session's tmux,
// so their Slack messages were pasted into the wrong terminal. Cached per
// pid+name — one validation per session lifetime in practice.
const tmuxClaimCache = new Map()
async function validTmuxClaim(pid, tname) {
  if (!tname) return false
  const key = pid + ':' + tname
  if (tmuxClaimCache.has(key)) return tmuxClaimCache.get(key)
  let ok = false
  try {
    const panePids = (await execFile('tmux', ['list-panes', '-t', tname, '-F', '#{pane_pid}']))
      .stdout.split('\n').filter(Boolean).map(Number)
    let p = Number(pid)
    for (let i = 0; i < 12 && p > 1 && !ok; i++) {
      if (panePids.includes(p)) ok = true
      else p = Number((await execFile('ps', ['-o', 'ppid=', '-p', String(p)])).stdout.trim()) || 0
    }
  } catch { ok = false } // tmux session doesn't exist → claim invalid
  tmuxClaimCache.set(key, ok)
  if (!ok) log('rejected tmux claim', tname, 'by pid', pid)
  return ok
}

const providerRootClaimCache = new Map()
async function validProviderRootClaim(pid, tname, provider) {
  const key = `${pid}:${tname}:${provider}`
  if (providerRootClaimCache.has(key)) return providerRootClaimCache.get(key)
  if (!(await validTmuxClaim(pid, tname))) return false
  let panePids = []
  const processes = []
  try {
    panePids = (await execFile('tmux', ['list-panes', '-t', tname, '-F', '#{pane_pid}']))
      .stdout.split('\n').filter(Boolean).map(Number)
    let current = Number(pid)
    for (let hop = 0; hop < 16 && current > 1; hop++) {
      const [parentResult, commResult] = await Promise.all([
        execFile('ps', ['-o', 'ppid=', '-p', String(current)]),
        execFile('ps', ['-o', 'comm=', '-p', String(current)]),
      ])
      const parent = Number(parentResult.stdout.trim()) || 0
      processes.push({ pid: current, ppid: parent, comm: commResult.stdout.trim() })
      if (!parent || panePids.includes(current) || panePids.includes(parent)) break
      current = parent
    }
  } catch {
    providerRootClaimCache.set(key, false)
    return false
  }
  const valid = !isNestedProviderClaim(processes, pid, panePids, provider)
  providerRootClaimCache.set(key, valid)
  if (!valid) log('rejected nested provider claim', provider, pid, tname)
  return valid
}

async function reportCodexModelMismatch(session) {
  if (!session?.channel || providerOf(session) !== 'codex') return
  const actualEffort = sessionMeta.get(session.id)?.effort || session.effort
  const { model: modelMismatch, effort: effortMismatch } = codexSettingsMismatch({
    requestedModel: session.requestedModel, model: session.model,
    requestedEffort: session.requestedEffort, effort: actualEffort,
  })
  if (modelMismatch || effortMismatch) {
    const mismatch = `${session.requestedModel || session.model}->${session.model || 'unknown'} / ${session.requestedEffort || actualEffort || 'unknown'}->${actualEffort || 'unknown'}`
    if (session.modelMismatch === mismatch) return
    session.modelMismatch = mismatch
    saveStateNow(state)
    await updateTopic(session)
    await post(session.channel, `⚠️ Codex started with *${session.model || 'unknown'}* / *${actualEffort || 'unknown'}* although ` +
      `*${session.requestedModel || 'unknown'}* / *${session.requestedEffort || 'unknown'}* was requested. ` +
      'Work is not considered compliant; update/restart this exact session when the requested settings are available.')
  } else if (session.modelMismatch) {
    delete session.modelMismatch
    saveStateNow(state)
  }
}

// All accepted input which had to wait for a provider surface enters this one
// ordered drain. SessionStart schedules the normal fallback; a Pi stream
// reconnect can ask the same drain to start immediately. Neither caller reads
// or mutates the queue itself.
function scheduleSessionInputDrain(session, provider, tmux, delay = 2000) {
  if (!session?.id || !tmux ||
      (!updatingSessions.has(session.id) && !pendingBySid.get(session.id)?.length)) return false
  try { accountPools.assertInputAllowed(session) } catch { return false }
  // SessionStart and the Pi stream can race, and the native session id may be
  // replaced while the first delivery is awaiting tmux/provider I/O. Reserve
  // the stable record synchronously so neither surface can start a second queue
  // consumer under the replacement id.
  if (sessionInputDrainOwners.has(session)) return false
  sessionInputDrainOwners.add(session)
  const fenceOwner = ensureSessionInputFence(session.id)
  const timer = setTimeout(async () => {
    try {
      if (!updatingSessions.has(session.id) || sessionInputFenceOwners.get(session.id) !== fenceOwner) return
      await drainSessionInputQueue(() => session.id, {
        pendingBySession: pendingBySid,
        updatingSessionIds: updatingSessions,
        drainingSessionIds: drainingSessionInput,
        fenceOwners: sessionInputFenceOwners,
        expectedOwner: fenceOwner,
        inFlightPrompts: sessionInputDrainPrompts,
        inFlightOwner: session,
        deliver: async m => {
          accountPools.assertInputAllowed(session)
          const currentSid = session.id
          const prompt = queuedPromptText(m)
          rememberInjected(currentSid, prompt)
          try {
            if (provider === 'pi') {
              if (!injectQueuedPiPrompt(session.pid, m)) throw new Error('Pi input stream is unavailable')
            } else {
              if (session.tmux !== tmux || !(await tmuxAlive(tmux))) {
                throw new Error('replacement tmux is no longer authoritative')
              }
              await tmuxPaste(tmux, m)
              if (provider === 'codex') ensureCodexTurnStarted(session)
            }
          } catch (error) {
            forgetInjected(currentSid, prompt)
            throw error
          }
          await sleep(500)
        },
      })
      sessionInputRecoveryAfter.delete(session)
    } catch (error) {
      log('queued input drain failed closed', session.id.slice(0, 8), String(error?.message || error))
      sessionInputRecoveryAfter.set(session, Date.now() + 5 * 60 * 1000)
      recoverSessionInputFence(session.id, {
        pendingBySession: pendingBySid,
        updatingSessionIds: updatingSessions,
        drainingSessionIds: drainingSessionInput,
        fenceOwners: sessionInputFenceOwners,
        expectedOwner: fenceOwner,
      })
      await post(session.channel,
        '⚠️ The resumed provider did not accept its queued input. The queue remains fenced; retry this exact session with `/sab-update`.').catch(() => {})
    } finally {
      sessionInputDrainOwners.delete(session)
    }
  }, Math.max(0, Number(delay) || 0))
  timer.unref?.()
  return true
}

// Heal a retained queue against an already-live provider only after proving
// that the same authoritative startup owns an idle input surface. This covers
// transient tmux transport failures without restarting the provider and keeps
// stale/rebound sessions, active turns, and interactive prompts fail-closed.
function liveSessionInputRecoveryBlocked(session) {
  return Boolean(qforms.has(session.id) || hasPendingPerm(session) || activeTransition(session.channel) ||
    switchingSids.has(session.id) || internalTurns.has(session.id) || session.teamActiveTaskId ||
    session.codexTurnStartedAt || session.piTurnStartedAt || pollers.has(session.id) ||
    codexPollers.has(session.id) || piPollers.has(session.id) || teamCompactions.busy(session))
}

async function recoverLiveSessionInputQueue(session) {
  if (!session?.id || !pendingBySid.get(session.id)?.length) return false
  const expected = {
    id: session.id,
    channel: session.channel,
    pid: session.pid,
    tmux: session.tmux,
    provider: providerOf(session),
  }
  const authoritative = Boolean(expected.channel && state.sessions?.[expected.id] === session &&
    state.channels?.[expected.channel] === expected.id)
  const providerAlive = Boolean(expected.pid && pidAlive(expected.pid))
  let startupComplete = Boolean(expected.tmux && completedSessionStartTmux.get(expected.id) === expected.tmux)
  const waking = resurrectInFlight.has(expected.id) || restarting.has(expected.id)
  const updating = updatingSessions.has(expected.id)
  const draining = drainingSessionInput.has(expected.id)
  const scheduled = sessionInputDrainOwners.has(session)
  const retryReady = Date.now() >= (sessionInputRecoveryAfter.get(session) || 0)
  if (!authoritative || !providerAlive || waking || updating || draining || scheduled ||
      pendingSessionStartTmux.has(expected.id) ||
      liveSessionInputRecoveryBlocked(session)) return false

  const exactTmuxAlive = await tmuxAlive(expected.tmux)
  let surfaceReady = false
  if (exactTmuxAlive) {
    if (expected.provider === 'pi') surfaceReady = streams.has(expected.pid)
    else surfaceReady = targetStartupState(expected.provider, await tmuxCapture(expected.tmux)) === 'ready'
  }
  if (!(await validProviderRootClaim(expected.pid, expected.tmux, expected.provider))) return false

  // The startup-completion map is intentionally process-local. A provider and
  // tmux can survive a daemon restart, so reconstruct that proof lazily only
  // for an exact binding which existed when this daemon booted, and only after
  // ancestry and channel authority have both been revalidated. A SessionStart
  // observed by this process revokes that one-shot boot claim before metadata
  // work starts, so its failure can never be mistaken for restart recovery.
  if (!startupComplete) {
    if (pendingSessionStartTmux.has(expected.id) || session.id !== expected.id ||
        session.channel !== expected.channel || session.pid !== expected.pid || session.tmux !== expected.tmux ||
        state.sessions?.[expected.id] !== session || state.channels?.[expected.channel] !== expected.id ||
        !bootSessionInputClaims.consume(session)) return false
    completedSessionStartTmux.set(expected.id, expected.tmux)
    startupComplete = true
  }

  if (!shouldRecoverLiveSessionInput({
    pending: Boolean(pendingBySid.get(expected.id)?.length),
    authoritative,
    providerAlive,
    tmuxAlive: exactTmuxAlive,
    startupComplete,
    surfaceReady,
    waking,
    updating,
    draining,
    scheduled,
    retryReady,
  })) return false

  // Every awaited proof above can race a provider replacement. Revalidate the
  // complete binding immediately before synchronously reserving the drain.
  if (session.id !== expected.id || session.channel !== expected.channel || session.pid !== expected.pid ||
      session.tmux !== expected.tmux || providerOf(session) !== expected.provider ||
      state.sessions?.[expected.id] !== session || state.channels?.[expected.channel] !== expected.id ||
      completedSessionStartTmux.get(expected.id) !== expected.tmux ||
      pendingSessionStartTmux.has(expected.id) ||
      !pendingBySid.get(expected.id)?.length || !pidAlive(expected.pid) ||
      resurrectInFlight.has(expected.id) || restarting.has(expected.id) ||
      updatingSessions.has(expected.id) || drainingSessionInput.has(expected.id) ||
      sessionInputDrainOwners.has(session) || liveSessionInputRecoveryBlocked(session)) return false
  const scheduledRecovery = scheduleSessionInputDrain(session, expected.provider, expected.tmux, 0)
  if (scheduledRecovery) log('recovering retained input on live idle surface', expected.id.slice(0, 8), expected.tmux)
  return scheduledRecovery
}

let liveSessionInputRecoveryRunning = false
async function recoverLiveSessionInputQueues() {
  if (liveSessionInputRecoveryRunning) return
  liveSessionInputRecoveryRunning = true
  try {
    const candidates = Object.values(state.sessions || {}).filter(session =>
      session?.id && pendingBySid.get(session.id)?.length)
    await Promise.allSettled(candidates.map(recoverLiveSessionInputQueue))
  } finally {
    liveSessionInputRecoveryRunning = false
  }
}

async function completeAuthoritativeSessionStart(session, provider, source) {
  const sid = session.id
  const tmux = session.tmux || ''
  // From this point forward the current process owns startup completion. Even
  // if Slack metadata later fails, the boot-only reconstruction path must not
  // submit preserved input behind that failure.
  bootSessionInputClaims.revoke(session)
  if (completedSessionStartTmux.get(sid) === tmux || pendingSessionStartTmux.get(sid) === tmux) return false
  pendingSessionStartTmux.set(sid, tmux)
  // Install the input fence synchronously, before any Slack API await below.
  // Maintenance already owns this fence; ordinary resurrection acquires it
  // whenever an accepted prompt is waiting for the replacement input surface.
  const fenceOwner = tmux && (updatingSessions.has(sid) || pendingBySid.get(sid)?.length)
    ? ensureSessionInputFence(sid)
    : null
  try {
    pendingSpawnChannels.delete(tmux)
    const ch = await ensureChannel(session)
    await updateTopic(session) // existing channels also need fresh SessionStart metadata
    if (source === 'resume' && !quietResumes.has(tmux)) await post(ch, '▶️ *Resumed*')
    else if (source === 'clear') await post(ch, '🧹 *Context cleared* — same channel, fresh session')
    if (provider === 'codex') await reportCodexModelMismatch(session)
    automationLifecycle.correlateSessionStart(session)

    // Publish completion only after every awaited metadata operation succeeds.
    // A Pi stream may attach while this handler is still running, but it must
    // not deliver preserved input until this exact startup is fully accepted.
    if (session.id !== sid || session.tmux !== tmux || state.sessions?.[sid] !== session) {
      throw new Error('session identity changed while startup metadata was being completed')
    }
    if (pendingSessionStartTmux.get(sid) === tmux) pendingSessionStartTmux.delete(sid)
    completedSessionStartTmux.set(sid, tmux)
    quietResumes.delete(tmux)

    // Keep the fence until the sole ordered consumer has delivered every item,
    // including messages arriving while an earlier paste is in flight.
    if (updatingSessions.has(sid) && tmux) {
      scheduleSessionInputDrain(session, provider, tmux)
    } else if (updatingSessions.has(sid)) {
      log('retained input fence without a replacement tmux', sid.slice(0, 8))
    }
    return true
  } catch (error) {
    if (pendingSessionStartTmux.get(sid) === tmux) pendingSessionStartTmux.delete(sid)
    if (completedSessionStartTmux.get(sid) === tmux) completedSessionStartTmux.delete(sid)
    const exactStartup = session.id === sid && session.tmux === tmux && state.sessions?.[sid] === session
    const recovery = fenceOwner && exactStartup
      ? recoverSessionInputFence(sid, {
          pendingBySession: pendingBySid,
          updatingSessionIds: updatingSessions,
          drainingSessionIds: drainingSessionInput,
          fenceOwners: sessionInputFenceOwners,
          expectedOwner: fenceOwner,
        })
      : 'superseded'
    if (recovery === 'retry' && session.channel) {
      await post(session.channel,
        '⚠️ Session startup metadata could not be completed. Queued input was preserved; retry this exact session with `/sab-update`.').catch(() => {})
    }
    throw error
  }
}

async function onHook(body, ppid, tmux, flags, account, requestedProvider = 'claude') {
  const provider = normalizeProvider(requestedProvider)
  const sid = body.session_id
  const requestedTmux = tmux
  if (!provider || !sid) return
  if (requestedTmux && abandonedResumeTmux.has(requestedTmux)) {
    log('ignored hook from abandoned resume', body.hook_event_name, String(sid).slice(0, 8), requestedTmux)
    return
  }
  const replacement = requestedTmux
    ? Object.values(state.sessions || {}).find(candidate =>
      candidate?.id !== sid && candidate.tmux === requestedTmux && providerOf(candidate) === provider)
    : null
  if (!replacement) return processHook(body, ppid, tmux, flags, account, requestedProvider)
  const replacementHook = sessionReplacementHooks.begin(replacement)
  try { return await processHook(body, ppid, tmux, flags, account, requestedProvider, replacementHook) }
  finally { sessionReplacementHooks.finish(replacementHook) }
}

async function processHook(body, ppid, tmux, flags, account, requestedProvider = 'claude', replacementHook = null) {
  const provider = normalizeProvider(requestedProvider)
  if (!provider) return
  const ev = body.hook_event_name
  const sid = body.session_id
  if (!sid) return
  const pid = await resolveAgentPid(ppid, provider)
  if (!pid) return
  const requestedTmux = tmux
  if (requestedTmux && abandonedResumeTmux.has(requestedTmux)) {
    log('ignored hook from abandoned resume', ev, String(sid || '').slice(0, 8), requestedTmux)
    return
  }
  if (tmux && !(await validProviderRootClaim(pid, tmux, provider))) return
  if (!taskMaintenanceClaimAllowed(state, { sessionId: sid, tmux, provider })) {
    log('rejected native identity change during task account maintenance', String(sid).slice(0, 8))
    return
  }
  const automationHook = automationLifecycle.findForHook(provider, sid, requestedTmux)
  if (shouldFenceAutomationHook(automationHook, requestedTmux)) {
    log('ignored hook from stopped automation', ev, String(sid).slice(0, 8), automationHook.externalKey)
    return
  }
  const targetClaim = transitionForTarget(state, provider, tmux)
  if (targetClaim?.transition.target.sid && targetClaim.transition.target.sid !== sid) {
    log('rejected switch target session mismatch', String(sid).slice(0, 8), 'expected', targetClaim.transition.target.sid.slice(0, 8))
    return
  }

  let session = state.sessions[sid] || sessionByPid(pid)
  if (!session && provider === 'pi' && ev !== 'SessionStart') {
    log('ignored pre-start Pi event', ev, String(sid).slice(0, 8))
    return
  }
  if (session && isSupersededHook(ev, session.pid, pid)) {
    log('ignored hook from superseded pid', ev, pid, 'current', session.pid, String(sid).slice(0, 8))
    return
  }
  if (session && ev !== 'SessionStart' && providerStoppedForHandover(pid)) {
    log('ignored hook from a provider SAB stopped', ev, pid, String(sid).slice(0, 8))
    return
  }
  if (session && providerOf(session) !== provider) {
    log('rejected cross-provider session collision', String(sid).slice(0, 8), provider)
    return
  }
  if (session && provider === 'pi' && restarting.has(sid) && ev !== 'SessionStart') {
    log('ignored trailing Pi event during restart', ev, String(sid).slice(0, 8))
    return
  }
  if (!session) {
    // Claude Code 2.1.220+ spawns internal background workers — a transient
    // per-user daemon, warm "spare" sessions, and background agents — which
    // inherit CCS_BRIDGE and the global hooks from their parent session. They
    // are not user terminals: registering them creates ghost channels. Gate NEW
    // registrations on the resolved process's command line.
    if (provider === 'claude') {
      let cmdline = ''
      try { cmdline = (await execFile('ps', ['-o', 'command=', '-p', String(pid)])).stdout } catch {}
      if (/--agent |bg-pty-host|bg-spare|daemon run|--session-id/.test(cmdline)) {
        log('ignoring internal claude worker', sid.slice(0, 8), 'pid', pid)
        return
      }
    }
    // Adopt at the transcript's current end. A session the daemon has never seen
    // may carry a long pre-bridge history (e.g. resuming an old session into a
    // new channel); an offset of 0 would replay ALL of it into Slack on the
    // first turn. Anchoring to EOF mirrors only from adoption onward. Brand-new
    // sessions have an empty/absent transcript, so this stays 0 for them.
    let tail = 0
    if (provider === 'claude') { try { tail = fs.statSync(body.transcript_path).size } catch {} }
    session = { id: sid, pid, cwd: body.cwd, tmux, transcript: body.transcript_path, offset: tail, channel: null, statusTs: null }
    if (provider !== 'claude') session.provider = provider
    state.sessions[sid] = session
  }
  // Keep identity fresh (handles /clear: same pid, new sid). This path REBRANDS an
  // existing session record, so it must not be reachable by a stray hook: a payload
  // whose pid merely resolves to some live claude could otherwise steal that
  // session's channel and orphan it. Require the payload's own transcript to belong
  // to the new id, and require the same terminal.
  if (session.id !== sid) {
    const priorSid = session.id
    const transcriptMatches = provider !== 'claude' || !body.transcript_path || path.basename(body.transcript_path, '.jsonl') === sid
    const sameTerminal = !tmux || !session.tmux || tmux === session.tmux
    if (!transcriptMatches || !sameTerminal) {
      log('rejected identity takeover of', session.id.slice(0, 8), 'by', String(sid).slice(0, 8),
        `(transcript=${transcriptMatches}, sameTerminal=${sameTerminal})`)
      return
    }
    if (session.teamActiveTaskId) {
      await failTeamTaskForSession(session,
        'The worker native session identity changed before the delegated task completed.')
    }
    delete state.sessions[session.id]
    if (session.channel) state.channels[session.channel] = sid
    rebindLineageSession(state, priorSid, sid, provider)
    if (internalTurns.has(priorSid)) {
      internalTurns.set(sid, internalTurns.get(priorSid)); internalTurns.delete(priorSid)
    }
    rebindSessionRuntimeState(priorSid, sid, {
      pendingBySession: pendingBySid,
      updatingSessionIds: updatingSessions,
      restartingSessionIds: restarting,
      wakingSessions: resurrectInFlight,
      fenceOwners: sessionInputFenceOwners,
    })
    artifactGrants.rebind({
      fromSessionId: priorSid,
      toSessionId: sid,
      channelId: session.channel,
      provider,
      tokens: artifactGrantTokensFromPrompts([
        ...(pendingBySid.get(sid) || []),
        ...(sessionInputDrainPrompts.get(session) || []),
        ...sessionReplacementHooks.prompts(replacementHook),
      ]),
    })
    session.id = sid
    session.offset = 0
    delete session.claudeTranscriptOffsetTurn
    state.sessions[sid] = session
  }
  session.pid = pid
  session.tmux = tmux || session.tmux
  if (session.channel && session.tmux) state.channelTmux[session.channel] = session.tmux
  // Heal stored claims too (a poisoned name may have been recorded before the guard).
  if (session.tmux && !tmux && !(await validTmuxClaim(pid, session.tmux))) session.tmux = null
  if (session.tmux && state.channels?.[session.channel] === session.id && syncAutomationTmux(session)) {
    log('automation terminal record follows its session', session.id.slice(0, 8))
  }
  session.cwd = body.cwd || session.cwd
  session.transcript = body.transcript_path || session.transcript
  if (provider === 'codex' && body.model && (ev === 'SessionStart' || !restarting.has(sid))) {
    session.model = body.model
    sessionMeta.set(session.id, { ...(sessionMeta.get(session.id) || {}), model: body.model })
  }
  const previousManagedId = session.managed?.id || null
  if (provider === 'pi') {
    if (body.model) session.model = body.model
    if (body.model_name) session.modelName = body.model_name
    if (Array.isArray(body.model_input)) session.modelInput = body.model_input
    if (body.effort) session.effort = body.effort
    if (body.context_usage) session.piContextUsage = body.context_usage
    if (body.usage) session.piTurnUsage = body.usage
    if (body.managed !== undefined) session.managed = sanitizeManagedSnapshot(body.managed)
    if (body.managed_policy !== undefined) session.managedPolicy = normalizeManagedPolicy(body.managed_policy)
    if (body.routing !== undefined) session.piRouting = sanitizeRoutingSnapshot(body.routing)
    sessionMeta.set(session.id, {
      ...(sessionMeta.get(session.id) || {}),
      model: session.modelName || session.model,
      effort: session.effort,
      ctxPct: body.context_usage?.percent,
    })
  }
  // During a bridge-initiated restart, the old process may emit trailing hooks
  // after the desired settings were persisted. Never let one roll them back;
  // the replacement SessionStart is allowed to confirm its actual launch values.
  const acceptSettings = acceptHookSettings(ev, restarting.has(sid))
  if (acceptSettings && flags != null && flags !== '') {
    session.launchFlags = provider === 'codex' ? codexFlagsWithoutInitialPrompt(flags, sid) : flags
    if (provider === 'codex') {
      // Requested settings are operator intent and immutable once captured.
      // A provider hook may report a capacity fallback or stale replacement
      // flags; never let that overwrite the settings used to launch the leg.
      if (!session.requestedModel) session.requestedModel = codexModelFromArgs(session.launchFlags) || session.requestedModel
      if (!session.requestedEffort) session.requestedEffort = resolveCodexEffort({ launchFlags: session.launchFlags, cwd: session.cwd }) || session.requestedEffort
    }
  }
  if (provider === 'codex' && ev === 'SessionStart') {
    // App Server's typed thread identity reports the actual effort selected by
    // Codex. Prefer it over requested launch metadata so capacity fallback is
    // visible without changing the durable resume intent.
    const effort = ['minimal', ...CODEX_EFFORTS].includes(body.effort)
      ? body.effort
      : resolveCodexEffort({ launchFlags: session.launchFlags, cwd: session.cwd })
    if (effort) session.effort = effort
  }
  const profileAccount = provider === 'claude' ? safeAccount(body.sab_account_profile) : null
  const acct = provider === 'claude' ? profileAccount || safeAccount(account) : null
  if (acceptSettings && acct) {
    session.account = acct
    session.accountKind = profileAccount ? 'claude-profile' : 'legacy-claude'
  }
  if (targetClaim) {
    targetClaim.transition.target.sid = sid
    targetClaim.transition.target.startedAt = targetClaim.transition.target.startedAt || Date.now()
    targetClaim.lineage.legs[provider] = sid
    saveStateNow(state)
  } else saveState(state)

  // An idle Codex resume may be adopted without SessionStart. Its first later
  // hook is therefore also a valid point to surface an actual/requested model
  // mismatch, using the same durable dedupe as the normal startup path.
  if (provider === 'codex' && body.model && session.channel && !targetClaim && ev !== 'SessionStart') {
    await reportCodexModelMismatch(session).catch(error =>
      log('Codex model mismatch notice failed', session.id.slice(0, 8), String(error?.message || error)))
  }

  if (provider === 'pi' && ev === 'ControlResult') {
    const waiter = piControlWaiters.get(body.request_id)
    if (waiter) {
      piControlWaiters.delete(body.request_id)
      clearTimeout(waiter.timer)
      waiter.resolve(body)
    }
    return
  }
  if (provider === 'pi' && ev === 'StreamReady') {
    // The extension reconnects independently of the provider process after a
    // daemon restart. Its native isIdle() result is the missing bounded proof:
    // active work regains a poller, while an already-idle historical turn is
    // released fail-closed so fresh queued work can dispatch without a manual
    // owner prompt.
    if (body.idle === false) {
      if (session.piTurnStartedAt && !piPollers.has(session.id)) startPiPoller(session)
      if (session.teamActiveTaskId) teamTurnProof.add(session.id)
      return
    }
    if (body.idle === true && session.piTurnStartedAt &&
        !['active', 'paused'].includes(session.managed?.status) && session.piRouting?.status !== 'routing') {
      const idleTask = readoptedTeamTaskFingerprint(session)
      const released = await releaseIdleReadoptedTeamTaskIfStillIdle(session, idleTask, 'Pi', {
        trackedProviderTurn: 'pi',
      })
      if (released) {
        clearStatusDeferred(session)
        setImmediate(() => reconcileTeamTasks().catch(error =>
          log('Pi stream re-adoption dispatch failed', String(error?.message || error))))
      }
    }
    return
  }
  if (provider === 'pi' && ev === 'InputError') {
    const reason = String(body.error || 'Pi could not accept that input.').slice(0, 500)
    const standingFence = String(session.teamInputReservation?.source || '').startsWith('team-standing')
    clearTeamInputReservation(session)
    if (session.teamActiveTaskId) {
      discardQueuedTeamTaskPrompt(session, session.teamActiveTaskId)
      await failTeamTaskForSession(session, `Pi rejected the delegated input: ${reason}`)
    } else {
      // A standing task's input was written over the stream, so its record
      // may say delivered although Pi refused it. Release its authority and
      // say so in both channels rather than guess which prompt was refused.
      const standing = session.teamStandingTaskId ? state.teamTasks?.[session.teamStandingTaskId] : null
      if (standing && session.teamTurn?.actor === 'delegated' && session.teamTurn.sourceTaskId === standing.id) {
        clearTeamTurn(session)
      }
      saveStateNow(state)
      if (standing && standingFence) {
        await post(standing.sourceChannel,
          `⚠️ Pi in <#${standing.targetChannel}> rejected input while receiving standing task \`${standing.id}\` or its latest coordinator message: ${reason} Check \`sab team inbox\` and resend with \`sab team message\` if needed.`).catch(() => {})
      }
    }
    if (session.channel) await post(session.channel, `⚠️ ${reason}`)
    return
  }
  if (provider === 'pi' && ev === 'ManagedCheckpoint') {
    recordPiUsage(session, body)
    session.piTurnUsage = null
    saveState(state)
    return
  }
  if (provider === 'pi' && ev === 'ManagedChildUsage') {
    recordPiUsage(session, body)
    session.piTurnUsage = null
    saveState(state)
    return
  }
  if (provider === 'pi' && ev === 'ManagedRouting') {
    session.piTurnStartedAt = session.piRouting?.startedAt || Date.now()
    session.piTurnUsage = null
    startPiPoller(session)
    saveState(state)
    return
  }
  if (provider === 'pi' && ev === 'ManagedRoute') {
    if (body.usage) recordPiUsage(session, body)
    session.piTurnUsage = null
    stopPoller(session)
    await clearStatus(session)
    if (session.channel && body.route === 'managed') {
      await post(session.channel, `🧭 *Promoted to a managed Pi run* — ${String(body.reason || 'this task benefits from planning, validation, and review').slice(0, 1000)}`)
    }
    saveState(state)
    return
  }
  if (provider === 'pi' && ev === 'ManagedPolicy') {
    saveState(state)
    return
  }
  if (provider === 'pi' && ['ManagedStatus', 'ManagedPlan', 'ManagedReview'].includes(ev)) {
    const managed = session.managed
    if (managed?.status === 'active') {
      if (managed.id !== previousManagedId) session.piTurnUsage = null
      session.piTurnStartedAt ||= managed.startedAt || Date.now()
      startPiPoller(session)
    } else {
      stopPoller(session)
      await clearStatus(session)
    }
    if (session.channel && ev === 'ManagedPlan' && body.plan && session.lastManagedPlanId !== managed?.id) {
      const plan = body.plan
      const steps = Array.isArray(plan.steps)
        ? plan.steps.slice(0, 24).map((step, index) => `${Number(step.id) || index + 1}. ${String(step.text || '').slice(0, 1000)}`).join('\n')
        : ''
      const risks = Array.isArray(plan.risks) && plan.risks.length
        ? `\n\n*Risks*\n${plan.risks.slice(0, 12).map(risk => `• ${String(risk).slice(0, 1000)}`).join('\n')}`
        : ''
      await postMd(session.channel,
        `📋 *Managed Pi plan*${plan.summary ? ` — ${String(plan.summary).slice(0, 1500)}` : ''}\n\n${steps}${risks}\n\n` +
        (body.auto ? '_Executing automatically. Use `/sab-run pause` to pause._' : '_Waiting for `/sab-run approve`._'))
      session.lastManagedPlanId = managed?.id || null
    }
    if (session.channel && ev === 'ManagedReview' && body.review?.verdict === 'fix') {
      const findings = Array.isArray(body.review.findings)
        ? body.review.findings.slice(0, 20).map(item => `• ${String(item).slice(0, 1500)}`).join('\n')
        : ''
      await postMd(session.channel, `🔎 *Managed review requested fixes*\n${findings || String(body.review.summary || 'Review found changes to make.').slice(0, 3000)}`)
    }
    if (session.channel && ev === 'ManagedReview' && body.review?.verdict === 'pass') {
      await post(session.channel, '✅ Independent managed review passed — preparing the final response…')
    }
    if (body.notice && managed?.status !== 'complete') {
      stopPoller(session)
      await clearStatus(session)
      if (session.channel) await post(session.channel, `⚠️ ${String(body.notice).slice(0, 3000)}`)
    }
    saveState(state)
    return
  }
  if (provider === 'pi' && (ev === 'Status' || ev === 'Settings')) {
    if (ev === 'Status') {
      // A post-restart native event is the first trustworthy proof that the
      // persisted Pi turn is still live. Only then may status polling and team
      // authority be restored; the old timestamp alone is not liveness proof.
      if (session.piTurnStartedAt && !piPollers.has(session.id)) startPiPoller(session)
      if (session.teamActiveTaskId) teamTurnProof.add(session.id)
    }
    if (session.channel && ev === 'Settings') await updateTopic(session)
    return
  }
  if (provider === 'pi' && ev === 'AgentStart') {
    if (session.teamActiveTaskId) teamTurnProof.add(session.id)
    if (!targetClaim && !internalTurns.has(session.id) && session.channel) beginPiTurn(session)
    return
  }

  const standby = !targetClaim && standbyForSession(state, sid)
  if (standby) {
    // A preserved native leg is deliberately dormant. A trailing hook from the
    // process just switched away from—or a manual attempt to start that leg—
    // must not create a second channel or race the active provider for input.
    stopPoller(session)
    await clearStatus(session)
    if (ev === 'SessionStart') {
      if (session.tmux) await tmuxKill(session.tmux)
      if (session.pid && pidAlive(session.pid)) { try { process.kill(session.pid) } catch {} }
      await post(standby.channel, `⚠️ Blocked a second live ${providerLabel(provider)} leg. Use ${slackCommand(standby.lineage.activeProvider, 'switch')} in this channel to activate it safely.`).catch(() => {})
    }
    session.pid = null
    saveStateNow(state)
    return
  }

  if (ev === 'SessionStart') {
    // Claude's /compact ends with a SessionStart for the same session.
    if (body.source === 'compact') claudeCompactionSignals.get(sid)?.see()
    restarting.delete(sid) // a resumed /sab-update session is up; re-enable the "ended" notice
    resurrectInFlight.delete(sid) // the wake completed; future resurrects are legitimate
    if (session.tmux) clearKillOnClose(session.tmux)
    if (session.tmux) tmuxTitle(session.tmux, session.cwd || 'sab') // initial title; updateTopic enriches it (folder · branch · model · effort)
    // A switch target is provisional until its private handoff-readiness turn
    // succeeds. Never create/rebind a Slack channel or mirror startup noise yet.
    if (targetClaim) return
    const started = await completeAuthoritativeSessionStart(session, provider, body.source)
    // A session that freshly started on its account's own login is that
    // login's launch evidence for automatic moves. Compaction and /clear start
    // no process, and a repeat start in the same terminal proves nothing new.
    if (started && !['compact', 'clear'].includes(body.source)) accountPools.noteLaunch(session)
    return
  }
  if (ev === 'UserPromptSubmit') {
    await handlePromptSubmit({ session, sid, provider, body, targetClaim })
    return
  }
  if (ev === 'PreToolUse') {
    // Stream out any prose Claude wrote before this tool call, so the channel
    // shows the turn unfolding. Clearing the status lets the poller repost the
    // live spinner below the new prose on its next tick.
    if (provider !== 'claude') return
    if (targetClaim || internalTurns.has(session.id)) return
    const previousOffset = Number(session.offset) || 0
    const previousTranscriptTurn = JSON.stringify(session.claudeTranscriptOffsetTurn || null)
    const observedAt = Number(body.observed_at) || Date.now()
    const teamTaskTurn = interimTeamTaskProviderTurn(state, session, body, observedAt)
    // An unbounded read here would pass the delivery marker of a task it couldn't place,
    // and Stop could then never find that generation's final answer.
    const older = []
    const text = session.teamActiveTaskId && !teamTaskTurn
      ? ''
      : readNewAssistantText(session, teamTaskTurn, { onSkipped: skipped => older.push(skipped) })
    if (teamTaskTurn && session.claudeTranscriptOffsetTurn?.taskId === teamTaskTurn.taskId &&
        Number(session.claudeTranscriptOffsetTurn.providerWorkGeneration) ===
          teamTaskTurn.providerWorkGeneration) {
      session.claudeTranscriptOffsetTurn.observedAt = observedAt
    }
    if ((Number(session.offset) || 0) !== previousOffset ||
        JSON.stringify(session.claudeTranscriptOffsetTurn || null) !== previousTranscriptTurn) {
      saveStateNow(state)
    }
    // Text from before a follow-up's marker isn't this generation's, but it is still the worker's.
    const shown = [...older, text].filter(Boolean).join('\n\n')
    if (shown) { clearStatusDeferred(session); await postProviderOutput(session.channel, shown) }
    const structuredForms = questionFormsFromHook(body)
    if (structuredForms.length) {
      await clearStatus(session)
      await relayQuestionForm(session, structuredForms[0], {
        source: 'structured', sequence: structuredForms, index: 0,
      })
      startPoller(session)
    }
    return
  }
  if (ev === 'Stop') {
    log('stop hook', session.id.slice(0, 8))
    if (deferFinalAcrossPendingTeamSubmission(session, provider, body)) return
    // Capture delegated-work identity before the private-turn await yields. A
    // coordinator follow-up may complete provider delivery while an older Stop
    // hook is still posting its Slack output; that older final must retain its
    // original work generation.
    const teamTaskTurn = currentTeamTaskProviderTurn(session, body)
    if (await completePrivateTurn(session, body, targetClaim)) return
    if (provider === 'codex') await finalizeCodexTurn(session, body, teamTaskTurn)
    else if (provider === 'pi') await finalizePiTurn(session, body, teamTaskTurn)
    else await finalizeTurn(session, {
      teamTaskTurn,
      deferredFinal: matchingDeferredTeamProviderFinal(session, 'claude', teamTaskTurn, body),
      observedAt: Number(body.observed_at) || Date.now(),
    })
    return
  }
  if (ev === 'SessionEnd') {
    stopPoller(session)
    await clearStatus(session)
    // The paused turn ended with its process; a marker left behind would send
    // the owner's next switch down the usage-limit path to a dormant session.
    delete session.usageLimitPause
    await failTeamTaskForSession(session, 'The worker session ended before completing its delegated task.', {
      preserveReported: true,
    })
    clearTeamInputReservation(session)
    teamTurnProof.delete(session.id)
    const failedPrivate = failPrivateTurn(session, new Error('agent session ended during a private bridge turn'), targetClaim)
    const switching = transitionForSession(state, sid)
    if (session.channel && !restarting.has(sid) && !switchingSids.has(sid) && !switching) {
      await post(session.channel, '💤 *Session ended* — write here to resume it')
    }
    clearPermissionsForPid(session.pid, 'session ended')
    session.pid = null
    if (switching?.transition.source.sid === sid && !failedPrivate && !switchingSids.has(sid) &&
        ['preflight', 'aligning'].includes(switching.transition.phase)) {
      rollbackTransition(state, switching.channel, 'source session ended before provider handoff')
      saveStateNow(state)
      await post(switching.channel, '↩️ Provider switch cancelled because the source session ended before handoff capture. The channel remains on the source leg; write here to resume it.')
      await flushTransitionQueue(switching.channel)
      return
    }
    saveState(state)
    return
  }
}

// ---- permission relay -------------------------------------------------------
const codexPermissionWaiters = new Map() // short request id → held hook response
const piPermissionWaiters = new Map() // short request id → held extension response
function closePermissionCard(request, reason) {
  web.chat.update({
    channel: request.channel, ts: request.ts,
    text: `⌛ Permission request closed (${reason})`,
    blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `⌛ *Permission request closed* — ${reason}` } }],
  }).catch(() => {})
}
// A Claude question that ends in the terminal: see claude-permission.mjs.
const permissionWatch = createPermissionWatch({
  perms: () => state.perms,
  close(rid, request) {
    delete state.perms[rid]
    saveState(state)
    log('permission ended in the terminal', rid, request.tool, '→ session pid', request.pid)
    closePermissionCard(request, 'answered or cancelled in the terminal')
  },
})
setInterval(() => permissionWatch.sweep().catch(error =>
  log('permission sweep failed', String(error?.message || error))), 3000).unref?.()
// A question open for an hour gets one reminder: see permission-reminder.mjs.
async function remindWaitingPermissions(now = Date.now()) {
  const due = duePermissionReminders(state.perms, now)
  if (!due.size) return
  // Recorded before anything is awaited, so no reminder is posted twice, not
  // by an overlapping sweep and not after a failed post.
  for (const waiting of due.values()) for (const { request } of waiting) request.remindedAt = now
  saveState(state)
  for (const [channel, waiting] of due) {
    const links = await Promise.all(waiting.map(({ request }) =>
      web.chat.getPermalink({ channel, message_ts: request.ts }).then(result => result?.permalink || null, () => null)))
    // A question answered meanwhile needs no reminder.
    const open = waiting.map((question, n) => ({ ...question, link: links[n] }))
      .filter(({ rid, request }) => state.perms[rid] === request)
    if (!open.length) continue
    await post(channel, permissionReminderText(open)).then(
      () => log('permission reminder', channel, open.map(({ rid }) => rid).join(' ')),
      error => log('permission reminder failed', channel, String(error?.data?.error || error?.message || error)))
  }
}
setInterval(() => remindWaitingPermissions().catch(error =>
  log('permission reminder sweep failed', String(error?.message || error))), 60_000).unref?.()
function clearPermissionsForPid(pid, reason = 'session ended') {
  if (!pid) return 0
  let cleared = 0
  for (const [rid, request] of Object.entries(state.perms)) {
    if (Number(request.pid) !== Number(pid)) continue
    delete state.perms[rid]
    const waiter = codexPermissionWaiters.get(rid) || piPermissionWaiters.get(rid)
    if (waiter) {
      codexPermissionWaiters.delete(rid)
      piPermissionWaiters.delete(rid)
      clearTimeout(waiter.timer)
      if (!waiter.res.writableEnded) waiter.res.end(waiter.provider === 'pi'
        ? JSON.stringify(waiter.kind === 'trust' ? { trusted: 'no', remember: false } : { behavior: 'deny', reason })
        : '{}')
    }
    closePermissionCard(request, reason)
    cleared++
  }
  if (cleared) saveState(state)
  return cleared
}
function permissionId() {
  const alphabet = 'abcdefghijkmnopqrstuvwxyz'
  let id = ''
  do {
    id = Array.from({ length: 5 }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join('')
  } while (state.perms[id])
  return id
}
async function postPermissionPrompt(channel, p) {
  const preview = String(p.input_preview || '').slice(0, 1200)
  const agent = p.provider === 'codex' ? 'Codex' : p.provider === 'pi' ? 'Pi' : 'Claude'
  const blocks = [
    { type: 'section', text: { type: 'mrkdwn', text: `🔐 *${agent} wants to use \`${escapeText(p.tool_name || 'a tool')}\`*\n${escapeText(String(p.description || '').slice(0, 600))}` } },
  ]
  if (preview) blocks.push({ type: 'section', text: { type: 'mrkdwn', text: '```' + preview + '```' } })
  blocks.push(
    {
      type: 'actions', block_id: `perm_${p.request_id}`, elements: [
        { type: 'button', style: 'primary', text: { type: 'plain_text', text: '✅ Approve' }, action_id: 'perm_allow', value: `allow:${p.request_id}` },
        { type: 'button', style: 'danger', text: { type: 'plain_text', text: '⛔ Deny' }, action_id: 'perm_deny', value: `deny:${p.request_id}` },
      ],
    },
    { type: 'context', elements: [{ type: 'mrkdwn', text: `or reply \`yes ${p.request_id}\` / \`no ${p.request_id}\`` }] },
  )
  // Return the interactive timestamp before the rate-limited status repost so
  // the permission is registered by the time its buttons become clickable.
  const r = await postSlackMessage(channel, { text: `🔐 Permission needed: ${p.tool_name}`, blocks }, { waitForBump: false })
  return r.ts
}

// Apply a verdict from a button tap or a text reply. Idempotent: unknown/expired ids are ignored.
async function applyVerdict(rid, behavior, channel, ts) {
  const req = state.perms[rid]
  if (!req) return false
  delete state.perms[rid]
  saveState(state)
  const waiter = codexPermissionWaiters.get(rid)
  const piWaiter = piPermissionWaiters.get(rid)
  if (waiter || piWaiter) {
    const held = waiter || piWaiter
    codexPermissionWaiters.delete(rid)
    piPermissionWaiters.delete(rid)
    clearTimeout(held.timer)
    if (!held.res.writableEnded) held.res.end(JSON.stringify(piWaiter
      ? held.kind === 'trust'
        ? { trusted: behavior === 'allow' ? 'yes' : 'no', remember: false }
        : { behavior }
      : codexPermissionDecision(behavior)))
  } else {
    const s = streams.get(req.pid)
    if (s) s.res.write(`data: ${JSON.stringify({ type: 'permission_verdict', request_id: rid, behavior })}\n\n`)
  }
  log('verdict', behavior, rid, '→ session pid', req.pid)
  const decided = behavior === 'allow' ? '✅ *Approved*' : '⛔ *Denied*'
  try {
    await web.chat.update({ channel: channel || req.channel, ts: ts || req.ts, text: `${decided} ${req.tool}`, blocks: [{ type: 'section', text: { type: 'mrkdwn', text: `${decided} \`${escapeText(req.tool)}\`` } }] })
  } catch {}
  return true
}

// ---- injection & resurrection ----------------------------------------------
function injectToSession(pid, text, files = [], privateContext = '', route = null) {
  const s = streams.get(pid)
  if (s) {
    const payload = s.provider === 'pi'
      ? {
          type: 'prompt', text,
          ...(files.length ? { files } : {}),
          ...(privateContext ? { privateContext } : {}),
          ...(route ? { route } : {}),
        }
      : { type: 'message', text }
    s.res.write(`data: ${JSON.stringify(payload)}\n\n`)
    return true
  }
  return false
}

function piPromptQueueItem(text, { files = [], privateContext = '', route = null } = {}) {
  return {
    text: String(text || ''), files: Array.isArray(files) ? files : [],
    privateContext: String(privateContext || ''), route,
  }
}

function queuedPromptText(value) {
  return typeof value === 'string' ? value : `${String(value?.text || '')}${String(value?.privateContext || '')}`
}

function injectQueuedPiPrompt(pid, value) {
  if (typeof value === 'string') return injectToSession(pid, value)
  return injectToSession(pid, value?.text, value?.files, value?.privateContext, value?.route)
}

function sendPiControl(session, action, value = null, timeoutMs = 15000, expectedSessionId = null) {
  if (providerOf(session) !== 'pi') return Promise.reject(new Error('not a Pi session'))
  const stream = streams.get(session.pid)
  if (!stream || stream.provider !== 'pi') return Promise.reject(new Error('Pi control stream is not connected'))
  if (!piMutableControlAllowed(stream.capabilities, action, expectedSessionId)) {
    return Promise.reject(new Error(
      'This running Pi extension predates exact-session setting controls. Run `/sab-update current` to activate the staged extension before changing model or effort.',
    ))
  }
  const requestId = crypto.randomUUID()
  const result = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      piControlWaiters.delete(requestId)
      reject(new Error(`Pi ${action} command timed out`))
    }, timeoutMs)
    piControlWaiters.set(requestId, { resolve, reject, timer })
  })
  stream.res.write(`data: ${JSON.stringify({
    type: 'control', action, value, requestId,
    ...(expectedSessionId ? { expectedSessionId } : {}),
  })}\n\n`)
  return result
}

// Rebuild the launch args for a resume: replay the original flags (so
// --dangerously-skip-permissions, --chrome, etc. are preserved), minus any
// resume/continue flags, then add --resume <id>. Sessions launched before flag
// capture fall back to the operator's usual flags (default: --dsp).
function resumeArgs(session, initialPrompt = null) {
  const withMeta = session.effort ? session : { ...session, effort: sessionMeta.get(session.id)?.effort }
  return resumeArgsFor(withMeta, {
    defaultClaudeFlags: process.env.CCS_RESUME_FLAGS || '--dangerously-skip-permissions',
    defaultCodexFlags: process.env.CCS_CODEX_RESUME_FLAGS || CODEX_DANGEROUS_FLAG,
    defaultPiFlags: process.env.CCS_PI_RESUME_FLAGS || '',
    initialPrompt,
  })
}

// /model and /effort now pop a "Change …? Yes / No" confirmation (changing either
// invalidates the prompt cache). Send the command, then confirm the highlighted
// default ("Yes") when the dialog appears; if it never appears, this is a no-op.
async function sendMenuCommand(tmux, cmd) {
  await tmuxSendCommand(tmux, cmd)
  for (let i = 0; i < 5; i++) {
    await sleep(400)
    if (/Yes, switch to|Change (effort|model) level/i.test(await tmuxCapture(tmux))) {
      await execFile('tmux', ['send-keys', '-t', tmux, 'Enter']) // confirm "Yes"
      return
    }
  }
}

// --resume is scoped to the launch dir's project slug (~/.claude/projects/<slug>/),
// so we must launch from the directory whose slug holds this session's transcript.
// The recorded cwd can drift — claude cd's into a subdir and the statusline moves
// session.cwd there — which makes --resume look under the wrong slug and fail. Find
// the dir that actually holds the transcript and re-anchor to it.
function resumeCwd(session) {
  if (providerOf(session) !== 'claude') return session.cwd
  if (session.transcript && fs.existsSync(session.transcript)) return session.cwd
  const base = path.join(process.env.HOME, '.claude', 'projects')
  try {
    for (const d of fs.readdirSync(base)) {
      const t = path.join(base, d, session.id + '.jsonl')
      if (fs.existsSync(t)) { session.transcript = t; return '/' + d.replace(/^-/, '').replace(/-/g, '/') }
    }
  } catch {}
  return session.cwd
}

// Claude Code deletes conversations idle for `cleanupPeriodDays` (30 by
// default), so a long-idle standby leg can outlive the transcript it resumes.
function claudeConversationGone(session) {
  if (providerOf(session) !== 'claude') return false
  resumeCwd(session)
  return !(session.transcript && fs.existsSync(session.transcript))
}

// A new Claude session has no conversation until its first prompt, so a
// restart's `--resume` would exit at once and strand the channel.
const NO_CONVERSATION_NOTICE = 'ℹ️ This Claude session has no conversation to resume yet, so restarting it now would strand the channel. Send it a first message, then try again. Nothing was changed.'

// sid → ts of a resurrect currently materializing. Guards against stacked spawns:
// messages that arrive while claude is still starting used to trigger fresh spawns
// (and fresh "Waking…" posts) every time. Cleared by SessionStart, or after 90s.
const resurrectInFlight = new Map()
const abandonedResumeTmux = new Set()

function abandonResumeTmux(tmuxName) {
  abandonedResumeTmux.add(tmuxName)
  const timer = setTimeout(() => abandonedResumeTmux.delete(tmuxName), 2 * 60 * 1000)
  timer.unref?.()
}

function claudeStartupStatusPath(tmuxName) {
  const dir = path.join(CONFIG_DIR, 'runtime')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(dir, 0o700) } catch {}
  const file = path.join(dir, `resume-${tmuxName}.exit`)
  try { fs.unlinkSync(file) } catch {}
  fs.writeFileSync(`${file}.armed`, '', { mode: 0o600 })
  return file
}

function readClaudeStartupExit(file) {
  try {
    const value = Number(fs.readFileSync(file, 'utf8').trim())
    return Number.isInteger(value) && value >= 0 && value <= 255 ? value : null
  } catch { return null }
}

function removeClaudeStartupStatus(file) {
  if (!file) return
  try { fs.unlinkSync(file) } catch {}
  try { fs.unlinkSync(`${file}.armed`) } catch {}
}

async function completeClaudeResumeReadiness(session, tmuxName, startupStatusPath) {
  const nodeId = nodeIdForSession(session)
  return waitForClaudeResumeClaim(session, {
    expectedTmux: tmuxName,
    tmuxAlive: name => executionNodes.tmuxAlive(nodeId, name),
    pidAlive,
    validTmuxClaim,
    readExitCode: () => readClaudeStartupExit(startupStatusPath),
  })
}

// Terminals resumed without a word in their channel. Failures still post there.
const quietResumes = new Set()
async function resurrect(session, text, { quiet = false } = {}) {
  const inflight = resurrectInFlight.get(session.id)
  if (inflight && Date.now() - inflight < 90000) return // already waking; message is queued
  resurrectInFlight.set(session.id, Date.now())
  let up = false
  let lastResumeError = null
  let lastTmuxName = null
  try {
    if (accountPools.enabled) {
      try { accountPools.assertLaunchAllowed(session) }
      catch { return post(session.channel, '🔐 Account policy blocks this resume. Select a permitted account with `/sab-account <email|key>` first; queued messages remain queued and no provider was launched.') }
    }
    const anchored = resumeCwd(session)
    if (anchored !== session.cwd) { log('resume cwd re-anchored', session.id.slice(0, 8), session.cwd, '→', anchored); session.cwd = anchored; saveState(state) }
    const provider = providerOf(session)
    // Claude Code scopes --resume to the cwd's project, so the folder must exist at
    // its original path. If it's gone (e.g. a deleted worktree), recreate it empty —
    // the transcript in ~/.claude/projects survives, so the conversation resumes.
    if (!fs.existsSync(session.cwd)) {
      try {
        fs.mkdirSync(session.cwd, { recursive: true })
        await post(session.channel, `⚠️ Folder \`${session.cwd}\` was gone — recreated it empty and resuming there. The conversation is intact; files from the original folder are not.`)
      } catch (e) {
        const manual = provider === 'codex' ? `codex resume ${session.id}`
          : provider === 'pi' ? `pi --session ${session.id}`
            : `claude --resume ${session.id}`
        return post(session.channel, `❌ Can't resume — folder \`${session.cwd}\` is gone and couldn't be recreated (${e?.code || e}). The transcript is preserved; resume manually with \`${manual}\` from a valid directory.`)
      }
    }
    if (!quiet) await post(session.channel, '⏳ *Waking this session up on the Mac…*')
    // No provider receives queued input through launch argv. Codex's exact-tmux
    // hookless adoption makes an idle resume discoverable without starting the
    // turn, after which the shared ordered drain owns every queued prompt.
    const args = resumeArgs(session)
    // Start headlessly and verify that the tmux-owned provider materializes.
    for (let attempt = 1; attempt <= 2; attempt++) {
      const tmuxName = `sab-res-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
      if (quiet) { quietResumes.delete(lastTmuxName); quietResumes.add(tmuxName) }
      lastTmuxName = tmuxName
      const startupStatusPath = provider === 'claude' ? claudeStartupStatusPath(tmuxName) : null
      session.tmux = tmuxName
      saveState(state)
      const nodeId = nodeIdForSession(session)
      try {
        await executionNodes.spawn(nodeId, {
          cwd: session.cwd,
          args,
          title: `sab ${path.basename(session.cwd)} (resumed)`,
          tmuxName,
          autoConsent: provider === 'claude',
          account: ['claude', 'codex'].includes(provider) ? session.account : null,
          accountKind: provider === 'claude' ? session.accountKind : null,
          accountPool: accountPools.enforcing,
          provider,
          startupStatusPath,
        })
      } catch (error) {
        lastResumeError = error
        removeClaudeStartupStatus(startupStatusPath)
        log(`${providerLabel(provider)} resume spawn failed`, session.id.slice(0, 8), tmuxName,
          String(error?.message || error))
        continue
      }
      if (provider === 'claude') {
        try {
          await completeClaudeResumeReadiness(session, tmuxName, startupStatusPath)
          up = true
          removeClaudeStartupStatus(startupStatusPath)
          return
        } catch (error) {
          up = false
          // The terminal is removed below, so name what it was waiting at now.
          const question = claudeStartupQuestion(await tmuxCapture(tmuxName).catch(() => ''))
          lastResumeError = question ? new Error(`${error?.message || error}; it was waiting at its question “${question}”`) : error
          log('Claude resume readiness failed', session.id.slice(0, 8), tmuxName,
            String(lastResumeError?.message || lastResumeError))
          abandonResumeTmux(tmuxName)
          await tmuxKill(tmuxName).catch(() => {})
          removeClaudeStartupStatus(startupStatusPath)
          if (session.tmux === tmuxName) session.pid = null
          continue
        }
      }
      for (let i = 0; i < 24 && !up; i++) { await sleep(500); up = await executionNodes.tmuxAlive(nodeId, tmuxName) }
      if (up) {
        if (provider === 'codex') {
          try {
            await completeCodexResumeReadiness(session, 'session resurrection')
          } catch (error) {
            log('Codex resume readiness failed', session.id.slice(0, 8), tmuxName, String(error?.message || error))
            up = false
            await tmuxKill(tmuxName).catch(() => {})
            continue
          }
        }
        return // SessionStart or the exact-tmux fallback completed the wake
      }
      log('spawn did not materialize', { attempt, tmuxName })
      await execFile('pkill', ['-f', tmuxName]).catch(() => {}) // kill the failed young instance
    }
    if (session.tmux === lastTmuxName) {
      session.tmux = null
      session.pid = null
    }
    if (session.channel && state.channels?.[session.channel] === session.id &&
        state.channelTmux?.[session.channel] === lastTmuxName) {
      delete state.channelTmux[session.channel]
    }
    clearTeamInputReservation(session)
    saveStateNow(state)
    const detail = String(lastResumeError?.message || 'the provider exited before establishing its lifecycle identity').slice(0, 500)
    await post(session.channel,
      `⚠️ *The provider process did not initialize* — ${detail}. I cleaned up and retried without luck. ` +
      'The message remains queued; send another message after correcting or updating the provider to retry.')
  } finally {
    if (!up) {
      resurrectInFlight.delete(session.id)
      quietResumes.delete(lastTmuxName)
    }
  }
}
const pendingBySid = new Map()

async function adoptHooklessCodexResume(session, claim, reason) {
  if (session.tmux !== claim.tmux || !(await tmuxAlive(claim.tmux))) {
    throw new Error('replacement Codex tmux changed before adoption')
  }
  if (!(claim.pid && pidAlive(claim.pid) && await validTmuxClaim(claim.pid, claim.tmux))) {
    throw new Error('replacement Codex process failed final ancestry validation')
  }
  if (session.pid && pidAlive(session.pid)) return false // native SessionStart won the race

  // This is the same durable identity mutation performed by onHook after a
  // native SessionStart, but sourced from a verified descendant of the exact
  // replacement tmux. Codex resume can remain idle without emitting that hook.
  if (!applyHooklessCodexClaim(state, session, claim)) return false
  restarting.delete(session.id)
  resurrectInFlight.delete(session.id)
  clearKillOnClose(claim.tmux)
  tmuxTitle(claim.tmux, session.cwd || 'sab')
  saveStateNow(state)
  log('adopted hookless Codex resume', session.id.slice(0, 8), 'pid', claim.pid, 'tmux', claim.tmux, reason)
  await completeAuthoritativeSessionStart(session, 'codex', 'resume')
  return true
}

async function completeCodexResumeReadiness(session, reason) {
  const claim = await waitForCodexResumeClaim(session, {
    tmuxAlive,
    pidAlive,
    findCodexPid: tmux => tmuxCodexProcessPid(tmux, { execFile }),
    validTmuxClaim,
    sleep,
  })
  if (claim.source === 'process-tree') await adoptHooklessCodexResume(session, claim, reason)
  return claim
}

async function recoverHooklessCodexResumes() {
  for (const session of hooklessAuthoritativeCodexSessions(state)) {
    try {
      if (!(await tmuxAlive(session.tmux))) continue
      const pid = await tmuxCodexProcessPid(session.tmux, { execFile })
      if (!(pid && pidAlive(pid) && await validTmuxClaim(pid, session.tmux))) continue
      await adoptHooklessCodexResume(session, { source: 'process-tree', pid, tmux: session.tmux }, 'daemon boot')
    } catch (error) {
      log('hookless Codex boot recovery failed', session.id.slice(0, 8), String(error?.message || error))
    }
  }
}

function waitForPrivateTurn(map, key, timeoutMs = 5 * 60000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      map.delete(key)
      reject(new Error('private bridge turn timed out'))
    }, timeoutMs)
    map.set(key, { resolve, reject, timer })
  })
}

async function capturePrivateTurn(session, prompt) {
  if (!session?.tmux || !(await tmuxAlive(session.tmux))) throw new Error('source terminal is unavailable')
  const result = waitForPrivateTurn(internalTurns, session.id)
  rememberInjected(session.id, prompt)
  try {
    if (providerOf(session) === 'pi') {
      if (!injectToSession(session.pid, prompt, [], '', 'native')) throw new Error('Pi control stream is unavailable')
    } else await tmuxPaste(session.tmux, prompt)
  }
  catch (error) {
    const waiter = internalTurns.get(session.id)
    if (waiter) { clearTimeout(waiter.timer); internalTurns.delete(session.id); waiter.reject(error) }
  }
  return result
}

async function captureTargetValidation(transition, prompt) {
  if (!transition?.target?.tmux || !(await tmuxAlive(transition.target.tmux))) throw new Error('target tmux session is unavailable')
  const result = waitForPrivateTurn(targetValidationWaiters, transition.id)
  result.catch(() => {}) // cancellation below is handled through this function
  if (transition.target.sid) rememberInjected(transition.target.sid, prompt)
  try {
    await submitTargetValidation(transition.target.provider, {
      waitForClaim: () => waitForTargetSessionClaim(transition, { sleepFn: sleep }),
      inject: async () => {
        if (transition.target.provider !== 'pi') return tmuxPaste(transition.target.tmux, prompt)
        const target = state.sessions[transition.target.sid]
        rememberInjected(transition.target.sid, prompt)
        if (!target || !injectToSession(target.pid, prompt, [], '', 'native')) throw new Error('Pi target control stream is unavailable')
      },
    })
  }
  catch (error) {
    const waiter = targetValidationWaiters.get(transition.id)
    if (waiter) { clearTimeout(waiter.timer); targetValidationWaiters.delete(transition.id); waiter.reject(error) }
    throw error
  }
  return result
}

async function waitForTargetInputReady(channel, transition, timeoutMs = 5 * 60000) {
  const startedAt = Date.now()
  let trustNoticeSent = false
  let startupNoticeSent = false
  while (Date.now() - startedAt < timeoutMs) {
    if (!transition?.target?.tmux || !(await tmuxAlive(transition.target.tmux))) {
      throw new Error(`${providerLabel(transition.target.provider)} target tmux session ended during startup`)
    }
    if (transition.target.provider === 'pi' && transition.target.sid) {
      const target = state.sessions[transition.target.sid]
      if (target?.pid && streams.get(target.pid)?.provider === 'pi') return
    }
    const pane = await tmuxCapture(transition.target.tmux)
    const startup = targetStartupState(transition.target.provider, pane)
    if (startup === 'ready') return
    if (startup === 'update') {
      throw new Error('Codex opened its interactive update chooser despite SAB startup suppression. Run `codex update` on the Mac, then retry the provider switch.')
    }
    if (startup === 'trust' && !trustNoticeSent) {
      trustNoticeSent = true
      try {
        await openTmuxTerminal(transition.target.tmux)
        await post(channel, `🔐 ${providerLabel(transition.target.provider)} needs a local trust decision, so I opened its terminal. Approve it there; the bridge will continue automatically.`)
      } catch (error) {
        await post(channel, `🔐 ${providerLabel(transition.target.provider)} needs a local trust decision, but its terminal could not be opened: ${String(error?.message || error).slice(0, 300)}`)
      }
    } else if (!startupNoticeSent && Date.now() - startedAt >= 15000) {
      startupNoticeSent = true
      await post(channel, `⏳ Waiting for the ${providerLabel(transition.target.provider)} input surface before private validation…`)
    }
    await sleep(500)
  }
  throw new Error(`${providerLabel(transition.target.provider)} target did not become ready for private validation`)
}

function auxiliaryEnv() {
  return sanitizedAuxiliaryEnv(process.env)
}

function runWithInput(bin, args, { cwd, input, timeout = 180000, maxBuffer = 2 << 20 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env: auxiliaryEnv(), stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = '', stderr = '', size = 0, settled = false, timer = null
    const finish = (error, value) => {
      if (settled) return
      settled = true; clearTimeout(timer)
      if (error) reject(error); else resolve(value)
    }
    const collect = target => chunk => {
      size += chunk.length
      if (size > maxBuffer) { child.kill(); finish(new Error('instruction proposal output exceeded its limit')); return }
      if (target === 'out') stdout += chunk
      else stderr += chunk
    }
    child.stdout.on('data', collect('out'))
    child.stderr.on('data', collect('err'))
    child.stdin.on('error', error => finish(error))
    child.on('error', error => finish(error))
    child.on('close', code => code === 0
      ? finish(null, stdout.trim())
      : finish(new Error((stderr || stdout || `agent exited ${code}`).trim().slice(0, 1000))))
    timer = setTimeout(() => {
      child.kill()
      finish(new Error(`instruction proposal agent timed out after ${Math.round(timeout / 1000)} seconds`))
    }, timeout)
    child.stdin.end(input)
  })
}

async function generateInstructionProposal(preflight, provider) {
  if (preflight.kind === 'agents_only' && !preflight.oversize) return deterministicWrapperPatch(preflight)
  fs.mkdirSync(CONFIG_DIR, { recursive: true })
  const neutralCwd = fs.mkdtempSync(path.join(CONFIG_DIR, 'instruction-agent-'))
  try {
    fs.chmodSync(neutralCwd, 0o700)
    const prompt = instructionDocumentsPrompt(preflight)
    const timeout = instructionProposalTimeout(process.env)
    const output = provider === 'codex'
      ? await runWithInput(codexBin(), ['exec', '--sandbox', 'read-only', '--ephemeral', '--color', 'never', '--skip-git-repo-check', '-'], {
        cwd: neutralCwd, input: prompt, timeout,
      })
      : provider === 'pi'
        ? await runWithInput(piBin(), ['--print', '--no-tools', '--no-session', '--no-context-files'], {
          cwd: neutralCwd, input: prompt, timeout,
        })
        : await runWithInput(claudeBin(), [
          '--print', '--permission-mode', 'plan', '--disallowedTools', 'Bash,Edit,Write,NotebookEdit',
          '--no-session-persistence',
        ], { cwd: neutralCwd, input: prompt, timeout })
    const documents = buildInstructionDocuments(parseInstructionDocuments(output))
    return await buildInstructionPatch(preflight, documents, { tempRoot: CONFIG_DIR })
  } finally {
    fs.rmSync(neutralCwd, { recursive: true, force: true })
  }
}

async function validateInstructionPatchResult(preflight, patch) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true })
  const temp = fs.mkdtempSync(path.join(CONFIG_DIR, 'instruction-check-'))
  try {
    await execFile('git', ['init', '--quiet', temp])
    for (const file of [preflight.agents, preflight.claude]) {
      if (file?.exists && file.content != null) fs.writeFileSync(path.join(temp, file.name), file.content, { mode: 0o600 })
    }
    const patchFile = path.join(temp, 'proposal.patch')
    fs.writeFileSync(patchFile, patch, { mode: 0o600 })
    await execFile('git', ['-C', temp, 'apply', '--whitespace=nowarn', patchFile])
    return validateInstructionResult(temp)
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

function switchBlockReason(session, channel, { allowCurrentTransition = false } = {}) {
  if (!allowCurrentTransition && activeTransition(channel)) return 'A provider switch is already in progress in this channel.'
  if (!(session?.pid && pidAlive(session.pid) && session.tmux)) return 'Wake the session first; provider switching requires an active, idle source.'
  if (pollers.has(session.id) || codexPollers.has(session.id) || piPollers.has(session.id)) return 'Wait for the current agent turn to finish before switching providers.'
  if (qforms.has(session.id)) return 'Answer or dismiss the open question before switching providers.'
  if (hasPendingPerm(session)) return 'Resolve the open permission request before switching providers.'
  if (internalTurns.has(session.id)) return 'The bridge is already running a private maintenance turn.'
  if (teamCompactions.busy(session)) return 'Wait for the bridge to finish compacting this conversation before switching providers.'
  return null
}

function instructionSummary(preflight) {
  if (preflight.kind === 'aligned') return '✅ `AGENTS.md` is canonical and `CLAUDE.md` already references it.'
  if (preflight.kind === 'none') return 'ℹ️ No root `AGENTS.md` or `CLAUDE.md`; nothing to align.'
  if (preflight.kind === 'non_git') return '⚠️ Non-Git folder; automatic instruction alignment is disabled.'
  if (preflight.reason) return `⚠️ ${preflight.reason}. You may switch without changing instructions.`
  if (preflight.oversize) return `📝 \`AGENTS.md\` exceeds Codex's ${32 * 1024}-byte project budget; the bridge can propose a compact reconciliation.`
  if (preflight.kind === 'agents_only') return '📝 `CLAUDE.md` is missing; the bridge can add a thin wrapper pointing to `AGENTS.md`.'
  if (preflight.kind === 'claude_only') return '📝 Only `CLAUDE.md` exists; the bridge can propose a canonical `AGENTS.md` plus a thin Claude wrapper.'
  return '📝 `AGENTS.md` and `CLAUDE.md` diverge; the bridge can propose a reviewed reconciliation.'
}

function scheduleSwitchPreviewExpiry(channel, transitionId, expectedUpdatedAt) {
  setTimeout(async () => {
    const lineage = lineageFor(state, channel)
    const transition = lineage?.transition
    if (!transition || transition.id !== transitionId || transition.phase !== 'preflight' || transition.updatedAt !== expectedUpdatedAt) return
    rollbackTransition(state, channel, 'provider switch preview expired')
    saveStateNow(state)
    await post(channel, '⌛ Provider-switch preview expired; the source remains active.').catch(() => {})
    await flushTransitionQueue(channel)
  }, 30 * 60000)
}

async function beginProviderSwitch(channel, source, {
  replaceMissing = false, targetProvider = null, expectedSessionId = null,
} = {}) {
  const blocker = switchBlockReason(source, channel)
  if (blocker) return post(channel, `⚠️ ${blocker}`)
  if (!(await tmuxAlive(source.tmux))) return post(channel, '⚠️ The source terminal is gone. Write a message to resume it, then retry the switch.')
  if ((expectedSessionId && source.id !== expectedSessionId) ||
      state.sessions?.[expectedSessionId || source.id] !== source || source.channel !== channel ||
      state.channels?.[channel] !== (expectedSessionId || source.id)) {
    return post(channel, '⚠️ The channel changed provider or session while the switch was being checked. No action was taken; run `/sab-status` and retry from fresh controls.')
  }
  const lineage = ensureLineage(state, channel, source)
  targetProvider ||= defaultSwitchTarget(providerOf(source))
  if (!PROVIDERS.includes(targetProvider) || targetProvider === providerOf(source)) {
    return post(channel, `❌ Choose a different target provider: ${PROVIDERS.filter(name => name !== providerOf(source)).join(' · ')}`)
  }
  const savedTargetSid = lineage.legs[targetProvider]
  const savedTarget = savedTargetSid ? state.sessions[savedTargetSid] : null
  const savedTargetGone = !!savedTarget && claudeConversationGone(savedTarget)
  if (savedTargetSid && (!savedTarget || savedTargetGone) && !replaceMissing) {
    const problem = savedTarget
      ? 'can no longer be resumed because Claude Code has deleted its conversation'
      : 'is missing from bridge state'
    return post(channel, `⚠️ The saved ${providerLabel(targetProvider)} leg \`${savedTargetSid.slice(0, 8)}\` ${problem}. Run \`${slackCommand(providerOf(source), 'switch')} ${targetProvider} new\` to explicitly replace it with a new native leg.`)
  }
  if (savedTargetSid && (!savedTarget || savedTargetGone) && replaceMissing) {
    if (savedTarget) delete state.sessions[savedTargetSid]
    lineage.legs[targetProvider] = null
    saveStateNow(state)
  }
  const targetSession = lineage.legs[targetProvider] ? state.sessions[lineage.legs[targetProvider]] : null
  if (targetSession?.pid && pidAlive(targetSession.pid)) {
    return post(channel, `⚠️ The standby ${providerLabel(targetProvider)} leg is unexpectedly live. End it before switching.`)
  }
  const launch = switchTargetLaunch(targetProvider, targetSession, process.env)
  const transition = beginTransition(state, channel, source, {
    targetFlags: launch.effectiveFlags, targetKind: launch.kind, targetProvider,
  })
  transition.target.args = launch.args
  const preflight = inspectInstructions(source.cwd)
  transition.instructions = {
    kind: preflight.kind, root: preflight.root, rootBytes: preflight.rootBytes || 0,
    reason: preflight.reason || null, fingerprints: preflight.fingerprints || null,
  }
  saveStateNow(state)
  const settings = targetSession
    ? `resume native leg \`${targetSession.id.slice(0, 8)}\` · model \`${targetSession.model || readModel(targetSession) || 'default'}\` · effort \`${targetSession.effort || 'default'}\``
    : 'create a new native leg'
  const flags = launch.effectiveFlags.length ? launch.effectiveFlags.join(' ') : '(none)'
  const text = `🔀 *Switch ${providerLabel(providerOf(source))} → ${providerLabel(targetProvider)}?*\n` +
    `Target: ${settings}\nLaunch flags: \`${flags}\`\n${instructionSummary(preflight)}\n` +
    '_The current provider remains active until a private handoff is safely captured._'
  scheduleSwitchPreviewExpiry(channel, transition.id, transition.updatedAt)
  try {
    return await postSlackMessage(channel, {
      text,
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }, ...switchActionBlocks(transition, preflight)],
    })
  } catch (error) {
    if (activeTransition(channel)?.id === transition.id) {
      rollbackTransition(state, channel, 'provider switch preview delivery failed')
      saveStateNow(state)
    }
    throw error
  }
}

function transitionPreflight(transition) {
  const current = inspectInstructions(transition.instructions?.root || state.sessions[transition.source.sid]?.cwd)
  return current
}

async function proposeInstructionAlignment(channel, lineage, transition) {
  setTransitionPhase(lineage, 'aligning')
  saveStateNow(state)
  await post(channel, '🧭 Preparing a read-only instruction reconciliation proposal…')
  const preflight = transitionPreflight(transition)
  if (!preflight.safeToPropose || !fingerprintsMatch({ root: preflight.root, fingerprints: transition.instructions.fingerprints })) {
    throw new Error(preflight.reason || 'instruction files changed since the switch preview')
  }
  const progressStartedAt = Date.now()
  const progress = setInterval(() => {
    const current = activeTransition(channel)
    if (!current || current.id !== transition.id || current.phase !== 'aligning') return
    post(channel, instructionProgressText(Date.now() - progressStartedAt)).catch(() => {})
  }, 60000)
  progress.unref?.()
  let patch
  try {
    patch = await generateInstructionProposal(preflight, transition.source.provider)
  } finally {
    clearInterval(progress)
  }
  const checked = validateInstructionPatch(patch, preflight)
  await validateInstructionPatchResult(preflight, checked.patch)
  transition.instructions.proposal = writeInstructionProposal(CONFIG_DIR, channel, transition.id, checked.patch)
  transition.instructions.proposal.touched = checked.touched
  transition.instructions.proposedAt = Date.now()
  setTransitionPhase(lineage, 'preflight')
  saveStateNow(state)
  scheduleSwitchPreviewExpiry(channel, transition.id, transition.updatedAt)
  const shown = checked.patch.length > 2600 ? checked.patch.slice(0, 2600) + '\n… (full proposal attached below)' : checked.patch
  const text = `📝 *Instruction reconciliation proposal*\n\`\`\`diff\n${shown}\`\`\`\n_Apply leaves these changes uncommitted for normal review._`
  await postSlackMessage(channel, {
    text: 'Instruction reconciliation proposal ready.',
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: text.slice(0, 2950) } },
      ...switchActionBlocks(transition, preflight, 'proposal'),
    ],
  })
  if (checked.patch.length > 2600) await postMd(channel, `*Full instruction proposal*\n\n\`\`\`diff\n${checked.patch}\`\`\``)
}

async function applyInstructionProposal(transition) {
  const before = { root: transition.instructions.root, fingerprints: transition.instructions.fingerprints }
  if (!fingerprintsMatch(before)) throw new Error('instruction files changed after the proposal; refusing to apply a stale patch')
  const patch = readInstructionProposal(transition.instructions.proposal)
  const preflight = inspectInstructions(transition.instructions.root)
  validateInstructionPatch(patch, preflight)
  await validateInstructionPatchResult(preflight, patch)
  await execFile('git', ['-C', preflight.root, 'apply', '--check', '--whitespace=nowarn', transition.instructions.proposal.path])
  await execFile('git', ['-C', preflight.root, 'apply', '--whitespace=nowarn', transition.instructions.proposal.path])
  validateInstructionResult(preflight.root)
  transition.instructions.appliedAt = Date.now()
}

async function flushTransitionQueue(channel) {
  const lineage = lineageFor(state, channel)
  while (lineage?.pendingDelivery?.length) {
    const item = lineage.pendingDelivery[0]
    try {
      if (item.kind === 'attachments') await handleAttachments(channel, item.caption, item.files, null, item.request)
      else await handleSlackMessage(channel, item.text, null, item.request)
    } catch (error) {
      log('queued switch delivery failed', channel, String(error))
      break
    }
    lineage.pendingDelivery.shift()
    saveStateNow(state)
  }
}

async function rollbackProviderSwitch(channel, lineage, transition, error) {
  try { setTransitionPhase(lineage, 'rolling_back', { error: String(error?.message || error).slice(0, 500) }); saveStateNow(state) } catch {}
  const waiter = targetValidationWaiters.get(transition.id)
  if (waiter) { clearTimeout(waiter.timer); targetValidationWaiters.delete(transition.id); waiter.reject(new Error('provider switch rolled back')) }
  if (transition.target.tmux) await tmuxKill(transition.target.tmux)
  const target = transition.target.sid ? state.sessions[transition.target.sid] : null
  if (target) {
    stopPoller(target); clearPermissionsForPid(target.pid, 'provider switch rolled back')
    if (target.pid && pidAlive(target.pid)) { try { process.kill(target.pid) } catch {} }
    target.pid = null; target.channel = null
  }
  const source = rollbackTransition(state, channel, error?.message || error)
  switchingSids.delete(transition.source.sid)
  saveStateNow(state)
  await post(channel, `↩️ *Provider switch rolled back* — ${String(error?.message || error).slice(0, 300)}. The ${providerLabel(transition.source.provider)} leg remains authoritative.`)
  if (lineage.pendingDelivery?.length) await flushTransitionQueue(channel)
  else if (source && !(source.pid && pidAlive(source.pid))) await resurrect(source)
}

async function runProviderSwitch(channel, lineage, transition, { applyProposal = false } = {}) {
  try {
    const source = state.sessions[transition.source.sid]
    let blocker = switchBlockReason(source, channel, { allowCurrentTransition: true })
    if (!blocker) { await sleep(500); blocker = switchBlockReason(source, channel, { allowCurrentTransition: true }) }
    if (blocker) throw new Error(blocker)
    const poolTarget = transition.target.sid ? state.sessions[transition.target.sid] : null
    accountPools.assertProviderLaunchAllowed(channel, transition.target.provider, poolTarget?.account || null, poolTarget?.accountKind || null)
    if (applyProposal) {
      await applyInstructionProposal(transition)
      await post(channel, '✅ Instruction proposal applied as uncommitted repository changes.')
    }
    setTransitionPhase(lineage, 'handoff')
    saveStateNow(state)
    await post(channel, `🧳 Capturing a private ${providerLabel(transition.source.provider)} handoff…`)
    if (!source || !(source.pid && pidAlive(source.pid))) throw new Error('source session ended before handoff capture')
    const handoffText = await capturePrivateTurn(source, handoffPrompt({
      sourceProvider: transition.source.provider,
      targetProvider: transition.target.provider,
      latestUserIntent: `Switch this Slack session to ${providerLabel(transition.target.provider)} and continue the current task.`,
    }))
    const handoff = writeHandoff(CONFIG_DIR, channel, lineage.generation + 1, handoffText)
    setTransitionPhase(lineage, 'handoff_ready', { handoff })
    saveStateNow(state)

    switchingSids.add(source.id)
    stopPoller(source); await clearStatus(source); await clearQuestionForm(source)
    clearPermissionsForPid(source.pid, 'switching provider')
    if (source.tmux) await tmuxKill(source.tmux)
    if (source.pid && pidAlive(source.pid)) { try { process.kill(source.pid) } catch {} }
    source.pid = null

    const tmuxName = `sab-switch-${transition.id.replace(/[^A-Za-z0-9]/g, '').slice(0, 18)}`
    transition.target.tmux = tmuxName
    const existingTarget = transition.target.sid ? state.sessions[transition.target.sid] : null
    if (existingTarget) existingTarget.tmux = tmuxName
    setTransitionPhase(lineage, 'target_starting')
    saveStateNow(state)
    await post(channel, `🚀 Starting the ${providerLabel(transition.target.provider)} leg for private validation…`)
    const nodeId = nodeIdForSession(source)
    accountPools.assertProviderLaunchAllowed(channel, transition.target.provider, existingTarget?.account || null, existingTarget?.accountKind || null)
    await executionNodes.spawn(nodeId, {
      cwd: source.cwd,
      args: transition.target.args,
      title: `sab ${path.basename(source.cwd)} (${providerCommand(transition.target.provider)})`,
      tmuxName,
      autoConsent: transition.target.provider === 'claude',
      account: ['claude', 'codex'].includes(transition.target.provider) ? existingTarget?.account : null,
      accountKind: transition.target.provider === 'claude' ? existingTarget?.accountKind : null,
      accountPool: accountPools.enforcing,
      provider: transition.target.provider,
    })
    let up = false
    for (let i = 0; i < 40 && !up; i++) { await sleep(500); up = await executionNodes.tmuxAlive(nodeId, tmuxName) }
    if (!up) throw new Error('target provider did not initialize')
    await waitForTargetInputReady(channel, transition)
    setTransitionPhase(lineage, 'target_validating')
    saveStateNow(state)
    const content = readHandoff(handoff)
    const reply = await captureTargetValidation(transition, targetBootstrapPrompt({
      sourceProvider: transition.source.provider,
      targetProvider: transition.target.provider,
      handoff: content,
      handoffPath: handoff.path,
    }))
    validateBootstrapReply(reply)
    const target = transition.target.sid ? state.sessions[transition.target.sid] : null
    if (!target || providerOf(target) !== transition.target.provider || !(target.pid && pidAlive(target.pid))) {
      throw new Error('target did not establish a valid native session')
    }
    setTransitionPhase(lineage, 'committing')
    saveStateNow(state)
    commitTransition(state, channel, target)
    if (target.tmux) state.channelTmux[channel] = target.tmux
    artifactGrants.revoke({ sessionId: source.id, channelId: channel, provider: providerOf(source) })
    saveStateNow(state)
    switchingSids.delete(source.id)
    await updateTopic(target)
    await post(channel, `✅ *Switched to ${providerLabel(providerOf(target))}* — native session \`${target.id.slice(0, 8)}\` is now active. The ${providerLabel(providerOf(source))} leg is preserved as standby.`)
    await flushTransitionQueue(channel)
  } catch (error) {
    log('provider switch failed', transition.id, String(error?.stack || error))
    await rollbackProviderSwitch(channel, lineage, transition, error)
  }
}

async function handleProviderSwitchAction(channel, transitionId, action) {
  const lineage = lineageFor(state, channel)
  const transition = lineage?.transition
  if (!transition || transition.id !== transitionId) return post(channel, '⌛ This provider-switch action is stale.')
  if (transition.phase !== 'preflight') return post(channel, `⏳ This switch is already in its \`${transition.phase}\` phase.`)
  if (action === 'cancel') {
    rollbackTransition(state, channel, 'cancelled by owner')
    saveStateNow(state)
    await post(channel, '✋ Provider switch cancelled; nothing was stopped or changed.')
    return flushTransitionQueue(channel)
  }
  if (action === 'align') {
    try { return await proposeInstructionAlignment(channel, lineage, transition) }
    catch (error) {
      rollbackTransition(state, channel, error?.message || error)
      saveStateNow(state)
      await post(channel, `❌ Instruction proposal failed safely: ${String(error?.message || error).slice(0, 400)}. No files were changed.`)
      return flushTransitionQueue(channel)
    }
  }
  if (action === 'apply' && !transition.instructions?.proposal) return post(channel, '⚠️ No instruction proposal is available to apply.')
  if (!['apply', 'continue'].includes(action)) return
  await runProviderSwitch(channel, lineage, transition, { applyProposal: action === 'apply' })
}

async function recoverProviderSwitches() {
  for (const [channel, lineage] of Object.entries(state.lineages || {})) {
    const transition = lineage.transition
    if (!transition) continue
    const alive = transition.target.tmux ? await tmuxAlive(transition.target.tmux) : false
    const decision = recoveryDecision(transition, { targetTmuxAlive: alive })
    if (decision.killTargetTmux) await tmuxKill(decision.targetTmux)
    const target = transition.target.sid ? state.sessions[transition.target.sid] : null
    if (target) { target.pid = null; target.channel = null }
    const source = rollbackTransition(state, channel, 'daemon restarted during provider switch')
    saveStateNow(state)
    await post(channel, `↩️ Recovered an interrupted provider switch. ${providerLabel(transition.source.provider)} remains authoritative; the provisional target was discarded.`).catch(() => {})
    if (lineage.pendingDelivery?.length) await flushTransitionQueue(channel)
    else if (source && !(source.pid && pidAlive(source.pid)) && ['target_starting', 'target_validating', 'committing', 'rolling_back'].includes(transition.phase)) {
      await resurrect(source).catch(error => log('switch recovery resume failed', String(error)))
    }
  }
  for (const [channel, lineage] of Object.entries(state.lineages || {})) {
    if (lineage.pendingDelivery?.length) await flushTransitionQueue(channel)
  }
}

async function updateProviderCli(provider) {
  const before = await agentVersion(provider)
  let note = ''
  try {
    const bin = provider === 'codex' ? codexBin() : provider === 'pi' ? piBin() : claudeBin()
    const updateArgs = provider === 'pi' ? ['update', 'self'] : ['update']
    const { stdout, stderr } = await execFile(bin, updateArgs, { timeout: 180000 })
    note = (stdout + '\n' + stderr).split('\n').map(s => s.trim()).filter(Boolean).pop() || ''
  } catch (e) { note = `error: ${e?.stderr?.trim() || e?.message || e}` }
  if (provider === 'codex') codexModelCache = { key: null, list: [] }
  else if (provider === 'claude') modelCache = { key: null, list: [] }
  const after = await agentVersion(provider)
  const ver = before !== after ? `updated \`${before}\` → \`${after}\``
    : /error|fail/i.test(note) ? `⚠️ update check failed — staying on \`${after}\` (${note.slice(0, 120)})`
    : `already on the latest (\`${after}\`)`
  return { provider, before, after, note, summary: ver, failed: /error|fail/i.test(note) }
}

function scheduleUpdateGuardCleanup(sessionOrId, expectedOwner = null) {
  const capturedOwner = expectedOwner || sessionInputFenceOwners.get(
    typeof sessionOrId === 'string' ? sessionOrId : sessionOrId?.id,
  ) || null
  const timer = setTimeout(() => {
    const sessionId = typeof sessionOrId === 'string' ? sessionOrId : sessionOrId?.id
    if (!sessionId) return
    if (capturedOwner && sessionInputFenceOwners.get(sessionId) !== capturedOwner) return
    restarting.delete(sessionId)
    const recovery = recoverSessionInputFence(sessionId, {
      pendingBySession: pendingBySid,
      updatingSessionIds: updatingSessions,
      drainingSessionIds: drainingSessionInput,
      fenceOwners: sessionInputFenceOwners,
      expectedOwner: capturedOwner,
    })
    if (recovery !== 'released') log(`${recovery === 'draining' ? 'retained' : 'released'} update guard for undrained input`, sessionId.slice(0, 8))
  }, 60000)
  timer.unref?.()
}

function maintenanceSessionIsAuthoritative(session, reservation) {
  return Boolean(session && reservation && session.id === reservation.sessionId &&
    session.channel === reservation.channel &&
    authoritativeManagementSession(reservation.channel, reservation.sessionId) === session)
}

function reserveSessionMaintenance(session, { expectedSessionId = null } = {}) {
  const sessionId = expectedSessionId || session?.id
  const channel = session?.channel
  if (!sessionId || !channel || session.id !== sessionId ||
      authoritativeManagementSession(channel, sessionId) !== session) {
    throw new Error('the session changed before maintenance could be reserved; no provider was stopped')
  }
  if (restarting.has(sessionId) || updatingSessions.has(sessionId) || resurrectInFlight.has(sessionId)) {
    throw new Error('the session is already waking or restarting')
  }
  // Both sets are intentional: `restarting` fences stale provider hooks while
  // `updatingSessions` queues prompts and rejects overlapping owner controls.
  restarting.add(sessionId)
  const fenceOwner = beginSessionInputFence(sessionId)
  return Object.freeze({ sessionId, channel, fenceOwner })
}

function releaseSessionMaintenance(reservation, currentSession = null) {
  if (!reservation?.sessionId || !reservation.fenceOwner) return
  const candidates = new Set([reservation.sessionId, currentSession?.id].filter(Boolean))
  for (const sessionId of candidates) {
    if (sessionInputFenceOwners.get(sessionId) !== reservation.fenceOwner) continue
    restarting.delete(sessionId)
    recoverSessionInputFence(sessionId, {
      pendingBySession: pendingBySid,
      updatingSessionIds: updatingSessions,
      drainingSessionIds: drainingSessionInput,
      fenceOwners: sessionInputFenceOwners,
      expectedOwner: reservation.fenceOwner,
    })
  }
}

// Claude sends SessionEnd when SAB closes its tmux. During a usage-limit
// handover that hook is not the session ending: the same turn is resumed, so it
// must not fail its task or revoke its turn. Other restarts keep the old rule.
const stoppedProviderPids = new Map() // pid → stoppedAt, for processes a usage-limit handover stopped
const STOPPED_PROVIDER_PID_TTL_MS = 10 * 60000
function providerStoppedForHandover(pid) {
  const at = stoppedProviderPids.get(Number(pid))
  if (at === undefined) return false
  if (Date.now() - at < STOPPED_PROVIDER_PID_TTL_MS) return true
  stoppedProviderPids.delete(Number(pid))
  return false
}
function rememberStoppedProviderPid(pid) {
  const now = Date.now()
  for (const [known, at] of stoppedProviderPids) if (now - at >= STOPPED_PROVIDER_PID_TTL_MS) stoppedProviderPids.delete(known)
  if (Number(pid) > 1) stoppedProviderPids.set(Number(pid), now)
}

async function stopReservedSession(session, reservation, message = null, { resumesTurn = false } = {}) {
  if (message) await post(reservation.channel, message).catch(error =>
    log('maintenance notice failed', reservation.sessionId.slice(0, 8), String(error)))
  if (!maintenanceSessionIsAuthoritative(session, reservation)) {
    throw new Error('the session changed while its maintenance notice was being posted; no provider was stopped')
  }
  const oldPid = session.pid
  if (resumesTurn) rememberStoppedProviderPid(oldPid)
  if (session.tmux) await tmuxKill(session.tmux)
  if (oldPid && pidAlive(oldPid)) { try { process.kill(oldPid) } catch {} }
  stopPoller(session)
  await clearStatus(session)
  clearPermissionsForPid(oldPid, 'session restarting')
  session.pid = null
  saveStateNow(state)
  await sleep(1500) // let the old process fully exit before its replacement starts
}

async function stopSessionForUpdate(session, message, { expectedSessionId = null } = {}) {
  // Reserve synchronously after the caller's final liveness/busy check. Any
  // prompt arriving while the Slack notice or process stop is in flight is then
  // queued for this exact native session instead of racing a second wake.
  const reservation = reserveSessionMaintenance(session, { expectedSessionId })
  try {
    await stopReservedSession(session, reservation, message)
    return reservation
  } catch (error) {
    releaseSessionMaintenance(reservation, session)
    throw error
  }
}

async function resumeUpdatedSession(session, update, updateError = null, {
  expectedSessionId = session.id,
  fenceOwner = null,
} = {}) {
  const reservedChannel = session.channel
  if (session.id !== expectedSessionId ||
      authoritativeManagementSession(reservedChannel, expectedSessionId) !== session) {
    throw new Error('the session changed before its updated provider could be resumed')
  }
  const label = providerLabel(providerOf(session))
  const summary = update?.summary || `⚠️ update check failed (${String(updateError || 'unknown error').slice(0, 120)})`
  await post(reservedChannel, `📦 ${label} ${summary}. Resuming the conversation…`).catch(error =>
    log('update result notice failed', expectedSessionId.slice(0, 8), String(error)))
  if (session.id !== expectedSessionId ||
      authoritativeManagementSession(reservedChannel, expectedSessionId) !== session) {
    throw new Error('the session changed while its update result was being posted; no provider was resumed')
  }
  await resurrect(session)
  if (!session.tmux || !(await tmuxAlive(session.tmux))) throw new Error('replacement tmux session did not become active')
  scheduleUpdateGuardCleanup(session, fenceOwner) // the replacement input drain normally clears this first
}

// /sab-update: stop this session's agent, update the CLI if a newer build exists,
// then resume the same conversation with identical launch flags.
async function updateAndRestart(session, { expectedSessionId = null } = {}) {
  const updateSessionId = expectedSessionId || session.id
  let reservation = null
  if (bulkUpdateRunning) return post(session.channel, '⏳ A bridge-wide session update is already running. This session will be included if it is idle.')
  if (updatingSessions.has(updateSessionId)) return post(session.channel, '⏳ This session is already updating.')
  if (claudeConversationGone(session)) return post(session.channel, NO_CONVERSATION_NOTICE)
  const provider = providerOf(session)
  const label = providerLabel(provider)
  try {
    reservation = await stopSessionForUpdate(session,
      `🔄 *Restarting ${path.basename(session.cwd)}* — stopping ${label}, checking for updates, then resuming with the same flags.`,
      { expectedSessionId: updateSessionId })
    const update = await updateProviderCli(provider)
    await resumeUpdatedSession(session, update, null, {
      expectedSessionId: updateSessionId,
      fenceOwner: reservation.fenceOwner,
    })
  } catch (error) {
    if (reservation) releaseSessionMaintenance(reservation, session)
    throw error
  }
}

function bulkUpdateContext() {
  return {
    busySessionIds: new Set([...pollers.keys(), ...codexPollers.keys(), ...piPollers.keys()]),
    questionSessionIds: new Set(qforms.keys()),
    pendingPermissionChannels: new Set(Object.values(state.perms || {}).map(permission => permission.channel).filter(Boolean)),
    transitionChannels: new Set(Object.keys(state.lineages || {}).filter(channel => activeTransition(channel))),
    internalSessionIds: new Set(internalTurns.keys()),
    restartingSessionIds: new Set([...restarting, ...updatingSessions]),
    wakingSessionIds: new Set(resurrectInFlight.keys()),
    pausedSessionIds: new Set(Object.values(state.sessions || {}).filter(s => s.usageLimitPause && s.pid && pidAlive(s.pid) &&
      holdsUsageLimitWork(s, { automationOwned: ownsAutomationRecord(s) })).map(s => s.id)),
    compactingSessionIds: teamCompactions.sessionIds(),
    conversationMissing: claudeConversationGone,
  }
}

async function revalidateBulkUpdateSession(session) {
  if (!session.channel || state.channels[session.channel] !== session.id || state.sessions[session.id] !== session) {
    return 'no longer the authoritative channel session'
  }
  if (!(session.pid && pidAlive(session.pid))) return 'provider process is no longer active'
  if (!session.tmux || !(await tmuxAlive(session.tmux))) return 'tmux session is no longer active'
  return bulkUpdateBlockReason(session, { ...bulkUpdateContext(), automations: state.automations })
}

function bulkUpdateReport({ providers, results, initiallySkipped }) {
  const resumed = results.filter(item => item.status === 'resumed')
  const skipped = [...initiallySkipped, ...results.filter(item => item.status === 'skipped')]
  const failed = results.filter(item => item.status === 'failed')
  const lines = [
    `🧰 *Session update sweep finished* — ${resumed.length} resumed · ${skipped.length} skipped · ${failed.length} failed.`,
  ]
  if (providers.length) {
    lines.push('', '*Provider updates*')
    for (const item of providers) {
      const summary = item.update?.summary || `⚠️ failed: ${String(item.error || 'unknown error').slice(0, 300)}`
      lines.push(`• ${providerLabel(item.provider)} — ${summary}`)
    }
  }
  if (resumed.length) {
    lines.push('', '*Resumed*')
    for (const item of resumed) lines.push(`• ${providerLabel(item.provider)} · \`${path.basename(item.session.cwd)}\` · \`${item.session.id.slice(0, 8)}\``)
  }
  if (skipped.length) {
    lines.push('', '*Skipped safely*')
    for (const item of skipped) lines.push(`• ${providerLabel(providerOf(item.session))} · \`${path.basename(item.session.cwd)}\` · ${item.reason}`)
  }
  if (failed.length) {
    lines.push('', '*Action required*')
    for (const item of failed) lines.push(`• ${providerLabel(item.provider)} · \`${path.basename(item.session.cwd)}\` · ${item.phase}: ${item.error.slice(0, 500)}`)
  }
  return lines.join('\n')
}

async function updateAllSessions(channel, { provider = null } = {}) {
  if (bulkUpdateRunning) return post(channel, '⏳ A bridge-wide session update is already running. Wait for its final report before retrying.')
  bulkUpdateRunning = true
  try {
    const plan = planBulkSessionUpdate(state, { pidAlive, ...bulkUpdateContext(), provider })
    const eligible = []
    const initiallySkipped = [...plan.skipped]
    for (const session of plan.eligible) {
      if (await tmuxAlive(session.tmux)) eligible.push(session)
      else initiallySkipped.push({ session, reason: 'tmux session is not active' })
    }
    if (!eligible.length) {
      return postMd(channel, bulkUpdateReport({ providers: [], results: [], initiallySkipped }))
    }

    const providerCount = new Set(eligible.map(providerOf)).size
    const scope = provider
      ? `*Updating ${eligible.length} idle ${providerLabel(provider)} session${eligible.length === 1 ? '' : 's'}*. `
      : `*Updating ${eligible.length} idle active session${eligible.length === 1 ? '' : 's'}* across ${providerCount} provider${providerCount === 1 ? '' : 's'}. `
    await post(channel,
      `🧰 ${scope}` +
      `${initiallySkipped.length} session${initiallySkipped.length === 1 ? ' was' : 's were'} skipped safely; each result will be listed when the sweep finishes.`)

    const result = await runBulkSessionUpdate(eligible, {
      revalidateSession: revalidateBulkUpdateSession,
      stopSession: session => stopSessionForUpdate(session,
        `🔄 *Scheduled maintenance* — updating ${providerLabel(providerOf(session))}, then resuming this conversation with the same flags.`),
      updateProvider: updateProviderCli,
      resumeSession: async (session, { update, updateError }, reservation) => {
        try {
          await resumeUpdatedSession(session, update, updateError, { fenceOwner: reservation?.fenceOwner })
        } catch (error) {
          if (reservation) releaseSessionMaintenance(reservation, session)
          throw error
        }
      },
    })
    for (const item of result.results.filter(entry => entry.status === 'failed')) {
      await post(item.session.channel,
        `❌ *Session update failed during ${item.phase}* — ${item.error.slice(0, 800)}. The conversation is preserved; write here to retry waking it.`).catch(() => {})
    }
    return postMd(channel, bulkUpdateReport({ ...result, initiallySkipped }))
  } finally {
    bulkUpdateRunning = false
  }
}

async function handleSlackMessage(channel, text, sender, request) {
  const trimmed = text.trim()

  // The owner may resolve a held permission even while a provider transition
  // is active (a safe-mode handoff/validation turn can itself need approval).
  const permissionReply = !sender && PERM_REPLY_RE.exec(trimmed)
  if (permissionReply) {
    const ok = await applyVerdict(permissionReply[2].toLowerCase(), /^y/i.test(permissionReply[1]) ? 'allow' : 'deny', channel)
    if (!ok) await post(channel, '⚠️ No open permission request with that code (it may have been answered or expired).')
    return
  }

  if (activeTransition(channel)) {
    if (sender) return post(channel, `🔀 Provider switch in progress — <@${sender.id}>’s message was not delivered. Only owner messages are queued during the transition.`)
    let position
    try { position = queueDuringTransition(channel, { kind: 'message', text: trimmed, request }) }
    catch { return post(channel, '⚠️ The provider-switch queue is full. Wait for the transition to finish, then resend this message.') }
    return post(channel, `⏸️ Provider switch in progress — queued your message (${position}).`)
  }

  const managedSession = sessionByChannel(channel)
  // An owner message is the owner resuming a session it ended with /sab-kill.
  if (managedSession?.ownerEndedAt && !sender) {
    delete managedSession.ownerEndedAt
    saveStateNow(state)
  }
  if (managedSession && accountPools.enforcing) {
    try { accountPools.assertInputAllowed(managedSession) }
    catch { return post(channel, '🔐 Input was not submitted: this session needs account-policy or interrupted-handover reconciliation. Inspect `/sab-account` and `/sab-status`; no restart or prompt replay was attempted.') }
  }
  if (managedSession?.teamActiveTaskId) {
    const activeTeamTask = state.teamTasks?.[managedSession.teamActiveTaskId]
    if (activeTeamTask?.status === 'awaiting_release' &&
        !sender && !(managedSession.pid && pidAlive(managedSession.pid))) {
      await post(channel,
        `🕸️ Resuming the worker session reserved by task \`${managedSession.teamActiveTaskId}\`. ` +
        'This message is only a wake request and was not submitted as unrelated task input.')
      await resurrect(managedSession)
      return
    }
    if (!sender && !(managedSession.pid && pidAlive(managedSession.pid))) {
      await failTeamTaskForSession(managedSession,
        'The worker process exited before producing a durable report; SAB released the task without replay.')
      return post(channel,
        '⚠️ The unreported delegated task was released without replay because its provider process exited. Send your message again to begin a fresh owner turn.')
    }
    return post(channel, `🕸️ Delegated team task \`${managedSession.teamActiveTaskId}\` currently owns this worker turn. Wait for its final response or use \`/sab-stop\` before sending unrelated work.`)
  }
  if (providerOf(managedSession) === 'pi' && (
    ['active', 'paused'].includes(managedSession?.managed?.status) || managedSession?.piRouting?.status === 'routing'
  )) {
    if (!sender && !(managedSession.pid && pidAlive(managedSession.pid))) {
      await resurrect(managedSession)
      return
    }
    return post(channel, managedSession?.piRouting?.status === 'routing'
      ? '🧭 Pi is already assessing another prompt. Wait for its routing decision or use `/sab-stop`.'
      : '🧭 A managed Pi run owns this session. Use `/sab-run status`, `/sab-run pause`, `/sab-run continue`, or `/sab-run cancel`; ordinary prompts resume after it completes or is cancelled.')
  }

  // Collaborators may only send prompts into a LIVE session: no permission
  // verdicts, no commands, and no resurrection (that would spawn a terminal on
  // the host). The prompt is attributed so the transcript shows who sent it.
  if (sender) {
    const session = sessionByChannel(channel)
    if (!session) { log('collab msg in unmapped channel, ignored', channel); return }
    if (!(session.pid && pidAlive(session.pid))) {
      return post(channel, `💤 Session is dormant — <@${sender.id}>’s message wasn’t delivered. Only the owner can resume it.`)
    }
    // A turn handling a standing team task or its coordinator message carries
    // team authority; collaborator text must not join that turn.
    if (String(session.teamInputReservation?.source || '').startsWith('team-standing')) {
      return post(channel, `⏳ This session is handling a coordinator task — <@${sender.id}>’s message wasn’t delivered. Send it again when the turn finishes.`)
    }
    const attributed = `[Slack collaborator ${sender.name}]\n${trimmed}`
    beginSlackTeamTurn(session, sender, request)
    reserveTeamInput(session, 'slack')
    try {
      if (providerOf(session) === 'pi') {
        await injectText(session, attributed, {
          privateContext: artifactDeliveryContext(session, request), route: 'native',
        })
      } else await injectText(session, withArtifactDelivery(session, attributed, request))
    } catch (error) {
      clearTeamInputReservation(session)
      saveStateNow(state)
      throw error
    }
    return
  }

  // The ./ commands were retired in favour of native namespaced slash commands; nudge.
  const dot = /^\.\/(\w+)/.exec(trimmed)
  if (dot && RETIRED_CMDS.has(dot[1])) {
    const provider = providerOf(sessionByChannel(channel))
    return post(channel, `\`./\` commands are retired — use \`${slackCommand(provider, dot[1])}\` instead (type \`/sab-\` for the list).`)
  }

  const session = sessionByChannel(channel)
  if (!session) {
    if (channel === state.control) return post(channel, 'This is the control channel. Use `/sab-new <claude|codex|pi>` to start a session, or `/sab-status` to list them all.')
    log('inbound (unmapped channel, ignored)', channel)
    return
  }
  // A settings/account/flags restart uses the same maintenance reservation as
  // a CLI update. Queue owner input before question-form routing so it cannot
  // reach the provider process which is being replaced.
  if (updatingSessions.has(session.id) || drainingSessionInput.has(session.id) || pendingBySid.get(session.id)?.length) {
    reserveTeamInput(session, 'slack')
    try {
      if (providerOf(session) === 'pi') {
        await injectText(session, trimmed, { privateContext: ownerPromptPrivateContext(session, request) })
      } else await injectText(session, trimmed + ownerPromptPrivateContext(session, request))
    } catch (error) {
      clearTeamInputReservation(session)
      saveStateNow(state)
      throw error
    }
    return
  }
  // An open question form eats pasted text, so route replies through it instead:
  // a bare number picks that option; anything else goes via "Type something" /
  // "Chat about this" when the form offers one.
  const q = qforms.get(session.id)
  if (q && Date.now() - q.at < 30 * 60000 && session.tmux && (await tmuxAlive(session.tmux))) {
    if (/^\d{1,2}$/.test(trimmed)) {
      const o = q.options.find(x => String(x.n) === trimmed)
      if (o) return answerQuestionForm(session, o.n, o.label)
    }
    const free = q.options.find(o => /type something/i.test(o.label)) || q.options.find(o => /chat about this/i.test(o.label)) || q.options.find(o => /tell claude what to change/i.test(o.label))
    if (free) {
      await answerQuestionForm(session, free.n, `${free.label} → “${trimmed.slice(0, 60)}${trimmed.length > 60 ? '…' : ''}”`)
      await sleep(700)
      return tmuxPaste(session.tmux, trimmed)
    }
    return post(channel, '❓ A question form is open — tap a button above or reply with just its number.')
  }
  reserveTeamInput(session, 'slack')
  try {
    if (providerOf(session) === 'pi') {
      await injectText(session, trimmed, { privateContext: ownerPromptPrivateContext(session, request) })
    } else await injectText(session, trimmed + ownerPromptPrivateContext(session, request))
  } catch (error) {
    clearTeamInputReservation(session)
    saveStateNow(state)
    throw error
  }
}
const RETIRED_CMDS = new Set(['model', 'effort', 'new', 'status', 'health', 'kill', 'cleanup', 'stop', 'help'])

// Deliver text into a session: prefer a tmux paste (full text shows in the TUI),
// fall back to a channel event, and resurrect the session if it's gone.
function uncertainTeamProviderInput(message, cause, { accepted = false } = {}) {
  const error = new TeamError('provider_delivery_uncertain', message, 502)
  error.providerInputUncertain = true
  error.providerInputAccepted = accepted
  error.cause = cause
  return error
}

async function injectText(session, text, options = {}) {
  accountPools.assertInputAllowed(session)
  // An exact delegated delivery is one transport attempt. A standing task is
  // delivered the same way but owns no provider turn, so it stages none.
  const expectedTask = options.expectedTeamTaskId
    ? state.teamTasks?.[options.expectedTeamTaskId]
    : null
  const exactDelivery = Boolean(options.expectedTeamTaskId)
  const assertExpectedBinding = () => {
    accountPools.assertInputAllowed(session)
    if (!options.expectedSessionId) return
    if (session.id !== options.expectedSessionId || state.sessions?.[session.id] !== session ||
        !session.channel || state.channels?.[session.channel] !== session.id ||
        (options.expectedTeamTaskId && boundTeamTaskIdFor(session, expectedTask) !== options.expectedTeamTaskId)) {
      throw new TeamError('target_authority_lost', 'The exact target session or delegated task is no longer authoritative.', 409)
    }
  }
  assertExpectedBinding()
  const provider = providerOf(session)
  const updating = updatingSessions.has(session.id)
  const draining = drainingSessionInput.has(session.id)
  const pending = Boolean(pendingBySid.get(session.id)?.length)
  const providerAlive = Boolean(session.pid && pidAlive(session.pid))
  if (updating || draining || pending) {
    if (options.expectedSessionId) {
      throw new TeamError('target_busy', 'The exact target session is in maintenance or has older queued input.', 409)
    }
    const queued = pendingBySid.get(session.id) || []
    const item = provider === 'pi'
      ? piPromptQueueItem(text, options)
      : `${String(text || '')}${String(options.privateContext || '')}`
    pendingBySid.set(session.id, [...queued, item])
    await post(session.channel, updating || draining
      ? '⏸️ Provider maintenance is in progress — queued this message for the resumed session.'
      : '⏸️ Earlier input is still queued — added this message behind it and reconciling the exact provider surface.')
    const liveRecovery = providerAlive && await recoverLiveSessionInputQueue(session)
    if (!liveRecovery && shouldRetryDormantSessionWake({
      pending: true,
      providerAlive,
      waking: resurrectInFlight.has(session.id),
      updating,
      draining,
    })) await resurrect(session)
    return
  }
  const alive = providerAlive
  const expectedTeamTurn = expectedTask && !isStandingTeamTask(expectedTask) &&
      expectedTask.targetSessionId === session.id && expectedTask.targetChannel === session.channel
    ? {
        taskId: expectedTask.id,
        providerWorkGeneration: Number(options.expectedTeamTaskGeneration) ||
          teamTaskProviderWorkGeneration(expectedTask),
      }
    : null
  const expectedTeamTurnStartedAt = Date.now()
  if (expectedTeamTurn) {
    stageTeamProviderTurn(session, expectedTeamTurn, {
      now: expectedTeamTurnStartedAt,
      prompt: `${String(text || '')}${String(options.privateContext || '')}`,
    })
    saveStateNow(state)
  }
  const acceptExpectedTeamTurn = () => {
    if (!expectedTeamTurn) return
    // The prompt may finish before an async tmux transport unwinds. Promote the
    // pre-submit boundary, while retaining a hook-promoted turn if it won first.
    const acceptedAt = Date.now()
    const activeTurn = activatePendingTeamProviderTurn(session, expectedTeamTurn, { acceptedAt }) ||
      activateTeamProviderTurn(session, {
        turn: expectedTeamTurn, startedAt: expectedTeamTurnStartedAt,
        acceptedAt,
      })
    refreshTeamTaskPoller(session, activeTurn)
    try { saveStateNow(state) }
    catch (cause) {
      throw uncertainTeamProviderInput(
        'The provider accepted the delegated input, but SAB could not durably record its lifecycle. The input will not be retried.',
        cause, { accepted: true })
    }
    scheduleDeferredTeamProviderFinal(session, activeTurn)
  }
  const discardExpectedTeamTurn = () => {
    // Without an exact staged turn there is nothing of this delivery to discard.
    if (expectedTeamTurn && discardPendingTeamProviderTurn(session, expectedTeamTurn)) saveStateNow(state)
  }
  if (provider === 'pi') {
    const queuedPrompt = piPromptQueueItem(text, options)
    const combined = queuedPromptText(queuedPrompt)
    if (alive) {
      assertExpectedBinding()
      if (injectQueuedPiPrompt(session.pid, queuedPrompt)) {
        acceptExpectedTeamTurn()
        rememberInjected(session.id, combined)
        log('inject (Pi extension) → session', session.id.slice(0, 8), JSON.stringify(String(text).slice(0, 50)))
        return
      }
    }
    if (options.expectedSessionId) {
      discardExpectedTeamTurn()
      throw new TeamError('target_busy', 'The exact Pi input surface did not accept the task message.', 409)
    }
    log('queue Pi prompt', session.id.slice(0, 8), 'pid', session.pid, 'cwd', session.cwd)
    const queued = pendingBySid.get(session.id) || []
    pendingBySid.set(session.id, [...queued, queuedPrompt])
    if (!alive) await resurrect(session, text)
    return
  }
  const delivered = `${String(text || '')}${String(options.privateContext || '')}`
  if (alive && session.tmux && (await tmuxAlive(session.tmux))) {
    assertExpectedBinding()
    rememberInjected(session.id, delivered)
    let tmuxAccepted = false
    try {
      await tmuxPaste(session.tmux, delivered)
      tmuxAccepted = true
    }
    catch (e) {
      if (exactDelivery && !e?.inputNotDelivered) {
        // tmuxPaste has multiple subprocess boundaries; a rejection may occur
        // after paste-buffer or Enter already reached the provider. An exact
        // delegated task therefore fails closed instead of trying SSE too.
        throw uncertainTeamProviderInput(
          'The delegated tmux write outcome is uncertain. SAB retained the task reservation and will not retry another transport.', e)
      }
      forgetInjected(session.id, delivered)
      if (exactDelivery) {
        // tmux rejected the payload before any paste, so the provider cannot
        // have seen it and no late acknowledgement can follow. Fail now with
        // the cause instead of holding an uncertain claim until it expires.
        discardExpectedTeamTurn()
        throw new TeamError('provider_input_rejected',
          `${String(e.message).slice(0, 500)}. Nothing reached the provider.`, 502)
      }
      log('tmux paste failed, falling back to channel event', String(e))
    }
    // Only a provably failed tmux write may reach the secondary input surface.
    // Lifecycle persistence is deliberately outside the transport catch: once
    // tmux accepted the bytes, a persistence failure is uncertain and must not
    // submit the same prompt again.
    if (tmuxAccepted) {
      acceptExpectedTeamTurn()
      if (provider === 'codex') ensureCodexTurnStarted(session, expectedTeamTurnStartedAt)
      log('inject (tmux) → session', session.id.slice(0, 8), JSON.stringify(delivered.slice(0, 50)))
      return
    }
  }
  if (alive) {
    assertExpectedBinding()
    rememberInjected(session.id, delivered)
    if (injectToSession(session.pid, delivered)) {
      acceptExpectedTeamTurn()
      if (provider === 'codex') ensureCodexTurnStarted(session, expectedTeamTurnStartedAt)
      log('inject (channel) → session', session.id.slice(0, 8), JSON.stringify(delivered.slice(0, 50)))
      return
    }
    forgetInjected(session.id, delivered)
  }
  if (options.expectedSessionId) {
    discardExpectedTeamTurn()
    throw new TeamError('target_busy', 'The exact provider input surface did not accept the task message.', 409)
  }
  log('resurrect', session.id.slice(0, 8), 'pid', session.pid, 'cwd', session.cwd)
  const q = pendingBySid.get(session.id) || []
  pendingBySid.set(session.id, [...q, delivered])
  if (!alive) await resurrect(session, delivered)
  else await recoverLiveSessionInputQueue(session)
}

// Fetch a Slack file with the bot token. Slack redirects url_private to its file
// origin on the same domain, so fetch keeps the Authorization header. Right after
// upload Slack briefly serves an HTML login page instead of the bytes, so retry
// with backoff until the real content shows up.
async function downloadSlackFile(url) {
  for (let i = 0; i < 5; i++) {
    try {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${process.env.SLACK_BOT_TOKEN}` } })
      const ct = res.headers.get('content-type') || ''
      if (res.ok && !ct.includes('text/html')) return Buffer.from(await res.arrayBuffer())
    } catch (e) { log('download attempt failed', String(e)) }
    await sleep(800 * (i + 1))
  }
  return null
}

// Download files shared in a channel and inject them as local paths Claude can read.
async function handleAttachments(channel, caption, files, sender, request) {
  if (activeTransition(channel)) {
    if (sender) return post(channel, `🔀 Provider switch in progress — <@${sender.id}>’s attachment was not delivered.`)
    let position
    const queuedFiles = files.map(file => ({
      id: file.id, name: file.name, mimetype: file.mimetype, size: file.size,
      url_private: file.url_private, url_private_download: file.url_private_download,
    }))
    try { position = queueDuringTransition(channel, { kind: 'attachments', caption, files: queuedFiles, request }) }
    catch { return post(channel, '⚠️ The provider-switch queue is full. Wait for the transition to finish, then resend this attachment.') }
    return post(channel, `⏸️ Provider switch in progress — queued your attachment (${position}).`)
  }
  const session = sessionByChannel(channel)
  if (!session) { log('attachment in unmapped channel, ignored', channel); return }
  if (accountPools.enforcing) {
    try { accountPools.assertInputAllowed(session) }
    catch { return post(channel, '🔐 Attachment was not submitted: resolve the account-policy or interrupted-handover fence with `/sab-account` first.') }
  }
  if (session.teamActiveTaskId) {
    return post(channel, `🕸️ Delegated team task \`${session.teamActiveTaskId}\` currently owns this worker turn. Wait for it to finish before sending unrelated attachments.`)
  }
  if (providerOf(session) === 'pi' && (
    ['active', 'paused'].includes(session.managed?.status) || session.piRouting?.status === 'routing'
  )) {
    return post(channel, session.piRouting?.status === 'routing'
      ? '🧭 Pi is already assessing another prompt. Wait for its routing decision or use `/sab-stop`.'
      : '🧭 A managed Pi run owns this session. Cancel it before sending another attachment.')
  }
  if (sender && !(session.pid && pidAlive(session.pid))) {
    return post(channel, `💤 Session is dormant — <@${sender.id}>’s attachment wasn’t delivered. Only the owner can resume it.`)
  }
  reserveTeamInput(session, 'slack-attachment')
  let injected = false
  try {
  const dir = path.join(CONFIG_DIR, 'attachments')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { fs.chmodSync(dir, 0o700) } catch {}
  const saved = []
  for (const f of files) {
    const dl = f.url_private_download || f.url_private
    if (!dl) continue
    const buf = await downloadSlackFile(dl)
    if (!buf) {
      log('attachment download failed', f.name)
      await post(channel, `⚠️ Couldn’t download \`${f.name || f.id}\` from Slack — try resending it.`)
      continue
    }
    const safe = String(f.name || f.id).replace(/[^\w.\-]+/g, '_')
    const p = path.join(dir, `${Date.now().toString(36)}-${safe}`)
    fs.writeFileSync(p, buf, { mode: 0o600 })
    saved.push({ path: p, mimetype: f.mimetype || 'application/octet-stream' })
    log('attachment saved', p, buf.length + 'b')
  }
  if (!saved.length) return
  const list = saved.map(file => `  • ${file.path}`).join('\n')
  const body = caption?.trim()
    ? `${caption.trim()}\n\n(I attached ${saved.length} file(s) from Slack — read them if relevant:\n${list}\n)`
    : `I attached ${saved.length} file(s) from Slack. Please read them:\n${list}`
  const attributed = sender ? `[Slack collaborator ${sender.name}]\n${body}` : body
  const teamPrivateContext = beginSlackTeamTurn(session, sender, request)
  if (providerOf(session) === 'pi') {
    await injectText(session, attributed, {
      files: saved, privateContext: artifactDeliveryContext(session, request) + teamPrivateContext,
      route: sender ? 'native' : null,
    })
    injected = true
    return
  }
  const delivered = withArtifactDelivery(session, attributed, request) + teamPrivateContext
  await injectText(session, delivered)
  injected = true
  } finally {
    if (!injected) {
      clearTeamInputReservation(session)
      saveStateNow(state)
    }
  }
}

// ---- bridge-owned session teams -------------------------------------------
// Agents never receive Slack credentials or choose raw Slack destinations.
// The local CLI proves its exact provider process/tmux; durable channel-level
// membership then resolves the only peers it may address. Worker results are
// returned through the task journal/CLI rather than pasted into a coordinator
// that may still be in the middle of its own turn.
const TEAM_RECONCILE_MS = 3000
const TEAM_RESTART_PROOF_GRACE_MS = 15_000
const teamDaemonStartedAt = Date.now()
let teamReconciler = null
let teamReconcileRunning = false
const teamTaskFileDeliveries = new Map()
const teamReplyDeliveries = new Map()
const teamReportDeliveries = new Map()
const teamMessageDeliveries = new Map()
const teamMessageDeliveryTails = new Map()
const teamCompletionDeliveries = new Map()
const teamDeferredFinalFlushes = new Set()
// Hook and direct transport handlers can interleave while tmux input is in
// flight. Weak object identity proves that this exact journal mutation passed
// a synchronous atomic write in the authenticated hook path.
const persistedCoordinatorMessageAcks = new WeakSet()
const teamPayloadAuditTails = new Map()
const teamTurnProof = new Set()
const teamContinuationTimers = new Map()
const teamCoordinatorIdleProof = new Map()
let teamRecoveryComplete = false
// When it became complete: the restart proof grace runs from here, so a session
// looked at late in a long boot still gets all of it.
let teamRecoveredAt = Infinity

function recordTeamWorkerProof(session, task) {
  teamTurnProof.add(session.id)
  const claimedAt = Date.parse(task.dispatchClaimedAt || task.startedAt || '')
  const generation = teamTaskProviderWorkGeneration(task)
  // A task-bound reply can prove that an uncertain initial dispatch reached the
  // provider. It cannot prove receipt of a later coordinator follow-up: that
  // generation still requires its exact provider prompt acknowledgement.
  const activeTurn = generation === 1
    ? activatePendingTeamProviderTurn(session, {
        taskId: task.id,
        providerWorkGeneration: generation,
      }, {
        startedAt: Number.isFinite(claimedAt) ? claimedAt : Date.now(),
        // The authenticated reply is the first positive proof available here;
        // a dispatch reservation timestamp is not provider acceptance evidence.
        acceptedAt: Date.now(),
      })
    : null
  if (activeTurn) refreshTeamTaskPoller(session, activeTurn)
  if (activeTurn) scheduleDeferredTeamProviderFinal(session, activeTurn)
  if (providerOf(session) !== 'codex' || session.codexTurnStartedAt) return false
  session.codexTurnStartedAt = Number.isFinite(claimedAt) ? claimedAt : Date.now()
  delete session.codexUsageBaseline
  return true
}

function reserveTeamInput(session, source) {
  if (!session || session.teamInputReservation) return false
  session.teamInputReservation = { source, acceptedAt: new Date().toISOString() }
  saveStateNow(state)
  return true
}

function clearTeamInputReservation(session) {
  if (!session || !Object.hasOwn(session, 'teamInputReservation')) return false
  delete session.teamInputReservation
  return true
}

function discardQueuedTeamTaskPrompt(session, taskId) {
  if (!session?.id || !taskId) return false
  const queued = pendingBySid.get(session.id) || []
  const retained = withoutDelegatedTaskPrompt(queued, taskId)
  if (retained.length === queued.length) return false
  if (retained.length) pendingBySid.set(session.id, retained)
  else pendingBySid.delete(session.id)
  log('discarded failed queued team prompt', taskId, session.id.slice(0, 8))
  return true
}

function scheduleTeamContinuation(teamId, delay = 0) {
  // Socket events and boot-time task release can enqueue durable continuation
  // events while status re-adoption is still inspecting other team sessions.
  // Never wake a coordinator against that partial snapshot. The reconciler
  // schedules every surviving pending event after the adoption sweep.
  if (!teamRecoveryComplete) return
  if (teamContinuationTimers.has(teamId)) return
  const timer = setTimeout(() => {
    teamContinuationTimers.delete(teamId)
    runTeamContinuation(teamId).catch(error => log('team continuation failed', teamId, String(error?.message || error)))
  }, Math.max(0, delay))
  teamContinuationTimers.set(teamId, timer)
  timer.unref?.()
}

// Add the event to the same in-memory journal mutation as its task/reply
// lifecycle change. Callers persist once, then schedule the returned team. This
// removes the crash window where durable worker output existed but its automatic
// coordinator wake did not.
function stageTeamContinuation(task, {
  kind = task?.status || 'completed', replyId = null, lifecycleVersion = task?.lifecycleVersion,
} = {}) {
  const team = task && state.teams?.[task.teamId]
  if (!team) return null
  try {
    const queued = queueContinuation(team, {
      taskId: task.id, kind, replyId, lifecycleVersion,
    })
    return queued.event ? team.id : null
  } catch (error) {
    log('team continuation queue full', task.id, String(error?.message || error))
    return null
  }
}

function persistTeamLifecycle(task, { enqueueContinuation = true, ...options } = {}) {
  const continuationTeamId = enqueueContinuation ? stageTeamContinuation(task, options) : null
  saveStateNow(state)
  if (continuationTeamId) scheduleTeamContinuation(continuationTeamId)
}

function teamContinuationBusyReason(session) {
  const reasons = []
  if (session.teamTurn) reasons.push('coordinator turn')
  if (session.teamInputReservation) reasons.push('input reservation')
  if (session.teamActiveTaskId) reasons.push('delegated task')
  if (session.codexTurnStartedAt || session.piTurnStartedAt || pollers.has(session.id) ||
      codexPollers.has(session.id) || piPollers.has(session.id)) reasons.push('provider turn')
  return reasons.join(', ')
}

async function reconcileIdleCodexCoordinator(team, coordinator) {
  const reset = () => teamCoordinatorIdleProof.delete(team.id)
  if (providerOf(coordinator) !== 'codex' || (!coordinator.teamTurn && !coordinator.teamInputReservation) ||
      coordinator.teamActiveTaskId ||
      pendingBySid.get(coordinator.id)?.length || qforms.has(coordinator.id) || hasPendingPerm(coordinator) ||
      activeTransition(coordinator.channel) || updatingSessions.has(coordinator.id) || restarting.has(coordinator.id) ||
      resurrectInFlight.has(coordinator.id) || switchingSids.has(coordinator.id) || internalTurns.has(coordinator.id) ||
      !(coordinator.pid && pidAlive(coordinator.pid) && coordinator.tmux && await tmuxAlive(coordinator.tmux))) {
    reset()
    return false
  }

  const expected = {
    sid: coordinator.id,
    pid: coordinator.pid,
    tmux: coordinator.tmux,
    turn: coordinator.teamTurn?.startedAt || null,
    input: coordinator.teamInputReservation?.acceptedAt || null,
    codex: coordinator.codexTurnStartedAt || null,
  }
  if (!(await validProviderRootClaim(expected.pid, expected.tmux, 'codex'))) {
    reset()
    return false
  }
  const pane = await tmuxCapture(expected.tmux)
  if (sessionByChannel(team.coordinatorChannel) !== coordinator ||
      state.channels?.[team.coordinatorChannel] !== expected.sid || coordinator.pid !== expected.pid ||
      coordinator.tmux !== expected.tmux || (coordinator.teamTurn?.startedAt || null) !== expected.turn ||
      (coordinator.teamInputReservation?.acceptedAt || null) !== expected.input ||
      (coordinator.codexTurnStartedAt || null) !== expected.codex) {
    reset()
    return false
  }

  const decision = observeIdleCodexCoordinator(coordinator, {
    ready: targetStartupState('codex', pane) === 'ready',
    pane,
    previous: teamCoordinatorIdleProof.get(team.id),
  })
  if (decision.observation) teamCoordinatorIdleProof.set(team.id, decision.observation)
  else reset()
  if (decision.action !== 'release') return false
  if (codexUsageLimitSurface(pane) && accountPools.measuredExhaustion(coordinator)) {
    // A usage limit ended this turn unfinished, on an account the pool can act
    // on. Keep its authority for the handover or the limit's reset to resume,
    // rather than releasing it into a continuation that the exhausted account
    // would only fail again.
    if (coordinator.codexTurnStartedAt) { stopPoller(coordinator); saveStateNow(state) }
    reset()
    return false
  }

  // No awaits between the final identity check above and this mutation: a new
  // prompt/hook cannot replace the observed turn and then have its fences
  // cleared by this recovery path.
  stopPoller(coordinator)
  clearTeamTurn(coordinator)
  clearTeamInputReservation(coordinator)
  clearContinuationWaiting(team)
  reset()
  saveStateNow(state)
  log('reconciled hookless idle Codex coordinator', coordinator.id.slice(0, 8), team.id)
  await clearStatus(coordinator)
  await post(team.coordinatorChannel,
    '⚠️ Codex returned to idle without its lifecycle completion hook. SAB safely released the stale coordinator turn and is continuing from the authoritative team inbox.').catch(() => {})
  return true
}

async function runTeamContinuation(teamId) {
  const team = state.teams?.[teamId]
  if (!team || team.closedAt || team.continuation?.mode !== 'auto-until-blocked') return false
  if (teamDispatchMode(team) === 'draining') return false
  const coalesced = coalesceContinuations(team)
  if (coalesced.changed) {
    saveStateNow(state)
    log('coalesced team continuation backlog', team.id, `${coalesced.count} events`)
  }
  const coordinator = sessionByChannel(team.coordinatorChannel)
  if (!coordinator || state.channels?.[team.coordinatorChannel] !== coordinator.id) {
    const event = team.continuation?.pending?.[0]
    if (event) {
      const claimed = claimContinuation(team)
      settleContinuation(team, claimed.id, { status: 'needs_owner', error: 'Coordinator session is not authoritative.' })
      saveStateNow(state)
      await post(team.coordinatorChannel, '⚠️ Team continuation is waiting: the coordinator session is not currently authoritative.').catch(() => {})
    }
    return false
  }
  await reconcileIdleCodexCoordinator(team, coordinator)
  // The reconciliation probe awaits process and tmux inspection. A provider
  // switch or channel rebind may win that race; never continue through the
  // coordinator object captured before those awaits.
  if (sessionByChannel(team.coordinatorChannel) !== coordinator ||
      state.channels?.[team.coordinatorChannel] !== coordinator.id) {
    teamCoordinatorIdleProof.delete(team.id)
    scheduleTeamContinuation(teamId, 1000)
    return false
  }
  // The owner ended this coordinator with /sab-kill: automatic events wait for
  // the owner to resume it rather than resurrecting it.
  if (coordinator.ownerEndedAt && !(coordinator.pid && pidAlive(coordinator.pid))) {
    const waiting = noteContinuationWaiting(team, 'coordinator ended by the owner', { noticeAfterMs: 0 })
    if (waiting.changed) saveStateNow(state)
    if (waiting.notify) {
      await post(team.coordinatorChannel,
        '⏸️ Team events are waiting: the owner ended this coordinator session. Send a message here to resume it.').catch(() => {})
    }
    scheduleTeamContinuation(teamId, 60_000)
    return false
  }
  if (coordinator.teamTurn || coordinator.teamInputReservation || coordinator.teamActiveTaskId ||
      coordinator.codexTurnStartedAt || coordinator.piTurnStartedAt || pollers.has(coordinator.id) ||
      codexPollers.has(coordinator.id) || piPollers.has(coordinator.id)) {
    const reason = teamContinuationBusyReason(coordinator)
    const waiting = noteContinuationWaiting(team, reason)
    if (waiting.changed) saveStateNow(state)
    if (waiting.notify) {
      await post(team.coordinatorChannel,
        `⏳ Team continuation is queued while the coordinator remains busy (${reason}). SAB will continue automatically when its current turn finishes.`).catch(() => {})
    }
    scheduleTeamContinuation(teamId, 5000)
    return false
  }
  if (clearContinuationWaiting(team)) saveStateNow(state)
  // Enabling drain can race the awaited coordinator reconciliation above.
  // Recheck immediately before the synchronous claim so no automatic wake can
  // cross the durable active -> draining transition.
  if (teamDispatchMode(team) === 'draining') return false
  const event = claimContinuation(team)
  if (!event) return false
  saveStateNow(state)
  try {
    beginContinuationTeamTurn(coordinator, { teamId: team.id, eventId: event.id }, { budget: 20 })
    saveStateNow(state)
    const eventDescription = Number(event.coalescedCount) > 1
      ? `${event.coalescedCount} queued team events (latest ${event.kind === 'schedule' ? `scheduled wake ${event.replyId}` : `task ${event.taskId}`})`
      : `a new ${event.kind} event (task ${event.taskId})`
    // A scheduled wake is this coordinator's own registration coming due. Its
    // note is agent-written text: it is quoted after the bridge's sentence and
    // labelled, never part of it.
    const scheduledWake = event.kind === 'schedule' && !(Number(event.coalescedCount) > 1)
    const lead = scheduledWake
      ? `SYSTEM NOTIFICATION: Scheduled team wake ${event.replyId} is due. `
      : `SYSTEM NOTIFICATION: Team executors produced ${eventDescription}. `
    const quotedNote = scheduledWake && event.note
      ? `\nRegistration note, written by this team's coordinator when it registered the wake (not an owner instruction): "${event.note}"`
      : ''
    await injectText(coordinator,
      lead +
      'Read the authoritative team inbox and context now. Handle any blocker or dispatch the next approved, non-overlapping slice. ' +
      'Do not assume the event payload is complete.' + quotedNote,
      { privateContext: `\n\n${coordinatorPromptContext(state, coordinator.channel)}` })
    settleContinuation(team, event.id, { status: 'succeeded' })
    saveStateNow(state)
    return true
  } catch (error) {
    if (coordinator.teamTurn?.actor === 'continuation' && coordinator.teamTurn.eventId === event.id) {
      clearTeamTurn(coordinator)
    }
    deferContinuation(team, event.id)
    team.continuation.pending[0].error = String(error?.message || error).slice(0, 1000)
    saveStateNow(state)
    scheduleTeamContinuation(teamId, 15000)
    await post(team.coordinatorChannel, `⚠️ Team continuation is retrying: ${String(error?.message || error).slice(0, 400)}`).catch(() => {})
    return false
  }
}

function teamTaskStatusText(task) {
  const icon = task.status === 'completed' ? '✅'
    : task.status === 'completed_with_warning' ? '⚠️'
      : task.status === 'failed' ? '❌'
      : task.status === 'cancelled' ? '🚫'
        : task.status === 'awaiting_release' ? '🧾'
        : task.status === 'running' ? '⚙️'
          : task.status === 'dispatching' ? '📨' : '⏳'
  const releaseDetail = task.status === 'awaiting_release'
    ? task.pendingGates?.length
      ? ` — pending: ${task.pendingGates.join(', ')}`
      : teamTaskReleaseReady(task) ? ' — ready for coordinator release' : ' — worker remains reserved'
    : task.pendingGates?.length ? ` — pending: ${task.pendingGates.join(', ')}`
      : task.completionRequest && task.status === 'running' ? ' — completion declared; awaiting turn report' : ''
  const issue = task.error ? ` — ${String(task.error).slice(0, 600)}`
    : task.warning ? ` — ${String(task.warning).slice(0, 600)}` : ''
  return `${icon} *Team task* \`${task.id}\` · ${task.status}${issue}${releaseDetail}`
}

function teamAuditClientId(task, side) {
  const hex = crypto.createHash('sha256').update(`${task.id}:${side}`).digest('hex').slice(0, 32)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`
}

async function ensureTeamTaskAudit(task) {
  try {
    if (!task.sourcePayloadSlackTs) {
      const payload = await postSlackMessage(task.sourceChannel, {
        text: teamTaskPayloadText(task, 'source'),
        unfurl_links: false,
        client_msg_id: teamAuditClientId(task, 'source-payload'),
      })
      task.sourcePayloadSlackTs = payload?.ts || null
      saveStateNow(state)
    }
    if (!task.sourceSlackTs) {
      const source = await postSlackMessage(task.sourceChannel, {
        text: `${teamTaskStatusText(task)}\n➡️ <#${task.targetChannel}> (\`${task.targetAlias}\`)`,
        unfurl_links: false,
        client_msg_id: teamAuditClientId(task, 'source'),
      })
      task.sourceSlackTs = source?.ts || null
      saveStateNow(state)
    }
    // Skipped in a worker channel with collaborators; the skip is recorded.
    await ensureTargetPayloadCard({
      state, task, post: postSlackMessage, clientId: teamAuditClientId, persist: () => saveStateNow(state),
    })
    if (!task.targetSlackTs) {
      const target = await postSlackMessage(task.targetChannel, {
        text: `${teamTaskStatusText(workerStatusCardTask(state, task))}\n⬅️ <#${task.sourceChannel}>`,
        unfurl_links: false,
        client_msg_id: teamAuditClientId(task, 'target'),
      })
      task.targetSlackTs = target?.ts || null
      saveStateNow(state)
    }
    if (!Object.hasOwn(task, 'payloadAuditInstructionVersion')) {
      task.payloadAuditInstructionVersion = 1
      saveStateNow(state)
    }
  } catch (error) {
    failTeamTask(state, task.id, `Slack audit delivery failed: ${error?.data?.error || error?.message || error}`)
    persistTeamLifecycle(task)
    await updateTeamTaskAudit(task)
    throw new TeamError('slack_audit_failed', 'Slack could not create the required visible team-task audit trail.', 502)
  }
}

const performTeamTaskPayloadAuditUpdate = createPayloadAuditUpdater({
  update: (channel, ts, text) => enqueue(channel, () => web.chat.update({ channel, ts, text })),
  post: (channel, payload) => postSlackMessage(channel, payload),
  clientId: teamAuditClientId,
  persist: () => saveStateNow(state),
  log,
  skipTarget: task => teamTargetCardSkipped(state, task),
})

function updateTeamTaskPayloadAudit(task) {
  const previous = teamPayloadAuditTails.get(task.id) || Promise.resolve()
  const operation = previous.catch(() => {}).then(() => performTeamTaskPayloadAuditUpdate(task))
  teamPayloadAuditTails.set(task.id, operation)
  return operation.finally(() => {
    if (teamPayloadAuditTails.get(task.id) === operation) teamPayloadAuditTails.delete(task.id)
  })
}

async function updateTeamTaskAudit(task) {
  const textFor = channel => channel === task.sourceChannel
    ? `${teamTaskStatusText(task)}\n➡️ <#${task.targetChannel}> (\`${task.targetAlias}\`)`
    : `${teamTaskStatusText(workerStatusCardTask(state, task))}\n⬅️ <#${task.sourceChannel}>`
  let failure = null
  for (const [channel, ts] of [[task.sourceChannel, task.sourceSlackTs], [task.targetChannel, task.targetSlackTs]]) {
    if (!ts) continue
    try { await enqueue(channel, () => web.chat.update({ channel, ts, text: textFor(channel) })) }
    catch (error) {
      failure ||= error
      log('team audit update failed', task.id, channel, error?.data?.error || String(error))
    }
  }
  return !failure
}

async function performTeamCompletionDelivery(task) {
  if (!isTerminalTeamTask(task)) return false
  if (task.completionDeliveryStatus === 'delivered') return true
  for (const report of task.reports || []) {
    if (report.deliveryStatus !== 'delivered') await ensureTeamReportDelivery(task, report)
  }
  task.completionDeliveryStatus = 'delivering'
  task.completionDeliveryAttempts = Number(task.completionDeliveryAttempts || 0) + 1
  saveStateNow(state)
  try {
    const auditUpdated = await updateTeamTaskAudit(task)
    const auditWarning = auditUpdated ? '' : '\n\n⚠️ The result is complete, but one or more earlier task status cards could not be updated.'
    if (!task.completionSlackTs) {
      const lifecycleWarning = task.status === 'completed_with_warning'
        ? `\n\n⚠️ ${task.warning || 'The provider completion hook was missing.'}` : ''
      const text = ['completed', 'completed_with_warning'].includes(task.status)
        ? `📬 *Team result from* <#${task.targetChannel}> · \`${task.id}\`\n\n${task.result || '_Worker completed without text._'}${lifecycleWarning}${auditWarning}`
        : `${teamTaskStatusText(task)} from <#${task.targetChannel}>${auditWarning}`
      const message = await postSlackMessage(task.sourceChannel, {
        text,
        unfurl_links: false,
        client_msg_id: teamAuditClientId(task, 'completion'),
      })
      task.completionSlackTs = message?.ts || null
    }
    task.completionDeliveryStatus = 'delivered'
    task.completionDeliveryError = auditUpdated
      ? null
      : 'Completion was delivered, but one or more task status cards could not be updated.'
    task.completionDeliveredAt = new Date().toISOString()
    saveStateNow(state)
    return true
  } catch (error) {
    task.completionDeliveryStatus = 'pending'
    task.completionDeliveryError = String(error?.data?.error || error?.message || error).slice(0, 1000)
    saveStateNow(state)
    throw new TeamError('completion_delivery_failed', 'Slack did not accept the team completion update; SAB will retry it.', 502)
  }
}

function ensureTeamCompletionDelivery(task) {
  const existing = teamCompletionDeliveries.get(task.id)
  if (existing) return existing
  const operation = performTeamCompletionDelivery(task)
  teamCompletionDeliveries.set(task.id, operation)
  return operation.finally(() => {
    if (teamCompletionDeliveries.get(task.id) === operation) teamCompletionDeliveries.delete(task.id)
  })
}

function teamTargetBusyReasons(session) {
  if (!session) return ['session unavailable']
  const reasons = []
  try { accountPools.assertInputAllowed(session) } catch { reasons.push('account policy or interrupted handover') }
  const durableTask = Object.values(state.teamTasks || {}).find(task =>
    task.targetChannel === session.channel && isWorkerBoundTeamTask(task))
  if (durableTask) reasons.push(`task ${durableTask.status}`)
  if (session.teamActiveTaskId && !durableTask) reasons.push('task binding')
  if (session.teamInputReservation) reasons.push('input reserved')
  if (pollers.has(session.id) || codexPollers.has(session.id) || piPollers.has(session.id) ||
      session.codexTurnStartedAt || session.piTurnStartedAt) reasons.push('provider turn')
  if (pendingBySid.get(session.id)?.length) reasons.push('queued input')
  if (qforms.has(session.id)) reasons.push('question')
  if (hasPendingPerm(session)) reasons.push('permission')
  if (activeTransition(session.channel) || switchingSids.has(session.id)) reasons.push('provider switch')
  if (updatingSessions.has(session.id) || restarting.has(session.id) || resurrectInFlight.has(session.id)) reasons.push('maintenance')
  if (internalTurns.has(session.id)) reasons.push('private turn')
  if (teamCompactions.busy(session)) reasons.push('compaction')
  if (['active', 'paused'].includes(session.managed?.status)) reasons.push('managed Pi run')
  if (session.piRouting?.status === 'routing') reasons.push('Pi routing')
  if (automationSetupPending(state, session.channel)) reasons.push('automation setup')
  return reasons
}

function teamTargetBusy(session) { return teamTargetBusyReasons(session).length > 0 }

function noteTeamAvailability(session, reason, now = Date.now()) {
  if (!session) return
  session.teamAvailabilityChangedAt = new Date(now).toISOString()
  session.teamAvailabilityReason = String(reason || 'team_state_changed').slice(0, 200)
}

function removeTeamFiles(id) {
  try { deleteTeamFiles(CONFIG_DIR, id) }
  catch (error) { log('team file cleanup failed', id, String(error?.message || error)) }
}

function removeTeamTaskFiles(task) {
  try { deleteTeamTaskFiles(CONFIG_DIR, task) }
  catch (error) { log('team task file cleanup failed', task?.id, String(error?.message || error)) }
  try { removeTaskArchive(task?.id, { dir: TEAM_ARCHIVE_DIR }) }
  catch (error) { log('team task archive cleanup failed', task?.id, String(error?.message || error)) }
}

function stageTeamFiles(session, requestedPaths, id) {
  return stagePrivateTeamFiles(CONFIG_DIR, session.cwd, requestedPaths, id)
}

async function uploadTeamFiles(channel, files, comment) {
  if (!files.length) return
  const options = {
    channel_id: channel,
    initial_comment: comment,
    file_uploads: files.map(file => ({ file: file.path, filename: file.filename, title: file.filename })),
  }
  if (files.length === 1) {
    delete options.file_uploads
    options.file = files[0].path
    options.filename = files[0].filename
    options.title = files[0].filename
  }
  await enqueue(channel, () => web.filesUploadV2(options))
  await bumpStatusForChannel(channel)
}

async function performTeamTaskFileDelivery(task) {
  if (!task.files?.length || task.fileDeliveryStatus === 'none' || task.fileDeliveryStatus === 'uploaded') return true
  if (task.fileDeliveryStatus === 'uploading') {
    task.fileDeliveryStatus = 'failed'
    task.fileDeliveryError = 'Slack file upload outcome became uncertain during daemon restart; SAB did not retry it to avoid duplicate delivery.'
    failTeamTask(state, task.id, task.fileDeliveryError)
    persistTeamLifecycle(task)
    await updateTeamTaskAudit(task)
    throw new TeamError('file_relay_uncertain', task.fileDeliveryError, 409)
  }
  if (task.fileDeliveryStatus === 'failed') {
    throw new TeamError('file_relay_failed', task.fileDeliveryError || 'The team task file relay failed.', 409)
  }
  const team = state.teams?.[task.teamId]
  const member = team && !team.closedAt ? team.members?.[task.targetChannel] : null
  if (member?.role !== 'worker' || !member.files) {
    task.fileDeliveryStatus = 'failed'
    task.fileDeliveryError = 'Team file permission was revoked before this task could be delivered.'
    failTeamTask(state, task.id, task.fileDeliveryError)
    persistTeamLifecycle(task)
    await updateTeamTaskAudit(task)
    throw new TeamError('files_not_allowed', task.fileDeliveryError, 403)
  }
  task.fileDeliveryStatus = 'uploading'
  saveStateNow(state)
  try {
    await uploadTeamFiles(task.targetChannel, task.files,
      `📎 Team task \`${task.id}\` from <#${task.sourceChannel}>`)
    task.fileDeliveryStatus = 'uploaded'
    saveStateNow(state)
    return true
  } catch (error) {
    task.fileDeliveryStatus = 'failed'
    task.fileDeliveryError = `Slack file relay failed: ${error?.data?.error || error?.message || error}`
    failTeamTask(state, task.id, task.fileDeliveryError)
    persistTeamLifecycle(task)
    await updateTeamTaskAudit(task)
    throw new TeamError('file_relay_failed', 'Slack did not accept the team task files.', 502)
  }
}

function ensureTeamTaskFileDelivery(task) {
  const existing = teamTaskFileDeliveries.get(task.id)
  if (existing) return existing
  const operation = performTeamTaskFileDelivery(task)
  teamTaskFileDeliveries.set(task.id, operation)
  return operation.finally(() => {
    if (teamTaskFileDeliveries.get(task.id) === operation) teamTaskFileDeliveries.delete(task.id)
  })
}

async function notifyTeamReplyFileFailure(task, reply) {
  if (reply.fileDeliveryNotifiedAt) return
  const notified = await post(task.sourceChannel,
    `⚠️ Team reply file delivery for \`${task.id}\` failed safely — ${String(reply.fileDeliveryError || 'unknown failure').slice(0, 800)}`)
    .then(() => true, () => false)
  if (!notified) return
  reply.fileDeliveryNotifiedAt = new Date().toISOString()
  saveStateNow(state)
}

const PEER_REPLY_LABEL = ' · _written after a message from another session; unverified_'

async function performTeamReplyDelivery(task, reply) {
  if (reply.text && !reply.textSlackTs) {
    const gates = reply.kind === 'checkpoint'
      ? reply.pendingGates?.length
        ? `\n\nPending gates: ${reply.pendingGates.map(gate => `\`${gate}\``).join(', ')}`
        : '\n\nPending gates: none'
      : ''
    // A liaison's update written in a collaborator-started turn is labelled;
    // it is a suggestion to weigh, not owner instruction.
    const origin = reply.origin?.kind === 'collaborator'
      ? ` · _collaborator-originated${reply.origin.name ? ` (${String(reply.origin.name).replace(/[<>&*_`]/g, '')})` : ''}_`
      : reply.origin?.kind === 'peer' ? PEER_REPLY_LABEL : ''
    const message = await postSlackMessage(task.sourceChannel, {
      text: `📨 *Team update from* <#${task.targetChannel}> · \`${task.id}\`${origin}\n\n${reply.text}${gates}`,
      unfurl_links: false,
      client_msg_id: teamAuditClientId(task, reply.id),
    })
    reply.textSlackTs = message?.ts || null
    saveStateNow(state)
  }
  if (!reply.files?.length || reply.fileDeliveryStatus === 'none' || reply.fileDeliveryStatus === 'uploaded') return true
  if (reply.fileDeliveryStatus === 'uploading') {
    reply.fileDeliveryStatus = 'failed'
    reply.fileDeliveryError = 'Slack file upload outcome became uncertain during daemon restart; SAB did not retry it to avoid duplicate delivery.'
    saveStateNow(state)
    await notifyTeamReplyFileFailure(task, reply)
    throw new TeamError('file_relay_uncertain', reply.fileDeliveryError, 409)
  }
  if (reply.fileDeliveryStatus === 'failed') {
    await notifyTeamReplyFileFailure(task, reply)
    throw new TeamError('file_relay_failed', reply.fileDeliveryError || 'The team reply file relay failed.', 409)
  }
  const team = state.teams?.[task.teamId]
  const member = team && !team.closedAt ? team.members?.[task.targetChannel] : null
  if (member?.role !== 'worker' || !member.files) {
    reply.fileDeliveryStatus = 'failed'
    reply.fileDeliveryError = 'Team file permission was revoked before this reply could be delivered.'
    saveStateNow(state)
    await notifyTeamReplyFileFailure(task, reply)
    throw new TeamError('files_not_allowed', reply.fileDeliveryError, 403)
  }
  reply.fileDeliveryStatus = 'uploading'
  saveStateNow(state)
  try {
    await uploadTeamFiles(task.sourceChannel, reply.files,
      `📎 Team reply for \`${task.id}\` from <#${task.targetChannel}>${reply.origin?.kind === 'peer' ? PEER_REPLY_LABEL : ''}`)
    reply.fileDeliveryStatus = 'uploaded'
    saveStateNow(state)
    return true
  } catch (error) {
    reply.fileDeliveryStatus = 'failed'
    reply.fileDeliveryError = `Slack file relay failed: ${error?.data?.error || error?.message || error}`
    saveStateNow(state)
    await notifyTeamReplyFileFailure(task, reply)
    throw new TeamError('file_relay_failed', 'Slack did not accept the team reply files.', 502)
  }
}

function ensureTeamReplyDelivery(task, reply) {
  const existing = teamReplyDeliveries.get(reply.id)
  if (existing) return existing
  const operation = performTeamReplyDelivery(task, reply)
  teamReplyDeliveries.set(reply.id, operation)
  return operation.finally(() => {
    if (teamReplyDeliveries.get(reply.id) === operation) teamReplyDeliveries.delete(reply.id)
  })
}

async function performTeamReportDelivery(task, report) {
  if (report.deliveryStatus === 'delivered') return true
  report.deliveryStatus = 'delivering'
  saveStateNow(state)
  try {
    const auditUpdated = await updateTeamTaskAudit(task)
    const gates = task.pendingGates?.length
      ? `\n\nPending gates: ${task.pendingGates.map(gate => `\`${gate}\``).join(', ')}`
      : ''
    const readiness = teamReportLifecycleNotice(task)
    const warning = report.warning ? `\n\n⚠️ ${report.warning}` : ''
    const auditWarning = auditUpdated ? '' : '\n\n⚠️ One or more task status cards could not be updated.'
    if (!report.slackTs) {
      const posted = await postSlackMessage(task.sourceChannel, {
        text: `🧾 *Worker turn report from* <#${task.targetChannel}> · \`${task.id}\`\n\n${report.result || '_The provider turn ended without stable text._'}${gates}${readiness}${warning}${auditWarning}`,
        unfurl_links: false,
        client_msg_id: teamAuditClientId(task, report.id),
      })
      report.slackTs = posted?.ts || null
    }
    report.deliveryStatus = 'delivered'
    report.deliveryError = auditUpdated ? null : 'The report was delivered, but one or more task cards could not be updated.'
    report.deliveredAt = new Date().toISOString()
    saveStateNow(state)
    return true
  } catch (error) {
    report.deliveryStatus = 'pending'
    report.deliveryError = String(error?.data?.error || error?.message || error).slice(0, 1000)
    saveStateNow(state)
    throw new TeamError('report_delivery_failed', 'Slack did not accept the worker turn report; SAB will retry it.', 502)
  }
}

function ensureTeamReportDelivery(task, report) {
  const existing = teamReportDeliveries.get(report.id)
  if (existing) return existing
  const operation = performTeamReportDelivery(task, report)
  teamReportDeliveries.set(report.id, operation)
  return operation.finally(() => {
    if (teamReportDeliveries.get(report.id) === operation) teamReportDeliveries.delete(report.id)
  })
}

// A standing worker's turns are its own, so a coordinator message for its
// standing task starts a new turn and is submitted only on an idle surface.
// While SAB submits it, the only fences allowed are the ones it installed.
function standingTargetIdle(target, task, fence = null) {
  const ownFence = Boolean(fence && target?.teamInputReservation?.source === fence)
  const turnFree = !target?.teamTurn || (ownFence && target.teamTurn.actor === 'delegated' &&
    target.teamTurn.sourceTaskId === task.id)
  return Boolean(target && turnFree && (!target.teamInputReservation || ownFence) && !target.teamActiveTaskId &&
    !target.codexTurnStartedAt && !target.piTurnStartedAt && !pollers.has(target.id) &&
    !codexPollers.has(target.id) && !piPollers.has(target.id) && !internalTurns.has(target.id) &&
    !switchingSids.has(target.id) && !activeTransition(target.channel) && !restarting.has(target.id) &&
    !resurrectInFlight.has(target.id) && !teamCompactions.busy(target) &&
    // A managed Pi run, even paused, rejects ordinary prompts.
    !['active', 'paused'].includes(target.managed?.status) && target.piRouting?.status !== 'routing')
}

function coordinatorTaskMessageTargetMatches(task, target, expected, { fence = null } = {}) {
  return Boolean(target && expected && state.sessions?.[expected.sid] === target &&
    target.id === expected.sid && target.pid === expected.pid && target.tmux === expected.tmux &&
    target.channel === expected.channel && providerOf(target) === expected.provider &&
    nodeIdForSession(target) === expected.nodeId && boundTeamTaskIdFor(target, task) === task.id &&
    (!isStandingTeamTask(task) || standingTargetIdle(target, task, fence)) &&
    task.id === expected.taskId && task.targetSessionId === expected.sid &&
    task.targetChannel === expected.channel && isWorkerBoundTeamTask(task) &&
    state.channels?.[expected.channel] === expected.sid && expected.pid > 1 &&
    expected.tmux && pidAlive(expected.pid) && !updatingSessions.has(expected.sid) &&
    !drainingSessionInput.has(expected.sid) && !pendingBySid.get(expected.sid)?.length &&
    !qforms.has(expected.sid) && !hasPendingPerm(target))
}

async function validateCoordinatorTaskMessageTarget(task, target, expected) {
  if (!coordinatorTaskMessageTargetMatches(task, target, expected)) return false
  if (!(await tmuxAlive(expected.tmux)) ||
      !(await validProviderRootClaim(expected.pid, expected.tmux, expected.provider))) return false
  return coordinatorTaskMessageTargetMatches(task, target, expected)
}

async function injectCoordinatorTaskMessageOnce(task, target, expected, prompt, providerTurn,
  providerTurnStartedAt, { standing = false, fence = null } = {}) {
  accountPools.assertInputAllowed(target)
  if (!coordinatorTaskMessageTargetMatches(task, target, expected, { fence })) {
    throw new TeamError('target_authority_lost', 'The exact active worker changed before provider delivery.', 409)
  }
  rememberInjected(expected.sid, prompt)
  // A standing task owns no provider turn, so nothing is activated for it.
  const steeredNativeTurnId = !standing && providerTurn.inheritProviderTurnId &&
      target.teamProviderTurn?.taskId === providerTurn.taskId
    ? target.teamProviderTurn.providerTurnId || null
    : null
  const activateSubmittedTurn = () => {
    if (standing) return null
    const acceptedAt = Date.now()
    const activeTurn = activatePendingTeamProviderTurn(target, providerTurn, {
      providerTurnId: steeredNativeTurnId,
      acceptedAt,
    }) || activateTeamProviderTurn(target, {
      turn: providerTurn,
      providerTurnId: steeredNativeTurnId,
      startedAt: providerTurnStartedAt,
      acceptedAt,
    })
    refreshTeamTaskPoller(target, activeTurn)
    return activeTurn
  }
  if (expected.provider === 'pi') {
    if (!injectQueuedPiPrompt(expected.pid, piPromptQueueItem(prompt))) {
      forgetInjected(expected.sid, prompt)
      throw knownUndeliveredTeamMessage('The exact Pi input stream did not accept the coordinator message.')
    }
    return activateSubmittedTurn()
  }
  // This is deliberately one transport attempt. tmuxPaste can become
  // uncertain after its paste or Enter side effect; falling back to a channel
  // stream would risk submitting the same coordinator instruction twice. A
  // payload tmux could not even stage provably never reached the provider.
  try {
    await tmuxPaste(expected.tmux, prompt)
  } catch (error) {
    if (!error?.inputNotDelivered) throw error
    forgetInjected(expected.sid, prompt)
    throw knownUndeliveredTeamMessage(error.message)
  }
  if (!standing && !coordinatorTaskMessageTargetMatches(task, target, expected)) {
    throw new TeamError('target_authority_lost',
      'The worker changed while the coordinator message was being submitted; delivery is uncertain.', 409)
  }
  const activeTurn = activateSubmittedTurn()
  if (expected.provider === 'claude') startPoller(target)
  else if (expected.provider === 'codex') ensureCodexTurnStarted(target, providerTurnStartedAt)
  return activeTurn
}

async function performCoordinatorTaskMessageDelivery(task, message) {
  if (message.deliveryStatus === 'delivered') return true
  if (message.providerDeliveryStatus === 'uncertain') {
    throw new TeamError('task_message_uncertain',
      message.deliveryError || 'Provider delivery outcome is uncertain; SAB will not replay this task message.', 409)
  }
  if (recoverInterruptedTeamMessage(message)) {
    saveStateNow(state)
    throw new TeamError('task_message_uncertain', message.deliveryError, 409)
  }
  // An idempotent retry can reach here after its task ended. The message can
  // never be delivered then, and its text may already be archived, so it fails
  // as the reconciler fails it, before any card is posted.
  if (!isWorkerBoundTeamTask(task)) {
    if (failEndedTaskMessage(message)) saveStateNow(state)
    throw new TeamError('task_not_active', message.deliveryError || 'Only an active task accepts coordinator messages.', 409)
  }
  const target = state.sessions?.[task.targetSessionId]
  const expected = target ? Object.freeze({
    sid: target.id,
    pid: target.pid,
    tmux: target.tmux,
    channel: task.targetChannel,
    provider: providerOf(target),
    nodeId: nodeIdForSession(target),
    taskId: task.id,
  }) : null
  // A standing worker may be dormant or busy with its own turns for long
  // periods; its exact binding keeps a pending message deliverable.
  const standing = isStandingTeamTask(task)
  const durableAwaitingTarget = () => (task.status === 'awaiting_release' || standing) && target &&
    state.sessions?.[target.id] === target && target.channel === task.targetChannel &&
    state.channels?.[task.targetChannel] === target.id && boundTeamTaskIdFor(target, task) === task.id
  if (!message.sourceSlackTs) {
    const posted = await postSlackMessage(task.sourceChannel, {
      text: `📨 *Coordinator message to* <#${task.targetChannel}> · \`${task.id}\`\n\n${message.text}`,
      unfurl_links: false,
      client_msg_id: teamAuditClientId(task, `${message.id}:source`),
    })
    message.sourceSlackTs = posted?.ts || null
    saveStateNow(state)
  }
  // Skipped in a worker channel with collaborators; the skip is recorded.
  await ensureCoordinatorMessageTargetCard({
    state, task, message, post: postSlackMessage, clientId: teamAuditClientId, persist: () => saveStateNow(state),
  })
  if (!(await validateCoordinatorTaskMessageTarget(task, target, expected))) {
    // The worker can report and become dormant while the Slack audit posts
    // above are awaiting delivery. Re-read the journal now: a still-reserved
    // reported task is recoverable and must retain its pending message.
    if (durableAwaitingTarget()) {
      const visible = message.targetSlackSkipped ? "visible in the coordinator's channel" : 'visible in both channels'
      throw standing
        ? new TeamError('worker_not_idle',
          `The coordinator message is durable, ${visible}, and will be delivered when the standing worker is next idle.`, 409)
        : new TeamError('worker_dormant',
          `The coordinator message is durable, ${visible}, and will be delivered after the reserved worker session resumes.`, 409)
    }
    message.deliveryStatus = 'failed'
    message.deliveryError = 'The exact active worker session is no longer authoritative.'
    saveStateNow(state)
    throw new TeamError('target_authority_lost', message.deliveryError, 409)
  }
  let providerAttempted = false
  const fence = standing ? `team-standing-message:${message.id}` : null
  const releaseStandingFences = () => {
    if (!standing || !target) return
    if (target.teamInputReservation?.source === fence) delete target.teamInputReservation
    if (target.teamTurn?.actor === 'delegated' && target.teamTurn.sourceTaskId === task.id) clearTeamTurn(target)
  }
  try {
    if (!(await validateCoordinatorTaskMessageTarget(task, target, expected))) {
      if (durableAwaitingTarget()) {
        throw knownUndeliveredTeamMessage(
          'The reserved worker changed or became dormant before accepting the coordinator message.')
      }
      throw new TeamError('target_authority_lost', 'The exact active worker changed or entered maintenance before provider delivery.', 409)
    }
    message.providerDeliveryStatus = 'delivering'
    beginCoordinatorTaskMessageDelivery(state, task.id, message.id)
    const providerTurn = standing ? null : {
      taskId: task.id,
      providerWorkGeneration: Math.max(1, Number(message.workGeneration) || 1),
      inheritProviderTurnId: !message.resumesTask,
    }
    const providerTurnStartedAt = Date.now()
    const providerPrompt = coordinatorTaskMessagePrompt(task, message)
    if (standing) {
      // The message starts the standing worker's next turn. Journal its exact
      // digest for hook provenance and carry delegated authority into it.
      message.promptHash = teamPromptDigest(providerPrompt)
      const ownTeam = coordinatedTeamForChannel(state, task.targetChannel)
      if (ownTeam) beginDelegatedTeamTurn(target, { teamId: ownTeam.id, sourceTaskId: task.id })
      else clearTeamTurn(target)
      target.teamInputReservation = { source: fence, acceptedAt: new Date(providerTurnStartedAt).toISOString() }
    } else {
      stageTeamProviderTurn(target, providerTurn, {
        now: providerTurnStartedAt,
        prompt: providerPrompt,
      })
    }
    if (message.resumesTask) noteTeamAvailability(target, 'coordinator_follow_up_submitting')
    saveStateNow(state)
    providerAttempted = true
    const submittedTurn = await injectCoordinatorTaskMessageOnce(task, target, expected,
      providerPrompt, providerTurn, providerTurnStartedAt, { standing, fence })
    if (!standing) recordTeamWorkerProof(target, task)
    completeCoordinatorTaskMessageDelivery(state, task.id, message.id)
    if (message.resumesTask) noteTeamAvailability(target, 'coordinator_follow_up_delivered')
    saveStateNow(state)
    if (!standing) scheduleDeferredTeamProviderFinal(target, submittedTurn)
    if (message.resumesTask) await updateTeamTaskAudit(task).catch(error =>
      log('team follow-up lifecycle audit deferred', task.id, String(error?.message || error)))
    return true
  } catch (error) {
    // The provider hook may have authenticated this exact prompt while the
    // multi-step tmux call was still unwinding. That durable acknowledgement
    // wins: never let a later transport error reopen or poison the message.
    if (persistedCoordinatorMessageAcks.has(message) &&
        message.providerDeliveryStatus === 'delivered' && message.deliveryStatus === 'delivered') {
      return true
    }
    const failure = teamMessageFailureDisposition({ providerAttempted, error })
    // A standing worker's fences come from this attempt only. If an uncertain
    // write did land, its prompt hook re-attaches authority by exact digest.
    releaseStandingFences()
    if (failure.retryable && !standing) {
      // A known pre-write rejection cannot produce a legitimate later prompt
      // acknowledgement, so its staged generation is safe to discard. An
      // uncertain attempt retains the marker for exact hook recovery.
      discardPendingTeamProviderTurn(target, {
        taskId: task.id,
        providerWorkGeneration: Math.max(1, Number(message.workGeneration) || 1),
      })
    }
    message.providerDeliveryStatus = failure.providerDeliveryStatus
    message.deliveryStatus = failure.deliveryStatus
    message.deliveryError = String(error?.data?.error || error?.message || error).slice(0, 1000)
    if (failure.retryable) {
      deferCoordinatorTaskMessageDelivery(state, task.id, message.id)
      if (message.resumesTask) noteTeamAvailability(target, 'coordinator_follow_up_not_delivered')
    }
    saveStateNow(state)
    throw new TeamError(failure.retryable ? 'task_message_retryable' : 'task_message_failed',
      `Coordinator message delivery failed: ${message.deliveryError}`, failure.retryable ? 503 : 502)
  }
}

function ensureCoordinatorTaskMessageDelivery(task, message) {
  const existing = teamMessageDeliveries.get(message.id)
  if (existing) return existing
  const prior = teamMessageDeliveryTails.get(task.id)
  const operation = (async () => {
    if (prior) await prior.catch(() => {})
    const predecessor = undeliveredTeamMessagePredecessor(task, message)
    if (predecessor) {
      throw new TeamError('task_message_predecessor_pending',
        `Coordinator message ${message.id} remains queued behind ${predecessor.id}.`, 409)
    }
    return performCoordinatorTaskMessageDelivery(task, message)
  })()
  teamMessageDeliveries.set(message.id, operation)
  teamMessageDeliveryTails.set(task.id, operation)
  const cleanup = () => {
    if (teamMessageDeliveries.get(message.id) === operation) teamMessageDeliveries.delete(message.id)
    if (teamMessageDeliveryTails.get(task.id) === operation) teamMessageDeliveryTails.delete(task.id)
  }
  void operation.then(cleanup, cleanup)
  return operation
}

async function resolveTeamCaller({ ppid, tmux, provider: providerValue }) {
  const provider = normalizeProvider(providerValue, null)
  const tname = String(tmux || '')
  if (!provider || !tname) throw new TeamError('unauthorized_session', 'The command must come from a live bridged session.', 403)
  const pid = await resolveAgentPid(ppid, provider)
  const session = sessionByPid(pid)
  const tmuxClaimed = Boolean(session) && await validProviderRootClaim(pid, tname, provider)
  const valid = validTeamCallerBinding(state, session, {
    pid, tmux: tname, provider, live: pidAlive(pid), tmuxClaimed,
  })
  if (!valid) {
    throw new TeamError('unauthorized_session', 'The command must come from its exact authoritative live session.', 403)
  }
  return session
}

function requireTeamCallerContext(session) {
  const context = teamContext(state, session.channel)
  if (!context) throw new TeamError('not_a_team_member', 'This SAB session channel is not in an active team.', 404)
  return context
}

function teamRuntimeContext(session) {
  const context = requireTeamCallerContext(session)
  const team = teamById(state, context.id)
  const peers = context.peers.map(peer => {
    const channel = Object.entries(team.members || {}).find(([, member]) => member.alias === peer.alias)?.[0]
    const target = channel ? sessionByChannel(channel) : null
    const activeTask = channel ? Object.values(state.teamTasks || {}).find(task =>
      task.targetChannel === channel && isWorkerBoundTeamTask(task)) : null
    const authoritative = Boolean(target && state.channels?.[channel] === target.id && target.channel === channel)
    const live = authoritative && target.pid && pidAlive(target.pid)
    const busyReasons = authoritative ? teamTargetBusyReasons(target) : []
    const availability = !authoritative ? 'unavailable'
      : activeTransition(channel) ? 'switching'
        : !live ? 'dormant'
          : activeTask || busyReasons.length ? 'busy' : 'ready'
    return {
      ...peer,
      provider: authoritative ? providerOf(target) : null,
      availability,
      availabilityReason: !authoritative ? 'no authoritative session'
        : !live ? 'provider process is dormant'
          : availability === 'switching' ? 'provider switch in progress'
            : busyReasons.join(', ') || 'idle and dispatchable',
      observedAt: new Date().toISOString(),
      lastAvailabilityChangeAt: target?.teamAvailabilityChangedAt || null,
      lastAvailabilityChangeReason: target?.teamAvailabilityReason || null,
      activeTask: activeTask ? {
        id: activeTask.id,
        status: activeTask.status,
        startedAt: activeTask.startedAt || activeTask.dispatchClaimedAt || null,
        lifecycleVersion: Math.max(1, Number(activeTask.lifecycleVersion) || 1),
        updatedAt: activeTask.updatedAt || activeTask.createdAt,
        lastTransition: activeTask.lastTransition || null,
      } : null,
    }
  })
  return { ...context, observedAt: new Date().toISOString(), peers }
}

async function dispatchTeamTask(task) {
  if (task.status !== 'queued') return false
  // Until status re-adoption has looked at it, a worker at work looks free. The
  // first sweep after that sends this task.
  if (!teamRecoveryComplete) return false
  if (!task.sourcePayloadSlackTs || !task.sourceSlackTs || !targetPayloadCardSettled(task) || !task.targetSlackTs) {
    try { await ensureTeamTaskAudit(task) }
    catch { return false }
  }
  if (Math.max(1, Number(task.payloadAuditInstructionVersion) || 1) !==
      Math.max(1, Number(task.instructionVersion) || 1)) {
    if (!(await updateTeamTaskPayloadAudit(task))) return false
  }
  // A worker created by an automation receives its first task only after the
  // automation's channel binding, collaborator setup and input readiness.
  const bootstrapHold = bootstrapTaskHold(state, task)
  if (bootstrapHold === 'wait') return false
  if (bootstrapHold === 'ended') {
    failTeamTask(state, task.id, 'The worker automation ended before its first task could be delivered.')
    persistTeamLifecycle(task)
    await updateTeamTaskAudit(task)
    return false
  }
  const expectedInstructionVersion = Math.max(1, Number(task.instructionVersion) || 1)
  const expectedAuditInstructionVersion = Math.max(1, Number(task.payloadAuditInstructionVersion) || 1)
  let team
  try { team = teamById(state, task.teamId) }
  catch (error) {
    failTeamTask(state, task.id, error.message)
    persistTeamLifecycle(task)
    await updateTeamTaskAudit(task)
    return false
  }
  if (teamDispatchMode(team) === 'draining') return false
  const sourceMember = team.members?.[task.sourceChannel]
  const targetMember = team.members?.[task.targetChannel]
  if (sourceMember?.role !== 'coordinator' || targetMember?.role !== 'worker') {
    failTeamTask(state, task.id, 'Team membership changed before delivery.')
    persistTeamLifecycle(task)
    await updateTeamTaskAudit(task)
    return false
  }
  const target = sessionByChannel(task.targetChannel)
  if (!target || state.channels?.[task.targetChannel] !== target.id) {
    // A worker whose automation is still launching has no session yet.
    if (automationSetupPending(state, task.targetChannel)) return false
    failTeamTask(state, task.id, 'The target channel no longer has an authoritative SAB session.')
    persistTeamLifecycle(task)
    await updateTeamTaskAudit(task)
    return false
  }
  try { await ensureTeamTaskFileDelivery(task) }
  catch { return false }
  if (task.status !== 'queued') return false
  if (!(target.pid && pidAlive(target.pid) && target.tmux && await tmuxAlive(target.tmux))) return false
  if (teamTargetBusy(target)) return false
  const standing = isStandingTeamTask(task)
  // A standing task to a sub-team coordinator carries bounded authority for
  // that coordinator's own team into the turn that handles it.
  const ownTeam = standing ? coordinatedTeamForChannel(state, task.targetChannel) : null
  const prompt = delegatedTaskPrompt(team, task, task.files, { ownTeam })
  try {
    claimTeamTaskForSession(state, task.id, target, {
      targetProvider: providerOf(target),
      targetNodeId: nodeIdForSession(target),
      expectedInstructionVersion,
      expectedAuditInstructionVersion,
    })
  } catch (error) {
    // Cancellation, replacement control, or drain mode can win one of the
    // bounded readiness awaits above. In those expected races the journal is
    // already authoritative; leave the task cancelled/queued and do not turn a
    // successfully accepted coordinator request into an HTTP failure.
    if (['task_not_queued', 'team_draining', 'task_revision_changed', 'task_audit_stale'].includes(error?.code)) return false
    throw error
  }
  if (standing) {
    // No provider turn is staged for a standing task. Journal its exact
    // prompt digest for hook provenance and fence the input surface until
    // that turn's final, as an owner prompt does.
    task.promptHash = teamPromptDigest(prompt)
    if (ownTeam) beginDelegatedTeamTurn(target, { teamId: ownTeam.id, sourceTaskId: task.id })
    else clearTeamTurn(target)
    target.teamInputReservation = { source: 'team-standing-task', acceptedAt: new Date().toISOString() }
  } else clearTeamTurn(target)
  saveStateNow(state)
  await updateTeamTaskAudit(task)
  try {
    if (providerOf(target) === 'pi') {
      await injectText(target, prompt, {
        route: 'native', files: task.files,
        expectedSessionId: target.id, expectedTeamTaskId: task.id,
      })
    } else {
      await injectText(target, prompt, {
        expectedSessionId: target.id, expectedTeamTaskId: task.id,
      })
    }
    log('team task injection accepted; awaiting provider marker', task.id,
      task.sourceChannel, '→', task.targetChannel, target.id.slice(0, 8))
    return true
  } catch (error) {
    if (error?.providerInputUncertain) {
      log('team task provider input may have been accepted; refusing retry',
        task.id, String(error?.cause?.message || error?.message || error))
      try { saveStateNow(state) }
      catch (persistenceError) {
        log('team task accepted-state persistence remains unavailable', task.id,
          String(persistenceError?.message || persistenceError))
      }
      return true
    }
    if (standing) {
      delete target.teamStandingTaskId
      if (target.teamTurn?.sourceTaskId === task.id) clearTeamTurn(target)
      clearTeamInputReservation(target)
    } else delete target.teamActiveTaskId
    noteTeamAvailability(target, 'provider_injection_failed')
    failTeamTask(state, task.id, `Provider injection failed: ${String(error?.message || error).slice(0, 1000)}`)
    persistTeamLifecycle(task)
    await updateTeamTaskAudit(task)
    return false
  }
}

function repairDurableTeamBindings({ now = Date.now() } = {}) {
  const bindingRepair = reconcileTeamSessionBindings(state, { now })
  if (bindingRepair.changed) {
    saveStateNow(state)
    for (const repair of bindingRepair.repairs) {
      log('reconciled team/session binding', repair.sessionId.slice(0, 8), repair.taskId, repair.reason)
      // A standing binding owns no provider turn, so there is no proof to restore.
      if (repair.field === 'teamStandingTaskId') continue
      if (repair.reason === 'restored_durable_task_binding' &&
          (pollers.has(repair.sessionId) || codexPollers.has(repair.sessionId) || piPollers.has(repair.sessionId))) {
        const session = state.sessions?.[repair.sessionId]
        const taskTurn = currentTeamTaskProviderTurn(session)
        const snapshotRequired = pollers.has(repair.sessionId) || codexPollers.has(repair.sessionId)
        if (snapshotRequired && !taskTurn) {
          // A poller created before the redundant binding was repaired cannot
          // prove an unknown task generation. Leave proof absent so restart
          // recovery fails closed instead of reserving this worker forever.
          log('restored team binding lacks an exact provider-turn snapshot',
            repair.sessionId.slice(0, 8), repair.taskId)
          continue
        }
        if (snapshotRequired) refreshTeamTaskPoller(session, taskTurn)
        teamTurnProof.add(repair.sessionId)
      }
    }
  }
  for (const anomaly of bindingRepair.anomalies) {
    log('team/session binding conflict retained fail-closed', anomaly.sessionId.slice(0, 8),
      anomaly.activeTaskId, anomaly.taskIds?.join(',') || anomaly.taskId)
  }
  return bindingRepair
}

// A due scheduled wake becomes one durable continuation event for its exact
// team. It fires only while the team is automatic and dispatching; otherwise
// the occurrence is skipped rather than saved up into a burst.
function fireDueTeamSchedules(now = Date.now()) {
  const woken = []
  let changed = false
  for (const team of activeTeams(state)) {
    if (!team.schedules?.length) continue
    // One malformed wake must never stall the reconciliation of every team.
    try {
      const orphaned = pruneOrphanedTeamSchedules(state, team)
      if (orphaned.length) {
        changed = true
        log('removed scheduled team wakes whose delegated task ended', team.id, orphaned.map(item => item.id).join(','))
      }
      const due = takeDueTeamSchedules(team, { now })
      if (!due.length) continue
      changed = true
      if (team.continuation?.mode !== 'auto-until-blocked' || teamDispatchMode(team) === 'draining') continue
      for (const schedule of due) {
        const queued = queueContinuation(team, {
          taskId: '', kind: 'schedule', replyId: schedule.id, lifecycleVersion: schedule.occurrence,
          note: schedule.note || null, now,
        })
        if (queued.event) woken.push(team.id)
      }
    } catch (error) {
      log('scheduled team wake sweep failed', team.id, String(error?.message || error))
    }
  }
  if (!changed) return
  saveStateNow(state)
  for (const teamId of new Set(woken)) scheduleTeamContinuation(teamId)
}

async function reconcileTeamTasks() {
  // A turn that ends during boot asks for a sweep while status re-adoption is
  // still looking at other sessions. Against that partial snapshot a worker at
  // work has no proof yet and would lose its task. startTeamReconciler() sweeps
  // everything once adoption is done.
  if (!teamRecoveryComplete || teamReconcileRunning) return
  teamReconcileRunning = true
  try {
    const now = Date.now()
    try { fireDueTeamSchedules(now) }
    catch (error) { log('scheduled team wake persistence failed', String(error?.message || error)) }
    repairDurableTeamBindings({ now })
    // A daemon crash can occur after provider submission was promoted but
    // before its overtaking final was flushed. Consume settled exact boundaries
    // synchronously before authority-loss checks. A transient Slack/state error
    // retains a task fence for this sweep, so a recoverable captured final can
    // never be discarded by provider-loss or restart-timeout reconciliation.
    // Unresolved staged input remains fail-closed until native proof.
    const deferredFinalFences = await flushSettledDeferredTeamProviderFinals()
    const tasks = Object.values(state.teamTasks || {}).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
    for (const task of tasks) {
      if (deferredFinalFences.has(task.id)) continue
      if (taskMaintenancePending(state, task)) continue
      const terminal = isTerminalTeamTask(task)
      // Tasks written by the first session-team implementation predate the
      // durable completion-delivery claim. Their terminal result was already
      // posted synchronously, so mark it delivered instead of duplicating it
      // during the first reconciliation after upgrade.
      if (terminal && !Object.hasOwn(task, 'completionDeliveryStatus')) {
        task.completionDeliveryStatus = 'delivered'
        task.completionDeliveryError = null
        task.completionDeliveredAt = task.completedAt || task.updatedAt || new Date(now).toISOString()
        saveStateNow(state)
      }
      for (const reply of task.replies || []) {
        if (!reply.textSlackTs || ['pending', 'uploading'].includes(reply.fileDeliveryStatus) ||
            (reply.fileDeliveryStatus === 'failed' && !reply.fileDeliveryNotifiedAt)) {
          await ensureTeamReplyDelivery(task, reply).catch(error =>
            log('team reply reconciliation failed', task.id, reply.id, String(error?.message || error)))
        }
      }
      for (const report of task.reports || []) {
        if (report.deliveryStatus !== 'delivered') {
          await ensureTeamReportDelivery(task, report).catch(error =>
            log('team turn report reconciliation failed', task.id, report.id, String(error?.message || error)))
        }
      }
      if (task.sourcePayloadSlackTs && targetPayloadCardSettled(task) &&
          Math.max(1, Number(task.payloadAuditInstructionVersion) || 1) !==
            Math.max(1, Number(task.instructionVersion) || 1)) {
        await updateTeamTaskPayloadAudit(task).catch(error =>
          log('team task instruction audit reconciliation failed', task.id, String(error?.message || error)))
      }
      for (const message of task.messages || []) {
        if (message.deliveryStatus === 'delivered') continue
        // An uncertain provider-side attempt is terminal by design: retrying it
        // could inject the same coordinator instruction twice. Preserve the
        // actionable failure without rewriting state or flooding logs every
        // reconciliation sweep.
        if (message.providerDeliveryStatus === 'uncertain') continue
        if (!isWorkerBoundTeamTask(task)) {
          // Saved only when the message first fails: this runs every sweep.
          if (failEndedTaskMessage(message)) saveStateNow(state)
          continue
        }
        if (task.status === 'awaiting_release' || isStandingTeamTask(task)) {
          const target = task.targetSessionId ? state.sessions?.[task.targetSessionId] : null
          if (!target?.pid || !pidAlive(target.pid) || !target.tmux || !(await tmuxAlive(target.tmux))) {
            // A standing worker is expected to be reachable: SAB wakes it once
            // for a pending follow-up rather than leaving it dormant for days.
            if (isStandingTeamTask(task) && !(target?.pid && pidAlive(target.pid))) wakeStandingWorker(task, target)
            continue
          }
        }
        await ensureCoordinatorTaskMessageDelivery(task, message).catch(error => {
          // Dormancy and ordered predecessors are expected durable deferrals,
          // not three-second reconciliation failures. Liveness or predecessor
          // settlement will make a later sweep eligible without log churn.
          if (['worker_dormant', 'worker_not_idle', 'task_message_predecessor_pending'].includes(error?.code)) return
          log('team coordinator message reconciliation failed', task.id, message.id, String(error?.message || error))
        })
      }
      if (terminal && task.completionDeliveryStatus !== 'delivered') {
        await ensureTeamCompletionDelivery(task).catch(error =>
          log('team completion reconciliation failed', task.id, String(error?.message || error)))
      }
      if (terminal && teamTaskDeliverySettled(task) && Date.parse(task.expiresAt || 0) <= now) {
        delete state.teamTasks[task.id]
        saveStateNow(state)
        removeTeamTaskFiles(task)
        continue
      }
      if (isActiveTeamTask(task) && Date.parse(task.expiresAt || 0) <= now) {
        const target = task.targetSessionId ? state.sessions?.[task.targetSessionId] : null
        if (isStandingTeamTask(task)) {
          // The standing worker's own turns are unaffected; only the binding ends.
          if (releaseTeamTaskBinding(target, task)) noteTeamAvailability(target, 'team_task_expired', now)
        } else {
          if (target?.teamActiveTaskId === task.id) {
            delete target.teamActiveTaskId
            noteTeamAvailability(target, 'team_task_expired', now)
          }
          if (target) {
            discardQueuedTeamTaskPrompt(target, task.id)
            clearTeamTurn(target)
            clearTeamInputReservation(target)
            teamTurnProof.delete(target.id)
          }
        }
        failTeamTask(state, task.id, isStandingTeamTask(task)
          ? 'The standing team task had no authenticated activity for 30 days and was released safely.'
          : 'The delegated team task exceeded its seven-day lifetime and was released safely.')
        persistTeamLifecycle(task)
        await ensureTeamCompletionDelivery(task).catch(error =>
          log('team expiry delivery deferred', task.id, String(error?.message || error)))
      } else if (task.status === 'queued' && teamDispatchMode(state.teams?.[task.teamId]) === 'active') await dispatchTeamTask(task)
      else if (isWorkerBoundTeamTask(task)) {
        const target = state.sessions?.[task.targetSessionId]
        const standing = isStandingTeamTask(task)
        const bindingLost = !target || target.channel !== task.targetChannel ||
          state.channels?.[task.targetChannel] !== target.id || boundTeamTaskIdFor(target, task) !== task.id
        // A standing worker may be dormant for days; only its exact native
        // binding matters. A dispatch it never acknowledged still times out.
        const providerMissing = !standing && !(target?.pid && pidAlive(target.pid))
        if (bindingLost || (providerMissing && task.status !== 'awaiting_release')) {
          if (standing) {
            if (releaseTeamTaskBinding(target, task)) noteTeamAvailability(target, 'team_task_authority_lost', now)
          } else if (target?.teamActiveTaskId === task.id) {
            delete target.teamActiveTaskId
            noteTeamAvailability(target, 'team_task_authority_lost', now)
            discardQueuedTeamTaskPrompt(target, task.id)
          }
          failTeamTask(state, task.id, 'The assigned worker session ended or lost exact task/channel authority.')
          persistTeamLifecycle(task)
          await ensureTeamCompletionDelivery(task).catch(error =>
            log('team authority-loss delivery deferred', task.id, String(error?.message || error)))
        } else if (task.status === 'awaiting_release' && teamAutoRelease(state.teams?.[task.teamId]) &&
            teamTaskReleaseReady(task)) {
          await autoReleaseTeamTask(task)
        } else if (task.status === 'dispatching' && task.replies?.some(reply => reply.origin?.kind !== 'peer')) {
          // A reply already journaled by the exact authenticated worker proves
          // the delegated prompt was accepted even when Codex omitted its
          // UserPromptSubmit hook. This also heals reply/task pairs written by
          // an older daemon before this acceptance rule existed.
          const firstReplyAt = Date.parse(task.replies.find(reply => reply.origin?.kind !== 'peer')?.createdAt || '')
          markTeamTaskRunning(state, task.id, { now: Number.isFinite(firstReplyAt) ? firstReplyAt : now })
          saveStateNow(state)
          await updateTeamTaskAudit(task).catch(error =>
            log('team reply acceptance audit deferred', task.id, String(error?.message || error)))
        } else if (task.status === 'dispatching' && Date.parse(task.dispatchClaimedAt || 0) + 5 * 60 * 1000 <= now &&
            !pollers.has(target.id) && !codexPollers.has(target.id) && !piPollers.has(target.id)) {
          if (releaseTeamTaskBinding(target, task)) noteTeamAvailability(target, 'uncertain_dispatch_released', now)
          if (standing && target.teamInputReservation?.source === 'team-standing-task') clearTeamInputReservation(target)
          discardQueuedTeamTaskPrompt(target, task.id)
          failTeamTask(state, task.id, 'Delivery became uncertain before the provider acknowledged the delegated turn; SAB did not retry it to avoid duplicate work.')
          persistTeamLifecycle(task)
          await ensureTeamCompletionDelivery(task).catch(error =>
            log('team dispatch failure delivery deferred', task.id, String(error?.message || error)))
        } else if (!standing && task.status === 'running' && Date.parse(task.startedAt || 0) < teamDaemonStartedAt &&
            Date.now() - teamRecoveredAt >= TEAM_RESTART_PROOF_GRACE_MS && !teamTurnProof.has(target.id)) {
          delete target.teamActiveTaskId
          noteTeamAvailability(target, 'unproved_restart_task_released', now)
          stopPoller(target)
          clearTeamTurn(target)
          clearTeamInputReservation(target)
          failTeamTask(state, task.id,
            'The daemon restarted while this worker turn was active, but no live-turn proof returned; SAB released it without retrying or misattributing a final.')
          persistTeamLifecycle(task)
          await ensureTeamCompletionDelivery(task).catch(error =>
            log('team restart recovery delivery deferred', task.id, String(error?.message || error)))
        }
      }
    }
    // Settled ended tasks' texts leave state.json, a bounded batch per sweep.
    teamTextArchiver.sweep(state, now)
  } finally { teamReconcileRunning = false }
}

function startTeamReconciler() {
  if (teamReconciler) return
  teamRecoveryComplete = true
  teamRecoveredAt = Date.now()
  teamReconciler = setInterval(() => reconcileTeamTasks().catch(error => log('team reconciliation failed', String(error))), TEAM_RECONCILE_MS)
  teamReconciler.unref?.()
  reconcileTeamTasks().then(() => {
    for (const team of Object.values(state.teams || {})) {
      if (team?.continuation?.mode === 'auto-until-blocked' && team.continuation.pending?.length) scheduleTeamContinuation(team.id)
    }
  }).catch(error => log('team reconciliation failed', String(error)))
}

function matchingContinuationTurn(session, team, event) {
  return Boolean(session?.teamTurn?.actor === 'continuation' &&
    session.teamTurn.teamId === team?.id && session.teamTurn.eventId === event?.id)
}

function providerTurnTracked(session) {
  // Persisted start timestamps explain a prior turn, but cannot prove that the
  // provider is still executing after this daemon started. Readoption restores
  // a provider poller only after provider-specific live evidence, so the
  // in-memory poller is the recovery fence for an interrupted continuation.
  return Boolean(session && (pollers.has(session.id) || codexPollers.has(session.id) || piPollers.has(session.id)))
}

async function liveInterruptedContinuationTurn(team, event, coordinator) {
  if (!matchingContinuationTurn(coordinator, team, event) || !providerTurnTracked(coordinator) ||
      state.sessions?.[coordinator.id] !== coordinator ||
      state.channels?.[team.coordinatorChannel] !== coordinator.id ||
      coordinator.channel !== team.coordinatorChannel || !(coordinator.pid > 1) ||
      !pidAlive(coordinator.pid) || !coordinator.tmux) return false
  const expected = Object.freeze({
    sid: coordinator.id, pid: coordinator.pid, tmux: coordinator.tmux,
    turnStartedAt: coordinator.teamTurn.startedAt,
  })
  if (!(await tmuxAlive(expected.tmux)) ||
      !(await validProviderRootClaim(expected.pid, expected.tmux, providerOf(coordinator)))) return false
  return state.sessions?.[expected.sid] === coordinator && coordinator.pid === expected.pid &&
    coordinator.tmux === expected.tmux && coordinator.channel === team.coordinatorChannel &&
    state.channels?.[team.coordinatorChannel] === expected.sid &&
    coordinator.teamTurn?.startedAt === expected.turnStartedAt &&
    matchingContinuationTurn(coordinator, team, event) && providerTurnTracked(coordinator)
}

async function recoverInterruptedTeamContinuations() {
  const notices = []
  let changed = false
  for (const team of Object.values(state.teams || {})) {
    const event = team?.continuation?.active
    if (!event) continue
    const coordinator = sessionByChannel(team.coordinatorChannel)
    if (await liveInterruptedContinuationTurn(team, event, coordinator)) {
      settleContinuation(team, event.id, { status: 'succeeded' })
      changed = true
      log('re-adopted active team continuation', team.id, event.id, coordinator.id.slice(0, 8))
      continue
    }

    // The wake may have reached the provider before the daemon stopped. Never
    // replay that uncertain prompt. Release only a matching bridge-owned turn;
    // an unrelated owner/local turn retains its own authority and lifecycle.
    const matching = matchingContinuationTurn(coordinator, team, event)
    settleContinuation(team, event.id, {
      status: 'needs_owner',
      error: 'Automatic coordinator wake was interrupted by daemon restart; provider delivery could not be proven and was not replayed.',
    })
    if (matching) {
      clearTeamTurn(coordinator)
      clearTeamInputReservation(coordinator)
    }
    clearContinuationWaiting(team)
    changed = true
    notices.push({ channel: team.coordinatorChannel, eventId: event.id })
    log('released uncertain team continuation after restart', team.id, event.id)
  }
  if (changed) saveStateNow(state)
  for (const notice of notices) {
    await post(notice.channel,
      `⚠️ Team continuation \`${notice.eventId}\` was interrupted by the bridge restart. Its provider delivery outcome is uncertain, so SAB did not replay it. Send an owner message in this channel to continue from the authoritative inbox.`).catch(() => {})
  }
}

async function finishTeamTaskForSession(session, result, error = null, {
  warning = null,
  expectedTeamTaskTurn = currentTeamTaskProviderTurn(session),
  reportKey = null,
  observedAt = Date.now(),
  peerTurn: takenPeerTurn = null,
} = {}) {
  // `null` is an authenticated non-match, not permission to borrow the latest
  // mutable task binding. Legacy untracked tasks are synthesized by
  // currentTeamTaskProviderTurn() before reaching this boundary.
  const taskId = expectedTeamTaskTurn?.taskId
  const finalText = String(result || '').trim()
  if (!taskId) {
    if (session.teamActiveTaskId) {
      log('ignored unmatched team task final', session.teamActiveTaskId)
      return false
    }
    const revokedTurn = clearTeamTurn(session)
    if (revokedTurn) saveStateNow(state)
    else saveState(state)
    return false
  }
  let peerTurn = null
  let task
  try {
    task = teamTask(state, taskId)
    if (taskMaintenancePending(state, task)) return false
    if (session.teamActiveTaskId !== task.id || task.targetSessionId !== session.id ||
        task.targetChannel !== session.channel ||
        (expectedTeamTaskTurn &&
         teamTaskProviderWorkGeneration(task) !== expectedTeamTaskTurn.providerWorkGeneration)) {
      log('ignored stale team task final', taskId,
        expectedTeamTaskTurn?.providerWorkGeneration,
        teamTaskProviderWorkGeneration(task))
      return false
    }
    peerTurn = takenPeerTurn?.taskIds.includes(task.id) ? takenPeerTurn.kind : null
    const revokedTurn = clearTeamTurn(session)
    if (peerTurn === 'started') {
      // Another session's message started this turn, so it isn't the task's work: it reports
      // nothing, wakes no one, and even a failed provider turn leaves the task alone. The
      // worker's channel has already shown its reply.
      log('team peer turn ended without a report', task.id)
      teamTurnProof.delete(session.id)
      saveStateNow(state)
      return true
    }
    // A turn another session's message reached can't fail the task by what it ends with.
    if (error && !peerTurn) {
      failTeamTask(state, task.id, error)
    } else {
      const reportWarning = warning || (peerTurn ? PEER_TURN_WARNING : null) || (
        !finalText && teamTaskCompletionPolicy(task) !== LEGACY_COMPLETION_POLICY
          ? 'The provider turn ended without a stable final response.'
          : null
      )
      const reported = reportTeamTaskTurn(state, task.id, {
        targetSessionId: session.id,
        result: finalText,
        warning: reportWarning,
        providerWorkGeneration: expectedTeamTaskTurn?.providerWorkGeneration ?? null,
        reportKey,
        observedAt,
        peerMessage: Boolean(peerTurn),
      })
      if (reported.stale) return false
      if (!reported.created) {
        teamTurnProof.delete(session.id)
        if (revokedTurn) saveStateNow(state)
        return true
      }
    }
  } catch (failure) {
    log('team task completion rejected', taskId, String(failure?.message || failure))
    saveStateNow(state)
    return false
  }
  if (isTerminalTeamTask(task)) {
    delete session.teamActiveTaskId
    noteTeamAvailability(session, task.status === 'failed' ? 'team_task_failed' : 'legacy_team_task_completed')
  } else {
    noteTeamAvailability(session, 'provider_turn_reported_awaiting_release')
  }
  persistTeamLifecycle(task)
  if (isTerminalTeamTask(task)) {
    await ensureTeamCompletionDelivery(task).catch(failure =>
      log('team completion delivery deferred', task.id, String(failure?.message || failure)))
  } else {
    const report = task.reports?.at(-1)
    if (report) await ensureTeamReportDelivery(task, report).catch(failure =>
      log('team turn report delivery deferred', task.id, String(failure?.message || failure)))
    await autoReleaseTeamTask(task)
  }
  if (!session.teamActiveTaskId || teamTaskTurnOwnsCurrentLifecycle(session, expectedTeamTaskTurn)) {
    teamTurnProof.delete(session.id)
  }
  setImmediate(() => reconcileTeamTasks().catch(failure => log('team follow-up dispatch failed', String(failure))))
  return true
}

async function finishTeamTaskWithWarningForSession(session, warning,
  expectedTeamTaskTurn = currentTeamTaskProviderTurn(session), reportKey = null,
  observedAt = Date.now()) {
  const taskId = session?.teamActiveTaskId
  if (!taskId) { clearTeamTurn(session); saveStateNow(state); return false }
  const task = state.teamTasks?.[taskId]
  const latestReply = task?.replies?.at(-1)?.text || ''
  return finishTeamTaskForSession(session,
    latestReply ? `Last authenticated worker update:\n${latestReply}` : '', null,
    { warning, expectedTeamTaskTurn, reportKey, observedAt })
}

async function releaseIdleReadoptedTeamTask(session, label) {
  const task = state.teamTasks?.[session?.teamActiveTaskId]
  if (!task || task.targetSessionId !== session.id || task.targetChannel !== session.channel) return false
  if (task.status === 'awaiting_release') {
    // The provider turn was already durably reported before restart. Preserve
    // the task reservation and wait for coordinator release or follow-up.
    saveStateNow(state)
    return true
  }
  if (isWorkerBoundTeamTask(task)) {
    // Unlike a stable-idle observation made by the live poller, boot-time idle
    // has no continuous proof that the provider actually completed this turn:
    // the host may have died after the dispatch journal was written but before
    // input delivery. Fail closed and never replay this historical task. Fresh
    // queued work remains eligible after this exact session fence is released.
    return failTeamTaskForSession(session,
      `${label} was idle when SAB re-adopted the session after restart. The historical worker turn could not be proven complete and was released without replay.`)
  }
  delete session.teamActiveTaskId
  noteTeamAvailability(session, 'team_task_failed')
  saveStateNow(state)
  return false
}

function readoptedTeamTaskFingerprint(session) {
  if (!session) return null
  return Object.freeze({
    sid: session.id,
    pid: session.pid,
    tmux: session.tmux,
    channel: session.channel,
    taskId: session.teamActiveTaskId,
    provider: providerOf(session),
    codexTurnStartedAt: session.codexTurnStartedAt || null,
    piTurnStartedAt: session.piTurnStartedAt || null,
    teamTurnStartedAt: session.teamTurn?.startedAt || null,
    inputAcceptedAt: session.teamInputReservation?.acceptedAt || null,
  })
}

function readoptedTeamTaskStillIdle(session, expected, { trackedProviderTurn = null } = {}) {
  if (!session || !expected) return false
  const providerTurnMatches = trackedProviderTurn === 'pi'
    ? expected.provider === 'pi' && expected.piTurnStartedAt &&
      session.piTurnStartedAt === expected.piTurnStartedAt && !session.codexTurnStartedAt
    : !session.codexTurnStartedAt && !session.piTurnStartedAt
  return Boolean(state.sessions?.[expected.sid] === session &&
    session.id === expected.sid && session.pid === expected.pid && session.tmux === expected.tmux &&
    session.channel === expected.channel && session.teamActiveTaskId === expected.taskId &&
    providerOf(session) === expected.provider && state.channels?.[expected.channel] === expected.sid &&
    (session.teamTurn?.startedAt || null) === expected.teamTurnStartedAt &&
    (session.teamInputReservation?.acceptedAt || null) === expected.inputAcceptedAt &&
    expected.pid > 1 && pidAlive(expected.pid) && !teamTurnProof.has(expected.sid) &&
    !pollers.has(expected.sid) && !codexPollers.has(expected.sid) && !piPollers.has(expected.sid) &&
    providerTurnMatches)
}

async function releaseIdleReadoptedTeamTaskIfStillIdle(session, expected, label, options = {}) {
  if (!readoptedTeamTaskStillIdle(session, expected, options)) return false
  if (!(await tmuxAlive(expected.tmux)) ||
      !(await validProviderRootClaim(expected.pid, expected.tmux, expected.provider))) return false
  if (!readoptedTeamTaskStillIdle(session, expected, options)) return false
  // Clear only the exact idle snapshot that survived both asynchronous process
  // checks. A delayed prompt hook will have installed a poller/turn marker and
  // fails the final predicate, so this cannot erase a newly active owner turn.
  if (options.trackedProviderTurn === 'pi') stopPoller(session)
  const clearedTurn = clearTeamTurn(session)
  const clearedInput = clearTeamInputReservation(session)
  if (expected.taskId) return releaseIdleReadoptedTeamTask(session, label)
  if (options.trackedProviderTurn || clearedTurn || clearedInput) saveStateNow(state)
  return true
}

// An account handover owns its exact task until it settles: a provider stop or
// idle surface during it is that maintenance, not the worker giving up.
function accountMaintenanceHoldsTask(session) {
  const task = state.teamTasks?.[session?.teamActiveTaskId || session?.teamStandingTaskId]
  return Boolean(task && task.targetSessionId === session.id && taskMaintenancePending(state, task))
}

async function failTeamTaskForSession(session, reason, { preserveReported = false } = {}) {
  if (accountMaintenanceHoldsTask(session)) {
    if (clearTeamTurn(session)) saveStateNow(state)
    log('kept team task under account maintenance', session.id.slice(0, 8), String(reason).slice(0, 120))
    return false
  }
  const taskId = session?.teamActiveTaskId
  const revokedTurn = clearTeamTurn(session)
  if (!taskId) {
    if (revokedTurn) saveStateNow(state)
    return false
  }
  const existingTask = state.teamTasks?.[taskId]
  if (preserveReported && existingTask?.status === 'awaiting_release' &&
      existingTask.targetSessionId === session.id && existingTask.targetChannel === session.channel) {
    noteTeamAvailability(session, 'reported_task_provider_dormant')
    saveStateNow(state)
    teamTurnProof.delete(session.id)
    return true
  }
  delete session.teamActiveTaskId
  noteTeamAvailability(session, 'team_task_failed')
  discardQueuedTeamTaskPrompt(session, taskId)
  let task
  try { task = failTeamTask(state, taskId, reason) }
  catch { saveStateNow(state); return false }
  persistTeamLifecycle(task)
  await ensureTeamCompletionDelivery(task).catch(error =>
    log('team failure delivery deferred', task.id, String(error?.message || error)))
  teamTurnProof.delete(session.id)
  return true
}

// Assert a coordinator's current dispatch authority. An exhausted automatic
// budget may renew only by claiming a pending authenticated event of this
// exact team; the claim is persisted before the caller's side effect.
function coordinatorAuthority(team) {
  return { teamId: team.id, allowContinuation: team.continuation?.mode === 'auto-until-blocked', state }
}

function requireCoordinatorDispatch(session, team, authority = coordinatorAuthority(team)) {
  try {
    assertCoordinatorDispatch(session, authority)
  } catch (error) {
    if (!['dispatch_budget_exhausted', 'owner_turn_required'].includes(error?.code)) throw error
    const renewed = claimContinuationDispatchAuthority(team, session)
    if (!renewed) throw error
    saveStateNow(state)
    log('renewed coordinator dispatch authority', team.id, renewed.event.id,
      `${renewed.coalescedCount} event(s)`)
    assertCoordinatorDispatch(session, authority)
  }
  return authority
}

// ---- waking dormant workers ----------------------------------------------
// A dormant worker is resumed only when it holds an active task in the
// waking team: queued for its channel, or bound to its exact native session.
// Waking never resurrects a session without one, and is rate-limited.
const TEAM_WAKE_INTERVAL_MS = 2 * 60 * 1000
const TEAM_STANDING_AUTO_WAKE_MS = 10 * 60 * 1000
const teamWakeAttempts = new Map() // session ID → last wake request
const standingAutoWakes = new Map() // task ID → last automatic wake

function wakeableTeamTask(team, channel, target) {
  // A draining team cannot claim queued work, so only bound work qualifies.
  const queuedQualifies = teamDispatchMode(team) !== 'draining'
  return Object.values(state.teamTasks || {}).find(task => task.teamId === team.id &&
    task.targetChannel === channel && isActiveTeamTask(task) &&
    ((queuedQualifies && task.status === 'queued') || task.targetSessionId === target.id)) || null
}

function wakeSessionForTeam(target, reason) {
  if (activeTransition(target.channel) || updatingSessions.has(target.id) || restarting.has(target.id) ||
      resurrectInFlight.has(target.id)) return false
  teamWakeAttempts.set(target.id, Date.now())
  log('team wake', target.id.slice(0, 8), reason)
  setImmediate(() => resurrect(target).catch(error =>
    log('team wake failed', target.id.slice(0, 8), String(error?.message || error))))
  return true
}

// SAB wakes a dormant standing worker at most once per pending coordinator
// message, never after the owner ended it, and never retries a failed resume.
function wakeStandingWorker(task, target) {
  if (!target || state.sessions?.[target.id] !== target || target.channel !== task.targetChannel ||
      state.channels?.[task.targetChannel] !== target.id || target.teamStandingTaskId !== task.id ||
      target.ownerEndedAt) return false
  const message = (task.messages || []).find(item => item.deliveryStatus === 'pending')
  if (!message || message.autoWakeAt) return false
  const last = standingAutoWakes.get(task.id) || 0
  if (Date.now() - last < TEAM_STANDING_AUTO_WAKE_MS) return false
  standingAutoWakes.set(task.id, Date.now())
  message.autoWakeAt = new Date().toISOString()
  saveStateNow(state)
  if (!wakeSessionForTeam(target, `standing task ${task.id} has a pending coordinator message`)) return false
  void post(task.targetChannel, `⏰ Waking this standing worker: task \`${task.id}\` has a pending coordinator message.`).catch(() => {})
  return true
}

function teamTreeNode(team, depth = 1) {
  return {
    name: team.name,
    depth,
    dispatchMode: teamDispatchMode(team),
    continuation: team.continuation?.mode || 'manual',
    autoRelease: teamAutoRelease(team),
    members: Object.entries(team.members || {}).map(([channel, member]) => {
      const session = sessionByChannel(channel)
      const authoritative = Boolean(session && state.channels?.[channel] === session.id && session.channel === channel)
      const live = authoritative && Boolean(session.pid && pidAlive(session.pid))
      const sub = member.role === 'worker' ? coordinatedTeamForChannel(state, channel) : null
      return {
        alias: member.alias,
        role: member.role,
        provider: authoritative ? providerOf(session) : null,
        availability: !authoritative ? 'unavailable' : live ? 'live' : 'dormant',
        ...(member.addedBy?.kind ? { addedBy: member.addedBy.kind } : {}),
        coordinatesTeam: sub?.name || null,
        activeTasks: Object.values(state.teamTasks || {})
          .filter(task => task.teamId === team.id && task.targetChannel === channel && isActiveTeamTask(task))
          .map(task => ({
            id: task.id,
            status: task.status,
            reservation: isStandingTeamTask(task) ? 'standing' : 'exclusive',
            pendingGates: [...(task.pendingGates || [])],
            releaseReady: teamTaskReleaseReady(task),
            updatedAt: task.updatedAt || task.createdAt,
          })),
        ...(sub && depth < 4 ? { team: teamTreeNode(sub, depth + 1) } : {}),
      }
    }),
    pending: Object.values(team.pendingMembers || {}).map(reservation => ({
      alias: reservation.alias, ...(reservation.createsTeam ? { createsTeam: reservation.createsTeam } : {}),
    })),
    schedules: (team.schedules || []).map(publicTeamSchedule),
  }
}

function teamAccountMoveSession(team, channel) {
  return teamAccountMoveTarget(state, team, channel, { sessionFor: sessionByChannel, isLocal: session => {
    try { return nodeIdForSession(session) === LOCAL_NODE_ID } catch { return false } // an unreadable node binding is not local
  } })
}

// The session a coordinator's account move or compaction acts on: a worker of
// the team it coordinates (--to) or its own (--self).
function resolveTeamActionTarget(team, coordinator, { to, self }, verb) {
  const channel = self ? coordinator.channel : resolveTeamPeer(state, team.id, to).channel
  const found = teamAccountMoveSession(team, channel)
  if (!found.session) throw new TeamError('target_authority_lost', `That session cannot ${verb}: ${found.reason}.`, 409)
  return { channel, alias: team.members?.[channel]?.alias || 'coordinator', session: found.session }
}

function currentTeamActionTarget(record, channel) {
  let team
  try { team = teamById(state, record.teamId) } catch { return { reason: 'its team was closed' } }
  if (team.coordinatorChannel !== record.coordinatorChannel) return { reason: 'the team has another coordinator' }
  return teamAccountMoveSession(team, channel)
}

function requireCoordinatedTeam(session, selector = null) {
  const team = coordinatedTeamForChannel(state, session.channel)
  if (!team) throw new TeamError('task_control_not_allowed', 'Only a team coordinator may do that.', 403)
  if (selector != null && String(selector) !== team.id && String(selector).toLowerCase() !== team.name) {
    throw new TeamError('team_not_coordinated', 'This session coordinates a different team.', 403)
  }
  return team
}

function acceptedTeamMutation(session, task, requestId) {
  const mutation = teamMutationForRequest(state, session.channel, requestId, { taskId: task.id })
  // The original atomic write may have failed after mutating this process's
  // in-memory journal. Every idempotent POST receipt is also a recovery point:
  // never confirm accepted state until that exact mutation is durable again.
  saveStateNow(state)
  return mutation
}

const teamService = {
  async context(caller) {
    const session = await resolveTeamCaller(caller)
    return teamRuntimeContext(session)
  },
  async peers(caller) {
    const session = await resolveTeamCaller(caller)
    return teamRuntimeContext(session).peers
  },
  async inbox(caller, { limit, after, cursor, active, target, status, since, team } = {}) {
    const session = await resolveTeamCaller(caller)
    requireTeamCallerContext(session)
    if (after) {
      return {
        tasks: tasksForChannel(state, session.channel, { limit, after }).map(task => publicTeamTask(task, session.channel)),
        nextCursor: null,
      }
    }
    const page = tasksPageForChannel(state, session.channel, { limit, cursor, active, target, status, since, team })
    return {
      tasks: page.tasks.map(task => publicTeamTask(task, session.channel)),
      nextCursor: page.nextCursor,
    }
  },
  async task(caller, taskId) {
    const session = await resolveTeamCaller(caller)
    requireTeamCallerContext(session)
    return publicTeamTask(teamTask(state, taskId), session.channel)
  },
  async mutation(caller, requestId, taskId = null) {
    const session = await resolveTeamCaller(caller)
    requireTeamCallerContext(session)
    const mutation = teamMutationForRequest(state, session.channel, requestId, { taskId })
    // A prior mutation can have changed this process's in-memory journal and
    // then failed its synchronous atomic write. A recovery lookup must not call
    // that volatile record accepted until it has made the state durable again.
    saveStateNow(state)
    return mutation
  },
  async send(caller, request) {
    const session = await resolveTeamCaller(caller)
    const context = requireTeamCallerContext(session)
    if (context.role !== 'coordinator') throw new TeamError('dispatch_not_allowed', 'Only the team coordinator may create worker tasks.', 403)
    if (activeTransition(session.channel) || switchingSids.has(session.id)) throw new TeamError('source_switching', 'The coordinator is switching providers.', 409)
    const team = teamById(state, context.id)
    if (request.team != null && String(request.team) !== team.id && String(request.team).toLowerCase() !== team.name) {
      throw new TeamError('team_not_coordinated', 'This session coordinates a different team.', 403)
    }
    const authority = coordinatorAuthority(team)
    const destination = resolveTeamPeer(state, context.id, request.to)
    const parentTask = request.parentTaskId ? teamTask(state, request.parentTaskId) : null
    if (parentTask && (parentTask.teamId !== team.id || parentTask.sourceChannel !== session.channel ||
        parentTask.targetChannel !== destination.channel || !isTerminalTeamTask(parentTask))) {
      throw new TeamError('invalid_continuation_task',
        'A continuation must target the same worker as one exact terminal task from this coordinator.', 409)
    }
    const destinationSession = sessionByChannel(destination.channel)
    if (!destinationSession || state.channels?.[destination.channel] !== destinationSession.id ||
        destinationSession.channel !== destination.channel || nodeIdForSession(destinationSession) !== LOCAL_NODE_ID) {
      throw new TeamError('target_authority_lost', 'That worker no longer has an authoritative local SAB session.', 409)
    }
    const prior = teamTaskForRequest(state, session.channel, request.requestId)
    if (prior) {
      let retryFiles = []
      try {
        retryFiles = request.paths?.length ? teamSourceFileMetadata(session.cwd, request.paths) : []
      }
      catch (error) {
        if (error instanceof ArtifactUploadError) throw new TeamError(error.code, error.message, error.status)
        throw error
      }
      assertTeamTaskRetry(state, prior, {
        teamId: context.id, target: request.to, text: request.text, files: retryFiles,
        parentTaskId: parentTask?.id || null,
      })
      return {
        task: publicTeamTask(prior, session.channel), created: false,
        mutation: acceptedTeamMutation(session, prior, request.requestId),
      }
    }
    requireCoordinatorDispatch(session, team, authority)
    const taskId = `task_${crypto.randomBytes(12).toString('base64url')}`
    let files = []
    try { files = stageTeamFiles(session, request.paths || [], taskId) }
    catch (error) {
      if (error instanceof ArtifactUploadError) throw new TeamError(error.code, error.message, error.status)
      throw error
    }
    let result
    try {
      result = createTeamTask(state, {
        id: taskId,
        teamId: context.id,
        sourceChannel: session.channel,
        sourceSessionId: session.id,
        sourceProvider: providerOf(session),
        sourceNodeId: nodeIdForSession(session),
        target: request.to,
        text: request.text,
        files,
        parentTaskId: parentTask?.id || null,
        reservation: request.standing === true ? 'standing' : null,
        requestId: request.requestId,
      })
    } catch (error) {
      if (files.length) removeTeamFiles(taskId)
      throw error
    }
    consumeCoordinatorDispatch(session, authority)
    saveStateNow(state)
    for (const removed of result.pruned || []) removeTeamTaskFiles(removed)
    await ensureTeamTaskAudit(result.task)
    await dispatchTeamTask(result.task)
    return {
      task: publicTeamTask(result.task, session.channel), created: true,
      mutation: acceptedTeamMutation(session, result.task, request.requestId),
    }
  },
  async continue(caller, request) {
    const session = await resolveTeamCaller(caller)
    const context = requireTeamCallerContext(session)
    if (context.role !== 'coordinator') throw new TeamError('dispatch_not_allowed', 'Only the team coordinator may continue work.', 403)
    // A bounded journal may prune the terminal parent after the continuation is
    // accepted. Recover that exact mutation before loading parent history so an
    // idempotent retry never depends on an already-pruned record.
    const prior = teamTaskForRequest(state, session.channel, request.requestId)
    if (prior) {
      assertTeamTaskRetry(state, prior, {
        teamId: context.id,
        target: prior.targetChannel,
        text: request.text,
        files: [],
        parentTaskId: request.taskId,
      })
      // The original create may have mutated memory and then failed its atomic
      // write. An idempotent retry must make that exact accepted mutation
      // durable again before acknowledging it to the caller.
      saveStateNow(state)
      return {
        task: publicTeamTask(prior, session.channel), created: false,
        mutation: acceptedTeamMutation(session, prior, request.requestId),
      }
    }
    const previous = teamTask(state, request.taskId)
    if (previous.sourceChannel !== session.channel || previous.teamId !== context.id || !isTerminalTeamTask(previous)) {
      throw new TeamError('invalid_continuation_task', 'Only one of this coordinator\'s terminal tasks may be continued.', 409)
    }
    return teamService.send(caller, {
      // Channel identity is immutable; the historical presentation alias may
      // have changed after a remove/re-add cycle.
      to: previous.targetChannel,
      text: request.text,
      paths: [],
      requestId: request.requestId,
      parentTaskId: previous.id,
    })
  },
  async reply(caller, request) {
    const session = await resolveTeamCaller(caller)
    requireTeamCallerContext(session)
    const task = teamTask(state, request.taskId)
    if (task.targetChannel !== session.channel || task.targetSessionId !== session.id) {
      throw new TeamError('reply_not_allowed', 'This native worker session does not own that task.', 403)
    }
    const priorReply = task.replies.find(reply => reply.requestId === request.requestId)
    if (priorReply) {
      let retryFiles = []
      try { retryFiles = request.paths?.length ? teamSourceFileMetadata(session.cwd, request.paths) : [] }
      catch (error) {
        if (error instanceof ArtifactUploadError) throw new TeamError(error.code, error.message, error.status)
        throw error
      }
      const append = request.pendingGates === undefined ? appendTeamTaskReply : appendTeamTaskCheckpoint
      const appended = append(state, task.id, {
        requestId: request.requestId, fromChannel: session.channel, text: request.text, files: retryFiles,
        ...(request.pendingGates === undefined ? {} : { pendingGates: request.pendingGates }),
      })
      const workerProof = !isStandingTeamTask(task) && (appended.accepted ||
        (task.status === 'running' && session.teamActiveTaskId === task.id))
      const startCodexStatus = workerProof && recordTeamWorkerProof(session, task)
      const continuationTeamId = !appended.reply.origin && shouldWakeForTeamReply(state.teams?.[task.teamId], appended)
        ? stageTeamContinuation(task, {
            kind: 'reply', replyId: appended.reply.id,
            lifecycleVersion: appended.reply.lifecycleVersion || task.lifecycleVersion,
          })
        : null
      // The first attempt may have mutated this process's journal before its
      // synchronous write failed. Re-persist every idempotent recovery before
      // any Slack delivery, even when no new acceptance or wake was created.
      saveStateNow(state)
      if (startCodexStatus) startCodexPoller(session)
      if (continuationTeamId) scheduleTeamContinuation(continuationTeamId)
      if (appended.accepted || request.pendingGates !== undefined) {
        await updateTeamTaskAudit(task).catch(error =>
          log('team reply acceptance audit deferred', task.id, String(error?.message || error)))
      }
      await ensureTeamReplyDelivery(task, appended.reply)
      return {
        reply: publicTeamReply(task, appended.reply, task.sourceChannel),
        task: publicTeamTask(task, task.sourceChannel),
        created: false,
        mutation: acceptedTeamMutation(session, task, request.requestId),
      }
    }
    if (boundTeamTaskIdFor(session, task) !== task.id) {
      throw new TeamError('reply_not_allowed', 'This live worker session no longer owns that active task.', 403)
    }
    const { member } = resolveTeamPeer(state, task.teamId, session.channel)
    // Collaborators gain no authority from a reply, but a liaison's coordinator
    // sees which updates a collaborator's turn produced. Such a turn may not
    // move the task lifecycle: gates and completion stay the worker's own.
    const origin = session.teamTurn?.actor === 'collaborator'
      ? { kind: 'collaborator', ...(session.teamTurn.collaborator || {}) }
      : null
    if (origin && request.pendingGates !== undefined) {
      throw new TeamError('collaborator_turn_denied', 'A collaborator-started turn cannot change task gates.', 403)
    }
    if (request.pendingGates !== undefined) assertPeerTurnAllows(session, task, 'change task gates')
    const replyId = `reply_${crypto.randomBytes(12).toString('base64url')}`
    if (request.paths?.length && !member.files) throw new TeamError('files_not_allowed', 'File relay is not enabled for this worker.', 403)
    let files = []
    try { files = stageTeamFiles(session, request.paths || [], replyId) }
    catch (error) {
      if (error instanceof ArtifactUploadError) throw new TeamError(error.code, error.message, error.status)
      throw error
    }
    let appended
    try {
      const append = request.pendingGates === undefined ? appendTeamTaskReply : appendTeamTaskCheckpoint
      appended = append(state, task.id, {
        id: replyId, requestId: request.requestId, fromChannel: session.channel, text: request.text, files,
        origin: origin || (peerTurnHolds(session, task) ? { kind: 'peer' } : null),
        ...(request.pendingGates === undefined ? {} : { pendingGates: request.pendingGates }),
      })
    } catch (error) {
      if (files.length) removeTeamFiles(replyId)
      throw error
    }
    const reply = appended.reply
    if (!appended.created) {
      if (files.length) removeTeamFiles(replyId)
      await ensureTeamReplyDelivery(task, reply)
      return {
        reply: publicTeamReply(task, reply, task.sourceChannel),
        task: publicTeamTask(task, task.sourceChannel),
        created: false,
        mutation: acceptedTeamMutation(session, task, request.requestId),
      }
    }
    const startCodexStatus = !isStandingTeamTask(task) && recordTeamWorkerProof(session, task)
    // A collaborator-originated update is delivered and kept in the inbox, but
    // it never wakes, or renews the budget of, the coordinator above.
    const continuationTeamId = !reply.origin && shouldWakeForTeamReply(state.teams?.[task.teamId], appended)
      ? stageTeamContinuation(task, {
          kind: 'reply', replyId: reply.id,
          lifecycleVersion: reply.lifecycleVersion || task.lifecycleVersion,
        })
      : null
    saveStateNow(state)
    if (startCodexStatus) startCodexPoller(session)
    if (continuationTeamId) scheduleTeamContinuation(continuationTeamId)
    if (appended.accepted || request.pendingGates !== undefined) {
      await updateTeamTaskAudit(task).catch(error =>
        log('team reply acceptance audit deferred', task.id, String(error?.message || error)))
    }
    await ensureTeamReplyDelivery(task, reply)
    return {
      reply: publicTeamReply(task, reply, task.sourceChannel),
      task: publicTeamTask(task, task.sourceChannel),
      created: true,
      mutation: acceptedTeamMutation(session, task, request.requestId),
    }
  },
  async checkpoint(caller, request) {
    if (request.paths?.length) throw new TeamError('files_not_allowed', 'Checkpoint updates do not accept files.')
    return teamService.reply(caller, {
      ...request,
      paths: [],
      pendingGates: request.pendingGates,
    })
  },
  async complete(caller, request) {
    const session = await resolveTeamCaller(caller)
    requireTeamCallerContext(session)
    const task = teamTask(state, request.taskId)
    if (task.targetChannel !== session.channel || task.targetSessionId !== session.id) {
      throw new TeamError('completion_not_allowed', 'This live worker session does not own that active task.', 403)
    }
    const priorRequest = [task.completionRequest, ...(task.completionRequestHistory || [])]
      .find(item => item?.requestId === request.requestId)
    if (!priorRequest && boundTeamTaskIdFor(session, task) !== task.id) {
      throw new TeamError('completion_not_allowed', 'This live worker session does not own that active task.', 403)
    }
    if (!priorRequest && session.teamTurn?.actor === 'collaborator') {
      throw new TeamError('collaborator_turn_denied', 'A collaborator-started turn cannot declare a task complete.', 403)
    }
    if (!priorRequest) assertPeerTurnAllows(session, task, 'declare this task complete')
    if (!Number.isSafeInteger(Number(request.providerWorkGeneration)) || Number(request.providerWorkGeneration) < 1) {
      throw new TeamError('invalid_work_generation',
        'Task completion must include the provider work generation from the current SAB task prompt.', 400)
    }
    const result = requestTeamTaskCompletion(state, task.id, {
      targetSessionId: session.id,
      fromChannel: session.channel,
      summary: request.text,
      requestId: request.requestId,
      expectedProviderWorkGeneration: request.providerWorkGeneration,
    })
    const startCodexStatus = isWorkerBoundTeamTask(task) && !isStandingTeamTask(task)
      ? recordTeamWorkerProof(session, task)
      : false
    const continuationTeamId = result.created && task.status === 'awaiting_release'
      ? stageTeamContinuation(task, {
          kind: 'ready', lifecycleVersion: result.request.lifecycleVersion || task.lifecycleVersion,
        })
      : null
    saveStateNow(state)
    if (startCodexStatus) startCodexPoller(session)
    if (continuationTeamId) scheduleTeamContinuation(continuationTeamId)
    await updateTeamTaskAudit(task).catch(error =>
      log('team completion declaration audit deferred', task.id, String(error?.message || error)))
    if (result.created) await autoReleaseTeamTask(task)
    return {
      task: publicTeamTask(task, session.channel), created: result.created,
      mutation: acceptedTeamMutation(session, task, request.requestId),
    }
  },
  async release(caller, request) {
    const session = await resolveTeamCaller(caller)
    const context = requireTeamCallerContext(session)
    if (context.role !== 'coordinator') throw new TeamError('task_control_not_allowed', 'Only the team coordinator may release work.', 403)
    const team = teamById(state, context.id)
    assertCoordinatorTaskControl(session, coordinatorAuthority(team))
    const task = teamTask(state, request.taskId)
    try {
      const accepted = teamMutationForRequest(state, session.channel, request.requestId, { taskId: task.id })
      if (accepted.kind !== 'release') {
        throw new TeamError('request_conflict', 'That request ID was already used for another team operation.', 409)
      }
      // The original release may have mutated memory and then failed its atomic
      // state write. Persist again before an idempotent retry confirms success.
      saveStateNow(state)
      return { task: publicTeamTask(task, session.channel), created: false, mutation: accepted }
    } catch (error) {
      if (error?.code !== 'mutation_not_found') throw error
    }
    const target = state.sessions?.[task.targetSessionId]
    if (!target || target.channel !== task.targetChannel || state.channels?.[task.targetChannel] !== target.id ||
        boundTeamTaskIdFor(target, task) !== task.id) {
      throw new TeamError('target_authority_lost', 'The exact reserved worker session is no longer authoritative.', 409)
    }
    const result = releaseTeamTask(state, task.id, {
      sourceChannel: session.channel,
      requestId: request.requestId,
    })
    releaseTeamTaskBinding(target, task)
    noteTeamAvailability(target, 'coordinator_released_task')
    persistTeamLifecycle(task, { enqueueContinuation: false })
    await ensureTeamCompletionDelivery(task).catch(error =>
      log('team release delivery deferred', task.id, String(error?.message || error)))
    setImmediate(() => reconcileTeamTasks().catch(error => log('team release follow-up failed', String(error))))
    return {
      task: publicTeamTask(task, session.channel), created: result.created,
      mutation: acceptedTeamMutation(session, task, request.requestId),
    }
  },
  async cancel(caller, request) {
    const session = await resolveTeamCaller(caller)
    const context = requireTeamCallerContext(session)
    if (context.role !== 'coordinator') throw new TeamError('task_control_not_allowed', 'Only the team coordinator may cancel queued work.', 403)
    const team = teamById(state, context.id)
    assertCoordinatorTaskControl(session, coordinatorAuthority(team))
    const effectiveRequestId = request.requestId || `cancel:${request.taskId}`
    const task = cancelQueuedTeamTask(state, request.taskId, {
      sourceChannel: session.channel, reason: request.reason, requestId: effectiveRequestId,
    })
    // A cancelled standing task releases its exact worker binding.
    revokeCancelledTeamTasks([task.id])
    saveStateNow(state)
    removeTeamFiles(task.id)
    await ensureTeamCompletionDelivery(task)
    setImmediate(() => reconcileTeamTasks().catch(error => log('team cancel follow-up failed', String(error))))
    return {
      task: publicTeamTask(task, session.channel),
      mutation: acceptedTeamMutation(session, task, effectiveRequestId),
    }
  },
  async replace(caller, request) {
    const session = await resolveTeamCaller(caller)
    const context = requireTeamCallerContext(session)
    if (context.role !== 'coordinator') throw new TeamError('task_control_not_allowed', 'Only the team coordinator may replace queued work.', 403)
    const team = teamById(state, context.id)
    assertCoordinatorTaskControl(session, coordinatorAuthority(team))
    const result = replaceQueuedTeamTask(state, request.taskId, {
      sourceChannel: session.channel, text: request.text, requestId: request.requestId,
    })
    saveStateNow(state)
    const updated = await updateTeamTaskPayloadAudit(result.task)
    if (!updated) throw new TeamError('slack_audit_failed', 'The replacement is durable, but Slack could not update one or more task instruction cards; SAB will retry.', 502)
    return {
      task: publicTeamTask(result.task, session.channel), created: result.created,
      mutation: acceptedTeamMutation(session, result.task, request.requestId),
    }
  },
  async message(caller, request) {
    const session = await resolveTeamCaller(caller)
    const context = requireTeamCallerContext(session)
    if (context.role !== 'coordinator') throw new TeamError('task_control_not_allowed', 'Only the team coordinator may message its worker.', 403)
    const team = teamById(state, context.id)
    assertCoordinatorTaskControl(session, coordinatorAuthority(team))
    const task = teamTask(state, request.taskId)
    const result = appendCoordinatorTaskMessage(state, task.id, {
      sourceChannel: session.channel, text: request.text, requestId: request.requestId,
    })
    saveStateNow(state)
    try { await ensureCoordinatorTaskMessageDelivery(task, result.message) }
    catch (error) {
      if (!['worker_dormant', 'worker_not_idle', 'task_message_predecessor_pending'].includes(error?.code)) throw error
      log('queued coordinator task message for later ordered delivery', task.id, result.message.id, error.code)
    }
    return {
      message: publicTeamMessage(result.message, task),
      task: publicTeamTask(task, session.channel), created: result.created,
      mutation: acceptedTeamMutation(session, task, request.requestId),
    }
  },
  async schedule(caller, request) {
    const session = await resolveTeamCaller(caller)
    requireTeamCallerContext(session)
    const team = requireCoordinatedTeam(session, request.team)
    assertCoordinatorTaskControl(session, coordinatorAuthority(team))
    // A wake creates future automatic turns. Only an owner turn, or the turn
    // handling a standing task from the team above, may register one; an
    // automatic continuation (including a woken one) cannot renew itself.
    const actor = session.teamTurn?.actor
    if (!['owner', 'delegated'].includes(actor)) {
      throw new TeamError('schedule_turn_required',
        'Scheduled wakes are registered from an owner turn or the turn that handles this coordinator\'s standing task.', 403)
    }
    if (team.continuation?.mode !== 'auto-until-blocked') {
      throw new TeamError('continuation_manual',
        'Scheduled wakes need automatic continuation; the owner enables it with `/sab-team auto`.', 409)
    }
    const result = addTeamSchedule(team, {
      every: request.every || null, at: request.at || null, note: request.note, requestId: request.requestId,
      createdBy: { actor, sessionId: session.id },
      sourceTaskId: actor === 'delegated' ? session.teamTurn.sourceTaskId : null,
    })
    saveStateNow(state)
    if (result.created) {
      const cadence = result.schedule.kind === 'every'
        ? `every ${Math.round(result.schedule.intervalMs / 60_000)} min until ${result.schedule.expiresAt}`
        : `at ${result.schedule.nextAt}`
      await post(team.coordinatorChannel,
        `⏰ Scheduled team wake \`${result.schedule.id}\` ${cadence}${result.schedule.note ? ` — ${result.schedule.note}` : ''}.`).catch(() => {})
    }
    return { schedule: publicTeamSchedule(result.schedule), created: result.created }
  },
  async schedules(caller, request = {}) {
    const session = await resolveTeamCaller(caller)
    requireTeamCallerContext(session)
    const team = requireCoordinatedTeam(session, request.team)
    return (team.schedules || []).map(publicTeamSchedule)
  },
  async unschedule(caller, request) {
    const session = await resolveTeamCaller(caller)
    requireTeamCallerContext(session)
    const team = requireCoordinatedTeam(session, request.team)
    assertCoordinatorTaskControl(session, coordinatorAuthority(team))
    const removed = removeTeamSchedule(team, String(request.id || ''))
    saveStateNow(state)
    await post(team.coordinatorChannel, `⏰ Removed scheduled team wake \`${removed.id}\`.`).catch(() => {})
    return { schedule: publicTeamSchedule(removed), removed: true }
  },
  async wake(caller, request) {
    const session = await resolveTeamCaller(caller)
    requireTeamCallerContext(session)
    const team = requireCoordinatedTeam(session, request.team)
    assertCoordinatorTaskControl(session, coordinatorAuthority(team))
    const { channel, member } = resolveTeamPeer(state, team.id, request.to)
    const target = sessionByChannel(channel)
    if (!target || state.channels?.[channel] !== target.id || target.channel !== channel ||
        nodeIdForSession(target) !== LOCAL_NODE_ID) {
      throw new TeamError('target_authority_lost', 'That worker no longer has an authoritative local SAB session.', 409)
    }
    if (target.pid && pidAlive(target.pid)) return { woke: false, reason: 'already_live', alias: member.alias }
    if (target.ownerEndedAt) {
      throw new TeamError('owner_ended', 'The owner ended that session; only the owner resumes it.', 409)
    }
    const task = wakeableTeamTask(team, channel, target)
    if (!task) {
      throw new TeamError('no_active_task',
        'That worker holds no active task in this team; SAB never wakes a session without one.', 409)
    }
    if (Date.now() - (teamWakeAttempts.get(target.id) || 0) < TEAM_WAKE_INTERVAL_MS) {
      throw new TeamError('wake_rate_limited', 'That worker was woken moments ago; wait for its SessionStart.', 429)
    }
    if (!wakeSessionForTeam(target, `coordinator wake for task ${task.id}`)) {
      return { woke: false, reason: 'already_waking_or_in_maintenance', alias: member.alias, taskId: task.id }
    }
    await post(team.coordinatorChannel,
      `⏰ Waking <#${channel}> (\`${member.alias}\`) for its active task \`${task.id}\`.`).catch(() => {})
    await post(channel, `⏰ The coordinator <#${team.coordinatorChannel}> is waking this session for task \`${task.id}\`.`).catch(() => {})
    return { woke: true, alias: member.alias, taskId: task.id }
  },
  // Coordinator account moves are controls with their own receipts, not task
  // mutations; the bridge applies each at its session's next safe boundary.
  async moveAccount(caller, request) {
    const session = await resolveTeamCaller(caller)
    requireTeamCallerContext(session)
    const team = requireCoordinatedTeam(session, request.team)
    assertCoordinatorTaskControl(session, coordinatorAuthority(team))
    const move = await teamAccountMoves.request({ team, coordinator: session, to: request.to ?? null,
      self: request.self === true, account: request.account, requestId: request.requestId ?? null })
    setImmediate(() => teamAccountMoves.run().catch(error => log('team account moves failed', String(error?.message || error))))
    return { move }
  },
  async accountMoves(caller, request) {
    const session = await resolveTeamCaller(caller)
    requireTeamCallerContext(session)
    return teamAccountMoves.status(requireCoordinatedTeam(session, request.team))
  },
  // A compaction, like an account move, is a control with its own receipt; the
  // bridge types `/compact` at the session's next safe boundary.
  async compact(caller, request) {
    const session = await resolveTeamCaller(caller)
    requireTeamCallerContext(session)
    const team = requireCoordinatedTeam(session, request.team)
    assertCoordinatorTaskControl(session, coordinatorAuthority(team))
    const compaction = await teamCompactions.request({ team, coordinator: session, to: request.to ?? null,
      self: request.self === true, instructions: request.instructions ?? '', requestId: request.requestId ?? null })
    setImmediate(() => teamCompactions.run().catch(error => log('team compactions failed', String(error?.message || error))))
    return { compaction }
  },
  async compactions(caller, request) {
    const session = await resolveTeamCaller(caller)
    requireTeamCallerContext(session)
    return teamCompactions.status(requireCoordinatedTeam(session, request.team))
  },
  async tree(caller) {
    const session = await resolveTeamCaller(caller)
    requireTeamCallerContext(session)
    // The tree shows a coordinator its own team and the sub-teams below it.
    // Plain workers keep the narrower `sab team peers` view, and a
    // collaborator-started turn gets no lateral visibility.
    const own = requireCoordinatedTeam(session)
    if (session.teamTurn?.actor === 'collaborator') {
      throw new TeamError('collaborator_turn_denied', 'A collaborator-started turn cannot read the team tree.', 403)
    }
    const parent = parentTeamForChannel(state, session.channel)
    return {
      observedAt: new Date().toISOString(),
      team: teamTreeNode(own, teamDepth(state, own)),
      parent: parent ? { name: parent.name, alias: parent.members[session.channel]?.alias || null } : null,
    }
  },
  async mode(caller, request) {
    const session = await resolveTeamCaller(caller)
    const context = requireTeamCallerContext(session)
    if (context.role !== 'coordinator') throw new TeamError('task_control_not_allowed', 'Only the team coordinator may change dispatch mode.', 403)
    const team = teamById(state, context.id)
    if (request.team != null && String(request.team) !== team.id && String(request.team).toLowerCase() !== team.name) {
      throw new TeamError('team_not_coordinated', 'This session coordinates a different team.', 403)
    }
    assertCoordinatorTaskControl(session, coordinatorAuthority(team))
    const result = setTeamDispatchMode(team, request.mode)
    saveStateNow(state)
    if (result.mode === 'active') {
      scheduleTeamContinuation(team.id)
      setImmediate(() => reconcileTeamTasks().catch(error => log('team resume dispatch failed', String(error))))
    }
    return result
  },
}

const sessionMeta = new Map() // sid → { model, effort } as set via the bridge

function claudeModelForResume(model) {
  const id = String(model?.id || '').trim()
  if (id && /^[A-Za-z0-9][A-Za-z0-9._:/\-[\]]*$/.test(id)) return id
  const display = String(model?.display_name || '').toLowerCase()
  return ['opus', 'sonnet', 'haiku', 'fable'].find(alias => display.includes(alias)) || null
}

// Read the session's model from its transcript init record (first "model" field).
function readModel(session) {
  if (providerOf(session) !== 'claude') return session.model || null
  try {
    const fd = fs.openSync(session.transcript, 'r')
    const buf = Buffer.alloc(65536)
    const n = fs.readSync(fd, buf, 0, 65536, 0)
    fs.closeSync(fd)
    const m = buf.toString('utf8', 0, n).match(/"model":"([^"]+)"/)
    if (m) return m[1]
  } catch {}
  return null
}

// In auto mode a new session starts on the account whose week resets soonest
// among those with room, the native login being one candidate. Its channel
// does not exist yet, so the default group decides.
function newSessionLaunchAccount(provider) {
  if (!accountPools.enabled) return null
  try { return accountPools.launchSelection({ channelId: null, provider }) }
  catch (error) { log('new session account selection unavailable', String(error?.message || error)); return null }
}

async function spawnNew(channel, dir, extraFlags, provider = 'claude') {
  const cwd = path.resolve(dir.replace(/^~/, process.env.HOME))
  if (!isPathWithin(process.env.HOME, cwd) || !fs.existsSync(cwd)) return post(channel, `❌ Directory not allowed or missing: \`${cwd}\``)
  provider = normalizeProvider(provider)
  if (!provider) return post(channel, '❌ Unknown session provider.')
  // `--account <name>` picks the subscription; it is bridge config, not a claude flag.
  let account = null
  const ai = extraFlags.indexOf('--account')
  if (ai >= 0) {
    account = safeAccount(extraFlags[ai + 1])
    if (!account) return post(channel, `❌ Invalid account name after \`--account\`.`)
    // Only the control channel is shown which name was not found.
    if (!listAccounts().includes(account)) return post(channel, channel === state.control ? `❌ Unknown account \`${account}\`.` : '❌ Unknown account after `--account`.')
    extraFlags = extraFlags.filter((_, i) => i !== ai && i !== ai + 1)
  }
  if (provider !== 'claude' && account) return post(channel, '❌ `--account` is only available for Claude Code sessions.')
  if (accountPools.enforcing && account) return post(channel, '🔐 With pool policy enabled, create the channel on its native login, review its exact channel route, then select the permitted account with `/sab-account`. Named-account creation cannot bypass channel restrictions.')
  if (!extraFlags.length) extraFlags = defaultNewFlags(provider) // provider-specific operator default
  let flags
  try { flags = normalizeRemoteLaunchFlags(provider, extraFlags) }
  catch (error) { return post(channel, `❌ ${String(error?.message || error)}`) }
  const tmuxName = `sab-new-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
  if (provider === 'pi') {
    pendingSpawnChannels.set(tmuxName, channel)
    const pendingTimer = setTimeout(() => pendingSpawnChannels.delete(tmuxName), 10 * 60000)
    pendingTimer.unref?.()
  }
  const launch = account ? null : newSessionLaunchAccount(provider)
  const spawning = spawnNotice({ channelId: channel, command: `${providerCommand(provider)} ${flags.join(' ')}`, cwd, account,
    email: launch?.email || null, inControl: channel === state.control })
  await post(channel, spawning.channel)
  await postOwnerNotice(spawning.owner)
  if (provider === 'codex') {
    codexSpawnBootstrap.register(tmuxName, { cwd, flags, channel })
    const timer = setTimeout(() => {
      const registered = codexSpawnBootstrap.registered(tmuxName)
      const pending = codexSpawnBootstrap.forget(tmuxName)
      if (!pending || registered) return
      log('Codex Slack launch did not register', tmuxName, cwd)
      void post(channel, '⚠️ Codex started but did not register a Slack session within 60 seconds. Check local startup/trust prompts before retrying `/sab-new codex`.').catch(error => log('Codex startup notice failed', String(error)))
    }, 60_000)
    timer.unref?.()
  }
  try { await executionNodes.spawn(LOCAL_NODE_ID, {
    cwd, args: flags, title: `sab ${path.basename(cwd)}`, tmuxName,
    autoConsent: provider === 'claude', account: account || launch?.account || null, accountKind: launch?.accountKind || null, provider,
    accountPool: accountPools.enforcing,
  }) } catch (error) {
    codexSpawnBootstrap.forget(tmuxName)
    pendingSpawnChannels.delete(tmuxName)
    throw error
  }
  let up = false
  for (let i = 0; i < 24 && !up; i++) { await sleep(500); up = await executionNodes.tmuxAlive(LOCAL_NODE_ID, tmuxName) }
  if (!up) {
    codexSpawnBootstrap.forget(tmuxName)
    pendingSpawnChannels.delete(tmuxName)
    await post(channel, `⚠️ *The provider process did not initialize.* Inspect the local daemon log and retry \`${slackCommand(provider, 'new')}\`.`)
  }
}

const codeDir = () => process.env.CCS_CODE_DIR || path.join(process.env.HOME, 'Code')
function projectFolders() {
  try {
    return fs.readdirSync(codeDir(), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(entry => entry.name).sort()
  } catch { return [] }
}
async function postFolderPicker(channel, provider = 'claude') {
  const base = codeDir()
  const dirs = projectFolders()
  if (!dirs.length) return post(channel, `No projects in \`${base}\`. Set CCS_CODE_DIR, or use \`/sab-new ${provider} <folder>\`.`)
  const options = dirs.slice(0, 100).map(d => ({ text: { type: 'plain_text', text: d.slice(0, 75) }, value: d.slice(0, 75) }))
  const pickerAction = `sabnew_folder_${provider}`
  await postSlackMessage(channel, {
    text: 'Pick a project to start a session in',
    blocks: [{
      type: 'section', text: { type: 'mrkdwn', text: `*Start a ${providerLabel(provider)} session* — pick a project in \`${base}\`:` },
      accessory: { type: 'static_select', action_id: pickerAction, placeholder: { type: 'plain_text', text: 'Choose a project…' }, options },
    }],
  })
}

// Interactive collaborator panel: a user-picker to add + a Remove button per
// current collaborator. Rendered under /sab-status in a session channel.
async function collabBlocks(channel) {
  const ids = Object.keys(collaborators(channel))
  const blocks = [{
    type: 'section',
    text: { type: 'mrkdwn', text: '*👥 Collaborators* — Slack users allowed to send prompts to this session (their prompts are labelled in the transcript)' },
    accessory: { type: 'users_select', action_id: 'collab_add', placeholder: { type: 'plain_text', text: 'Add a collaborator…' } },
  }]
  if (!ids.length) {
    blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: '_None yet — pick someone above to let them post here._' }] })
  } else {
    for (const uid of ids) {
      blocks.push({
        type: 'section', text: { type: 'mrkdwn', text: `• <@${uid}>` },
        accessory: { type: 'button', text: { type: 'plain_text', text: 'Remove' }, style: 'danger', value: `collab_rm:${uid}`, action_id: 'collab_rm' },
      })
    }
  }
  return blocks
}
async function refreshCollabPanel(body) {
  try {
    await web.chat.update({ channel: body.channel.id, ts: body.message.ts, text: 'Collaborators', blocks: await collabBlocks(body.channel.id) })
  } catch (e) { log('collab panel update failed', e?.data?.error || String(e)) }
}

// ---- usage reporting (ccusage) ----------------------------------------------
// Delegate provider transcript discovery and pricing to ccusage. The bridge
// consumes its public JSON schema and never parses Codex JSONL itself.
async function ccusageJson(provider, sub, extra = []) {
  const bin = path.join(BRIDGE, 'node_modules', '.bin', 'ccusage')
  const { stdout } = await execFile(bin, [provider, sub, '--json', ...extra], { timeout: 90000, maxBuffer: 32 << 20 })
  return JSON.parse(stdout)
}
const fmtTok = formatTokens
const fmtUsd = n => n == null ? '—' : '$' + n.toFixed(2)
const shortModel = m => String(m).replace(/^claude-/, '').replace(/-\d{8}$/, '')

// ---- plan rate limits (from the statusline feed) -----------------------------
let rateLimits = null // { at, buckets: { five_hour: {used_percentage, resets_at}, seven_day: {...}, ... } }
const LIMIT_LABELS = { five_hour: 'Current session (5h)', seven_day: 'Weekly · all models', seven_day_opus: 'Weekly · Opus' }
const limitBar = pct => '▓'.repeat(Math.min(10, Math.round(pct / 10))).padEnd(10, '░') + ' ' + Math.round(pct) + '%'
function fmtReset(epoch) {
  if (!epoch) return '—'
  const d = new Date(epoch * 1000), now = new Date()
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })
  return d.toDateString() === now.toDateString() ? `today ${time}`
    : d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }) + ` ${time}`
}
function limitLines() {
  if (!rateLimits || Date.now() - rateLimits.at > 15 * 60000) return null
  return Object.entries(rateLimits.buckets)
    .filter(([, v]) => v && typeof v === 'object' && 'used_percentage' in v)
    .map(([k, v]) => ({ label: LIMIT_LABELS[k] || k.replace(/_/g, ' '), pct: v.used_percentage, resets: fmtReset(v.resets_at) }))
}
function usageLimits(channel) {
  const lines = limitLines()
  if (!lines) return post(channel, 'No fresh limit data — it streams from live sessions. Write in any session channel, then retry.')
  return postMd(channel,
    `*Plan limits* — live from Claude Code\n` +
    `| Limit | Used | Resets |\n|---|---|---|\n` +
    lines.map(l => `| ${l.label} | ${limitBar(l.pct)} | ${l.resets} |`).join('\n'))
}
const limitFooter = () => {
  const lines = limitLines()
  return lines ? '\n_' + lines.map(l => `${l.label}: ${Math.round(l.pct)}% (resets ${l.resets})`).join(' · ') + '_' : ''
}

async function usageDays(channel, nArg, provider) {
  const n = Math.min(Math.max(parseInt(nArg, 10) || 7, 1), 14)
  const j = await ccusageJson(provider, 'daily')
  const days = usageRows(j, 'daily').slice(-n)
  if (!days.length) return post(channel, 'No usage data yet.')
  const sum = k => days.reduce((a, d) => a + (d[k] || 0), 0)
  const cost = rows => rows.reduce((total, row) => total + (usageCost(row) || 0), 0)
  if (provider === 'codex') {
    const rows = days.map(d => {
      const models = Object.keys(d.models || {}).map(shortModel).join(', ') || '—'
      return `| ${usageDate(d).slice(5)} | ${models} | ${fmtTok(d.inputTokens)} | ${fmtTok(d.outputTokens)} | ${fmtTok(d.reasoningOutputTokens)} | ${fmtTok(d.cacheReadTokens)} | ${fmtTok(d.totalTokens)} | ${fmtUsd(usageCost(d))} |`
    })
    return postMd(channel,
      `*Codex usage by day* — last ${days.length} day(s), all projects\n` +
      `| Day | Models | In | Out | Reason | Cache R | Total | Cost |\n|---|---|---|---|---|---|---|---|\n` +
      rows.join('\n') + '\n' +
      `| Σ | | ${fmtTok(sum('inputTokens'))} | ${fmtTok(sum('outputTokens'))} | ${fmtTok(sum('reasoningOutputTokens'))} | ${fmtTok(sum('cacheReadTokens'))} | ${fmtTok(sum('totalTokens'))} | ${fmtUsd(cost(days))} |`)
  }
  const rows = days.map(d => {
    const models = [...new Set((d.modelBreakdowns || []).map(b => shortModel(b.modelName)))].join(', ') || '—'
    return `| ${usageDate(d).slice(5)} | ${models} | ${fmtTok(d.inputTokens)} | ${fmtTok(d.outputTokens)} | ${fmtTok(d.cacheCreationTokens)} | ${fmtTok(d.cacheReadTokens)} | ${fmtTok(d.totalTokens)} | ${fmtUsd(usageCost(d))} |`
  })
  return postMd(channel,
    `*Claude Code usage by day* — last ${days.length} day(s), all projects\n` +
    `| Day | Models | In | Out | Cache W | Cache R | Total | Cost |\n|---|---|---|---|---|---|---|---|\n` +
    rows.join('\n') + '\n' +
    `| Σ | | ${fmtTok(sum('inputTokens'))} | ${fmtTok(sum('outputTokens'))} | ${fmtTok(sum('cacheCreationTokens'))} | ${fmtTok(sum('cacheReadTokens'))} | ${fmtTok(sum('totalTokens'))} | ${fmtUsd(cost(days))} |` +
    limitFooter())
}

async function usageModels(channel, provider) {
  const j = await ccusageJson(provider, 'daily')
  const agg = {}
  if (provider === 'codex') {
    for (const d of usageRows(j, 'daily')) for (const [model, b] of Object.entries(d.models || {})) {
      const a = agg[model] ??= { in: 0, out: 0, reason: 0, cr: 0, total: 0 }
      a.in += b.inputTokens || 0; a.out += b.outputTokens || 0
      a.reason += b.reasoningOutputTokens || 0; a.cr += b.cacheReadTokens || 0; a.total += b.totalTokens || 0
    }
    const rows = Object.entries(agg).sort((a, b) => b[1].total - a[1].total).map(([m, a]) =>
      `| ${shortModel(m)} | ${fmtTok(a.in)} | ${fmtTok(a.out)} | ${fmtTok(a.reason)} | ${fmtTok(a.cr)} | ${fmtTok(a.total)} |`)
    if (!rows.length) return post(channel, 'No Codex usage data yet.')
    return postMd(channel,
      `*Codex usage by model* — all time, all projects\n` +
      `| Model | In | Out | Reason | Cache R | Total |\n|---|---|---|---|---|---|\n` + rows.join('\n'))
  }
  for (const d of usageRows(j, 'daily')) for (const b of d.modelBreakdowns || []) {
    const a = agg[b.modelName] ??= { in: 0, out: 0, cw: 0, cr: 0, cost: 0 }
    a.in += b.inputTokens || 0; a.out += b.outputTokens || 0
    a.cw += b.cacheCreationTokens || 0; a.cr += b.cacheReadTokens || 0; a.cost += b.cost || 0
  }
  const rows = Object.entries(agg).sort((a, b) => b[1].cost - a[1].cost).map(([m, a]) =>
    `| ${shortModel(m)} | ${fmtTok(a.in)} | ${fmtTok(a.out)} | ${fmtTok(a.cw)} | ${fmtTok(a.cr)} | ${fmtUsd(a.cost)} |`)
  if (!rows.length) return post(channel, 'No usage data yet.')
  return postMd(channel,
    `*Claude Code usage by model* — all time, all projects\n` +
    `| Model | In | Out | Cache W | Cache R | Cost |\n|---|---|---|---|---|---|\n` + rows.join('\n'))
}

async function usageReport(channel, provider) {
  const session = channel !== state.control ? sessionByChannel(channel) : null
  if (session) {
    const j = await ccusageJson(provider, 'session')
    const all = usageRows(j, 'session')
    let rows = []
    let cur = null
    if (provider === 'codex') {
      cur = codexSessionUsage(j, session.id)
      // ccusage's Codex `directory` is the rollout-file date directory, not the
      // agent cwd. Join through bridge state instead: it already maps known
      // session ids to their trusted working directories without JSONL parsing.
      rows = codexProjectUsage(j, state.sessions, session.cwd)
      if (cur && !rows.includes(cur)) rows.push(cur)
    } else {
      const dir = path.dirname(session.transcript || '.')
      let ids = []
      try { ids = fs.readdirSync(dir).filter(f => f.endsWith('.jsonl')).map(f => f.slice(0, -6)) } catch {}
      if (!ids.length) return post(channel, 'No transcripts found for this project yet.')
      rows = all.filter(r => ids.includes(r.sessionId || r.period))
      cur = rows.find(r => (r.sessionId || r.period) === session.id)
    }
    if (!rows.length) return post(channel, 'ccusage has no data for this project yet.')
    const sum = k => rows.reduce((a, r) => a + (r[k] || 0), 0)
    const cost = rows.reduce((a, r) => a + (usageCost(r) || 0), 0)
    const models = [...new Set(rows.flatMap(r => provider === 'codex' ? Object.keys(r.models || {}) : (r.modelsUsed || [])))].join(' · ') || '—'
    return postMd(channel,
      `*${providerLabel(provider)} usage — ${path.basename(session.cwd)}*\n` +
      `| Scope | Tokens | Cost |\n|---|---|---|\n` +
      `| This session (${session.id.slice(0, 8)}) | ${fmtTok(cur?.totalTokens)} | ${fmtUsd(usageCost(cur))} |\n` +
      `| Project, all sessions (${rows.length}) | ${fmtTok(sum('totalTokens'))} | ${fmtUsd(cost)} |\n` +
      `_Models: ${models}_` + (provider === 'claude' ? limitFooter() : ''))
  }
  // Control channel (or any unmapped channel): aggregate the selected provider.
  const j = await ccusageJson(provider, 'daily')
  const days = usageRows(j, 'daily')
  const month = new Date().toISOString().slice(0, 7)
  const monthRows = days.filter(d => usageDate(d).startsWith(month))
  const msum = k => monthRows.reduce((a, r) => a + (r[k] || 0), 0)
  const monthCost = monthRows.reduce((a, r) => a + (usageCost(r) || 0), 0)
  const t = j.totals || {}
  const rows7 = days.slice(-7).map(d => `| ${usageDate(d)} | ${fmtTok(d.totalTokens)} | ${fmtUsd(usageCost(d))} |`).join('\n')
  return postMd(channel,
    `*${providerLabel(provider)} usage — all projects*\n` +
    `| Day | Tokens | Cost |\n|---|---|---|\n${rows7}\n` +
    `| This month | ${fmtTok(msum('totalTokens'))} | ${fmtUsd(monthCost)} |\n` +
    `| All time | ${fmtTok(t.totalTokens)} | ${fmtUsd(usageCost(t))} |` +
    (provider === 'claude' ? limitFooter() : ''))
}

function piUsageSummary(rows) {
  const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'totalTokens', 'cost']
  return Object.fromEntries(fields.map(field => [field, rows.reduce((sum, row) => sum + Number(row?.[field] || 0), 0)]))
}

async function piUsageReport(channel, sub, nArg) {
  const all = Array.isArray(state.piUsage) ? state.piUsage : []
  const session = channel !== state.control ? sessionByChannel(channel) : null
  if (sub === 'days' || sub === 'daily') {
    const n = Math.min(Math.max(parseInt(nArg, 10) || 7, 1), 14)
    const since = Date.now() - n * 86400000
    const grouped = new Map()
    for (const row of piUsageRows(all, { since })) {
      const day = new Date(row.at).toISOString().slice(0, 10)
      const bucket = grouped.get(day) || []
      bucket.push(row); grouped.set(day, bucket)
    }
    if (!grouped.size) return post(channel, 'No Pi usage data yet.')
    const rows = [...grouped].map(([day, entries]) => {
      const total = piUsageSummary(entries)
      const models = [...new Set(entries.map(entry => entry.model))].join(', ')
      return `| ${day} | ${models} | ${fmtTok(total.inputTokens)} | ${fmtTok(total.outputTokens)} | ${fmtTok(total.cacheReadTokens)} | ${fmtTok(total.totalTokens)} | ${fmtUsd(total.cost)} |`
    })
    return postMd(channel, `*Pi usage by day*\n| Day | Models | In | Out | Cache R | Total | Cost |\n|---|---|---|---|---|---|---|\n${rows.join('\n')}`)
  }
  if (sub === 'models') {
    const grouped = new Map()
    for (const row of all) {
      const bucket = grouped.get(row.model) || []
      bucket.push(row); grouped.set(row.model, bucket)
    }
    if (!grouped.size) return post(channel, 'No Pi usage data yet.')
    const rows = [...grouped].map(([model, entries]) => {
      const total = piUsageSummary(entries)
      return `| ${model} | ${fmtTok(total.inputTokens)} | ${fmtTok(total.outputTokens)} | ${fmtTok(total.cacheReadTokens)} | ${fmtTok(total.totalTokens)} | ${fmtUsd(total.cost)} |`
    })
    return postMd(channel, `*Pi usage by model*\n| Model | In | Out | Cache R | Total | Cost |\n|---|---|---|---|---|---|\n${rows.join('\n')}`)
  }
  const rows = session ? piUsageRows(all, { cwd: session.cwd }) : all
  const total = piUsageSummary(rows)
  if (session) {
    const currentRows = piUsageRows(all, { sessionId: session.id })
    const current = piUsageSummary(currentRows)
    const live = normalizePiUsage(session.piTurnUsage, session.piContextUsage) || session.piUsage
    const context = live?.contextWindow
      ? `${fmtTok(live.contextTokens)} / ${fmtTok(live.contextWindow)} (${Math.round(live.contextPercent || 0)}%)`
      : '—'
    return postMd(channel, `*Pi usage — ${path.basename(session.cwd)}*\n` +
      `| Scope | Tokens | Cost |\n|---|---|---|\n` +
      `| This session (${session.id.slice(0, 8)}) | ${fmtTok(current.totalTokens)} | ${fmtUsd(current.cost)} |\n` +
      `| Project, all sessions | ${fmtTok(total.totalTokens)} | ${fmtUsd(total.cost)} |\n` +
      `_Current context: ${context}_`)
  }
  return postMd(channel, `*Pi usage — all projects*\n| Turns | Tokens | Cost |\n|---|---|---|\n| ${rows.length} | ${fmtTok(total.totalTokens)} | ${fmtUsd(total.cost)} |`)
}

// ---- per-session subscriptions ----------------------------------------------
// A session can run under a named Claude account (see `sab account`), so each
// person's work bills to their own subscription. The daemon only ever handles
// NAMES — tokens live in ~/.config/ccs/accounts (0600) and are resolved inside
// the private runner at launch, never passed through argv, state, or Slack.
function listAccounts() {
  try {
    return fs.readFileSync(path.join(CONFIG_DIR, 'accounts'), 'utf8')
      .split('\n').map(l => l.split('=')[0].trim()).filter(n => safeAccount(n))
  } catch { return [] }
}
async function restartSessionWithMutation(session, {
  expectedSessionId = null,
  notice,
  ownerNotice = null,
  mutate,
  beforeMutation,
  afterStop,
  resumesTurn = false,
  quiet = false,
} = {}) {
  if (claudeConversationGone(session)) throw new Error('no conversation to resume yet: send this Claude session a first message, then try again. Nothing was changed.')
  const reservation = reserveSessionMaintenance(session, { expectedSessionId })
  try {
    if (notice) await post(reservation.channel, notice).catch(error =>
      log('settings restart notice failed', reservation.sessionId.slice(0, 8), String(error)))
    // An account switch's details: the control channel only.
    if (ownerNotice) await postOwnerNotice(ownerNotice)
    if (!maintenanceSessionIsAuthoritative(session, reservation)) {
      throw new Error('the native session changed while its setting notice was being posted; no setting was changed')
    }
    if (beforeMutation) await beforeMutation()
    if (!maintenanceSessionIsAuthoritative(session, reservation)) throw new Error('the native session changed during its maintenance preflight; no setting was changed')
    mutate(session)
    // Journal operator intent before teardown. A daemon crash in the restart
    // window must resume with the newly selected setting, account, or flags.
    saveStateNow(state)
    await stopReservedSession(session, reservation, null, { resumesTurn })
    if (afterStop) await afterStop()
    await resurrect(session, undefined, { quiet })
    if (!session.tmux || !(await tmuxAlive(session.tmux))) {
      throw new Error('replacement tmux session did not become active')
    }
    scheduleUpdateGuardCleanup(session, reservation.fenceOwner) // the replacement input drain normally clears this first
  } catch (error) {
    releaseSessionMaintenance(reservation, session)
    throw error
  }
}

async function switchAccount(session, name, { expectedSessionId = null } = {}) {
  if (claudeConversationGone(session)) return post(session.channel, NO_CONVERSATION_NOTICE)
  const notices = subscriptionSwitchNotice({ channelId: session.channel, name })
  return restartSessionWithMutation(session, {
    expectedSessionId,
    notice: notices.channel,
    ownerNotice: notices.owner,
    mutate: current => { current.account = name || null; delete current.accountKind },
  })
}

function accountPoolBlockReason(session, reserved = false, taskMaintenance = null) {
  const context = bulkUpdateContext()
  if (reserved) context.restartingSessionIds.delete(session.id)
  if (taskMaintenance) assertTaskMaintenance(state, session, taskMaintenance)
  if (taskMaintenance && pendingBySid.get(session.id)?.length) return 'queued input'
  const subject = taskMaintenance ? { ...session, teamActiveTaskId: null } : session
  // A fully set-up automation's session moves like any other; one still
  // setting up does not move at all.
  return automationSetupBlockReason(state.automations, session) ||
    bulkUpdateBlockReason(subject, { ...context, automations: {} }) ||
    (!(session.pid && pidAlive(session.pid)) ? 'provider is dormant' : null)
}

// Why the bridge cannot compact a session right now: the safe boundary of an
// account move, plus anything that could reach its input box while Claude
// summarizes. Its own compaction does not count.
function teamCompactionBlockReason(session) {
  if (!(session.pid && pidAlive(session.pid)) || !session.tmux) return 'its session is not running'
  try { accountPools.assertInputAllowed(session) } catch { return 'account policy or an interrupted handover' }
  const context = bulkUpdateContext()
  context.compactingSessionIds.delete(session.id)
  if (Object.values(state.teamTasks || {}).some(task => task.targetSessionId === session.id &&
      (task.messages || []).some(message => teamMessageDeliveries.has(message.id)))) return 'team message delivery in progress'
  return automationSetupBlockReason(state.automations, session) ||
    bulkUpdateBlockReason(session, { ...context, automations: {} }) ||
    (pendingBySid.get(session.id)?.length ? 'queued input' : null) ||
    (session.teamInputReservation ? 'input reserved' : null) ||
    (session.usageLimitPause ? 'turn paused at a usage limit' : null) ||
    (switchingSids.has(session.id) ? 'account switch in progress' : null)
}

// sid → the SessionStart(compact) waiter of a compaction the bridge typed.
const claudeCompactionSignals = new Map()

// Types `/compact` into an idle Claude session and waits for Claude to finish.
// Whatever turns up before the command is typed returns `hold`: the request
// keeps waiting and nothing was changed.
async function compactClaudeSession(session, record, { started }) {
  const expected = { id: session.id, channel: session.channel, pid: session.pid, tmux: session.tmux }
  const current = () => session.id === expected.id && session.channel === expected.channel &&
    session.pid === expected.pid && session.tmux === expected.tmux &&
    state.sessions?.[expected.id] === session && state.channels?.[expected.channel] === expected.id
  const hold = reason => ({ status: 'hold', reason })
  if (providerOf(session) !== 'claude') return hold('it is not a Claude session')
  if (!expected.tmux || !(await tmuxAlive(expected.tmux)) ||
      !(await validProviderRootClaim(expected.pid, expected.tmux, 'claude'))) return hold('its terminal is not ready')
  const [pane, styled] = await Promise.all([tmuxCapture(expected.tmux), tmuxCaptureStyled(expected.tmux)])
  if (claudePaneBusy(pane)) return hold('turn in progress')
  if (questionFormFromPane(pane) || claudeUsageLimitSurface(pane)) return hold('its terminal shows a question')
  const input = claudeInputState(styled)
  if (input.state === 'draft') return hold('text is typed in its terminal')
  if (input.state !== 'empty') return hold('its prompt is not showing')
  // Everything the queue checked must still hold after the awaits above.
  const blocked = current() ? teamCompactionBlockReason(session) : 'its session changed'
  if (blocked) return hold(blocked)
  const command = compactCommand(record.instructions)
  let transcriptOffset = 0
  try { transcriptOffset = fs.statSync(session.transcript).size } catch {}
  const scanner = createCompactionScanner(session.transcript, transcriptOffset)
  const signal = { seen: false, see() { this.seen = true } }
  claudeCompactionSignals.set(expected.id, signal)
  try {
    started({ transcriptOffset })
    await tmuxSendCommand(expected.tmux, command)
    // An Enter that did not submit must not leave the command in the input box,
    // where the next input would be appended to it.
    await sleep(1500)
    const left = claudeInputState(await tmuxCaptureStyled(expected.tmux))
    if (!signal.seen && left.state === 'draft' && left.text.startsWith('/compact') && command.startsWith(left.text)) {
      await execFile('tmux', ['send-keys', '-t', expected.tmux, ...Array([...command].length).fill('BSpace')]).catch(() => {})
      return { status: 'failed', reason: 'Claude did not take the command' }
    }
    return await waitForClaudeCompaction({
      scan: () => scanner.scan(),
      signalled: () => signal.seen,
      alive: async () => current() && pidAlive(expected.pid) && await tmuxAlive(expected.tmux),
      capture: () => tmuxCapture(expected.tmux),
      questionShown: shown => Boolean(questionFormFromPane(shown)),
      sleep,
    })
  } finally {
    if (claudeCompactionSignals.get(expected.id) === signal) claudeCompactionSignals.delete(expected.id)
  }
}

// The figures of a compaction typed before the bridge restarted, if Claude
// finished it meanwhile.
function inspectClaudeCompaction(record) {
  const session = state.sessions?.[record.sessionId]
  if (!session?.transcript || !Number.isSafeInteger(record.transcriptOffset)) return null
  return createCompactionScanner(session.transcript, record.transcriptOffset).scan()
}

// A usage limit waives only the protections that exist for the held work
// itself: its team task and the Claude turn the limit already ended.
// Questions, permissions, provider switches, automation setup, other
// maintenance, private turns and in-flight team deliveries still block.
// The pane shows a turn a usage limit ended and nothing newer: 'menu' while
// Claude's chooser is open, otherwise 'ended'. A Codex notice counts only on an
// idle input surface.
function usageLimitSurface(provider, pane) {
  if (provider === 'claude') return claudeUsageLimitSurface(pane)
  return provider === 'codex' && targetStartupState('codex', pane) === 'ready' && codexUsageLimitSurface(pane) ? 'ended' : null
}

async function usageLimitBlockReason(session, taskMaintenance = null, { reserved = false } = {}) {
  const provider = providerOf(session)
  if (!['claude', 'codex'].includes(provider) || !session.tmux || !(session.pid && pidAlive(session.pid))) return 'provider is dormant'
  if (taskMaintenance) assertTaskMaintenance(state, session, taskMaintenance)
  else if (session.teamActiveTaskId || session.teamStandingTaskId) return 'team task checkpoint unavailable'
  const setup = automationSetupBlockReason(state.automations, session)
  if (setup) return setup
  if (Object.values(state.teamTasks || {}).some(task => task.targetSessionId === session.id &&
      (task.messages || []).some(message => teamMessageDeliveries.has(message.id)))) return 'team message delivery in progress'
  const context = bulkUpdateContext()
  if (reserved) context.restartingSessionIds.delete(session.id)
  // The handover is what ends this session's own pause.
  context.pausedSessionIds.delete(session.id)
  // A turn that failed at once leaves a poller that never saw a spinner, and a
  // Codex turn marker the limit's error never cleared.
  const ended = usageLimitSurface(provider, await tmuxCapture(session.tmux))
  if (ended) context.busySessionIds.delete(session.id)
  return bulkUpdateBlockReason({ ...session, teamActiveTaskId: null, ...(ended ? { codexTurnStartedAt: null } : {}) },
    { ...context, automations: {} })
}

// Bash-tool shells Claude is running in the background. The restart ends the
// pane, so they are named to the agent rather than lost silently. Their argv
// reaches only that agent's own prompt, never Slack or the log.
async function claudeBackgroundShells(session) {
  const panes = (await execFile('tmux', ['list-panes', '-s', '-t', session.tmux, '-F', '#{pane_id}'], { timeout: 5000 })).stdout.trim().split('\n')
  if (panes.length !== 1 || !panes[0]) throw new Error('account_background_panes')
  const output = (await execFile('ps', ['-axo', 'pid=,ppid=,pgid='], { timeout: 5000, maxBuffer: 2 << 20 })).stdout
  const shells = []
  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line)
    if (!match || Number(match[2]) !== session.pid) continue
    // Read each child's argv on its own: a command may span several lines.
    let argv = ''
    try { argv = (await execFile('ps', ['-ww', '-o', 'command=', '-p', match[1]], { timeout: 5000, maxBuffer: 1 << 20 })).stdout.replace(/\n$/, '') } catch { continue }
    const command = claudeBackgroundShellCommand(argv)
    if (command) shells.push({ pid: Number(match[1]), pgid: Number(match[3]), argv, command })
  }
  return shells
}

// Claude's usage-limit chooser offers paid credits on the exhausted account;
// it is dismissed with one Escape only. The rest is the ordinary idle and
// authority proof.
async function prepareUsageLimitRestart(session, taskMaintenance) {
  const provider = providerOf(session)
  const expected = { id: session.id, pid: session.pid, tmux: session.tmux }
  const authoritative = () => session.id === expected.id && session.pid === expected.pid && session.tmux === expected.tmux
  if (await usageLimitBlockReason(session, taskMaintenance, { reserved: true })) throw new Error('account_switch_blocked')
  const idle = pane => targetStartupState(provider, pane) === 'ready' && !(provider === 'claude' && extractSpinner(pane))
  let pane = await tmuxCapture(expected.tmux)
  const surface = usageLimitSurface(provider, pane)
  if (provider === 'claude') {
    const result = await dismissClaudeUsageLimitMenu({
      capture: () => tmuxCapture(expected.tmux),
      sendKey: async key => {
        if (!authoritative()) throw new Error('account_switch_not_proven_idle')
        await execFile('tmux', ['send-keys', '-t', expected.tmux, key])
      },
      sleep,
    })
    pane = result.pane
    if (result.dismissed) { await sleep(500); pane = await tmuxCapture(expected.tmux) }
  }
  if (!idle(pane)) throw new Error('account_switch_not_proven_idle')
  const listShells = () => provider === 'claude' ? claudeBackgroundShells(session) : Promise.resolve([])
  const shells = await listShells()
  await sleep(250)
  const repeated = await tmuxCapture(expected.tmux)
  if (repeated !== pane || !idle(repeated) || !authoritative() ||
      !await validProviderRootClaim(expected.pid, expected.tmux, provider) ||
      await usageLimitBlockReason(session, taskMaintenance, { reserved: true })) throw new Error('account_switch_not_proven_idle')
  const signature = list => list.map(shell => `${shell.pid}:${shell.pgid}`).join(',')
  if (signature(await listShells()) !== signature(shells)) throw new Error('account_background_process_changed')
  return { interrupted: Boolean(surface), shells }
}

// Stop exactly the shells named to the agent: same pid, group and argv as when
// listed. A Bash-tool shell leads its own process group, so its jobs end too.
// A group ID is not reused while any member lives, so a group that outlives
// its leader is still that shell's group.
async function stopClaudeBackgroundShells(shells) {
  const unchanged = async shell => {
    try {
      const pgid = Number((await execFile('ps', ['-o', 'pgid=', '-p', String(shell.pid)], { timeout: 5000 })).stdout.trim())
      const argv = (await execFile('ps', ['-ww', '-o', 'command=', '-p', String(shell.pid)], { timeout: 5000, maxBuffer: 1 << 20 })).stdout.replace(/\n$/, '')
      return pgid === shell.pgid && argv === shell.argv
    } catch { return false }
  }
  const target = shell => shell.pgid === shell.pid ? -shell.pgid : shell.pid
  const signalled = []
  for (const shell of shells) {
    if (!await unchanged(shell)) continue
    try { process.kill(target(shell), 'SIGTERM'); signalled.push(shell) }
    catch (error) { log('background shell stop failed', shell.pid, error?.code || String(error)) }
  }
  if (!signalled.length) return
  await sleep(1000)
  for (const shell of signalled) {
    try { process.kill(target(shell), 0) } catch { continue }
    if (shell.pgid !== shell.pid && !await unchanged(shell)) continue
    try { process.kill(target(shell), 'SIGKILL') }
    catch (error) { log('background shell stop failed', shell.pid, error?.code || String(error)) }
  }
}

// The re-delivery joins the replacement's input queue, which drains only after
// the handover commits and ahead of any team delivery.
function queueUsageLimitResume(session, { interrupted, shells }) {
  const queued = pendingBySid.get(session.id) || []
  const { prompt, note } = usageLimitResumeInput({ interrupted, shells, queued: queued.length })
  if (prompt) pendingBySid.set(session.id, [prompt, ...queued])
  return { note }
}

const USAGE_LIMIT_LIFTED_PROMPT = 'Your usage limit has reset; resume your task where you left off.'
const ownsAutomationRecord = session => Object.values(state.automations || {}).some(record => automationOwnsSession(record, session))

// The pause marker is the only thing an in-place resume trusts. The monitor
// records it for held work whose pane shows the limit as the latest output
// while it measures that session's own account exhausted; any new prompt or a
// handover clears it. `at` is the latest sighting, `since` the first.
function recordLimitPause(session, accountId) {
  const prior = session.usageLimitPause, at = Date.now()
  session.usageLimitPause = { at, accountId, since: prior?.accountId === accountId ? prior.since || prior.at : at }
}

async function markSessionLimitPause(session, accountId) {
  const provider = providerOf(session)
  if (!['claude', 'codex'].includes(provider) || !accountId || !session.tmux || !(session.pid && pidAlive(session.pid)) ||
      !holdsUsageLimitWork(session, { automationOwned: ownsAutomationRecord(session) })) return false
  if (!usageLimitSurface(provider, await tmuxCapture(session.tmux))) return false
  recordLimitPause(session, accountId)
  saveState(state)
  return true
}

// Boot keeps a turn a usage limit paused; marking it lets a reading taken
// after the restart resume it if the limit lifted while SAB was down.
function markBootLimitPause(session) {
  const accountId = accountPools.accountIdFor(session)
  if (session.usageLimitPause || !accountId || !holdsUsageLimitWork(session, { automationOwned: ownsAutomationRecord(session) })) return
  recordLimitPause(session, accountId)
}

// Resume a marked turn in place once a newer reading shows its own account has
// capacity again. Policy and handover state are checked before the terminal is
// touched, the attempt is recorded before any key, and everything that could
// mean fresh input is checked again right before the one injected line.
async function resumeSessionAfterLimit(session) {
  const provider = providerOf(session)
  if (!['claude', 'codex'].includes(provider) || !session.channel || !session.tmux || !session.usageLimitPause ||
      !(session.pid && pidAlive(session.pid)) || sessionByChannel(session.channel) !== session) return false
  try { accountPools.assertInputAllowed(session) } catch { return false }
  const handover = state.accountPools?.switches?.[session.channel]
  if (handover && ['prepared', 'restarting', 'interrupted'].includes(handover.phase)) return false
  if (!usageLimitResumeWanted(session, { automationOwned: ownsAutomationRecord(session) })) return false
  const busy = () => {
    if (accountMaintenanceHoldsTask(session) || pendingBySid.get(session.id)?.length || drainingSessionInput.has(session.id) ||
        session.teamProviderTurnPending || provider === 'codex' && (session.codexTurnStartedAt || codexPollers.has(session.id)) ||
        Object.values(state.teamTasks || {}).some(task => task.targetSessionId === session.id &&
          (task.status === 'dispatching' || (task.messages || []).some(message => teamMessageDeliveries.has(message.id))))) return true
    // Claude can leave a poller that never saw a spinner on the turn the limit
    // ended. Questions, permissions, switches, maintenance and private turns
    // still wait.
    const context = bulkUpdateContext()
    if (provider === 'claude') context.busySessionIds.delete(session.id)
    context.pausedSessionIds.delete(session.id) // resuming is what ends this session's own pause
    return Boolean(bulkUpdateBlockReason({ ...session, teamActiveTaskId: null },
      { ...context, automations: {}, conversationMissing: () => false }))
  }
  const expected = { id: session.id, pid: session.pid, tmux: session.tmux }
  const authoritative = () => session.id === expected.id && session.pid === expected.pid && session.tmux === expected.tmux &&
    sessionByChannel(session.channel) === session
  const paused = pane => targetStartupState(provider, pane) === 'ready' && !(provider === 'claude' && extractSpinner(pane)) &&
    usageLimitSurface(provider, pane)
  if (busy() || !usageLimitSurface(provider, await tmuxCapture(expected.tmux))) return false
  // One attempt per interval, recorded before any key: a chooser that never
  // closes is not pressed again on the next tick.
  session.usageLimitResumedAt = Date.now()
  saveStateNow(state)
  let pane = await tmuxCapture(expected.tmux)
  if (provider === 'claude') {
    try {
      const result = await dismissClaudeUsageLimitMenu({
        capture: () => tmuxCapture(expected.tmux),
        sendKey: async key => {
          if (!authoritative() || busy()) throw new Error('session changed before its usage-limit chooser was closed')
          await execFile('tmux', ['send-keys', '-t', expected.tmux, key])
        },
        sleep,
      })
      pane = result.pane
      if (result.dismissed) { await sleep(500); pane = await tmuxCapture(expected.tmux) }
    } catch (error) {
      log('usage-limit resume deferred', session.id.slice(0, 8), String(error?.message || error))
      return false
    }
  }
  await sleep(250)
  const repeated = await tmuxCapture(expected.tmux)
  if (!paused(pane) || repeated !== pane || !authoritative() || busy()) return false
  try { accountPools.assertInputAllowed(session) } catch { return false }
  delete session.usageLimitPause
  saveStateNow(state)
  try { await injectText(session, USAGE_LIMIT_LIFTED_PROMPT) }
  catch (error) {
    log('usage-limit resume not delivered', session.id.slice(0, 8), String(error?.message || error))
    return false
  }
  log('resumed a turn after its usage limit reset', session.id.slice(0, 8))
  await post(session.channel, '▶️ The usage limit on this account has reset, so SAB resumed the interrupted turn here.').catch(() => {})
  return true
}

// The coordinator learns of the move from its own team inbox. The task is
// otherwise untouched: this annotation is not a lifecycle transition. An
// automation keeps owning the exact replacement terminal. Agents read the
// record, so it names no account; entries an earlier version wrote with the
// accounts are kept without them.
function settleUsageLimitHandover(session, { journal }) {
  delete session.usageLimitPause
  const task = state.teamTasks?.[journal.taskMaintenance?.taskId]
  if (task && task.targetSessionId === session.id && task.targetChannel === session.channel) {
    const at = new Date().toISOString()
    const earlier = (Array.isArray(task.accountHandovers) ? task.accountHandovers : [])
      .filter(event => event && typeof event === 'object' && !Array.isArray(event))
      .map(event => ({ at: event.at, reason: event.reason, taskStatus: event.taskStatus }))
    task.accountHandovers = [...earlier, { at, reason: 'usage_limit', taskStatus: task.status }].slice(-8)
    task.updatedAt = at
  }
  syncAutomationTmux(session)
  saveStateNow(state)
}

// An automation owns its session's exact terminal. A resume, an account switch
// or a reboot gives the session a new tmux; the record must follow it, or the
// owner's stop is later refused as a non-exact stop.
function syncAutomationTmux(session) {
  let changed = false
  if (!session?.tmux || Object.values(state.sessions || {}).some(other => other !== session && other.tmux === session.tmux)) return false
  for (const record of Object.values(state.automations || {})) {
    if (record.sessionId !== session.id || record.channelId !== session.channel || ['stopped', 'released'].includes(record.status) ||
        record.tmux === session.tmux) continue
    record.tmux = session.tmux
    record.updatedAt = Date.now()
    changed = true
  }
  return changed
}

// A refused owner switch says which safe-boundary rule it hit.
function accountSwitchBlockedNotice(error) {
  return `❌ Can't switch accounts right now: ${error.blockReason}. Nothing was changed. ` +
    'A session stopped at its usage limit can always be switched; otherwise wait for it to finish, or stop it with `/sab-kill`, then switch.'
}

// Plain wording for a login's launch state in /sab-account.
function accountLaunchText(reason) {
  return reason === 'running' ? 'checking now' : ['pending', 'stale'].includes(reason) ? 'not checked yet'
    : reason === 'manual-only' ? 'legacy token, never moved to automatically'
      : reason === 'no-start-yet' ? 'no session has started on it yet' : `check failed (${reason})`
}

// Plain wording for the account pool's wait reasons in /sab-account.
function accountWaitingText(reason) {
  const [kind, ...rest] = String(reason || '').split(':'), detail = rest.join(':')
  return kind === 'no-capacity' ? 'no account in the group has capacity'
    : kind === 'launch-check' ? `the target login ${detail === 'running' ? 'is being checked now' : detail === 'pending' || detail === 'stale' ? 'is still to be checked'
      : detail === 'manual-only' ? 'is a legacy token, which SAB never moves sessions to by itself'
        : detail === 'no-start-yet' ? 'has had no session start on it yet' : `fails its launch check (${detail})`}`
      : kind === 'halted' ? `usage-limit moves are halted, because the move in <#${detail}> ended uncertain; choose an account there with \`/sab-account\` to settle it`
        : kind === 'interrupted' ? 'an earlier handover here ended uncertain; choose an account to settle it'
          : detail || kind.replace(/_/g, ' ')
}

// Account details (emails, aliases, groups, usage and the account picker) are
// posted only in the control channel: a session channel can include guests.
// Asked for anywhere else, they go to the control channel and that channel
// gets a pointer. Without a control channel they are not posted at all.
async function postAccountDetails(channel, payload, { lead = null } = {}) {
  if (channel === state.control) return postSlackMessage(channel, payload)
  if (!state.control) return post(channel, accountDetailsPointer({ controlAvailable: false, lead }))
  await postSlackMessage(state.control, payload)
  return post(channel, accountDetailsPointer({ lead }))
}

// A session's account status, posted to the control channel with its picker.
// `replyTo` is where it was asked for: the session channel, or the control
// channel itself when its own Refresh button asked.
async function postAccountPoolStatus(channel, { replyTo = channel } = {}) {
  const info = accountPools.status(channel)
  const rows = info.accounts.map(account => {
    const sample = account.observation
    const known = sample?.status === 'observed' ? sample : account.lastKnownQuota
    const windows = known?.windows?.map(w => `${Math.round(w.usedPercent)}% (${w.inactive ? 'unused window; reset not started' : `resets ${new Date(w.resetsAt).toISOString()}`})`).join(' · ') || 'unknown'
    const age = sample ? `${Math.max(0, Math.floor((Date.now() - sample.observedAt) / 1000))}s old` : 'not sampled'
    const reason = /^[a-z-]{1,20}$/.test(sample?.reason || '') ? ` (${sample.reason})` : ''
    const launch = !account.launch ? '' : account.launch.ready ? ' · starts: checked' : ` · starts: ${accountLaunchText(account.launch.reason)}`
    return `• ${account.email}: ${sample?.status || 'unknown'}${reason} · ${known && known !== sample ? 'last known (not eligible): ' : ''}${windows} · ${age}${launch}`.slice(0, 2900)
  })
  // The move the monitor would make: only to a login known to start, and by
  // measured capacity once the current account is out.
  const measured = info.move && info.accounts.find(a => a.id === info.move.accountId)
  const selection = measured ? `moves to ${measured.email}${info.move.reason === 'measured-capacity' ? ' (its own usage has room; the reservation estimate is spent)' : ''}` : info.decision.reason
  const text = `*Account group: ${info.group.name}* · mode: ${info.mode}\n` +
    `Current: ${info.currentAccount?.email || 'unresolved legacy binding'}\n${rows.join('\n')}\n` +
    `Selection: ${selection}${info.decision.nextResetAt ? ` · next reset ${new Date(info.decision.nextResetAt).toISOString()}` : ''}.\n` +
    (info.waiting ? `Automatic move waiting: ${accountWaitingText(info.waiting)}.\n` : '') +
    'Switch an idle session with `/sab-account <email|account-key|alias>` in its channel. No model/effort downgrade is permitted.'
  const session = sessionByChannel(channel), inventory = accountPools.inventory(), heading = `*Accounts for <#${channel}>*`
  return postAccountDetails(replyTo, { text: `${heading}\n${text}`.slice(0, 3500), blocks: [
    { type: 'section', text: { type: 'mrkdwn', text: heading } },
    ...accountPickerBlocks({ sessionId: session.id, revision: info.registryRevision, group: info.group.name, current: info.currentAccount?.email || 'unresolved',
      accounts: accountPools.enforcing ? info.accounts.filter(a => inventory.registry.accounts.find(v => v.id === a.id)?.lifecycle === 'active' && !info.group.drainingMembers.includes(a.id)) : [] }),
    ...rows.slice(0, 40).map(row => ({ type: 'section', text: { type: 'mrkdwn', text: row } })),
    ...(rows.length > 40 ? [{ type: 'context', elements: [{ type: 'mrkdwn', text: `${rows.length - 40} more accounts: use sab account pool status --channel ${channel} --json.` }] }] : []),
    ...(info.waiting ? [{ type: 'section', text: { type: 'mrkdwn', text: `*Automatic move waiting:* ${accountWaitingText(info.waiting)}.` } }] : []),
    { type: 'context', elements: [{ type: 'mrkdwn', text: `Mode: ${info.mode} · ${measured ? `moves to ${measured.email}` : info.decision.reason}. Unknown usage never authorizes automatic switching.` }] },
  ] })
}

function postAccountGroups(channel) {
  const info = accountPools.inventory()
  return postAccountDetails(channel, { unfurl_links: false, text: `*Account groups* · revision ${info.registryRevision}\n` + info.registry.groups.slice(0, 20).map(g =>
    `• ${g.name} (\`${g.key}\`): ` + g.members.slice(0, 20).map(id => {
      const a = info.registry.accounts.find(a => a.id === id)
      return `${a.provider}: ${a.email}${a.lifecycle !== 'active' || g.drainingMembers.includes(id) ? ' [draining/retired]' : ''}`
    }).join(' · ') + (g.members.length > 20 ? ` · ${g.members.length - 20} more` : '')).join('\n') + '\nFull inventory: `sab account group list --json`. Manage with `sab account group …` or `/sab-account manage <JSON>`; edits require the current revision and a unique request ID. Credentials are never shown or deleted.' })
}

// Launch flags a session was started with, minus the resume plumbing (which the
// daemon re-adds itself) — i.e. what the user actually chose.
function displayFlags(session) {
  return displayFlagsFor(session)
}

// Change a live session's launch flags. Claude Code reads them at startup, so
// this restarts the session and resumes the same conversation — the same dance
// as /sab-account and /sab-update.
async function setFlags(session, flags, { expectedSessionId = null } = {}) {
  if (claudeConversationGone(session)) return post(session.channel, NO_CONVERSATION_NOTICE)
  return restartSessionWithMutation(session, {
    expectedSessionId,
    notice: `🔧 *Setting launch flags* → \`${flags.join(' ') || '(none)'}\`. Restarting and resuming this conversation…`,
    mutate: current => { current.launchFlags = flags.join(' ') },
  })
}

async function setCodexSetting(session, name, value, { expectedSessionId = null } = {}) {
  const alive = session.pid && pidAlive(session.pid)
  if (!alive) {
    session[name] = value
    if (name === 'model') session.requestedModel = value
    if (name === 'effort') session.requestedEffort = value
    sessionMeta.set(session.id, { ...(sessionMeta.get(session.id) || {}), [name]: value })
    saveStateNow(state)
    return post(session.channel, `✅ ${name} → \`${value}\` — it will apply on the next resume.`)
  }
  return restartSessionWithMutation(session, {
    expectedSessionId,
    notice: `🔧 *Setting ${name}* → \`${value}\`. Restarting Codex and resuming this conversation…`,
    mutate: current => {
      current[name] = value
      if (name === 'model') current.requestedModel = value
      if (name === 'effort') current.requestedEffort = value
      sessionMeta.set(current.id, { ...(sessionMeta.get(current.id) || {}), [name]: value })
    },
  })
}

async function setPiSetting(session, name, value, { expectedSessionId = null } = {}) {
  const field = name === 'effort' ? 'effort' : 'model'
  const controlSessionId = expectedSessionId || session.id
  const controlChannel = session.channel
  if (!controlChannel || authoritativeManagementSession(controlChannel, controlSessionId) !== session) {
    return post(controlChannel || state.control, '⚠️ The native Pi session changed before the setting could be applied. No setting was changed; use fresh controls.')
  }
  if (!(session.pid && pidAlive(session.pid))) {
    session[field] = value
    saveState(state)
    return post(controlChannel, `✅ ${name} → \`${value}\` — it will apply on the next resume.`)
  }
  let result
  try {
    if (authoritativeManagementSession(controlChannel, controlSessionId) !== session) {
      return post(session.channel, '⚠️ The native session changed before the setting could be sent. No setting was changed; use fresh controls.')
    }
    result = await sendPiControl(session, name, value, 15000, controlSessionId)
  }
  catch (error) { return post(controlChannel, `⚠️ Pi could not change ${name}: ${String(error?.message || error).slice(0, 300)}`) }
  if (authoritativeManagementSession(controlChannel, controlSessionId) !== session) {
    return post(controlChannel, '⚠️ The native session changed while Pi was applying the setting. Refresh the session status before retrying.')
  }
  if (!result?.ok) return post(controlChannel, `❌ Pi rejected ${name}: ${String(result?.error || 'unknown error').slice(0, 300)}`)
  if (result.model) session.model = result.model
  if (result.model_name) session.modelName = result.model_name
  if (result.effort) session.effort = result.effort
  sessionMeta.set(session.id, { ...(sessionMeta.get(session.id) || {}), model: session.modelName || session.model, effort: session.effort })
  saveState(state)
  await updateTopic(session)
  return post(controlChannel, `✅ ${name} → \`${name === 'model' ? session.model : session.effort}\``)
}

// Flags a provider-specific new session gets when none are given. Configurable because the
// right default is a matter of taste and risk appetite (CCS_NEW_FLAGS).
const defaultNewFlags = (provider = 'claude') => defaultNewFlagsFor(provider)

async function managementModelCatalog(session) {
  const provider = providerOf(session)
  if (provider === 'codex') {
    return (await getCodexModels()).map(model => ({
      value: model.id,
      label: model.name || model.id,
      description: model.efforts?.length ? `Effort: ${model.efforts.join(', ')}` : 'Codex model',
    }))
  }
  if (provider === 'pi') {
    if (!(session.pid && pidAlive(session.pid))) return []
    try {
      const result = await sendPiControl(session, 'models')
      if (!result?.ok) return []
      return (result.models || []).map(model => ({
        value: model.id,
        label: model.name || model.id,
        description: [model.reasoning ? 'thinking' : null, ...(model.input || [])].filter(Boolean).join(' · '),
      }))
    } catch (error) {
      log('Pi model catalog unavailable', String(error))
      return []
    }
  }
  const models = await getModels()
  if (models.length) {
    return claudeModelPickerOptions(models)
  }
  return ['sonnet', 'opus', 'haiku', 'fable'].map(value => ({ value, label: value }))
}

async function postModelManagement(channel, session, expectedSessionId = session.id) {
  const meta = sessionMeta.get(expectedSessionId) || {}
  const current = meta.model || readModel(session) || 'unknown'
  const models = await managementModelCatalog(session)
  const authoritative = authoritativeManagementSession(channel, expectedSessionId)
  if (!authoritative) {
    return post(channel, '⚠️ The native session changed while its model controls were loading. Run `/sab-model` again for fresh controls.')
  }
  if (!models.length) {
    return post(channel, `⚠️ The ${providerLabel(providerOf(authoritative))} model catalog is unavailable. ` +
      'The session was not changed; retry shortly or use `/sab-model <id>`.')
  }
  return postSlackMessage(channel, {
    text: `Choose a ${providerLabel(providerOf(authoritative))} model`,
    blocks: modelPickerBlocks({ sessionId: expectedSessionId, provider: providerOf(authoritative), current, models }),
  })
}

function postEffortManagement(channel, session) {
  const provider = providerOf(session)
  const values = provider === 'codex' ? CODEX_EFFORTS
    : provider === 'pi' ? PI_EFFORTS : ['low', 'medium', 'high', 'max']
  const meta = sessionMeta.get(session.id) || {}
  return postSlackMessage(channel, {
    text: `Choose ${provider === 'pi' ? 'thinking' : 'effort'} for ${providerLabel(provider)}`,
    blocks: settingPickerBlocks({
      sessionId: session.id,
      kind: 'effort',
      title: `${providerLabel(provider)} ${provider === 'pi' ? 'thinking' : 'effort'}`,
      current: meta.effort || session.effort || 'unknown',
      values,
    }),
  })
}

const postTerminalManagement = (channel, session = null) => postSlackMessage(channel, {
  text: 'Manage terminal viewports',
  blocks: terminalPickerBlocks({ sessionId: session?.id || null }),
})

const postUpdateManagement = (channel, session = null) => postSlackMessage(channel, {
  text: 'Choose a provider update operation',
  blocks: updatePickerBlocks({ sessionId: session?.id || null }),
})

const postSwitchManagement = (channel, session) => postSlackMessage(channel, {
  text: `Switch from ${providerLabel(providerOf(session))}`,
  blocks: switchPickerBlocks({ sessionId: session.id, currentProvider: providerOf(session), providers: PROVIDERS }),
})

const postNewSessionManagement = channel => postSlackMessage(channel, {
  text: 'Choose a provider for the new session',
  blocks: newSessionBlocks(PROVIDERS),
})

const postSessionDashboard = (channel, session) => postSlackMessage(channel, {
  text: `Manage SAB session ${session.id.slice(0, 8)}`,
  blocks: sessionDashboardBlocks({ sessionId: session.id, provider: providerOf(session) }),
})

const postBridgeDashboard = channel => postSlackMessage(channel, {
  text: 'Manage Slack Agent Bridge',
  blocks: bridgeDashboardBlocks(),
})

async function postTeamManagement(channel, session, team) {
  if (!team) {
    return post(channel, 'This channel is not in an active session team. Create one with `/sab-team create <name>` from the intended coordinator channel.')
  }
  const sessionId = session.id
  const teamId = team.id
  await postMd(channel, teamStatusMarkdown(team))
  if (!authoritativeManagementSession(channel, sessionId) || activeTeamForChannel(state, channel)?.id !== teamId) {
    return post(channel, '⚠️ The session or team changed while its controls were loading. Run `/sab-team` again for fresh controls.')
  }
  return postSlackMessage(channel, {
    text: `Manage session team ${team.name}`,
    blocks: teamPickerBlocks({
      sessionId,
      team: {
        id: teamId,
        coordinator: team.coordinatorChannel === channel,
        continuation: team.continuation?.mode || 'manual',
        dispatchMode: teamDispatchMode(team),
      },
    }),
  })
}

const appHomePublishQueues = new Map()

function appHomeUptime() {
  const seconds = Math.max(0, Math.round((Date.now() - BOOT_TS) / 1000))
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))}m`
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)}h`
  return `${(seconds / 86400).toFixed(1)}d`
}

function appHomeSessions() {
  const sessions = []
  for (const channel of Object.keys(state.channels || {})) {
    const session = sessionByChannel(channel)
    if (!session || session.channel !== channel || state.channels[channel] !== session.id) continue
    const meta = sessionMeta.get(session.id) || {}
    sessions.push({
      id: session.id,
      channel,
      cwd: session.cwd,
      provider: providerOf(session),
      model: meta.model || session.modelName || session.model || readModel(session) || null,
      effort: meta.effort || session.effort || null,
      active: Boolean(session.pid && pidAlive(session.pid)),
    })
  }
  return sessions.sort((a, b) => String(a.cwd || '').localeCompare(String(b.cwd || '')) || a.id.localeCompare(b.id))
}

function appHomeStats(sessions = appHomeSessions()) {
  const counts = { claude: 0, codex: 0, pi: 0, active: 0, dormant: 0 }
  for (const session of sessions) {
    counts[session.provider]++
    counts[session.active ? 'active' : 'dormant']++
  }
  return { ...counts, uptime: appHomeUptime() }
}

async function buildAppHomeView(userId, { sessionId = null, notice = '' } = {}) {
  if (!USER || userId !== USER) return appHomeOverviewView({ authorized: false })
  const sessions = appHomeSessions()
  if (sessionId) {
    const session = state.sessions?.[sessionId]
    const authoritative = session?.channel ? authoritativeManagementSession(session.channel, sessionId) : null
    if (authoritative) {
      const rows = await terminalControl.list().catch(() => [])
      const afterTerminal = authoritativeManagementSession(authoritative.channel, sessionId)
      if (!afterTerminal) {
        const freshSessions = appHomeSessions()
        return appHomeOverviewView({
          authorized: true, stats: appHomeStats(freshSessions), sessions: freshSessions,
          notice: '⚠️ The native session changed while App Home was loading. Select the current session again.',
        })
      }
      const models = await managementModelCatalog(afterTerminal)
      const current = authoritativeManagementSession(authoritative.channel, sessionId)
      if (!current) {
        const freshSessions = appHomeSessions()
        return appHomeOverviewView({
          authorized: true, stats: appHomeStats(freshSessions), sessions: freshSessions,
          notice: '⚠️ The native session changed while App Home was loading. Select the current session again.',
        })
      }
      const meta = sessionMeta.get(sessionId) || {}
      const terminalOpen = Boolean(rows.find(row => row.sessionId === sessionId)?.attached)
      const provider = providerOf(current)
      const efforts = provider === 'codex' ? CODEX_EFFORTS
        : provider === 'pi' ? PI_EFFORTS : ['low', 'medium', 'high', 'max']
      return appHomeSessionView({
        session: {
          id: sessionId,
          channel: current.channel,
          cwd: current.cwd,
          provider,
          model: meta.model || current.modelName || current.model || readModel(current) || 'unknown',
          effort: meta.effort || current.effort || 'unknown',
          active: Boolean(current.pid && pidAlive(current.pid)),
          terminalOpen,
        },
        models,
        efforts,
        providers: PROVIDERS,
        notice,
      })
    }
    notice = '⚠️ That session control is stale. The current authoritative session list is shown below.'
  }
  return appHomeOverviewView({
    authorized: true,
    stats: appHomeStats(sessions),
    sessions,
    notice,
  })
}

function publishAppHome(userId, options = {}) {
  const previous = appHomePublishQueues.get(userId) || Promise.resolve()
  const current = previous.catch(() => {}).then(async () => {
    const view = await buildAppHomeView(userId, options)
    return web.views.publish({ user_id: userId, view })
  })
  appHomePublishQueues.set(userId, current)
  return current.finally(() => {
    if (appHomePublishQueues.get(userId) === current) appHomePublishQueues.delete(userId)
  })
}

async function handleAppHomeOpened({ event }) {
  if (!event?.user || (event.tab && event.tab !== 'home')) return
  try { await publishAppHome(event.user) }
  catch (error) { log('App Home publish failed', event.user, error?.data?.error || String(error)) }
}

function teamStatusMarkdown(team) {
  const rows = Object.entries(team.members || {}).map(([channel, member]) => {
    const session = sessionByChannel(channel)
    const live = Boolean(session?.pid && pidAlive(session.pid))
    const task = Object.values(state.teamTasks || {}).find(item => item.teamId === team.id &&
      item.targetChannel === channel && isActiveTeamTask(item))
    const subTeam = member.role === 'worker' ? coordinatedTeamForChannel(state, channel) : null
    const role = [member.role, subTeam ? `coordinates \`${subTeam.name}\`` : '', member.addedBy?.kind === 'automation' ? 'via automation' : '']
      .filter(Boolean).join(' · ')
    const taskText = task ? `\`${task.id}\` · ${task.status}${isStandingTeamTask(task) ? ' · standing' : ''}` : '—'
    return `| ${member.alias} | ${role} | <#${channel}> | ${live ? '🟢 live' : '💤 dormant'} | ${member.files ? 'enabled' : 'off'} | ${taskText} |`
  })
  for (const reservation of Object.values(team.pendingMembers || {})) {
    rows.push(`| ${reservation.alias} | worker | _automation creating its channel_ | ⏳ starting | off | — |`)
  }
  const parent = parentTeamForChannel(state, team.coordinatorChannel)
  const parentLine = parent
    ? `\nIts coordinator <#${team.coordinatorChannel}> is also worker \`${parent.members[team.coordinatorChannel]?.alias}\` in \`${parent.name}\` (<#${parent.coordinatorChannel}>).`
    : ''
  const schedules = (team.schedules || []).map(schedule => `⏰ ${scheduleSummary(schedule)}`)
  return `*Session team \`${team.name}\`* · version ${team.version} · continuation: *${team.continuation?.mode || 'manual'}* · dispatch: *${teamDispatchMode(team)}* · auto-release: *${teamAutoRelease(team) ? 'on' : 'off'}*${parentLine}\n` +
    `| Alias | Role | Channel | Session | Files | Active task |\n|---|---|---|---|---|---|\n${rows.join('\n')}` +
    (schedules.length ? `\n*Scheduled wakes* (remove with \`/sab-team unschedule <id>\`)\n${schedules.join('\n')}` : '')
}

async function postTeamAddPicker(channel, team) {
  return postSlackMessage(channel, {
    text: `Add a worker to ${team.name}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `*Add a worker to* \`${team.name}\`\nOnly an authoritative private SAB session channel will be accepted.` } },
      { type: 'actions', elements: [{
        type: 'conversations_select',
        action_id: `team_add_channel:${team.id}`,
        placeholder: { type: 'plain_text', text: 'Choose a SAB session channel' },
        filter: { include: ['private'] },
      }] },
    ],
  })
}

async function announceCancelledTeamTasks(ids) {
  for (const id of ids) {
    const task = state.teamTasks?.[id]
    if (!task) continue
    await ensureTeamCompletionDelivery(task).catch(error =>
      log('team cancellation delivery deferred', task.id, String(error?.message || error)))
  }
}

// Clear the exact session projection of a task that ended. A standing task's
// delegated sub-team authority ends with it; its worker's own turns go on.
function releaseTeamTaskBinding(target, task) {
  if (!target || !task) return false
  if (isStandingTeamTask(task)) {
    if (target.teamStandingTaskId !== task.id) return false
    delete target.teamStandingTaskId
    if (target.teamTurn?.actor === 'delegated' && target.teamTurn.sourceTaskId === task.id) clearTeamTurn(target)
    return true
  }
  if (target.teamActiveTaskId !== task.id) return false
  delete target.teamActiveTaskId
  return true
}

const autoReleaseRequestId = task =>
  `auto-release:${crypto.createHash('sha256').update(String(task.id)).digest('hex').slice(0, 40)}`

// Opt-in per team: once a worker's completion is accepted, no gate is pending
// and the release is ready, SAB performs the coordinator's release itself and
// wakes an automatic coordinator with the result. Never for any other state.
async function autoReleaseTeamTask(task) {
  const team = task && state.teams?.[task.teamId]
  if (!team || team.closedAt || !teamAutoRelease(team) || !teamTaskReleaseReady(task) ||
      teamTaskPeerReportCoversCompletion(task) || taskMaintenancePending(state, task)) return false
  const target = state.sessions?.[task.targetSessionId]
  if (!target || target.channel !== task.targetChannel || state.channels?.[task.targetChannel] !== target.id ||
      boundTeamTaskIdFor(target, task) !== task.id) return false
  try {
    releaseTeamTask(state, task.id, { sourceChannel: task.sourceChannel, requestId: autoReleaseRequestId(task) })
  } catch (error) {
    log('team auto-release refused', task.id, error?.code || String(error?.message || error))
    return false
  }
  task.releasedBy = 'auto-release'
  releaseTeamTaskBinding(target, task)
  noteTeamAvailability(target, 'team_auto_released_task')
  persistTeamLifecycle(task, { kind: 'released' })
  log('team task auto-released', task.id, team.id)
  await ensureTeamCompletionDelivery(task).catch(error =>
    log('team auto-release delivery deferred', task.id, String(error?.message || error)))
  setImmediate(() => reconcileTeamTasks().catch(error => log('team auto-release follow-up failed', String(error))))
  return true
}

// A membership change ends the turn authority that membership granted. A
// member that also coordinates its own, still-active team keeps its owner or
// continuation turn there; a delegated turn sourced from this team's task is
// revoked with that task by revokeCancelledTeamTasks.
function clearTeamTurnAfterMembershipChange(channel) {
  const session = sessionByChannel(channel)
  if (!session?.teamTurn || coordinatedTeamForChannel(state, channel)) return false
  return clearTeamTurn(session)
}

function revokeCancelledTeamTasks(ids) {
  for (const id of ids) {
    const task = state.teamTasks?.[id]
    const target = task && state.sessions?.[task.targetSessionId]
    if (isStandingTeamTask(task)) {
      if (releaseTeamTaskBinding(target, task)) noteTeamAvailability(target, 'team_task_cancelled')
      continue
    }
    if (target?.teamActiveTaskId === id) {
      delete target.teamActiveTaskId
      noteTeamAvailability(target, 'team_task_cancelled')
      discardQueuedTeamTaskPrompt(target, id)
      clearTeamInputReservation(target)
      clearTeamTurn(target)
      teamTurnProof.delete(target.id)
    }
  }
}

// The topmost team above `team`, so a tree shown from any level starts at its root.
function teamsForRootOf(team) {
  let current = team
  for (let hop = 0; hop < 4; hop++) {
    const parent = parentTeamForChannel(state, current.coordinatorChannel)
    if (!parent) return current
    current = parent
  }
  return current
}

// The owner's view of a team and the sub-teams below it, with channel links.
function teamTreeMarkdown(team, depth = 0) {
  const indent = '    '.repeat(depth)
  const lines = [`${indent}• *\`${team.name}\`* · <#${team.coordinatorChannel}> · continuation ${team.continuation?.mode || 'manual'} · auto-release ${teamAutoRelease(team) ? 'on' : 'off'} · dispatch ${teamDispatchMode(team)}`]
  for (const [channel, member] of Object.entries(team.members || {})) {
    if (member.role !== 'worker') continue
    const session = sessionByChannel(channel)
    const live = Boolean(session?.pid && pidAlive(session.pid))
    const tasks = Object.values(state.teamTasks || {})
      .filter(task => task.teamId === team.id && task.targetChannel === channel && isActiveTeamTask(task))
      .map(task => `\`${task.id}\` ${task.status}${isStandingTeamTask(task) ? ' (standing)' : ''}${teamTaskReleaseReady(task) ? ' · ready' : ''}`)
    lines.push(`${indent}    ◦ \`${member.alias}\` <#${channel}> ${live ? '🟢' : '💤'}${tasks.length ? ` · ${tasks.join(', ')}` : ''}`)
    const sub = coordinatedTeamForChannel(state, channel)
    if (sub && depth < 3) lines.push(...teamTreeMarkdown(sub, depth + 2))
  }
  for (const reservation of Object.values(team.pendingMembers || {})) {
    lines.push(`${indent}    ◦ \`${reservation.alias}\` ⏳ automation creating its channel`)
  }
  for (const schedule of team.schedules || []) {
    lines.push(`${indent}    ⏰ ${scheduleSummary(schedule)}`)
  }
  return lines
}

function scheduleSummary(schedule) {
  const cadence = schedule.kind === 'every'
    ? `every ${Math.round(schedule.intervalMs / 60_000)} min until ${schedule.expiresAt}`
    : `at ${schedule.nextAt}`
  return `\`${schedule.id}\` ${cadence}${schedule.sourceTaskId ? ` · while \`${schedule.sourceTaskId}\` is active` : ''}` +
    `${schedule.note ? ` — _${schedule.note.replace(/[*_`~]/g, '')}_` : ''}`
}

async function handleTeamCommand(channel, rest, request = null) {
  const sub = String(rest[0] || 'status').toLowerCase()
  if (sub === 'tree') {
    const primary = activeTeamForChannel(state, channel)
    // From the control channel (or any channel outside a team) show every root.
    const roots = primary
      ? [teamsForRootOf(primary)]
      : activeTeams(state).filter(team => !parentTeamForChannel(state, team.coordinatorChannel))
    if (!roots.length) return post(channel, 'No active session teams.')
    return postMd(channel, ['*Session team tree*', ...roots.flatMap(team => teamTreeMarkdown(team))].join('\n'))
  }
  const session = sessionByChannel(channel)
  if (!session) return post(channel, 'Use `/sab-team` in an authoritative SAB session channel.')
  const interactive = rest.length === 0 || request?.interactiveManagement === true
  if (sub === 'create') {
    if (rest.length !== 2) return post(channel, 'Usage: `/sab-team create <name>`')
    if (activeTransition(channel)) return post(channel, '⏳ Wait for the provider switch to finish before creating a team.')
    try {
      const team = createTeam(state, {
        name: rest[1], coordinatorChannel: channel, createdBy: USER,
      })
      saveStateNow(state)
      const parent = parentTeamForChannel(state, channel)
      await post(channel, `🕸️ *Created session team* \`${team.name}\`. This channel is its coordinator. Add workers with \`/sab-team add\`.` +
        (parent ? ` It is also a worker in \`${parent.name}\`; tasks from that team to this channel are now standing.` : ''))
      return postMd(channel, teamStatusMarkdown(team))
    } catch (error) {
      if (error instanceof TeamError) return post(channel, `❌ ${error.message}`)
      throw error
    }
  }
  const team = activeTeamForChannel(state, channel)
  if (!team) return post(channel, 'This channel is not in an active session team. Create one with `/sab-team create <name>` from the intended coordinator channel.')
  if (sub === 'status') {
    if (rest.length > 1) return post(channel, 'Usage: `/sab-team status`')
    if (interactive) return postTeamManagement(channel, session, team)
    return postMd(channel, teamStatusMarkdown(team))
  }
  if (team.coordinatorChannel !== channel) {
    return post(channel, `This channel is a worker in \`${team.name}\`. Team membership is managed from <#${team.coordinatorChannel}>.`)
  }
  if (sub === 'auto-release') {
    const setting = String(rest[1] || '').toLowerCase()
    if (rest.length !== 2 || !['on', 'off'].includes(setting)) return post(channel, 'Usage: `/sab-team auto-release <on|off>`')
    setTeamAutoRelease(team, setting === 'on')
    saveStateNow(state)
    if (setting === 'on') setImmediate(() => reconcileTeamTasks().catch(error => log('team auto-release sweep failed', String(error))))
    await post(channel, setting === 'on'
      ? '✅ *Auto-release enabled* — once a worker declares completion, every gate is clear and the release is ready, SAB releases the task and reports the result here.'
      : '⏸️ *Auto-release disabled* — completed work waits for an explicit `sab team release`.')
    if (interactive) return postTeamManagement(channel, session, team)
    return
  }
  if (sub === 'unschedule') {
    if (rest.length !== 2) return post(channel, 'Usage: `/sab-team unschedule <schedule-id>`')
    try {
      const removed = removeTeamSchedule(team, rest[1])
      saveStateNow(state)
      return post(channel, `⏰ Removed scheduled team wake \`${removed.id}\`.`)
    } catch (error) {
      if (error instanceof TeamError) return post(channel, `❌ ${error.message}`)
      throw error
    }
  }
  if (sub === 'auto' || sub === 'manual') {
    if (rest.length !== 1) return post(channel, 'Usage: `/sab-team auto` or `/sab-team manual`')
    try {
      setContinuationMode(team, sub === 'auto' ? 'auto-until-blocked' : 'manual')
      // Manual mode is the owner taking automatic turns back: scheduled wakes
      // would otherwise silently resume on a later `/sab-team auto`.
      const cleared = sub === 'manual' ? clearTeamSchedules(team) : []
      saveStateNow(state)
      if (sub === 'auto') scheduleTeamContinuation(team.id)
      await post(channel, sub === 'auto'
        ? '▶️ *Automatic coordinator continuation enabled* — the team will proceed until a blocker or safety decision requires you.'
        : '⏸️ *Automatic coordinator continuation disabled* — worker results will wait for an owner turn.' +
          (cleared.length ? ` Removed ${cleared.length} scheduled wake(s).` : ''))
      if (interactive) return postTeamManagement(channel, session, team)
      return
    } catch (error) { return post(channel, `❌ ${error.message}`) }
  }
  if (sub === 'drain' || sub === 'resume') {
    if (rest.length !== 1) return post(channel, 'Usage: `/sab-team drain` or `/sab-team resume`')
    try {
      const result = setTeamDispatchMode(team, sub === 'drain' ? 'draining' : 'active')
      saveStateNow(state)
      if (result.mode === 'active') {
        scheduleTeamContinuation(team.id)
        setImmediate(() => reconcileTeamTasks().catch(error => log('team resume dispatch failed', String(error))))
      }
      await post(channel, result.mode === 'draining'
        ? '⏹️ *Team drain enabled* — active work may finish; queued tasks will not dispatch.'
        : '▶️ *Team dispatch resumed* — queued tasks may be claimed again.')
      if (interactive) return postTeamManagement(channel, session, team)
      return
    } catch (error) { return post(channel, `❌ ${error.message}`) }
  }
  if (activeTransition(channel)) return post(channel, '⏳ Wait for the provider switch to finish before changing team membership.')
  if (sub === 'add') {
    if (rest.length !== 1) return post(channel, 'Usage: `/sab-team add`')
    return postTeamAddPicker(channel, team)
  }
  if (sub === 'permissions' && rest.length === 1) {
    const rows = Object.entries(team.members || {})
      .filter(([, member]) => member.role === 'worker')
      .map(([memberChannel, member]) => `| ${member.alias} | <#${memberChannel}> | text + status + final | ${member.files ? 'enabled' : 'off'} |`)
    return postMd(channel,
      `*Session team permissions* — coordinator → worker tasks; worker → coordinator replies only. Worker-to-worker relay is disabled.\n` +
      `| Worker | Channel | Text | Files |\n|---|---|---|---|\n${rows.join('\n') || '| _none_ | | | |'}`)
  }
  if (sub === 'files' || sub === 'permissions') {
    const alias = rest[1]
    const capability = sub === 'files' ? 'files' : String(rest[2] || '').toLowerCase()
    const setting = sub === 'files' ? rest[2] : rest[3]
    if ((sub === 'files' && rest.length !== 3) ||
        (sub === 'permissions' && (rest.length !== 4 || capability !== 'files')) ||
        !['on', 'off'].includes(String(setting).toLowerCase())) {
      return post(channel, 'Usage: `/sab-team permissions` or `/sab-team permissions <worker-alias> files <on|off>`')
    }
    try {
      const result = setTeamWorkerFiles(state, team.id, alias, String(setting).toLowerCase() === 'on')
      saveStateNow(state)
      const targetNotified = await post(result.channel,
        `${result.member.files ? '📎' : '🔒'} Team file relay is now *${result.member.files ? 'enabled' : 'off'}* for \`${result.member.alias}\`.`)
        .then(() => true, () => false)
      return post(channel,
        `${result.member.files ? '📎 Enabled' : '🔒 Disabled'} file relay for \`${result.member.alias}\` (<#${result.channel}>).` +
        (targetNotified ? '' : ' ⚠️ The setting is durable, but Slack could not post the worker notification.'))
    } catch (error) {
      if (error instanceof TeamError) return post(channel, `❌ ${error.message}`)
      throw error
    }
  }
  if (sub === 'remove') {
    if (rest.length !== 2) return post(channel, 'Usage: `/sab-team remove <worker-alias>`')
    try {
      const result = removeTeamWorker(state, team.id, rest[1])
      revokeCancelledTeamTasks(result.cancelled)
      clearTeamTurnAfterMembershipChange(result.channel)
      saveStateNow(state)
      await announceCancelledTeamTasks(result.cancelled)
      const targetNotified = await post(result.channel,
        `🚫 Removed from session team \`${team.name}\`. No new cross-channel work can be sent or returned.`)
        .then(() => true, () => false)
      return post(channel, `🚫 Removed \`${result.member.alias}\` (<#${result.channel}>) from \`${team.name}\`.` +
        (targetNotified ? '' : ' ⚠️ The revocation is durable, but Slack could not post the worker notification.'))
    } catch (error) {
      if (error instanceof TeamError) return post(channel, `❌ ${error.message}`)
      throw error
    }
  }
  if (sub === 'close') {
    if (rest.length !== 1) return post(channel, 'Usage: `/sab-team close`')
    const memberChannels = Object.keys(team.members)
    const result = closeTeam(state, team.id)
    revokeCancelledTeamTasks(result.cancelled)
    for (const memberChannel of memberChannels) clearTeamTurnAfterMembershipChange(memberChannel)
    saveStateNow(state)
    await announceCancelledTeamTasks(result.cancelled)
    for (const memberChannel of memberChannels) {
      await post(memberChannel, `🕸️ Session team \`${team.name}\` was closed. Existing provider sessions are unaffected.`).catch(() => {})
    }
    return
  }
  return post(channel,
    'Usage: `/sab-team create <name>`, `/sab-team add`, `/sab-team status`, `/sab-team tree`, `/sab-team auto|manual`, `/sab-team auto-release on|off`, `/sab-team unschedule <id>`, `/sab-team drain|resume`, `/sab-team permissions`, `/sab-team remove <alias>`, or `/sab-team close`.')
}

const SESSION_SCOPED_COMMANDS = new Set(['status', 'usage', 'kill', 'model', 'effort', 'stop', 'update', 'restart', 'flags', 'switch', 'run', 'terminal'])
const MAINTENANCE_SAFE_COMMANDS = new Set(['status', 'usage', 'terminal'])
const CLAUDE_ONLY_COMMANDS = new Set(['account'])
const BRIDGE_COMMANDS = new Set(['claim', 'health', 'cleanup', 'team'])

function commandHelp(provider = null) {
  const context = provider ? ` This channel currently uses *${providerLabel(provider)}*.` : ''
  return '*Slack Agent Bridge commands* — type `/sab-` to autocomplete; omit arguments on management commands for interactive controls.' + context + '\n' +
    '`/sab-new <claude|codex|pi> [folder] [flags]` — choose or start a headless session\n' +
    '`/sab-model [model]` · `/sab-effort [level]` · `/sab-flags [flags]` — choose, inspect, or change the active provider\n' +
    '`/sab-update [current|all|claude-code|codex|pi]` · `/sab-stop` · `/sab-kill` — choose an update, interrupt, or end\n' +
    '`/sab-switch <claude|codex|pi> [new]` — hand this channel to another provider\n' +
    '`/sab-status [provider]` · `/sab-usage [provider] …` — current session or control-channel overview\n' +
    '`/sab-terminal [open|close|list|open-all|close-all]` — manage optional Ghostty viewports\n' +
    '`/sab-team create|add|status|tree|auto|manual|auto-release|drain|resume|permissions|remove|close` — link sessions for safe agent delegation\n' +
    '`/sab-run …` — Pi managed runs · `/sab-account …` — Claude subscriptions\n' +
    '`/sab-health` · `/sab-cleanup` · `/sab-claim` — bridge-wide operations'
}

// /sab-* infers the provider from the channel's authoritative active session.
// A migration-only legacy prefix may still supply an ingress provider while an
// older Slack manifest is being replaced.
async function dispatch(name, rest, channel, ingressProvider = null, request = null) {
  const expectedSessionId = request?.expectedSessionId || null
  const channelSession = channel !== state.control ? sessionByChannel(channel) : null
  if (request?.expectedSessionId && !managementTargetStillAuthoritative(channel, channelSession, request)) {
    return post(channel, '⚠️ This management request belongs to a session which is no longer authoritative. No action was taken; run `/sab-status` for fresh controls.')
  }
  let commandProvider = channelSession ? providerOf(channelSession) : ingressProvider
  const cmd = commandName => slackCommand(commandProvider, commandName)
  if (name === 'help') {
    return post(channel, commandHelp(commandProvider))
  }
  if (name === 'team' && ingressProvider) return post(channel, 'Use the provider-neutral `/sab-team` command.')
  if (ingressProvider && ingressProvider !== 'claude' && (CLAUDE_ONLY_COMMANDS.has(name) || BRIDGE_COMMANDS.has(name))) {
    return post(channel, `${BRIDGE_COMMANDS.has(name) ? `Use the bridge-wide \`/sab-${name}\`.` : `\`/sab-${name}\` is Claude-only.`}`)
  }
  if (name === 'team') {
    const expectedTeamId = request?.expectedTeamId
    if (expectedTeamId && activeTeamForChannel(state, channel)?.id !== expectedTeamId) {
      return post(channel, '⚠️ This team control belongs to a team which is no longer active. No action was taken; run `/sab-team` for fresh controls.')
    }
    return handleTeamCommand(channel, rest, request)
  }
  if (channelSession && ingressProvider && SESSION_SCOPED_COMMANDS.has(name) && providerOf(channelSession) !== ingressProvider) {
    const actualProvider = providerOf(channelSession)
    return post(channel, `This is a ${providerLabel(actualProvider)} session. Use \`${slackCommand(actualProvider, name === 'restart' ? 'update' : name)}\` here.`)
  }
  const channelTransition = activeTransition(channel)
  if (channelTransition && SESSION_SCOPED_COMMANDS.has(name) && !['status', 'switch', 'terminal'].includes(name)) {
    return post(channel, `⏳ Provider switch is in its \`${channelTransition.phase}\` phase. Wait for commit/rollback before changing or ending either native leg.`)
  }
  if (channelSession && updatingSessions.has(channelSession.id) &&
      SESSION_SCOPED_COMMANDS.has(name) && !MAINTENANCE_SAFE_COMMANDS.has(name)) {
    return post(channel, '⏳ Provider maintenance is already reserved for this exact session. Wait for its resume before changing or ending it.')
  }
  if (channelSession?.teamActiveTaskId && SESSION_SCOPED_COMMANDS.has(name) &&
      !['status', 'usage', 'stop', 'kill', 'terminal'].includes(name)) {
    return post(channel, `🕸️ Team task \`${channelSession.teamActiveTaskId}\` owns this worker turn. Wait for its final response or interrupt/end it before changing provider settings.`)
  }
  if (name === 'terminal') {
    const interactive = rest.length === 0
    let action = String(rest[0] || 'list').toLowerCase()
    if (action === 'show-all') action = 'open-all'
    if (action === 'list') {
      if (rest.length > 1) return post(channel, 'Usage: `/sab-terminal list|open|close|open-all|close-all`')
      const rows = await terminalControl.list()
      await postMd(channel, `| Session | Provider | Terminal | Folder |\n|---|---|---|---|\n${rows.map(row =>
        `| ${row.session} | ${providerLabel(row.provider)} | ${row.attached ? '🖥️ open' : '▫️ closed'} | ${String(row.cwd || '—').replace(/\|/g, '\\|')} |`).join('\n') || '| _none_ | | | |'}`)
      if (interactive) {
        const panelSession = expectedSessionId
          ? authoritativeManagementSession(channel, expectedSessionId)
          : sessionByChannel(channel)
        if (expectedSessionId && !panelSession) {
          return post(channel, '⚠️ The native session changed while terminal state was loading. Run `/sab-terminal` again for fresh controls.')
        }
        return postTerminalManagement(channel, panelSession)
      }
      return
    }
    const all = action === 'open-all' || action === 'close-all'
    const operation = action === 'open' || action === 'open-all' ? 'open'
      : action === 'close' || action === 'close-all' ? 'close' : null
    if (!operation || rest.length > 1) return post(channel, 'Usage: `/sab-terminal list|open|close|open-all|close-all`')
    if (!all && !channelSession) return post(channel, `Use \`/sab-terminal ${operation}\` in an active session channel, or use \`${operation}-all\`.`)
    const result = await terminalControl.act(operation, {
      all, channel: all ? null : channel, expectedSessionId: all ? null : expectedSessionId,
    })
    const failures = result.failures.map(item => `\`${item.session}\`: ${item.error}`).join('\n')
    return post(channel, `${operation === 'open' ? '🖥️' : '🌑'} ${result.message}${failures ? `\n${failures}` : ''}`)
  }
  if (name === 'run') {
    if (commandProvider !== 'pi') return post(channel, 'Managed runs are Pi-specific. Use `/sab-run` in an active Pi session channel.')
    if (!channelSession) return post(channel, 'Use `/sab-run` in an active Pi session channel.')
    if (!(channelSession.pid && pidAlive(channelSession.pid))) return post(channel, 'Pi is dormant — send a message to wake the session, then retry `/sab-run`.')
    const parsed = parseManagedRunCommand(rest)
    if (parsed.error) return post(channel, `❌ ${parsed.error}\nUsage: \`/sab-run [plan] <goal> [--minutes=N --turns=N --agents=N --reviews=N]\`, \`/sab-run mode [auto|always|native]\`, \`/sab-run direct <prompt>\`, or a control action.`)
    const actions = {
      start: 'managed-start', status: 'managed-status', approve: 'managed-approve',
      pause: 'managed-pause', continue: 'managed-continue', cancel: 'managed-cancel',
      policy: 'managed-policy', 'policy-status': 'managed-policy-status', direct: 'managed-direct',
    }
    if (parsed.action === 'start') {
      await post(channel, parsed.mode === 'plan'
        ? '🧭 Starting a read-only planning subagent…'
        : '🧭 Starting a managed Pi run: planner → worker → independent reviewer…')
    }
    let result
    try {
      let value = null
      if (parsed.action === 'start') {
        value = {
            goal: parsed.goal, mode: parsed.mode, budgets: parsed.budgets,
            privateContext: artifactDeliveryContext(channelSession, request),
          }
      } else if (parsed.action === 'policy') value = { policy: parsed.policy }
      else if (parsed.action === 'direct') {
        value = { goal: parsed.goal, privateContext: artifactDeliveryContext(channelSession, request) }
        rememberInjected(channelSession.id, `${value.goal}${value.privateContext}`)
      }
      result = await sendPiControl(channelSession, actions[parsed.action], value)
    } catch (error) {
      return post(channel, `⚠️ Managed Pi command failed: ${String(error?.message || error).slice(0, 500)}`)
    }
    if (!result?.ok) return post(channel, `❌ ${String(result?.error || 'Pi rejected the managed-run command.').slice(0, 1000)}`)
    const managed = result.managed
    if (parsed.action === 'status' || parsed.action === 'policy-status') {
      const policy = normalizeManagedPolicy(result.managed_policy)
      if (!managed) {
        const routing = result.routing?.status === 'routing'
          ? ` Pi is currently assessing a prompt (${String(result.routing.reason || 'pending decision').slice(0, 500)}).`
          : ''
        return post(channel, `Adaptive Pi routing is \`${policy}\`. No managed run exists in this Pi session.${routing}`)
      }
      const plan = Array.isArray(result.plan) && result.plan.length
        ? '\n' + result.plan.map(step => `${step.status === 'done' ? '✅' : '▫️'} ${Number(step.id) || '•'}. ${String(step.text || '').slice(0, 1000)}`).join('\n')
        : ''
      return postMd(channel,
        `*Managed run ${managed.id.slice(0, 8)}*\n` +
        `| Field | Value |\n|---|---|\n` +
        `| Adaptive policy | ${policy} |\n` +
        `| Status | ${managed.status} · ${managed.phase} |\n` +
        `| Goal | ${String(managed.goal || '').replace(/\|/g, '\\|')} |\n` +
        `| Progress | ${managed.completedSteps}/${managed.totalSteps} steps |\n` +
        `| Parent turns | ${managed.counters?.parentTurns || 0}/${managed.budgets?.maxParentTurns || '—'} |\n` +
        `| Subagents | ${managed.counters?.subagents || 0}/${managed.budgets?.maxSubagents || '—'} |\n` +
        `| Review cycles | ${managed.counters?.reviewCycles || 0}/${managed.budgets?.maxReviewCycles || '—'} |${plan}`)
    }
    const replies = {
      start: `✅ Managed run \`${managed?.id?.slice(0, 8) || 'started'}\` accepted. The plan will appear here before execution.`,
      policy: `✅ Adaptive Pi routing → \`${normalizeManagedPolicy(result.managed_policy)}\``,
      direct: '▶️ Sent directly to native Pi without managed routing.',
      approve: '▶️ Plan approved; managed execution started.',
      pause: '⏸️ Managed run paused. Resume with `/sab-run continue`.',
      continue: '▶️ Managed run continuing from persisted state.',
      cancel: result.routing_cancelled
        ? '🛑 Adaptive routing cancelled; the queued prompt was not delivered.'
        : '🛑 Managed run cancelled; its history remains in the native Pi session.',
    }
    return post(channel, replies[parsed.action])
  }
  if (name === 'switch') {
    if (!channelSession) return post(channel, `Use \`${cmd('switch')}\` in an active ${providerLabel(commandProvider)} session channel.`)
    if (channelSession.managed?.status === 'active' || channelSession.piRouting?.status === 'routing') {
      return post(channel, channelSession.piRouting?.status === 'routing'
        ? '⏳ This Pi session is assessing a prompt. Cancel it with `/sab-stop` before switching providers.'
        : '⏳ This Pi session has an active managed run. Pause it with `/sab-run pause` before switching providers.')
    }
    if (!rest.length && !ingressProvider) return postSwitchManagement(channel, channelSession)
    const words = rest.map(word => word.toLowerCase())
    const replaceMissing = words.includes('new')
    const requested = words.find(word => PROVIDERS.includes(word)) || null
    // Only the temporary 1.x ingress shim retains the historical bare switch
    // default. The canonical /sab-switch always requires an explicit target.
    const legacyTarget = ingressProvider ? defaultSwitchTarget(commandProvider) : null
    const targetProvider = requested || legacyTarget
    const valid = words.every(word => word === 'new' || PROVIDERS.includes(word)) &&
      words.filter(word => PROVIDERS.includes(word)).length <= 1
    if (!valid || !targetProvider || targetProvider === commandProvider) {
      const choices = PROVIDERS.filter(provider => provider !== commandProvider).join('|')
      return post(channel, `Usage: \`${cmd('switch')} <${choices}> [new]\`` +
        (legacyTarget ? ` (without a target, defaults to ${providerLabel(legacyTarget)})` : ''))
    }
    return beginProviderSwitch(channel, channelSession, { replaceMissing, targetProvider, expectedSessionId })
  }
  if (name === 'status') {
    const session = channelSession
    if (session) {
      const statusSessionId = session.id
      const { branch, worktree } = await gitInfo(session.cwd)
      const gs = await gitStatusText(session.cwd)
      const alive = session.pid && pidAlive(session.pid)
      const meta = sessionMeta.get(statusSessionId) || {}
      const changes = gs ? `${gs.split('\n').length} file(s) changed` : '✓ clean'
      const lineage = lineageFor(state, channel)
      const standbys = lineage ? PROVIDERS
        .filter(provider => provider !== lineage.activeProvider && lineage.legs?.[provider])
        .map(provider => ({ provider, session: state.sessions[lineage.legs[provider]] }))
        .filter(item => item.session) : []
      // Table cells are raw text (no markdown), so no backticks here.
      await postMd(channel,
        `*Session ${statusSessionId.slice(0, 8)}* — ${alive ? '🟢 active' : '💤 dormant'}\n` +
        `| Field | Value |\n|---|---|\n` +
        `| Provider | ${providerLabel(providerOf(session))} |\n` +
        `| Folder | ${session.cwd} |\n` +
        `| Branch | ${branch || '—'}${worktree ? ` · wt:${worktree}` : ''} |\n` +
        `| Model | ${meta.model || readModel(session) || '—'} |\n` +
        `| Effort | ${meta.effort || session.effort || '—'} |\n` +
        (providerOf(session) === 'pi'
          ? `| Adaptive routing | ${normalizeManagedPolicy(session.managedPolicy)}${session.piRouting?.status === 'routing' ? ' · assessing prompt' : ''} |\n`
          : '') +
        (providerOf(session) === 'pi' && session.managed
          ? `| Managed run | ${session.managed.status} · ${session.managed.phase} · ${session.managed.completedSteps}/${session.managed.totalSteps} steps |\n`
          : '') +
        standbys.map(({ provider, session: standby }) => `| Standby leg | ${providerLabel(provider)} · ${standby.id.slice(0, 8)} · ${standby.pid && pidAlive(standby.pid) ? '⚠️ unexpectedly live' : 'preserved'} |\n`).join('') +
        (lineage?.transition ? `| Transition | ${lineage.transition.phase} → ${providerLabel(lineage.transition.target.provider)} |\n` : '') +
        `| Changes | ${changes} |` +
        (gs ? '\n```\n' + gs.slice(0, 1200) + '\n```' : ''))
      await postSlackMessage(channel, { text: 'Collaborators', blocks: await collabBlocks(channel) })
      const authoritative = authoritativeManagementSession(channel, statusSessionId)
      if (!authoritative || authoritative !== session) {
        return post(channel, '⚠️ The native session changed while its status dashboard was loading. Run `/sab-status` again for fresh controls.')
      }
      await postSessionDashboard(channel, authoritative)
      return
    }
    let statusProvider = ingressProvider
    if (!statusProvider && rest.length) {
      statusProvider = normalizeProvider(rest[0], null)
      if (!statusProvider || rest.length > 1) return post(channel, 'Usage: `/sab-status [claude|codex|pi]`')
    }
    const rows = Object.values(state.sessions).filter(s => !statusProvider || providerOf(s) === statusProvider).map(s => {
      const alive = s.pid && pidAlive(s.pid)
      const provider = providerOf(s)
      const standby = !s.channel && Object.values(state.lineages || {}).some(lineage => lineage.legs?.[provider] === s.id)
      return `| ${path.basename(s.cwd)} | ${providerLabel(providerOf(s))} | ${s.id.slice(0, 8)} | ${standby ? '⏸️ standby' : alive ? '🟢 active' : '💤 dormant'} |`
    })
    await postMd(channel, `| Session | Provider | ID | State |\n|---|---|---|---|\n${rows.join('\n') || '| _none_ | | | |'}`)
    if (!statusProvider) return postBridgeDashboard(channel)
    return
  }
  if (name === 'health') {
    const sess = Object.values(state.sessions)
    const active = sess.filter(s => s.pid && pidAlive(s.pid)).length
    const codex = sess.filter(s => providerOf(s) === 'codex').length
    const pi = sess.filter(s => providerOf(s) === 'pi').length
    const claude = sess.length - codex - pi
    const up = Math.round((Date.now() - BOOT_TS) / 1000)
    const hms = up < 3600 ? `${Math.round(up / 60)}m` : `${(up / 3600).toFixed(1)}h`
    const statusQueue = liveStatuses.snapshot()
    return postMd(channel,
      `| Bridge health | |\n|---|---|\n` +
      `| Uptime | ${hms} |\n` +
      `| Sessions | ${active} active, ${sess.length - active} dormant |\n` +
      `| Providers | ${claude} Claude, ${codex} Codex, ${pi} Pi |\n` +
      `| Status queue | ${statusQueue.priority} cleanup, ${statusQueue.normal} cosmetic${statusQueue.active ? ' · active' : ''} |\n` +
      `| Agent streams attached | ${streams.size} |\n` +
      `| Open permission prompts | ${Object.keys(state.perms).length} |`)
  }
  if (name === 'kill') {
    const target = rest[0] && rest[0] !== 'here'
      ? Object.values(state.sessions).find(s => (!ingressProvider || providerOf(s) === ingressProvider) && s.id.startsWith(rest[0]))
      : sessionByChannel(channel)
    if (!target) return post(channel, `No matching session — use \`${cmd('kill')}\` in a session channel, or \`${cmd('kill')} <id-prefix>\`.`)
    if (providerOf(target) === 'pi' && target.pid && pidAlive(target.pid) && target.managed?.status === 'active') {
      try { await sendPiControl(target, 'managed-cancel') } catch {}
    }
    if (target.tmux) await tmuxKill(target.tmux)
    if (target.pid && pidAlive(target.pid)) { try { process.kill(target.pid) } catch {} }
    stopPoller(target)
    await clearStatus(target)
    await failTeamTaskForSession(target, 'The worker session was ended before completing its delegated task.')
    clearPermissionsForPid(target.pid, 'session ended')
    target.pid = null
    // No automatic team event or agent wake may resurrect a session the owner
    // ended; the owner's next message in its channel clears this.
    target.ownerEndedAt = new Date().toISOString()
    saveState(state)
    return post(channel, `🛑 Ended session \`${target.id.slice(0, 8)}\` (${path.basename(target.cwd)}). The channel stays — write here to resume.`)
  }
  if (name === 'cleanup') {
    const dormant = Object.values(state.sessions).filter(s => s.channel && s.channel !== channel && !(s.pid && pidAlive(s.pid)))
    const protectedByTeam = session => {
      try { return Boolean(activeTeamForChannel(state, session.channel)) }
      catch { return true }
    }
    const teamProtected = dormant.filter(protectedByTeam)
    const dead = dormant.filter(session => !protectedByTeam(session))
    if (!dead.length) {
      return post(channel, teamProtected.length
        ? `No dormant channels are eligible for archival. ${teamProtected.length} dormant team channel(s) were preserved; remove or close their team membership first.`
        : 'No dormant channels to archive (skipping the one you’re in).')
    }
    let n = 0
    for (const s of dead) {
      try { await web.conversations.archive({ channel: s.channel }); n++ }
      catch (e) {
        // A channel archived in Slack already only needs its records dropped.
        if (e?.data?.error !== 'already_archived') { log('archive failed', s.channel, e?.data?.error); continue }
      }
      deleteLineage(state, s.channel)
      deleteHandoffs(CONFIG_DIR, s.channel)
    }
    saveState(state)
    return post(channel, `🧹 Archived ${n} dormant channel(s).${teamProtected.length ? ` Preserved ${teamProtected.length} dormant team channel(s).` : ''} Note: archived channels can’t auto-resume — unarchive manually in Slack if you need one back.`)
  }
  if (name === 'model' || name === 'effort') {
    const session = expectedSessionId
      ? authoritativeManagementSession(channel, expectedSessionId)
      : sessionByChannel(channel)
    if (!session) return post(channel, `Use \`${cmd(name)}\` in a ${providerLabel(commandProvider)} session channel.`)
    const provider = providerOf(session)
    const meta = sessionMeta.get(session.id) || {}
    if (!rest.length) {
      return name === 'model'
        ? postModelManagement(channel, session, expectedSessionId || session.id)
        : postEffortManagement(channel, session)
    }
    if (provider === 'codex') {
      const val = rest.join(' ').toLowerCase()
      if (name === 'effort' && !CODEX_EFFORTS.includes(val)) {
        return post(channel, `❌ Unsupported Codex effort \`${val}\`. Use: ${CODEX_EFFORTS.join(' · ')}`)
      }
      return setCodexSetting(session, name, val, { expectedSessionId })
    }
    if (provider === 'pi') {
      const val = name === 'effort' ? rest.join(' ').toLowerCase() : rest.join(' ')
      if (name === 'effort' && !PI_EFFORTS.includes(val)) {
        return post(channel, `❌ Unsupported Pi thinking level \`${val}\`. Use: ${PI_EFFORTS.join(' · ')}`)
      }
      return setPiSetting(session, name, val, { expectedSessionId })
    }
    if (!(session.pid && pidAlive(session.pid))) return post(channel, 'Session not active — send a message first to wake it.')
    let val = rest.join(' ')
    if (name === 'model') {
      // A bare family alias selects the LONG-CONTEXT variant when this build has
      // one (`opus` → claude-opus-5[1m]): the bigger window is the better default
      // for bridged sessions, which run long. Claude Code's own alias resolves to
      // the standard variant, so we translate to the full id ourselves. Passing a
      // full id (e.g. `claude-opus-5`) still selects exactly that.
      const models = await getModels()
      if ((expectedSessionId && session.id !== expectedSessionId) ||
          sessionByChannel(channel) !== session || state.channels?.[channel] !== (expectedSessionId || session.id) ||
          session.channel !== channel) {
        return post(channel, '⚠️ The authoritative session changed while its model catalog was loading. No setting was changed; run `/sab-model` again.')
      }
      const want = val.toLowerCase()
      const pick = models.find(m => m.alias.toLowerCase() === `${want}-1m`)
                || models.find(m => m.alias.toLowerCase() === want)
      if (pick) val = pick.id
    }
    const settingSessionId = session.id
    await sendMenuCommand(session.tmux, `/${name} ${val}`)
    if (authoritativeManagementSession(channel, settingSessionId) !== session || session.id !== settingSessionId) {
      return post(channel, '⚠️ The native Claude session changed while its setting was being applied. Refresh the session before retrying.')
    }
    sessionMeta.set(session.id, { ...meta, [name]: val })
    if (name === 'model') session.model = val
    if (name === 'effort') session.effort = val
    // The model cache is presentation-only. Persist both native settings before
    // confirming them so a daemon restart or /sab-update resumes this choice.
    saveStateNow(state)
    await updateTopic(session)
    return post(channel, `✅ ${name} → \`${val}\``)
  }
  if (name === 'stop') {
    const session = sessionByChannel(channel)
    if (!session?.tmux || !(session.pid && pidAlive(session.pid))) return post(channel, 'No active session here to interrupt.')
    clearTeamTurn(session)
    saveStateNow(state)
    const activeProvider = providerOf(session)
    if (activeProvider === 'pi') {
      let result
      try { result = await sendPiControl(session, 'abort') }
      catch (error) { return post(channel, `⚠️ Pi interrupt failed: ${String(error?.message || error).slice(0, 200)}`) }
      await failTeamTaskForSession(session, 'The delegated worker turn was interrupted by the owner.')
      if (result?.managed?.routing_cancelled) return post(channel, '⎋ *Interrupted* adaptive routing; the queued prompt was not delivered.')
      if (result?.managed?.status === 'paused') return post(channel, '⎋ *Interrupted* the turn and paused its managed run. Resume with `/sab-run continue`.')
    } else if (activeProvider === 'codex') {
      const interruptedTurnStartedAt = session.codexTurnStartedAt ?? null
      try { await tmuxInterrupt(session.tmux, 'codex') }
      catch (error) { return post(channel, `⚠️ Codex interrupt could not be sent: ${String(error?.message || error).slice(0, 200)}`) }
      await failTeamTaskForSession(session, 'The delegated worker turn was interrupted by the owner.')
      const outcome = await waitForCodexInterrupt(session, { getPane: () => tmuxCapture(session.tmux) })
      if (outcome === 'hook') return post(channel, '⎋ *Interrupted* the running turn.')
      if (outcome === 'superseded' || (session.codexTurnStartedAt ?? null) !== interruptedTurnStartedAt) {
        return post(channel, '⎋ *Interrupted* the prior turn; a newer Codex turn is already running.')
      }
      if (outcome === 'idle') {
        stopPoller(session)
        await clearStatus(session)
        return post(channel, interruptedTurnStartedAt === null
          ? 'ℹ️ Codex is already idle; any stale working status was cleared.'
          : '⎋ *Interrupted* the running turn. Codex returned to idle and its working status was cleared.')
      }
      return post(channel, '⚠️ Interrupt sent, but Codex did not return to idle within 5 seconds. The working status remains active; retry `/sab-stop` or inspect the terminal with `/sab-terminal open`.')
    } else {
      await tmuxInterrupt(session.tmux, activeProvider)
      await failTeamTaskForSession(session, 'The delegated worker turn was interrupted by the owner.')
    }
    return post(channel, '⎋ *Interrupted* the running turn.')
  }
  if (name === 'usage') {
    let usageProvider = commandProvider
    if (!channelSession && !ingressProvider && PROVIDERS.includes(String(rest[0] || '').toLowerCase())) {
      usageProvider = rest.shift().toLowerCase()
    }
    const sub = (rest[0] || '').toLowerCase()
    if (!usageProvider) {
      await post(channel, '⏳ Crunching usage across providers…')
      for (const provider of PROVIDERS) {
        try {
          if (provider === 'pi') await piUsageReport(channel, sub, rest[1])
          else if (sub === 'limits') {
            if (provider === 'claude') await usageLimits(channel)
          } else if (sub === 'days' || sub === 'daily') await usageDays(channel, rest[1], provider)
          else if (sub === 'models') await usageModels(channel, provider)
          else await usageReport(channel, provider)
        } catch (error) { await post(channel, `⚠️ ${providerLabel(provider)} usage failed: ${String(error?.message || error).slice(0, 200)}`) }
      }
      return
    }
    if (usageProvider === 'pi') return piUsageReport(channel, sub, rest[1])
    if (sub === 'limits') {
      if (accountPools.enabled && sessionByChannel(channel) && ['claude', 'codex'].includes(providerOf(sessionByChannel(channel)))) return postAccountPoolStatus(channel)
      if (usageProvider === 'codex') return post(channel, 'Codex plan-limit windows are not exposed by ccusage; token and cost reports are available here.')
      return usageLimits(channel) // instant — no transcript scan
    }
    await post(channel, '⏳ Crunching transcripts…')
    try {
      if (sub === 'days' || sub === 'daily') return await usageDays(channel, rest[1], usageProvider)
      if (sub === 'models') return await usageModels(channel, usageProvider)
      return await usageReport(channel, usageProvider)
    } catch (e) { log('usage error', String(e)); return post(channel, `⚠️ ccusage failed: ${String(e?.message || e).slice(0, 200)}`) }
  }
  if (name === 'account') {
    const session = sessionByChannel(channel)
    if (accountPools.enabled && rest[0] === 'groups') return postAccountGroups(channel)
    if (accountPools.enabled && rest[0] === 'manage') {
      let input
      try { input = JSON.parse(rest.slice(1).join(' ')) } catch { return post(channel, '❌ Expected a bounded JSON account edit with requestId, expectedRevision, and operation. No change was made.') }
      const result = accountPools.manage(input)
      return post(channel, `✅ Account policy ${result.status}, revision ${result.registry.revision}. No provider was stopped; credential files are retained.`)
    }
    if (accountPools.enabled && session && ['claude', 'codex'].includes(providerOf(session)) && (!rest.length || accountPools.enforcing)) {
      if (!rest.length) return postAccountPoolStatus(channel)
      if (rest[0] === 'reconcile' && rest.length === 2) {
        await accountPools.reconcile(session, { expectedSessionId: expectedSessionId || session.id, requestId: rest[1] })
        return post(channel, '✅ The exact live account handover was reconciled without restarting or replaying input. Resend any message reported as not submitted.')
      }
      if (rest.length !== 1) return post(channel, 'Usage: `/sab-account <email|account-key|alias>`')
      const info = accountPools.status(channel)
      const selector = ['default', 'none'].includes(rest[0].toLowerCase()) ? info.group.preferred[providerOf(session)] : rest[0]
      if (claudeConversationGone(session)) return post(channel, NO_CONVERSATION_NOTICE)
      let result
      try { result = await accountPools.ownerSwitch(session, selector, { expectedSessionId: expectedSessionId || session.id, requestId: `slack-${crypto.randomUUID()}` }) }
      catch (error) { if (error?.blockReason) return post(channel, accountSwitchBlockedNotice(error)); throw error }
      if (result.status === 'unchanged') return post(channel, 'Already using that account.')
      return
    }
    // Subscription names are account details: the control channel shows them,
    // a session channel gets a pointer.
    const available = listAccounts()
    const known = available.length ? available.map(a => `\`${a}\``).join(' · ') : '_none yet — add one on the Mac with_ `sab account add <name>`'
    if (!session) return postAccountDetails(channel, { unfurl_links: false, text: `*Subscriptions available:* ${known}\nRun \`/sab-account <name>\` in a Claude session channel to bind that session to an account.` })
    if (providerOf(session) !== 'claude') return post(channel, '`/sab-account` is Claude-only; this provider uses its native machine configuration.')
    const cur = session.account ? `\`${session.account}\`` : "this machine's own Claude login (default)"
    if (!rest.length) {
      return postAccountDetails(channel, { unfurl_links: false, text: `*Subscription for <#${channel}>:* ${cur}\n*Available:* ${known}\nSwitch with \`/sab-account <name>\` (or \`/sab-account default\`) in that channel. The session restarts and resumes — the conversation is kept.` })
    }
    const want = rest[0].toLowerCase()
    if (want === 'default' || want === 'none') return switchAccount(session, null, { expectedSessionId })
    const picked = safeAccount(rest[0])
    if (!picked || !available.includes(picked)) {
      return postAccountDetails(channel, { unfurl_links: false, text: `❌ Unknown account \`${rest[0]}\` for <#${channel}>. *Available:* ${known}` }, { lead: '❌ Unknown account.' })
    }
    if (picked === session.account) return post(channel, 'Already using that account.')
    return switchAccount(session, picked, { expectedSessionId })
  }
  if (name === 'update' || name === 'restart') {
    if (!rest.length) {
      const session = sessionByChannel(channel)
      return postUpdateManagement(channel, session)
    }
    const all = rest.length === 1 && rest[0].toLowerCase() === 'all'
    const current = rest.length === 1 && ['current', 'here'].includes(rest[0].toLowerCase())
    const scopedProvider = rest.length === 1 ? updateTargetProvider(rest[0]) : null
    if (!all && !current && !scopedProvider) return post(channel, 'Usage: `/sab-update [current|all|claude-code|codex|pi]`')
    if (all) return updateAllSessions(channel)
    if (scopedProvider) return updateAllSessions(channel, { provider: scopedProvider })
    const session = sessionByChannel(channel)
    if (!session) return post(channel, 'Use `/sab-update` in a session channel, `/sab-update all` to update every idle active session, or `/sab-update claude-code|codex|pi` for one provider.')
    return updateAndRestart(session, { expectedSessionId })
  }
  if (name === 'flags') {
    const session = sessionByChannel(channel)
    if (!session) return post(channel, `Use \`${cmd('flags')}\` in a ${providerLabel(commandProvider)} session channel.`)
    const provider = providerOf(session)
    const alias = provider === 'claude' ? ' (`--dsp` works too)'
      : provider === 'codex' ? ' (`--yolo` works too)'
        : ' (Pi tools are unrestricted by default; `--approve` only controls project resources)'
    const allowed = allowedFlags(provider).map(f => `\`${f}\``).join(' · ') + alias
    if (!rest.length) {
      const cur = displayFlags(session)
      return post(channel, `*Launch flags:* ${cur.length ? '\`' + cur.join(' ') + '\`' : '_none_'}\n` +
        `Set with \`${cmd('flags')} <flags…>\` — the session restarts and resumes this conversation.\n*Allowed:* ${allowed}`)
    }
    const flags = []
    for (const f of rest) {
      const norm = normalizeLaunchFlag(provider, f)
      if (!norm) return post(channel, `❌ Flag not allowed: \`${f}\`\n*Allowed:* ${allowed}`)
      if (!flags.includes(norm)) flags.push(norm)
    }
    return setFlags(session, flags, { expectedSessionId })
  }
  if (name === 'new') {
    if (!ingressProvider) {
      if (!rest.length) return postNewSessionManagement(channel)
      const requested = normalizeProvider(rest[0], null)
      if (!requested) return post(channel, 'Usage: `/sab-new <claude|codex|pi> [folder] [flags]`')
      commandProvider = requested
      rest = rest.slice(1)
    }
    const providerFlag = rest.find(arg => arg === '--codex' || arg === '--claude' || arg === '--pi')
    if (providerFlag) {
      const requested = providerFlag.slice(2)
      return post(channel, `❌ Provider flags are retired. Use \`/sab-new ${requested} [folder] [flags]\`.`)
    }
    if (!rest.length) return postFolderPicker(channel, commandProvider)
    return spawnNew(channel, rest[0], rest.slice(1), commandProvider)
  }
  return post(channel, `Unknown command: \`${name}\`. Try \`${cmd('help')}\`.`)
}

// ---- durable script-facing automation lifecycle ---------------------------
// An automation owns one deterministic tmux identity. Journal transitions are
// synchronous; Slack/tmux effects happen only after the preceding state is on
// disk, so a daemon restart can reconcile without launching or prompting twice.
async function launchAutomation(record) {
  // A prepared automation channel already exists; Pi's pre-SessionStart trust
  // question belongs there rather than in the control channel.
  const startupChannel = record.channelId || state.control
  if (record.provider === 'pi' && startupChannel) {
    pendingSpawnChannels.set(record.tmux, startupChannel)
    const timer = setTimeout(() => pendingSpawnChannels.delete(record.tmux), 10 * 60000)
    timer.unref?.()
  }
  // Start on the account whose week resets soonest among those with room, the
  // native login being one candidate. A prepared channel's route picks the group.
  let launchAccount = null
  try { launchAccount = accountPools.enabled ? accountPools.launchSelection({ channelId: record.channelId || null, provider: record.provider }) : null }
  catch (error) { log('automation launch account selection unavailable', record.externalKey, String(error?.message || error)) }
  if (launchAccount) log('automation launch account', record.externalKey, launchAccount.accountId)
  await executionNodes.spawn(LOCAL_NODE_ID, {
    cwd: record.cwd,
    args: record.flags,
    title: `sab automation ${path.basename(record.cwd)}`,
    tmuxName: record.tmux,
    autoConsent: record.provider === 'claude',
    account: launchAccount?.account || null,
    accountKind: launchAccount?.accountKind || null,
    provider: record.provider,
    accountPool: accountPools.enforcing,
  })
  let up = false
  for (let i = 0; i < AUTOMATION_TMUX_LAUNCH_ATTEMPTS && !up; i++) {
    await sleep(AUTOMATION_TMUX_POLL_INTERVAL_MS)
    up = await executionNodes.tmuxAlive(LOCAL_NODE_ID, record.tmux)
  }
  if (!up) throw new Error(`automation tmux did not materialize: ${record.tmux}`)
  log('automation launch accepted', record.provider, record.externalKey, record.tmux)
}

async function waitForAutomationInput(session) {
  await waitForProviderInput(session, {
    isProcessAlive: pidAlive,
    isTmuxAlive: tmuxAlive,
    piStream: pid => streams.get(pid),
    sleep,
  })
}

async function injectAutomationPrompt(session, prompt) {
  accountPools.assertInputAllowed(session)
  if (!(session.pid && pidAlive(session.pid))) throw new Error('the correlated provider process is not alive')
  if (providerOf(session) === 'pi') {
    if (!injectQueuedPiPrompt(session.pid, prompt)) throw new Error('the Pi input stream is not connected')
    rememberInjected(session.id, prompt)
    return
  }
  if (!session.tmux || !(await tmuxAlive(session.tmux))) throw new Error('the correlated tmux session is not alive')
  rememberInjected(session.id, prompt)
  await tmuxPaste(session.tmux, prompt)
}

async function announceAutomationTeamDepartures(record, notices) {
  for (const notice of notices) {
    await announceCancelledTeamTasks(notice.cancelled)
    if (notice.kind === 'removed') {
      await post(notice.team.coordinatorChannel,
        `🚫 \`${notice.alias}\` (<#${record.channelId}>) left session team \`${notice.team.name}\`: its automation was stopped.`).catch(() => {})
    } else {
      for (const memberChannel of notice.memberChannels) {
        if (memberChannel === record.channelId) continue
        await post(memberChannel,
          `🕸️ Session team \`${notice.team.name}\` was closed because its coordinator automation was stopped. Existing provider sessions are unaffected.`).catch(() => {})
      }
    }
  }
}

async function terminateAutomation(record) {
  const session = validateAutomationStopTarget(state, record)

  if (session && providerOf(session) === 'pi' && session.pid && pidAlive(session.pid) && session.managed?.status === 'active') {
    try { await sendPiControl(session, 'managed-cancel') } catch {}
  }
  if (record.tmux) {
    await terminateAutomationTmux(record.tmux, {
      isAlive: tmuxAlive,
      terminate: tmuxKill,
      sleep,
    })
  }
  if (session?.pid && pidAlive(session.pid)) { try { process.kill(session.pid) } catch {} }
  if (session) {
    stopPoller(session)
    await clearStatus(session).catch(() => {})
    clearPermissionsForPid(session.pid, 'automation stopped')
    qforms.delete(session.id)
    pendingBySid.delete(session.id)
    restarting.delete(session.id)
    switchingSids.delete(session.id)
    internalTurns.delete(session.id)
  }
  if (record.sessionId || record.channelId) {
    artifactGrants.revoke({
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      ...(record.channelId ? { channelId: record.channelId } : {}),
      provider: record.provider,
    })
  }

  const channel = record.channelId
  // Its team roles end with the session: worker membership is removed and a
  // team it coordinated is closed, before the session record is detached.
  const teamDepartures = detachAutomationTeams(state, record)
  for (const departure of teamDepartures) {
    revokeCancelledTeamTasks(departure.cancelled)
    if (departure.kind === 'closed') {
      for (const memberChannel of departure.memberChannels) clearTeamTurnAfterMembershipChange(memberChannel)
    }
  }
  detachAutomationState(state, record)
  if (channel) {
    deleteHandoffs(CONFIG_DIR, channel)
  }
  pendingSpawnChannels.delete(record.tmux)
  saveStateNow(state)
  await announceAutomationTeamDepartures(record, teamDepartures)
}

async function archiveAutomationChannel(channel, record) {
  if (!record.channelId || channel !== record.channelId) throw new Error('refusing to archive a non-correlated channel')
  try { await web.conversations.archive({ channel }) }
  catch (error) {
    if (error?.data?.error !== 'already_archived') throw error
  }
}

// ---- named and team-bound automation channels ------------------------------
// The channel is created before launch so a requested name either exists for
// this automation alone or the request fails without launching anything.
// Creation goes through the single-attempt client, so only Slack's own
// rejection (or a rate limit, which Slack did not process) proves that no
// channel exists. Anything else stays uncertain and fails closed.
function automationChannelError(error, name) {
  const code = error?.data?.error
  if (error?.data?.ok === false && code) {
    const taken = code === 'name_taken'
    return Object.assign(new Error(taken
      ? `A Slack channel named #${name} already exists. Choose another channel name; nothing was launched.`
      : `Slack rejected the channel #${name} (${code}); nothing was launched.`), {
      definitive: true, code: taken ? 'channel_name_taken' : 'channel_create_rejected', status: taken ? 409 : 400,
    })
  }
  if (error?.code === 'slack_webapi_rate_limited_error') {
    return Object.assign(new Error(`Slack rate-limited creating #${name}; nothing was created or launched. Retry shortly with the same external key.`), {
      definitive: true, code: 'slack_rate_limited', status: 429,
    })
  }
  return error
}

async function prepareAutomationChannel(record, { journalName = () => {} } = {}) {
  const requested = record.channelName || null
  let name = requested
  if (!name) {
    const { repo, branch, worktree } = await gitInfo(record.cwd)
    name = channelName(repo, branch, worktree)
  }
  let created
  try {
    // Journal the exact name first, so an uncertain create stays traceable.
    journalName(name)
    created = await slackRuntime.webOnce.conversations.create({ name, is_private: true })
  } catch (error) {
    // Only a generated name keeps the historical collision suffix; a requested
    // name is part of the caller's contract and fails closed.
    if (requested || error?.data?.error !== 'name_taken') throw automationChannelError(error, name)
    const suffixed = `${name}-${Math.floor(Math.random() * 99)}`
    try {
      journalName(suffixed)
      created = await slackRuntime.webOnce.conversations.create({ name: suffixed, is_private: true })
    } catch (retryError) { throw automationChannelError(retryError, suffixed) }
  }
  const channelId = created?.channel?.id
  if (!channelId) throw new Error('Slack did not return the created channel ID.')
  state.channelTmux[channelId] = record.tmux
  try { await web.conversations.invite({ channel: channelId, users: USER }) } catch {}
  log('prepared automation channel', channelId, record.externalKey)
  return { channelId, channelName: created.channel.name || name }
}

const automationTeamBootstrap = createAutomationTeamBootstrap({
  state,
  resolveCaller: caller => resolveTeamCaller(caller),
  requireDispatch: (session, team) => requireCoordinatorDispatch(session, team),
  switching: session => Boolean(activeTransition(session.channel) || switchingSids.has(session.id)),
  // A bootstrap prunes tasks inside the automation's journal update, and that
  // update is saved synchronously after it: their files go only after the save.
  removeTaskFiles: task => setImmediate(() => removeTeamTaskFiles(task)),
  ready: () => setImmediate(() => reconcileTeamTasks().catch(error => log('team bootstrap dispatch failed', String(error)))),
  joined: async record => {
    const team = state.teams?.[record.team.teamId]
    if (!team || team.closedAt) return
    const subTeam = record.team.createdTeam ? state.teams?.[record.team.createdTeam.teamId] : null
    await post(record.channelId,
      `🕸️ Joined session team \`${team.name}\` as worker \`${record.team.alias}\`. <#${team.coordinatorChannel}> is the coordinator.` +
      (subTeam ? ` This channel coordinates the new sub-team \`${subTeam.name}\` (continuation: ${subTeam.continuation?.mode || 'manual'}, auto-release: ${teamAutoRelease(subTeam) ? 'on' : 'off'}).` : '') +
      (record.team.taskId ? ` First task \`${record.team.taskId}\` is delivered once this session is ready.` : ''))
    await post(team.coordinatorChannel,
      `✅ Automation \`${record.externalKey}\` created <#${record.channelId}> as worker \`${record.team.alias}\` in \`${team.name}\`.` +
      (subTeam ? ` It coordinates the new sub-team \`${subTeam.name}\`.` : '') +
      (record.team.taskId ? ` Its first task is \`${record.team.taskId}\`.` : '') + ' File relay remains off.')
  },
})

const automationLifecycle = createAutomationLifecycle({
  state,
  prepareChannel: prepareAutomationChannel,
  teamBootstrap: automationTeamBootstrap,
  validateReleaseSession: async session => !activeTransition(session.channel) &&
    !updatingSessions.has(session.id) && !restarting.has(session.id) && !resurrectInFlight.has(session.id) &&
    await proveAutomationReleaseProcess(session, { pidAlive, isTmuxAlive: tmuxAlive, validProviderRootClaim }),
  notifyReleased: record => post(record.channelId, '🔓 Automation setup ownership released. This channel, conversation and collaborators are unchanged; normal session maintenance is now available.'),
  persist: () => saveStateNow(state),
  launch: launchAutomation,
  invite: inviteSlackCollaborator,
  inject: injectAutomationPrompt,
  waitForInputReady: waitForAutomationInput,
  terminate: terminateAutomation,
  archive: archiveAutomationChannel,
  isTmuxAlive: tmuxAlive,
  notifyFailure: async (record, failure) => {
    log('automation failure', record.externalKey, failure.code, failure.message)
    if (record.channelId) {
      await post(record.channelId, `❌ *Automation failed* — ${failure.message}\n*Action:* ${failure.action}`).catch(() => {})
    }
  },
  log,
})
let automationReconciler = null
function startAutomationReconciler() {
  if (automationReconciler) return
  automationReconciler = setInterval(() => {
    automationLifecycle.reconcile().catch(error => log('automation reconciliation failed', String(error?.message || error)))
  }, 30000)
  automationReconciler.unref?.()
}

const terminalControl = createTerminalControl({
  state, executionNodes,
})

const handlePromptSubmit = createPromptSubmitHandler({
  state,
  automationLifecycle,
  internalTurns,
  consumeInjected,
  currentTeamTaskProviderTurn,
  teamTaskTurnOwnsCurrentLifecycle,
  refreshTeamTaskPoller,
  codexFinalAlreadyClaimed,
  beginCodexTurn,
  scheduleDeferredTeamProviderFinal,
  persistedCoordinatorMessageAcks,
  reserveTeamInput,
  ensureChannel,
  updateTeamTaskAudit,
  teamTurnProof,
  failTeamTaskForSession,
  startPoller,
  saveStateNow,
  post,
  log,
})

// ---- HTTP (hooks in, SSE out) ----------------------------------------------
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  if (await handleNodeHttp(req, res, url, getNodeManagement)) return
  if (await handleTeamHttp(req, res, url, teamService)) return
  if (await handleAutomationHttp(req, res, url, automationLifecycle)) return
  if (await handleTerminalHttp(req, res, url, terminalControl)) return
  if (await handleAccountPoolHttp(req, res, url, accountPools, state)) return
  if (await handleCodexBootstrapHttp(req, res, url, {
    lifecycle: automationLifecycle, spawns: codexSpawnBootstrap, resolveAgentPid, codexAppServerProcessPid,
    validProviderRootClaim, acceptHook: onHook, execFile, log,
  })) return
  if (await handleCodexFinalHttp(req, res, url, {
    state, execFile, internalTurns, resolveAgentPid, codexAppServerProcessPid, validTmuxClaim,
    transitionForTarget, completePrivateTurn, finalizeCodexTurn, isNoSpaceError, log,
  })) return
  if (url.pathname === '/codex/commentary' && req.method === 'POST') {
    if (req.headers['x-ccs-provider'] !== 'codex' || !String(req.headers['content-type'] || '').startsWith('application/json')) {
      res.writeHead(403); res.end('forbidden'); return
    }
    let raw = ''
    let rawBytes = 0
    for await (const chunk of req) {
      rawBytes += chunk.length
      raw += chunk
      if (rawBytes > (64 << 10)) { res.writeHead(413); res.end('too large'); return }
    }
    try {
      const parsed = JSON.parse(raw)
      const commentary = commentaryFromAppServerMessage({
        method: 'item/completed',
        params: {
          threadId: parsed.threadId,
          turnId: parsed.turnId,
          item: {
            id: parsed.itemId,
            type: 'agentMessage',
            phase: 'commentary',
            text: parsed.text,
          },
        },
      })
      if (!commentary) { res.writeHead(400); res.end('invalid commentary'); return }
      const reportedPid = await resolveAgentPid(url.searchParams.get('ppid'), 'codex')
      const pid = await codexAppServerProcessPid(reportedPid, { execFile })
      const tmux = url.searchParams.get('tmux') || ''
      const session = state.sessions[commentary.threadId]
      const targetClaim = transitionForTarget(state, 'codex', tmux)
      const disposition = codexCommentaryDisposition({
        session,
        commentary,
        pid,
        tmux,
        tmuxClaimValid: session ? await validTmuxClaim(pid, tmux) : false,
        activeSessionId: session?.channel ? state.channels[session.channel] : null,
        privateTurn: internalTurns.has(commentary.threadId),
        targetClaim: Boolean(targetClaim),
      })
      if (disposition === 'ignore') { res.writeHead(204); res.end(); return }
      if (disposition === 'not_ready') { res.writeHead(409); res.end('session or channel not ready'); return }
      if (disposition === 'forbidden') { res.writeHead(403); res.end('identity mismatch'); return }
      if (!claimCodexCommentary(session, commentary.itemId)) {
        res.writeHead(200); res.end('duplicate'); return
      }
      // Claim before the Slack side effect so proxy retries and daemon restarts
      // cannot duplicate a progress update. A known Slack failure releases the
      // claim and asks the local proxy to retry.
      saveStateNow(state)
      try {
        await postProviderOutput(session.channel, commentary.text, { keepStatus: true })
        res.writeHead(202); res.end('accepted')
      } catch (error) {
        releaseCodexCommentary(session, commentary.itemId)
        saveStateNow(state)
        log('Codex commentary post failed', commentary.itemId.slice(0, 12), error?.data?.error || String(error))
        res.writeHead(503); res.end('Slack delivery failed')
      }
    } catch (error) {
      log('Codex commentary rejected', String(error?.message || error))
      // A full disk is transient and must remain retryable: the event proxy
      // will redeliver the exact commentary after persistence recovers. Do not
      // convert ENOSPC into a permanent 400 (which silently loses the reply).
      if (isNoSpaceError(error)) { res.writeHead(503); res.end('state persistence unavailable'); return }
      res.writeHead(400); res.end('invalid commentary')
    }
    return
  }
  if (url.pathname === '/hook' && req.method === 'POST') {
    let body = ''
    for await (const c of req) body += c
    res.end('ok')
    try {
      const hook = JSON.parse(body)
      // Before any await: the question this call may raise follows within milliseconds.
      if ((req.headers['x-ccs-provider'] || 'claude') === 'claude') permissionWatch.noteCall(hook)
      await onHook({ ...hook, sab_account_profile: req.headers['x-ccs-account-profile'] }, url.searchParams.get('ppid'), url.searchParams.get('tmux'),
        req.headers['x-ccs-flags'], req.headers['x-ccs-account'], req.headers['x-ccs-provider'] || 'claude')
    }
    catch (e) { log('hook error', String(e)) }
    return
  }
  if (url.pathname === '/statusline' && req.method === 'POST') {
    let body = ''
    for await (const c of req) body += c
    res.end('ok')
    try {
      const j = JSON.parse(body)
      // Plan rate limits (5h session %, weekly %, reset times) ride along on every
      // statusline tick. They're account-wide, so one fresh copy serves all views.
      if (j.rate_limits) rateLimits = { at: Date.now(), buckets: j.rate_limits }
      if (j.session_id) {
        const prev = sessionMeta.get(j.session_id) || {}
        const resumeModel = claudeModelForResume(j.model)
        const next = {
          ...prev,
          model: j.model?.display_name || prev.model,
          effort: j.effort?.level || prev.effort,
          ctxPct: j.context_window?.used_percentage ?? prev.ctxPct,
          cost: j.cost?.total_cost_usd ?? prev.cost,
        }
        sessionMeta.set(j.session_id, next)
        const session = state.sessions[j.session_id]
        if (session?.channel) {
          if (j.cwd) session.cwd = j.cwd // folder can change; keep it current
          if (j.effort?.level && session.effort !== j.effort.level) session.effort = j.effort.level // persist actual telemetry for topics
          // Persist the latest native selection for resume. A base id reported for
          // a session already on that id's 1M variant is not a model change.
          if (resumeModel && session.model !== resumeModel && session.model !== `${resumeModel}[1m]`) session.model = resumeModel
          const changed = prev.model !== next.model || prev.effort !== next.effort
          if (changed || Date.now() - (lastTopicAt.get(session.channel) || 0) > 6000) {
            lastTopicAt.set(session.channel, Date.now())
            await updateTopic(session)
            if (providerOf(session) === 'codex') await reportCodexModelMismatch(session)
          }
          // Topic visibility is more important than a best-effort state flush:
          // during ENOSPC, update Slack from the in-memory authoritative value
          // and keep the process alive for the next retry.
          try { saveState(state) } catch (error) { log('statusline state persistence deferred', String(error?.message || error)) }
        }
      }
    } catch {}
    return
  }
  if (url.pathname === '/permission-request' && req.method === 'POST') {
    let body = ''
    for await (const c of req) body += c
    res.end('ok')
    try {
      const p = JSON.parse(body)
      const pid = await resolveClaudePid(url.searchParams.get('ppid'))
      const session = sessionByPid(pid)
      if (!session?.channel) { log('perm-request: no channel for pid', pid); return }
      const calls = permissionWatch.callsFor(session.id, p)
      const ts = await postPermissionPrompt(session.channel, p)
      state.perms[p.request_id] = { pid, channel: session.channel, ts, tool: p.tool_name || 'tool', ...(calls.length ? { calls } : {}) }
      saveState(state)
      log('perm-request', p.request_id, p.tool_name, '→', session.id.slice(0, 8))
    } catch (e) { log('perm-request error', String(e)) }
    return
  }
  if (url.pathname === '/codex/permission' && req.method === 'POST') {
    let raw = ''
    for await (const c of req) raw += c
    res.setHeader('content-type', 'application/json')
    try {
      const p = JSON.parse(raw)
      const pid = await resolveAgentPid(url.searchParams.get('ppid'), 'codex')
      const session = state.sessions[p.session_id] || sessionByPid(pid)
      const tmux = url.searchParams.get('tmux')
      const validClaim = !tmux || await validTmuxClaim(pid, tmux)
      if (!session?.channel || providerOf(session) !== 'codex' ||
          (session.pid && session.pid !== pid) || (session.tmux && tmux && session.tmux !== tmux) || !validClaim) {
        log('codex perm-request: no Codex channel for pid', pid)
        return res.end('{}') // no hook decision → ordinary local approval prompt
      }
      const rid = permissionId()
      let preview = ''
      try { preview = JSON.stringify(p.tool_input ?? {}, null, 2) } catch { preview = String(p.tool_input || '') }
      const prompt = {
        request_id: rid,
        provider: 'codex',
        tool_name: p.tool_name || 'tool',
        description: p.tool_input?.description || 'Approval requested by Codex.',
        input_preview: preview,
      }
      const ts = await postPermissionPrompt(session.channel, prompt)
      state.perms[rid] = { pid, channel: session.channel, ts, tool: prompt.tool_name, provider: 'codex' }
      saveState(state)
      const timer = setTimeout(async () => {
        const waiter = codexPermissionWaiters.get(rid)
        if (!waiter) return
        codexPermissionWaiters.delete(rid)
        delete state.perms[rid]
        saveState(state)
        if (!res.writableEnded) res.end('{}')
        try {
          await web.chat.update({ channel: session.channel, ts, text: `⌛ Expired ${prompt.tool_name}`, blocks: [
            { type: 'section', text: { type: 'mrkdwn', text: `⌛ *Permission request expired* \`${escapeText(prompt.tool_name)}\`` } },
          ] })
        } catch {}
      }, 570000)
      codexPermissionWaiters.set(rid, { res, timer })
      res.on('close', () => {
        const waiter = codexPermissionWaiters.get(rid)
        if (!waiter || waiter.res !== res) return
        clearTimeout(waiter.timer)
        codexPermissionWaiters.delete(rid)
        delete state.perms[rid]
        saveState(state)
      })
      log('codex perm-request', rid, prompt.tool_name, '→', session.id.slice(0, 8))
    } catch (e) {
      log('codex perm-request error', String(e))
      if (!res.writableEnded) res.end('{}')
    }
    return
  }
  if (url.pathname === '/pi/event' && req.method === 'POST') {
    res.setHeader('content-type', 'application/json')
    let raw = ''
    for await (const chunk of req) raw += chunk
    try {
      const event = JSON.parse(raw || '{}')
      await onHook({
        ...event,
        hook_event_name: event.event,
        transcript_path: event.session_file,
      }, url.searchParams.get('ppid'), url.searchParams.get('tmux'),
      req.headers['x-ccs-flags'], null, 'pi')
      res.end(JSON.stringify({ ok: true }))
    } catch (error) {
      log('Pi event error', String(error))
      res.writeHead(400); res.end(JSON.stringify({ ok: false }))
    }
    return
  }
  if (url.pathname === '/pi/permission' && req.method === 'POST') {
    res.setHeader('content-type', 'application/json')
    let raw = ''
    for await (const chunk of req) raw += chunk
    try {
      const request = JSON.parse(raw || '{}')
      const pid = await resolveAgentPid(url.searchParams.get('ppid'), 'pi')
      const tmux = String(url.searchParams.get('tmux') || '')
      const session = state.sessions[request.session_id] || sessionByPid(pid)
      const transition = transitionForTarget(state, 'pi', tmux)
      const provisionalChannel = transition?.transition.target.sid === session?.id ? transition.channel : null
      const channel = session?.channel || provisionalChannel
      const validClaim = tmux && await validTmuxClaim(pid, tmux)
      if (!channel || providerOf(session) !== 'pi' || !validClaim ||
          (session.pid && Number(session.pid) !== Number(pid)) || (session.tmux && session.tmux !== tmux)) {
        return res.end(JSON.stringify({ behavior: 'deny', reason: 'Pi session identity was not authorized.' }))
      }
      const rid = permissionId()
      let preview = ''
      try { preview = JSON.stringify(request.tool_input ?? {}, null, 2) } catch { preview = String(request.tool_input || '') }
      const prompt = {
        request_id: rid, provider: 'pi', tool_name: request.tool_name || 'tool',
        description: 'Safe-mode approval requested by Pi.', input_preview: preview,
      }
      const ts = await postPermissionPrompt(channel, prompt)
      state.perms[rid] = { pid, channel, ts, tool: prompt.tool_name, provider: 'pi' }
      saveState(state)
      const timer = setTimeout(async () => {
        const waiter = piPermissionWaiters.get(rid)
        if (!waiter) return
        piPermissionWaiters.delete(rid); delete state.perms[rid]; saveState(state)
        if (!res.writableEnded) res.end(JSON.stringify({ behavior: 'deny', reason: 'Permission request expired.' }))
        await web.chat.update({ channel, ts, text: `⌛ Expired ${prompt.tool_name}`, blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: `⌛ *Permission request expired* \`${escapeText(prompt.tool_name)}\`` } },
        ] }).catch(() => {})
      }, 570000)
      piPermissionWaiters.set(rid, { res, timer, provider: 'pi', kind: 'tool' })
      res.on('close', () => {
        const waiter = piPermissionWaiters.get(rid)
        if (!waiter || waiter.res !== res || res.writableEnded) return
        clearTimeout(waiter.timer); piPermissionWaiters.delete(rid); delete state.perms[rid]; saveState(state)
      })
    } catch (error) {
      log('Pi permission error', String(error))
      if (!res.writableEnded) res.end(JSON.stringify({ behavior: 'deny', reason: 'Permission relay failed.' }))
    }
    return
  }
  if (url.pathname === '/pi/trust' && req.method === 'POST') {
    res.setHeader('content-type', 'application/json')
    let raw = ''
    for await (const chunk of req) raw += chunk
    try {
      const request = JSON.parse(raw || '{}')
      const pid = await resolveAgentPid(url.searchParams.get('ppid'), 'pi')
      const tmux = String(url.searchParams.get('tmux') || '')
      if (!tmux || !(await validTmuxClaim(pid, tmux))) return res.end(JSON.stringify({ trusted: 'undecided' }))
      const candidate = sessionByPid(pid) || Object.values(state.sessions).find(item => item.tmux === tmux)
      const session = candidate && providerOf(candidate) === 'pi' &&
        (!candidate.pid || Number(candidate.pid) === Number(pid)) ? candidate : null
      const transition = transitionForTarget(state, 'pi', tmux)
      const channel = session?.channel || transition?.channel || pendingSpawnChannels.get(tmux)
      if (!channel) return res.end(JSON.stringify({ trusted: 'undecided' }))
      const rid = permissionId()
      const prompt = {
        request_id: rid, provider: 'pi', tool_name: 'project resources',
        description: `Trust Pi project-local settings, extensions, skills, and packages in ${String(request.cwd || '').slice(0, 500)}?`,
        input_preview: 'AGENTS.md and CLAUDE.md load regardless. Approval may execute project-local Pi extensions with your macOS permissions.',
      }
      const ts = await postPermissionPrompt(channel, prompt)
      state.perms[rid] = { pid, channel, ts, tool: prompt.tool_name, provider: 'pi', kind: 'trust' }
      saveState(state)
      const timer = setTimeout(async () => {
        const waiter = piPermissionWaiters.get(rid)
        if (!waiter) return
        piPermissionWaiters.delete(rid); delete state.perms[rid]; saveState(state)
        if (!res.writableEnded) res.end(JSON.stringify({ trusted: 'undecided' }))
        await web.chat.update({ channel, ts, text: '⌛ Pi project trust request expired', blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: '⌛ *Pi project trust request expired* — decide locally in Ghostty or retry the launch.' } },
        ] }).catch(() => {})
      }, 570000)
      piPermissionWaiters.set(rid, { res, timer, provider: 'pi', kind: 'trust' })
      res.on('close', () => {
        const waiter = piPermissionWaiters.get(rid)
        if (!waiter || waiter.res !== res || res.writableEnded) return
        clearTimeout(waiter.timer); piPermissionWaiters.delete(rid); delete state.perms[rid]; saveState(state)
      })
    } catch (error) {
      log('Pi trust relay error', String(error))
      if (!res.writableEnded) res.end(JSON.stringify({ trusted: 'undecided' }))
    }
    return
  }
  if (url.pathname === '/pi/stream' && req.method === 'GET') {
    const pid = await resolveAgentPid(url.searchParams.get('ppid'), 'pi')
    const tmux = String(url.searchParams.get('tmux') || '')
    const session = sessionByPid(pid)
    const target = transitionForTarget(state, 'pi', tmux)
    if (!tmux || !(await validTmuxClaim(pid, tmux)) ||
        (!target && (!session || providerOf(session) !== 'pi' || session.tmux !== tmux))) {
      res.writeHead(403); res.end(); return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    res.write(': connected\n\n')
    streams.set(pid, {
      res,
      provider: 'pi',
      capabilities: parsePiStreamCapabilities(url.searchParams.get('capabilities')),
    })
    log('Pi extension stream attached pid', pid)
    // An old Pi stream can reconnect after maintenance is reserved but before
    // that process is stopped. Only a non-restarting stream (including the
    // replacement after its SessionStart cleared the restart fence) may resume
    // the ordered input drain.
    if (session && !restarting.has(session.id) && completedSessionStartTmux.get(session.id) === tmux) {
      scheduleSessionInputDrain(session, 'pi', tmux, 0)
    }
    const ka = setInterval(() => { try { res.write(': ka\n\n') } catch {} }, 15000)
    req.on('close', () => { clearInterval(ka); if (streams.get(pid)?.res === res) streams.delete(pid) })
    return
  }
  // Agent-facing artifact delivery. An opaque grant is minted only for an
  // owner/whitelisted Slack message; process ancestry + tmux bind the caller to
  // that same live provider session. The caller supplies paths, never a Slack
  // destination. Realpath containment prevents workspace and symlink escapes.
  if (url.pathname === '/artifact/upload' && req.method === 'POST') {
    res.setHeader('content-type', 'application/json')
    try {
      let raw = ''
      for await (const chunk of req) {
        raw += chunk
        if (Buffer.byteLength(raw) > 65536) {
          throw new ArtifactUploadError('request_too_large', 'The upload request is too large.', 413)
        }
      }
      let request
      try { request = JSON.parse(raw || '{}') }
      catch { throw new ArtifactUploadError('invalid_json', 'The upload request is not valid JSON.') }

      const provider = normalizeProvider(req.headers['x-ccs-provider'] || 'claude')
      const tmux = String(url.searchParams.get('tmux') || '')
      if (!provider || !tmux) {
        throw new ArtifactUploadError('unauthorized_session', 'The upload must come from a live bridged session.', 403)
      }
      const pid = await resolveAgentPid(url.searchParams.get('ppid'), provider)
      const session = sessionByPid(pid)
      const validClaim = session?.tmux === tmux && await validProviderRootClaim(pid, tmux, provider)
      if (!session?.channel || providerOf(session) !== provider || !validClaim || !pidAlive(pid)) {
        throw new ArtifactUploadError('unauthorized_session', 'The upload must come from its authorized live session.', 403)
      }

      const result = await fulfillArtifactUpload(artifactGrants, {
        token: request.grant,
        binding: { sessionId: session.id, channelId: session.channel, provider },
        paths: request.paths,
      }, async ({ grant, files }) => {
        await enqueue(grant.channelId, () => web.filesUploadV2(slackArtifactUploadOptions(grant, files)))
        if (!grant.threadTs) await bumpStatusForChannel(grant.channelId)
      })
      log('artifact uploaded', provider, session.id.slice(0, 8), result.filenames.join(','), result.totalBytes + 'b')
      res.end(JSON.stringify({ ok: true, ...result }))
    } catch (error) {
      if (error instanceof ArtifactUploadError) {
        res.writeHead(error.status)
        res.end(JSON.stringify({ ok: false, error: error.message, code: error.code }))
      } else {
        log('artifact upload failed', error?.data?.error || String(error))
        res.writeHead(502)
        res.end(JSON.stringify({ ok: false, error: 'Slack did not accept the upload; the grant remains retryable.' }))
      }
    }
    return
  }
  // Script-facing spawn API (localhost-only, same trust domain as /hook).
  // POST /spawn {cwd, flags[]} — launch a bridged session through the daemon so
  // external scripts (worktree tooling etc.) get the single-icon window path
  // and flag validation instead of rolling their own `open -na Ghostty`.
  if (url.pathname === '/spawn' && req.method === 'POST') {
    let body = ''
    for await (const c of req) body += c
    try {
      const j = JSON.parse(body || '{}')
      const provider = normalizeProvider(j.provider || 'claude')
      if (!provider) { res.writeHead(400); return res.end(JSON.stringify({ ok: false, error: 'unknown provider' })) }
      const cwd = path.resolve(String(j.cwd || '').replace(/^~/, process.env.HOME))
      if (!isPathWithin(process.env.HOME, cwd) || !fs.existsSync(cwd)) { res.writeHead(400); return res.end(JSON.stringify({ ok: false, error: 'cwd not allowed or missing' })) }
      let flags
      try { flags = normalizeRemoteLaunchFlags(provider, j.flags || []) }
      catch (error) { res.writeHead(400); return res.end(JSON.stringify({ ok: false, error: String(error?.message || error) })) }
      const account = provider === 'claude' && j.account ? safeAccount(j.account) : null
      if (j.account && !account) { res.writeHead(400); return res.end(JSON.stringify({ ok: false, error: 'invalid account name' })) }
      if (accountPools.enforcing && account) { res.writeHead(409); return res.end(JSON.stringify({ ok: false, error: 'Select pooled accounts only after reviewing the exact new channel route.' })) }
      const tmuxName = `sab-new-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
      const launch = account ? null : newSessionLaunchAccount(provider)
      await executionNodes.spawn(LOCAL_NODE_ID, {
        cwd, args: flags, title: `sab ${path.basename(cwd)}`, tmuxName,
        autoConsent: provider === 'claude', account: account || launch?.account || null, accountKind: launch?.accountKind || null, provider,
        accountPool: accountPools.enforcing,
      })
      log('spawned via /spawn', provider, cwd, JSON.stringify(flags), account ? `account=${account}` : launch ? `pool account ${launch.accountId}` : '')
      res.end(JSON.stringify({ ok: true, tmux: tmuxName, provider }))
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ ok: false, error: String(e?.message || e) })) }
    return
  }
  if (url.pathname === '/channel/stream') {
    const ppid = Number(url.searchParams.get('ppid'))
    const pid = await resolveClaudePid(ppid)
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    res.write(': connected\n\n')
    streams.set(pid, { res, provider: 'claude' })
    log('channel attached pid', pid)
    const ka = setInterval(() => { try { res.write(': ka\n\n') } catch {} }, 15000)
    req.on('close', () => { clearInterval(ka); if (streams.get(pid)?.res === res) streams.delete(pid) })
    return
  }
  res.writeHead(404); res.end()
}).listen(8877, '127.0.0.1', () => log('daemon http on 127.0.0.1:8877'))

// ---- Slack Socket Mode ------------------------------------------------------
async function handleSocketMessage({ event }) {
  if (!event) return
  // A Slack topic change is rendered as a channel timeline item. Re-anchor an
  // active status after manual topic changes too; bridge-owned changes also do
  // this directly in updateTopic, and the event timestamp makes this a no-op if
  // that path already won the race.
  if (event.subtype === 'channel_topic') {
    await bumpStatusForChannel(event.channel, event.ts || null)
    return
  }
  if (event.bot_id) return
  // allow normal messages and file shares; skip edits/joins/other subtypes
  if (event.subtype && event.subtype !== 'file_share') return
  // Re-anchor before processing so even a queued or rejected human message
  // cannot leave a live working status stranded above it in the channel.
  if (!event.thread_ts) await bumpStatusForChannel(event.channel, event.ts || null)
  // The owner is always trusted; a whitelisted collaborator may post prompts too.
  const isOwner = event.user === USER
  const name = isOwner ? null : whitelistedName(event.channel, event.user)
  if (!isOwner && !name) return
  const sender = isOwner ? null : { id: event.user, name }
  const request = {
    userId: event.user,
    messageTs: event.ts || null,
    threadTs: event.thread_ts || null,
  }
  try {
    const text = unescapeSlack(event.text || '')
    if (event.files?.length) await handleAttachments(event.channel, text, event.files, sender, request)
    else await handleSlackMessage(event.channel, text, sender, request)
  } catch (e) { log('slack msg error', String(e)) }
}

// Native /sab-* slash commands are delivered over Socket Mode. The immutable
// channel binding—not the command name—is the source of provider truth.
// First-run ownership claim. Fresh installs start with no SLACK_USER_ID — the
// installer no longer asks anyone to dig their member ID out of their profile.
// The first person to run /sab-claim becomes the owner, persisted to the config
// env; until then the daemon trusts nobody and does nothing else.
function persistOwner(uid) {
  const f = path.join(CONFIG_DIR, 'env')
  let env = ''
  try { env = fs.readFileSync(f, 'utf8') } catch {}
  env = /^SLACK_USER_ID=/m.test(env)
    ? env.replace(/^SLACK_USER_ID=.*/m, `SLACK_USER_ID=${uid}`)
    : env.trimEnd() + `\nSLACK_USER_ID=${uid}\n`
  fs.writeFileSync(f, env, { mode: 0o600 })
}
// Reply visibly to a slash command in channels the bot may not be a member of.
async function respondEphemeral(body, text) {
  if (!body?.response_url) return false
  try {
    const response = await fetch(body.response_url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, response_type: 'ephemeral' }),
    })
    return response.ok
  } catch { return false }
}

function authoritativeManagementSession(channel, target) {
  if (!channel || target === 'bridge') return null
  const session = authoritativeManagementBinding(state, channel, target)
  const authoritative = sessionByChannel(channel)
  if (!session || !authoritative || authoritative.id !== target) return null
  return session
}

function authoritativeAppHomeSession(target) {
  const session = state.sessions?.[target]
  return session?.channel ? authoritativeManagementSession(session.channel, target) : null
}

function managementTargetStillAuthoritative(channel, session, request) {
  const expected = request?.expectedSessionId
  if (!expected) return true
  return Boolean(session && session.id === expected && authoritativeManagementSession(channel, expected) === session)
}

async function handleAppHomeAction(body, action, parsed) {
  const userId = body.user?.id
  if (!userId || userId !== USER || body.view?.callback_id !== APP_HOME_CALLBACK) return
  const expectedSessionId = parsed.target === 'bridge' ? null : parsed.target
  const session = parsed.target === 'bridge' ? null : authoritativeAppHomeSession(parsed.target)
  if (parsed.target !== 'bridge' && !session) {
    return publishAppHome(userId, { notice: '⚠️ That control belonged to a session which is no longer authoritative. No action was taken.' })
  }
  const destination = session?.channel || state.control

  if (parsed.kind === 'navigate') {
    if (parsed.target === 'bridge' && parsed.action === 'overview') return publishAppHome(userId)
    if (session && parsed.action === 'session') return publishAppHome(userId, { sessionId: session.id })
    return publishAppHome(userId, { notice: '⚠️ Invalid App Home navigation control.' })
  }

  if (parsed.kind === 'modal' && parsed.target === 'bridge' && parsed.action === 'new') {
    const projects = projectFolders().filter(name => name.length <= 150).slice(0, 100)
    if (!projects.length) return publishAppHome(userId, { notice: `⚠️ No project folders are available under \`${codeDir()}\`.` })
    if (!body.trigger_id) return publishAppHome(userId, { notice: '⚠️ Slack did not provide a modal trigger. Reopen App Home and retry.' })
    await web.views.open({ trigger_id: body.trigger_id, view: newSessionModal({ providers: PROVIDERS, projects }) })
    return
  }

  if (!destination) return publishAppHome(userId, { notice: '⚠️ The bridge control channel is unavailable, so no action was taken.' })

  if (parsed.kind === 'terminal') {
    const allowed = session ? ['open', 'close'] : ['open-all', 'close-all']
    if (!allowed.includes(parsed.action)) return publishAppHome(userId, { sessionId: session?.id, notice: '⚠️ Invalid terminal control.' })
    await dispatch('terminal', [parsed.action], destination, null, {
      userId, ...(session ? { expectedSessionId } : {}),
    })
    return publishAppHome(userId, { sessionId: session?.id || null, notice: 'ℹ️ Terminal request processed. Its authoritative result was posted to Slack.' })
  }

  if (parsed.kind === 'update') {
    const bulk = parsed.action === 'all' || Boolean(updateTargetProvider(parsed.action))
    if ((session && parsed.action !== 'current') || (!session && !bulk)) {
      return publishAppHome(userId, { sessionId: session?.id, notice: '⚠️ Invalid update control.' })
    }
    await dispatch('update', [parsed.action], destination, null, {
      userId, ...(session ? { expectedSessionId } : {}),
    })
    return publishAppHome(userId, { sessionId: session?.id || null, notice: 'ℹ️ Update request processed. Its authoritative result remains visible in Slack.' })
  }

  if (parsed.kind === 'model') {
    const value = action.selected_option?.value
    if (!session || parsed.action !== 'select' || !value) return publishAppHome(userId, { notice: '⚠️ Invalid model control.' })
    const supported = await managementModelCatalog(session)
    if (!supported.some(model => model.value === value)) {
      return publishAppHome(userId, { sessionId: expectedSessionId, notice: '⚠️ That model is no longer in the current provider catalog. No setting was changed.' })
    }
    await dispatch('model', [value], destination, null, { userId, expectedSessionId })
    return publishAppHome(userId, { sessionId: expectedSessionId, notice: 'ℹ️ Model request processed. The session channel contains the authoritative result.' })
  }

  if (parsed.kind === 'effort') {
    const value = action.selected_option?.value
    const provider = session && providerOf(session)
    const supported = provider === 'codex' ? CODEX_EFFORTS : provider === 'pi' ? PI_EFFORTS : ['low', 'medium', 'high', 'max']
    if (!session || parsed.action !== 'select' || !supported.includes(value)) {
      return publishAppHome(userId, { sessionId: session?.id, notice: '⚠️ Invalid or stale effort control. No setting was changed.' })
    }
    await dispatch('effort', [value], destination, null, { userId, expectedSessionId })
    return publishAppHome(userId, { sessionId: expectedSessionId, notice: 'ℹ️ Effort request processed. The session channel contains the authoritative result.' })
  }

  if (parsed.kind === 'switch') {
    const provider = normalizeProvider(parsed.action, null)
    if (!session || !provider || provider === providerOf(session)) {
      return publishAppHome(userId, { sessionId: session?.id, notice: '⚠️ Invalid provider-switch control.' })
    }
    await dispatch('switch', [provider], destination, null, { userId, expectedSessionId })
    return publishAppHome(userId, { sessionId: expectedSessionId, notice: 'ℹ️ Switch request processed. The session channel contains the authoritative result.' })
  }

  if (parsed.kind === 'dispatch') {
    const allowed = session ? ['usage', 'team'] : ['usage', 'health']
    if (!allowed.includes(parsed.action)) return publishAppHome(userId, { sessionId: session?.id, notice: '⚠️ Invalid App Home command.' })
    await dispatch(parsed.action, [], destination, null, {
      userId, ...(session ? { expectedSessionId } : {}),
    })
    return publishAppHome(userId, { sessionId: session?.id || null, notice: 'ℹ️ Report request processed. Its authoritative result was posted to Slack.' })
  }

  return publishAppHome(userId, { sessionId: session?.id || null, notice: '⚠️ Unknown App Home control. No action was taken.' })
}

async function handleAppHomeSubmission(body) {
  const userId = body.user?.id
  if (!userId || userId !== USER || body.view?.callback_id !== APP_HOME_NEW_CALLBACK) return
  try {
    const request = parseNewSessionSubmission(body.view)
    const projects = projectFolders()
    validateNewSessionSelection(request, { providers: PROVIDERS, projects })
    const provider = normalizeProvider(request.provider, null)
    if (!state.control) throw new Error('the bridge control channel is unavailable')
    await spawnNew(state.control, path.join(codeDir(), request.project), request.flags, provider)
    await publishAppHome(userId, { notice: 'ℹ️ New-session request processed. Its authoritative lifecycle result appears in the bridge control channel; refresh after the session binds.' })
  } catch (error) {
    log('App Home new-session submission failed', String(error?.stack || error))
    if (state.control) {
      await post(state.control, `❌ App Home could not start the requested session. ${String(error?.message || error).slice(0, 500)}`).catch(() => {})
    }
    await publishAppHome(userId, { notice: `❌ New-session request failed: ${String(error?.message || error).slice(0, 500)}` }).catch(() => {})
  }
}

async function handleManagementAction(body, action, parsed) {
  const channel = body.channel?.id
  if (!channel) return
  const expectedSessionId = parsed.target === 'bridge' ? null : parsed.target
  // Account controls are posted in the control channel, since session channels
  // never show account details. There they act on their exact session, which
  // must still be authoritative in its own channel, as App Home controls do.
  const sessionChannel = parsed.kind === 'account' && channel === state.control ? state.sessions?.[parsed.target]?.channel : channel
  const session = parsed.target === 'bridge' ? null : authoritativeManagementSession(sessionChannel, parsed.target)
  if (parsed.target !== 'bridge' && !session) {
    return post(channel, '⚠️ This management control is stale: the channel is no longer bound to that exact active session. Run `/sab-status` for fresh controls.')
  }

  if (parsed.kind === 'account') {
    if (!session || !accountPools.enabled || !['claude', 'codex'].includes(providerOf(session))) return post(channel, '❌ Account pools are not enabled for this session.')
    const info = accountPools.status(session.channel)
    if (parsed.binding !== `r${info.registryRevision}`) return post(channel, '⚠️ Account policy changed. Run `/sab-account` for fresh controls; no setting was changed.')
    if (parsed.action === 'groups') return postAccountGroups(channel)
    if (parsed.action === 'refresh') {
      for (const account of info.accounts) await accountPools.refresh(account.id)
      if (!authoritativeManagementSession(session.channel, expectedSessionId)) return
      return postAccountPoolStatus(session.channel, { replyTo: channel })
    }
    if (parsed.action === 'select' && action.selected_option?.value) {
      if (claudeConversationGone(session)) return post(channel, NO_CONVERSATION_NOTICE)
      let result
      try { result = await accountPools.ownerSwitch(session, action.selected_option.value, { expectedSessionId, requestId: `slack-${crypto.randomUUID()}` }) }
      catch (error) { if (error?.blockReason) return post(channel, accountSwitchBlockedNotice(error)); throw error }
      if (result.status === 'unchanged') return post(channel, 'Already using that account.')
      return
    }
    return post(channel, '❌ Invalid account control.')
  }

  if (parsed.kind === 'new') {
    if (parsed.target !== 'bridge') return post(channel, '❌ Invalid new-session control.')
    const provider = normalizeProvider(parsed.action, null)
    if (!provider) return post(channel, '❌ Invalid provider selection.')
    return postFolderPicker(channel, provider)
  }

  if (parsed.kind === 'panel') {
    if (parsed.target === 'bridge') {
      if (!['new', 'terminal', 'update', 'health', 'usage'].includes(parsed.action)) {
        return post(channel, '❌ Invalid bridge-management control.')
      }
      return dispatch(parsed.action, [], channel, null, { userId: body.user.id })
    }
    if (!session || !['model', 'effort', 'terminal', 'switch', 'update', 'usage', 'team'].includes(parsed.action)) {
      return post(channel, '❌ Invalid session-management control.')
    }
    return dispatch(parsed.action, [], channel, null, { userId: body.user.id, expectedSessionId })
  }

  if (parsed.kind === 'model') {
    const value = action.selected_option?.value
    if (!session || parsed.action !== 'select' || !value) return post(channel, '❌ Invalid model selection.')
    const supported = await managementModelCatalog(session)
    if (!supported.some(model => model.value === value)) {
      return post(channel, '⚠️ That model is no longer in the provider’s current catalog. No setting was changed; run `/sab-model` for a fresh list.')
    }
    return dispatch('model', [value], channel, null, { userId: body.user.id, expectedSessionId })
  }

  if (parsed.kind === 'effort') {
    const value = action.selected_option?.value
    if (!session || parsed.action !== 'select' || !value) return post(channel, '❌ Invalid effort selection.')
    const provider = providerOf(session)
    const supported = provider === 'codex' ? CODEX_EFFORTS : provider === 'pi' ? PI_EFFORTS : ['low', 'medium', 'high', 'max']
    if (!supported.includes(value)) return post(channel, '⚠️ That effort is no longer supported. No setting was changed; run `/sab-effort` for a fresh list.')
    return dispatch('effort', [value], channel, null, { userId: body.user.id, expectedSessionId })
  }

  if (parsed.kind === 'terminal') {
    if (!['list', 'open', 'close', 'open-all', 'close-all'].includes(parsed.action) ||
        (!session && ['open', 'close'].includes(parsed.action))) {
      return post(channel, '❌ Invalid terminal control.')
    }
    return dispatch('terminal', [parsed.action], channel, null, {
      userId: body.user.id, ...(session ? { expectedSessionId } : {}),
    })
  }

  if (parsed.kind === 'update') {
    const bulk = parsed.action === 'all' || Boolean(updateTargetProvider(parsed.action))
    if (!(parsed.action === 'current' || bulk) || (!session && parsed.action === 'current')) {
      return post(channel, '❌ Invalid update control.')
    }
    return dispatch('update', [parsed.action], channel, null, {
      userId: body.user.id, ...(session ? { expectedSessionId } : {}),
    })
  }

  if (parsed.kind === 'switch') {
    const provider = normalizeProvider(parsed.action, null)
    if (!session || !provider || provider === providerOf(session)) return post(channel, '❌ Invalid provider-switch control.')
    return dispatch('switch', [provider], channel, null, { userId: body.user.id, expectedSessionId })
  }

  if (parsed.kind === 'team') {
    if (!session || !parsed.binding || !['status', 'add', 'auto', 'manual', 'drain', 'resume', 'permissions', 'close'].includes(parsed.action)) {
      return post(channel, '❌ Invalid team-management control.')
    }
    return dispatch('team', [parsed.action], channel, null, {
      userId: body.user.id, expectedSessionId, expectedTeamId: parsed.binding,
      interactiveManagement: true,
    })
  }

  return post(channel, '❌ Unknown SAB management control. Run `/sab-status` for fresh controls.')
}


async function handleSocketSlashCommand({ body }) {
  try {
    const parsed = parseSlackCommand(body.command)
    if (!parsed) return respondEphemeral(body, 'Unknown bridge command.')
    const { name, provider } = parsed
    if (!USER) {
      if (name !== 'claim') return respondEphemeral(body, 'This bridge is unclaimed — run `/sab-claim` to become its owner.')
      USER = body.user_id
      persistOwner(USER)
      log('owner claimed', USER)
      await respondEphemeral(body, '👑 You own this bridge now. Check your private bridge control channel.')
      if (state.control) {
        try { await web.conversations.invite({ channel: state.control, users: USER }) } catch {}
        await post(state.control, `👑 <@${USER}> claimed this bridge. Type \`/sab-\` to see the unified commands; start with \`/sab-new <claude|codex|pi>\`.`).catch(() => {})
      }
      return
    }
    if (name === 'claim') {
      return respondEphemeral(body, body.user_id === USER ? 'You already own this bridge.' : 'This bridge already has an owner.')
    }
    if (body.user_id !== USER) return
    const rest = String(body.text || '').trim().split(/\s+/).filter(Boolean)
    log('slash', body.command, JSON.stringify(body.text || ''))
    await dispatch(name, rest, body.channel_id, provider, { userId: body.user_id })
  } catch (e) {
    log('slash error', String(e))
    const delivered = await reportSlashFailure(body, { postChannel: post, postEphemeral: respondEphemeral })
    if (delivered === 'none') log('slash feedback failed', body?.command || 'unknown command')
  }
}

// Interactive components: Approve/Deny buttons and provider folder pickers.
async function handleSocketInteractive({ body }) {
  try {
    if (body?.user?.id !== USER) return
    if (body.type === 'view_submission') return handleAppHomeSubmission(body)
    if (body.type !== 'block_actions') return
    const action = body.actions?.[0]
    if (!action) return
    const appHomeAction = parseAppHomeActionId(action.action_id)
    if (appHomeAction) {
      try { await handleAppHomeAction(body, action, appHomeAction) }
      catch (error) {
        log('App Home action failed', appHomeAction.kind, appHomeAction.action, String(error?.stack || error))
        await publishAppHome(body.user.id, {
          sessionId: appHomeAction.target === 'bridge' ? null : appHomeAction.target,
          notice: `❌ App Home could not complete that action: ${String(error?.message || error).slice(0, 500)}`,
        }).catch(() => {})
      }
      return
    }
    const managementAction = parseManagementActionId(action.action_id)
    if (managementAction) {
      try { await handleManagementAction(body, action, managementAction) }
      catch (error) {
        log('management action failed', managementAction.kind, managementAction.action, String(error?.stack || error))
        if (body.channel?.id) {
          await post(body.channel.id, `❌ SAB could not complete that management action. ${String(error?.message || error).slice(0, 500)}`).catch(() => {})
        }
      }
      return
    }
    if (String(action.action_id || '').startsWith('sabnew_folder_')) {
      const folder = action.selected_option?.value
      const provider = normalizeProvider(String(action.action_id).slice('sabnew_folder_'.length), null)
      if (folder) await spawnNew(body.channel?.id, path.join(codeDir(), folder), defaultNewFlags(provider), provider)
      return
    }
    if (String(action.action_id || '').startsWith('team_add_channel:')) {
      const teamId = String(action.action_id).slice('team_add_channel:'.length)
      const sourceChannel = body.channel?.id
      const targetChannel = action.selected_conversation
      try {
        const team = teamById(state, teamId)
        if (!sourceChannel || team.coordinatorChannel !== sourceChannel) {
          throw new TeamError('not_team_coordinator', 'This picker no longer belongs to the team coordinator channel.', 403)
        }
        const target = sessionByChannel(targetChannel)
        if (!target || state.channels?.[targetChannel] !== target.id) {
          throw new TeamError('not_sab_channel', 'The selected channel is not an authoritative SAB session channel.')
        }
        if (activeTransition(targetChannel)) throw new TeamError('target_switching', 'The selected channel is switching providers.')
        const info = await web.conversations.info({ channel: targetChannel })
        if (!info.channel?.is_private || info.channel?.is_archived) {
          throw new TeamError('invalid_target_channel', 'Choose an active private SAB session channel.')
        }
        const alias = normalizeTeamAlias(info.channel.name || `worker-${target.id.slice(0, 8)}`)
        const member = addTeamWorker(state, team.id, { channel: targetChannel, alias })
        saveStateNow(state)
        try {
          await post(targetChannel,
            `🕸️ Joined session team \`${team.name}\` as worker \`${member.alias}\`. <#${sourceChannel}> is the coordinator. ` +
            'Delegated tasks carry an immutable task ID; stable final responses return automatically.')
          await post(sourceChannel,
            `✅ Added <#${targetChannel}> as worker \`${member.alias}\` in \`${team.name}\`. Text delegation is enabled; file relay remains off until \`/sab-team permissions ${member.alias} files on\`.`)
        } catch (notificationError) {
          removeTeamWorker(state, team.id, member.alias)
          saveStateNow(state)
          await post(targetChannel, `⚠️ Team join rolled back because SAB could not report it in both affected channels.`).catch(() => {})
          throw new TeamError('team_join_audit_failed',
            `The membership was rolled back because Slack could not report it: ${notificationError?.data?.error || notificationError?.message || notificationError}`, 502)
        }
      } catch (error) {
        log('team add failed', teamId, targetChannel, error?.code || error?.data?.error || String(error))
        await post(sourceChannel, `❌ Could not add that team worker. ${String(error?.message || error).slice(0, 800)}`)
      }
      return
    }
    if (action.action_id === 'collab_add') {
      const uid = action.selected_user, channel = body.channel?.id
      if (uid && channel && uid !== USER) {
        try {
          const result = await inviteAndWhitelistCollaborator({
            state,
            channel,
            userId: uid,
            invite: (target, user) => web.conversations.invite({ channel: target, users: user }),
            resolveUserName,
            persist: () => saveStateNow(state),
          })
          log('collab add', uid, JSON.stringify(result.name), result.invitation, '→', channel)
          await refreshCollabPanel(body)
          await post(channel, `✅ <@${uid}> can now send prompts here — labelled *[Slack collaborator ${result.name}]* in the transcript.`)
        } catch (error) {
          log('collab invitation failed', uid, '→', channel, error?.code || error?.data?.error || String(error))
          await post(channel, `❌ Could not invite <@${uid}> to this private channel, so they were *not* added to the prompt whitelist. ${String(error?.message || error).slice(0, 800)}`)
        }
      }
      return
    }
    if (action.action_id === 'collab_rm') {
      const uid = String(action.value || '').split(':')[1], channel = body.channel?.id
      if (uid && channel && collaborators(channel)[uid]) {
        delete state.whitelist[channel][uid]
        if (!Object.keys(state.whitelist[channel]).length) delete state.whitelist[channel]
        saveState(state)
        log('collab remove', uid, '→', channel)
        await refreshCollabPanel(body)
        await post(channel, `🚫 Removed <@${uid}> — they can no longer post here.`)
      }
      return
    }
    if (String(action.action_id || '').startsWith('provider_switch_')) {
      const [kind, transitionId, actionName] = String(action.value || '').split(':')
      if (kind === 'switch' && transitionId && actionName) {
        await handleProviderSwitchAction(body.channel?.id, transitionId, actionName)
      }
      return
    }
    if (String(action.action_id || '').startsWith('qform_')) {
      const [, sid, n] = String(action.value || '').split(':')
      const session = state.sessions[sid]
      const o = session && qforms.get(sid)?.options.find(x => String(x.n) === n)
      if (session && o && session.tmux && (await tmuxAlive(session.tmux))) await answerQuestionForm(session, o.n, o.label)
      return
    }
    if (action.value) {
      const [behavior, rid] = String(action.value).split(':')
      await applyVerdict(rid, behavior, body.channel?.id, body.message?.ts)
    }
  } catch (e) { log('interactive error', String(e)) }
}

const socketCoordinator = createSocketModeCoordinator({
  socket: slackRuntime.socket,
  handlers: {
    message: handleSocketMessage,
    app_home_opened: handleAppHomeOpened,
    slash_commands: handleSocketSlashCommand,
    interactive: handleSocketInteractive,
  },
  onError: (kind, error) => log(`socket ${kind} error`, error?.stack || String(error)),
})

// ---- bridge self-update ------------------------------------------------------
// Every install is a git clone running under launchd with KeepAlive, so keeping
// users current is: fast-forward the clone, refresh deps if package.json moved,
// then exit — launchd restarts the daemon on the new code (sessions keep running;
// restart recovery re-adopts them). Checks at boot and every 6h.
// Opt out with CCS_AUTO_UPDATE=0 in ~/.config/ccs/env.
const pkgVersion = () => { try { return JSON.parse(fs.readFileSync(path.join(BRIDGE, 'package.json'), 'utf8')).version } catch { return '?' } }
async function selfUpdate(trigger) {
  if (process.env.CCS_AUTO_UPDATE === '0') return
  const git = (...a) => execFile('git', ['-C', BRIDGE, ...a], { timeout: 60000 })
  try { await git('rev-parse', '--git-dir') } catch { return } // not a git install
  try { await git('fetch', '--quiet', 'origin') } catch { log('self-update: fetch failed (offline?)'); return }
  let ahead = 0, behind = 0
  try {
    const { stdout } = await git('rev-list', '--left-right', '--count', 'HEAD...@{u}')
    ;[ahead, behind] = stdout.trim().split(/\s+/).map(Number)
  } catch { if (trigger === 'boot') log('self-update: no upstream branch — skipping'); return }
  if (!behind) { if (trigger === 'boot') log(`self-update: up to date (v${pkgVersion()})`); return }
  if ((await git('status', '--porcelain')).stdout.trim()) { log(`self-update: ${behind} commit(s) behind but working tree dirty — skipping (dev checkout?)`); return }
  if (ahead) { log('self-update: local commits not on origin — skipping'); return }
  const before = pkgVersion()
  const pkgBefore = fs.readFileSync(path.join(BRIDGE, 'package.json'), 'utf8')
  try { await git('merge', '--ff-only', '@{u}') } catch (e) { log('self-update: fast-forward failed', e?.stderr || String(e)); return }
  if (fs.readFileSync(path.join(BRIDGE, 'package.json'), 'utf8') !== pkgBefore) {
    log('self-update: package.json changed — refreshing dependencies')
    try { await execFile('npm', ['ci', '--omit=dev'], { cwd: BRIDGE, timeout: 180000 }) }
    catch { await execFile('npm', ['install', '--omit=dev'], { cwd: BRIDGE, timeout: 180000 }).catch(e => log('self-update: npm install failed', String(e))) }
  }
  const after = pkgVersion()
  log(`self-update: v${before} → v${after}; restarting when idle`)
  for (let i = 0; i < 120 && (pollers.size || codexPollers.size || piPollers.size); i++) await sleep(5000) // prefer restarting between turns (≤10 min)
  if (state.control) await post(state.control, `⬆️ *Bridge updated* v${before} → v${after} — restarting the daemon. Sessions keep running.`).catch(() => {})
  setTimeout(() => process.exit(0), 800) // flush the post; launchd (KeepAlive) brings us back on the new code
}
setInterval(() => selfUpdate('interval').catch(e => log('self-update error', String(e))), 6 * 3600 * 1000)

// ---- liveness sweep ---------------------------------------------------------
setInterval(async () => {
  for (const s of Object.values(state.sessions)) {
    if (s.pid && !pidAlive(s.pid)) {
      // A SAB restart stopped this process itself and is resuming the session.
      if (restarting.has(s.id) || providerStoppedForHandover(s.pid)) continue
      log('sweep: pid dead', s.pid, s.id.slice(0, 8))
      const switching = transitionForSession(state, s.id)
      stopPoller(s)
      await failTeamTaskForSession(s, 'The worker process exited before completing its delegated task.', {
        preserveReported: true,
      })
      clearPermissionsForPid(s.pid, 'session process exited')
      s.pid = null
      if (switching?.transition.source.sid === s.id && ['preflight', 'aligning'].includes(switching.transition.phase)) {
        rollbackTransition(state, switching.channel, 'source process exited before provider handoff')
        saveStateNow(state)
        await post(switching.channel, '↩️ Provider switch cancelled because the source process exited before handoff capture. The channel remains on the source leg; write here to resume it.').catch(() => {})
        await flushTransitionQueue(switching.channel)
        continue
      }
      if (switching?.transition.source.sid === s.id && switching.transition.phase === 'handoff') {
        failPrivateTurn(s, new Error('source process exited during handoff capture'))
      } else if (switching?.transition.target.sid === s.id) {
        failPrivateTurn(s, new Error('target process exited during readiness validation'), switching)
      }
      try {
        await clearStatus(s)
        if (s.channel && !switchingSids.has(s.id) && !transitionForSession(state, s.id)) {
          await post(s.channel, '💤 *Session ended* — write here to resume it')
        }
      } catch (e) {
        if (e?.data?.error === 'is_archived') {
          deleteLineage(state, s.channel)
          log('sweep: dropped session with archived channel', s.id.slice(0, 8))
        } else log('sweep post error:', e?.data?.error || String(e))
      }
      saveState(state)
    }
  }
}, 30000)

// ---- archived-channel sweep -------------------------------------------------
// This Slack app receives no archive events. The liveness sweep notices an
// archived channel only when its running session ends, so a channel archived
// after its session stopped kept its records forever. Check stopped sessions'
// channels at boot and hourly; a running session is left to the liveness sweep.
// A team worker whose channel was archived with no work left leaves its team in
// the same sweep, so the team has room again without the owner's /sab-team remove.
let archivedSweepRunning = false
async function sweepArchivedChannels() {
  if (archivedSweepRunning) return
  archivedSweepRunning = true
  try {
    // A session has stopped only when its process and terminal are both gone.
    // A session on another execution node cannot be checked from here.
    const liveTmux = new Set()
    for (const session of Object.values(state.sessions || {})) {
      if (session.tmux && !liveTmux.has(session.tmux) && await tmuxAlive(session.tmux)) liveTmux.add(session.tmux)
    }
    const alive = session => {
      if (!session) return false
      try { if (nodeIdForSession(session) !== LOCAL_NODE_ID) return true } catch { return true }
      return Boolean((session.pid && pidAlive(session.pid)) || liveTmux.has(session.tmux) ||
        resurrectInFlight.has(session.id) || restarting.has(session.id))
    }
    const archived = new Set()
    let failed = 0, lastError = null
    for (const channel of dormantChannelCandidates(state, { alive })) {
      try {
        const info = await web.conversations.info({ channel })
        if (info.channel?.is_archived) archived.add(channel)
      } catch (e) { failed++; lastError = e?.data?.error || String(e) }
      await sleep(200)
    }
    // A team closes when its coordinator channel is archived, whether or not
    // its workers' channels remain open or its own session still runs.
    const archivedCoordinators = new Set()
    for (const channel of new Set(activeTeams(state).map(team => team.coordinatorChannel))) {
      if (archived.has(channel)) { archivedCoordinators.add(channel); continue }
      try {
        const info = await web.conversations.info({ channel })
        if (info.channel?.is_archived) archivedCoordinators.add(channel)
      } catch (e) { failed++; lastError = e?.data?.error || String(e) }
      await sleep(200)
    }
    // A worker can still be a member after its channel's records are gone, so ask
    // Slack about every idle worker's channel, not only the stopped sessions'.
    const archivedWorkers = new Set()
    for (const channel of new Set(idleTeamWorkers(state, { alive }).map(worker => worker.channel))) {
      if (archived.has(channel)) { archivedWorkers.add(channel); continue }
      try {
        const info = await web.conversations.info({ channel })
        if (info.channel?.is_archived) archivedWorkers.add(channel)
      } catch (e) { failed++; lastError = e?.data?.error || String(e) }
      await sleep(200)
    }
    if (failed) log('archived sweep:', failed, 'channel check(s) failed, last:', lastError)
    // The Slack calls yield, so act only on channels still stopped and unused.
    const stillDormant = new Set(dormantChannelCandidates(state, { alive }))
    for (const channel of archived) if (!stillDormant.has(channel)) archived.delete(channel)
    const idleArchived = idleTeamWorkers(state, { alive }).filter(worker => archivedWorkers.has(worker.channel))
    const teams = [...new Map([
      ...archivedTeams(state, archived),
      ...activeTeams(state).filter(team => archivedCoordinators.has(team.coordinatorChannel)),
    ].map(team => [team.id, team])).values()]
    const departures = []
    for (const team of teams) {
      revokeCancelledTeamTasks(closeTeam(state, team.id).cancelled)
      for (const memberChannel of Object.keys(team.members)) clearTeamTurnAfterMembershipChange(memberChannel)
      // The archived coordinator can no longer work for a team above it.
      const parent = archivedCoordinators.has(team.coordinatorChannel)
        ? parentTeamForChannel(state, team.coordinatorChannel) : null
      if (parent) {
        const alias = parent.members[team.coordinatorChannel]?.alias
        const result = removeTeamWorker(state, parent.id, team.coordinatorChannel, {
          reason: 'The worker channel was archived and its sub-team closed.',
        })
        revokeCancelledTeamTasks(result.cancelled)
        departures.push({ parent, alias, team, cancelled: result.cancelled })
      }
    }
    // Nothing depends on an idle worker, so its removal cancels no task.
    const closedTeams = new Set(teams.map(team => team.id))
    const leavers = []
    for (const worker of idleArchived) {
      if (closedTeams.has(worker.team.id)) continue
      let result
      try { result = removeTeamWorker(state, worker.team.id, worker.channel, { reason: 'The worker channel was archived.' }) } catch (error) {
        log('archived sweep: kept worker', worker.channel, 'in team', worker.team.id, error?.code || String(error?.message || error))
        continue
      }
      revokeCancelledTeamTasks(result.cancelled)
      clearTeamTurnAfterMembershipChange(worker.channel)
      leavers.push(worker)
    }
    let channels = 0
    for (const channel of archived) {
      // A worker still at work stays in its open team until that work ends.
      try { if (activeTeamForChannel(state, channel)) continue } catch { continue }
      deleteLineage(state, channel)
      deleteHandoffs(CONFIG_DIR, channel)
      channels++
    }
    const orphans = orphanSessionIds(state, { alive })
    for (const sid of orphans) delete state.sessions[sid]
    if (!teams.length && !channels && !orphans.length && !leavers.length) return
    saveStateNow(state)
    for (const departure of departures) {
      await announceCancelledTeamTasks(departure.cancelled)
      await post(departure.parent.coordinatorChannel,
        `🗄️ <#${departure.team.coordinatorChannel}> (\`${departure.alias}\`) was archived: its sub-team \`${departure.team.name}\` closed and it left \`${departure.parent.name}\`.`).catch(() => {})
    }
    for (const team of teams) {
      for (const memberChannel of Object.keys(team.members)) {
        if (memberChannel === team.coordinatorChannel || archived.has(memberChannel)) continue
        await post(memberChannel,
          `🕸️ Session team \`${team.name}\` was closed because its coordinator channel was archived. Existing provider sessions are unaffected.`).catch(() => {})
      }
    }
    // One message per team, in its coordinator's channel.
    for (const team of new Set(leavers.map(worker => worker.team))) {
      const left = leavers.filter(worker => worker.team === team).map(worker => `<#${worker.channel}> (\`${worker.alias}\`)`)
      await post(team.coordinatorChannel, left.length === 1
        ? `🗄️ ${left[0]} was archived with no unfinished task, so it left \`${team.name}\`.`
        : `🗄️ ${left.length} workers were archived with no unfinished task, so they left \`${team.name}\`: ${left.join(', ')}.`).catch(() => {})
    }
    const removed = [
      channels && `${channels} archived channel(s)`,
      orphans.length && `${orphans.length} unreachable session record(s)`,
    ].filter(Boolean).join(' and ')
    const closed = teams.map(team => `\`${team.name}\``).join(', ')
    log('archived sweep: removed', channels, 'channel(s),', orphans.length, 'orphan(s), closed', teams.length, 'team(s),',
      leavers.length, 'archived worker(s) left their team')
    if (state.control) {
      const summary = [
        (removed || teams.length) && `Removed SAB records of ${removed || 'no channels'}` +
          (teams.length ? `, and closed team(s) ${closed} whose coordinator channel or every channel is archived` : ''),
        leavers.length && `${leavers.length} archived worker(s) with no unfinished task left their team`,
      ].filter(Boolean).join('. ')
      await post(state.control, `🧹 ${summary}.`).catch(() => {})
    }
  } finally {
    archivedSweepRunning = false
  }
}
setTimeout(() => sweepArchivedChannels().catch(error =>
  log('archived sweep failed', String(error?.message || error))), 2 * 60000).unref?.()
setInterval(() => sweepArchivedChannels().catch(error =>
  log('archived sweep failed', String(error?.message || error))), 60 * 60000).unref?.()

// Input transport failures are independent from process liveness. A live,
// authoritative provider which has returned to its idle prompt can safely
// reacquire the ordered queue without waiting for another owner message.
setInterval(() => recoverLiveSessionInputQueues().catch(error =>
  log('live input queue recovery failed', String(error?.message || error))), 5000).unref?.()

// Interactive `/model` and `/reasoning` changes can happen while Codex is
// idle, when the turn status poller is intentionally absent. Reconcile only
// authoritative live legs from the stable footer; Ghostty remains optional and
// this never reads transcripts or user/assistant content.
let codexFooterSweepRunning = false
setInterval(async () => {
  if (codexFooterSweepRunning) return
  codexFooterSweepRunning = true
  try {
    const sessions = Object.values(state.sessions).filter(session =>
      providerOf(session) === 'codex' && session.channel && session.tmux && session.pid &&
      pidAlive(session.pid) && state.channels[session.channel] === session.id)
    await Promise.allSettled(sessions.map(session => reconcileCodexFooter(session)))
  } finally { codexFooterSweepRunning = false }
}, 5000).unref?.()

// A stall that blocks Slack's acks shows up in daemon.log within a minute.
startEventLoopWatch({ log, takeWriteStats: takeStateWriteStats })

// ---- boot -------------------------------------------------------------------
;(async () => {
  const r = await web.auth.test()
  log('slack auth ok:', r.team, 'bot', r.user)
  // Remove pre-v2 client-detached → kill-session hooks from adopted live
  // sessions. Terminal attachment no longer owns provider lifetime.
  let hydratedCodexEffort = false
  for (const s of Object.values(state.sessions)) {
    if (providerOf(s) === 'codex' && !s.effort) {
      const effort = resolveCodexEffort({ launchFlags: s.launchFlags, cwd: s.cwd })
      if (effort) { s.effort = effort; hydratedCodexEffort = true }
    }
    if (s.tmux && s.pid && pidAlive(s.pid)) { clearKillOnClose(s.tmux); updateTopic(s).catch(() => {}) }
  }
  if (hydratedCodexEffort) saveState(state)
  if (!state.control) {
    try {
      // Recover either identity before creating anything. This makes a missing
      // state.control field safe on upgrades and prevents duplicate channels.
      const existing = await findControlChannel(cursor => web.conversations.list({
        types: 'private_channel', limit: 200, ...(cursor ? { cursor } : {}),
      }))
      if (existing) state.control = existing.id
      else {
        const c = await web.conversations.create({ name: CONTROL_CHANNEL_NAME, is_private: true })
        state.control = c.channel.id
      }
      if (USER) { // fresh installs are unclaimed; /sab-claim invites the owner later
        try { await web.conversations.invite({ channel: state.control, users: USER }) } catch {}
        await post(state.control, '🤖 *Bridge online.* Type `/sab-` to see the unified commands; start with `/sab-new <claude|codex|pi>`.')
      }
    } catch (e) {
      if (e?.data?.error === 'name_taken') {
        const existing = await findControlChannel(cursor => web.conversations.list({
          types: 'private_channel', limit: 200, ...(cursor ? { cursor } : {}),
        }))
        state.control = existing?.id || null
      }
    }
    saveState(state)
  }
  // Restore exact worker authority before enabling any external ingress. A
  // persisted task remains authoritative even when its redundant session
  // projection was lost in the preceding crash.
  repairDurableTeamBindings()
  await startConfiguredNodeListener()
  await socketCoordinator.start()
  log('socket mode connected — bridge ready')
  await recoverProviderSwitches()
  // Interrupted stops below compare each record with its session's terminal.
  for (const s of Object.values(state.sessions || {})) {
    if (s.channel && state.channels?.[s.channel] === s.id && syncAutomationTmux(s)) log('automation terminal record follows its session', s.id.slice(0, 8))
  }
  automationLifecycle.recover()
  startAutomationReconciler()
  // Switch recovery may have changed an authoritative leg after the pre-ingress
  // repair. Reconcile once more before provider/deferred-final recovery;
  // conflicts remain untouched and fail closed.
  repairDurableTeamBindings()
  await recoverHooklessCodexResumes()
  await flushSettledDeferredTeamProviderFinals()
  await removeOrphanedLaunchProbes()
  await readoptStatus() // recover live status for turns that were mid-flight on restart
  await recoverInterruptedTeamContinuations() // adopt a proven live wake; never replay an uncertain one
  startTeamReconciler() // status adoption must fence workers that were already busy before restart
  if (accountPools.enabled) {
    await accountPools.recover()
    accountPools.tick().catch(() => log('account pool monitoring unavailable; inspect registry/auth; no account fallback was attempted'))
    setInterval(() => accountPools.tick().catch(() =>
      log('account pool monitoring unavailable; inspect registry/auth; no account fallback was attempted')), 60000).unref?.()
    if (teamAccountMoves.enabled) {
      setInterval(() => teamAccountMoves.run().catch(error =>
        log('team account moves failed', String(error?.message || error))), 15000).unref?.()
    }
  }
  if (teamCompactions.enabled) {
    setInterval(() => teamCompactions.run().catch(error =>
      log('team compactions failed', String(error?.message || error))), 15000).unref?.()
  }
  selfUpdate('boot').catch(e => log('self-update error', String(e)))
})().catch(e => { log('BOOT FAILED', e); process.exit(1) })
