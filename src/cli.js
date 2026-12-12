#!/usr/bin/env node

import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { connectHostedProjectMemory, initializeProjectMemory, setDefaultSyncTarget } from './init.js';
import { preflightDocsReview } from './docs-review.js';
import { planDocsUpdate, renderDocsUpdatePlan } from './docs-update.js';
import { buildSessionBrief, resolveBriefRequest } from './brief.js';
import { generateLaneBrief, inspectLaneBrief } from './brief-lifecycle.js';
import { renderBrief } from './brief-render.js';
import { resolveConnectHostedCliOptions, resolveInitCliOptions } from './setup.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  allowSecretMatch,
  checkProjectMemorySecrets,
  renderSecretCheckSummary,
  renderSecretMatchLines,
  resolveSecretCheckSettings,
  SECRET_CHECK_ALLOW_FILE,
  SECRET_CHECK_NEXT_STEP,
  toPublicSecretCheckResult,
} from './secret-check.js';
import { shortRound, writeReadyMark } from './relay-mark.js';
import { defaultConfirm, describeListedReviewers, refuseInsideRelayTurn, runReviewRelay } from './review-relay.js';
import { dispatchAskRules, refuseGoInsideTurn, runDispatchGo, runDispatchRecover, runDispatchWait } from './dispatch.js';
import { resolveCheckRoot, runDispatchCheck } from './dispatch-check.js';
import { renderAskRulesReport, reportAskRules } from './claude-settings.js';
import { checkProjectSessionReview, closeProjectSession, continueProjectSession, inferToolingRootForMemoryRoot, listProjectSessions, readLaneEnvironment, rebuildActiveSessionIndex, renderLaneInventoryLines, resolveActiveLaneContext, startProjectSession, switchProjectSession, writeLaneMarkerForSession } from './session.js';
import { appendDecisionEntry, formatDecisionId, readNextDecisionId } from './decisions.js';
import { countPassesPastCap } from './review-log.js';
import { parseCheckValue, parseRoundCapValue, runReviewSettings } from './review-settings.js';
import { checkGroupedDecisionIndex, refreshGroupedDecisionIndex, resolveDefaultIndexGroupLabel } from './decision-index.js';
import { resolveLaneMarkerContext, resolveLaneSelection } from './lane-marker.js';
import { syncAgentInstructionFiles } from './generators/agent-files/index.js';
import { getProjectStatus, renderStatusText, toStatusJson } from './status.js';
import { refreshWorkflow } from './refresh-workflow.js';
import { inspectProjectCompatibility, formatCompatibilityWarnings } from './compatibility.js';
import { PACKAGE_VERSION } from './version.js';
import { demoteHosted, promoteHosted } from './mode-transition.js';
import { loginHosted } from './login.js';
import {
  credentialStoreKey,
  credentialStoreOptionsFrom,
  listSyncCredentials,
  removeSyncCredential,
  storeSyncCredential,
} from './credential-store.js';
import { canPromptSecret, promptSecret, readSecretFromStdin } from './secret-prompt.js';
import { resolveSyncBinding, readSyncTargets } from './sync-binding.js';
import { parseSimpleYaml } from './simple-yaml.js';
import {
  adoptRemoteHead,
  applyPullExport,
  bootstrapFromBundle,
  pullExportProjectMemory,
  pullPreviewProjectMemory,
  pushProjectMemory,
} from './sync.js';

export async function runCli(argv, io = createDefaultIo(), runtime = {}) {
  // D-419 item 8: inside a relayed builder turn, close, the relay, and the
  // hosted commands refuse here, at the entry point, however they were spelled.
  refuseInsideRelayTurn(argv[0], runtime.env ?? process.env);
  // D-424 item 7: every go command refuses inside a dispatched or relayed
  // builder turn, however it was spelled.
  refuseGoInsideTurn(argv, runtime.env ?? process.env);
  const parsed = parseCliArgs(argv);

  if (parsed.command === 'help') {
    io.stdout.write(`${usageText()}\n`);
    return 0;
  }

  if (parsed.command === 'version') {
    io.stdout.write(`${PACKAGE_VERSION}\n`);
    return 0;
  }

  if (parsed.command === 'init') {
    const initPlan = await resolveInitCliOptions(parsed.options, {
      cwd: runtime.cwd,
      io,
      runtime,
    });
    if (initPlan.existingProject) {
      return writeExistingInitProjectResult(io, initPlan.existingProject);
    }

    const result = await initializeProjectMemory({
      ...initPlan.initOptions,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    io.stdout.write(`Initialized VibeCompass project memory at ${result.rootDir}\n`);
    if (initPlan.placementPattern) {
      io.stdout.write(`Placement: ${initPlan.placementPattern}\n`);
    }
    io.stdout.write(`Wrote ${result.projectFilePath}\n`);
    if (result.gitignoreUpdated) {
      io.stdout.write(`Updated ${result.gitignorePath} to ignore state/ and sessions/active/\n`);
    } else {
      io.stdout.write(`${result.gitignorePath} already ignored state/ and sessions/active/\n`);
    }
    io.stdout.write(
      `Generated ${result.manifestPath} (${result.manifest.canonical.document_count} canonical docs, ${result.manifest.canonical.warning_count} warnings)\n`,
    );

    if (result.syncEnvVar) {
      const rootFlag = formatOptionalRootFlag(initPlan.initOptions.rootDir);
      io.stdout.write(`Hosted binding: configured for ${initPlan.initOptions.mode}\n`);
      io.stdout.write(`Next step: sign in with "vibecompass login${rootFlag}" (opens the dashboard and stores the sync token locally).\n`);
      if (initPlan.initOptions.mode === 'local-primary') {
        io.stdout.write(`Then run: vibecompass push${rootFlag}\n`);
        io.stdout.write(`Hosted docs-review: vibecompass docs-review --submit-hosted${rootFlag}\n`);
      } else if (initPlan.initOptions.mode === 'hosted-only') {
        io.stdout.write(`Hosted docs-review: vibecompass docs-review --submit-hosted${rootFlag}\n`);
      }
    } else if (initPlan.initOptions.mode === 'hosted-only') {
      io.stdout.write('Hosted-only projects need a hosted sync binding before hosted commands.\n');
      io.stdout.write('After creating a sync credential, rerun init with --force and --sync-api-url/--sync-project-id/--sync-credential-env-var, or add project.yaml.sync manually.\n');
    } else if (initPlan.initOptions.mode === 'local-primary') {
      io.stdout.write('Optional hosted setup later: vibecompass connect-hosted\n');
    }

    if (result.contextFilePath) {
      io.stdout.write(`Generated ${result.contextFilePath}\n`);
    }

    for (const filePath of result.scaffoldCreatedFiles) {
      if (filePath === result.contextFilePath) {
        continue;
      }
      io.stdout.write(`Created ${filePath}\n`);
    }

    for (const filePath of result.scaffoldSkippedFiles) {
      io.stdout.write(`Left existing ${filePath} untouched\n`);
    }

    if (initPlan.agentFileSyncPlan) {
      const agentFileSync = await syncAgentInstructionFiles({
        ...initPlan.agentFileSyncPlan,
        ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
      });
      writeAgentFileSyncResult(io, agentFileSync);
    }

    if (initPlan.sessionPlan) {
      const sessionResult = await startProjectSession({
        rootDir: initPlan.initOptions.rootDir,
        toolingRootDir: initPlan.initOptions.toolingRootDir,
        sessionId: initPlan.sessionPlan.sessionId,
        workingOn: initPlan.sessionPlan.workingOn,
        repos: initPlan.sessionPlan.repos,
        ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
      });
      io.stdout.write(`Started session ${sessionResult.sessionDate}-${sessionResult.sessionNumber}\n`);
      io.stdout.write(`Updated ${sessionResult.claudePath}\n`);
      io.stdout.write(`Created ${sessionResult.wipFilePath}\n`);
      io.stdout.write(`Created ${sessionResult.handoffFilePath}\n`);
      writeWarnings(io, sessionResult.warnings);
      writeAgentFileSyncResult(io, sessionResult.agentFileSync);
    }

    return 0;
  }

  if (parsed.command === 'start-session') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await startProjectSession({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
      // The dispatch check reads the caller's turn marker (pass 7, R7.1).
      env: runtime.env ?? process.env,
      ...(runtime.relayProcessTable ? { relayProcessTable: runtime.relayProcessTable } : {}),
    });
    io.stdout.write(`Started session ${result.sessionDate}-${result.sessionNumber}\n`);
    io.stdout.write(`Role: ${result.role}\n`);
    if (result.planTasks.length > 0) {
      io.stdout.write(`Plan tasks: ${result.planTasks.join(', ')}\n`);
    }
    io.stdout.write(`Updated ${result.claudePath}\n`);
    io.stdout.write(`Created ${result.wipFilePath}\n`);
    io.stdout.write(`Created ${result.handoffFilePath}\n`);
    if (result.gitBinding) {
      io.stdout.write(`Git binding: branch "${result.gitBinding.branch}"\n`);
      for (const repo of result.gitBinding.repos) {
        const location = repo.worktreePath ? ` at ${repo.worktreePath}` : '';
        io.stdout.write(`- ${repo.repoId}: ${repo.mode === 'reuse' ? 'reused existing branch' : 'created branch'}${location} (base ${repo.baseRevision.slice(0, 12)})\n`);
      }
      if (result.gitBinding.markerPath) {
        io.stdout.write(`Lane marker: ${result.gitBinding.markerPath}\n`);
        const firstWorktree = result.gitBinding.repos.find((repo) => repo.worktreePath);
        if (firstWorktree) {
          io.stdout.write(`Next: cd ${firstWorktree.worktreePath} — commands run from inside a worktree need no --root or --session (lane marker).\n`);
        }
      }
    }
    if (result.runtime) {
      io.stdout.write(`Runtime: port ${result.runtime.port}, temp dir ${result.runtime.tmpDir}\n`);
      io.stdout.write('Export into a shell with: eval "$(vibecompass lane-env)" (pass --session <lane-id> when multiple lanes are active; use --worktree for independently runnable same-repo lanes).\n'); // D-282
    }
    writeLifecycleBriefResult(io, result.brief);
    writeWarnings(io, result.warnings);
    writeAgentFileSyncResult(io, result.agentFileSync);
    return 0;
  }

  if (parsed.command === 'lane-env') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await readLaneEnvironment({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    if (parsed.options.json) {
      io.stdout.write(`${JSON.stringify({
        root_dir: result.rootDir,
        lane_id: result.sessionId,
        port: result.port,
        tmp_dir: result.tmpDir,
        env: result.env,
      }, null, 2)}\n`);
    } else {
      for (const [name, value] of Object.entries(result.env)) {
        io.stdout.write(`export ${name}=${shellQuoteSingle(value)}\n`);
      }
    }
    writeWarnings(io, result.warnings);
    return 0;
  }

  if (parsed.command === 'secret-check') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const cwd = runtime.cwd ? path.resolve(runtime.cwd) : process.cwd();
    // D-280 marker-aware root: an explicit --root wins, then the nearest
    // worktree lane marker, else .compass. The check needs no lane.
    const markerContext = await resolveLaneMarkerContext({ cwd, explicitRootDir: parsed.options.rootDir ?? null });
    const rootDir = markerContext.rootDir;
    writeWarnings(io, markerContext.warnings);
    if (parsed.options.allow) {
      const result = await allowSecretMatch({
        rootDir,
        target: parsed.options.allow,
        reason: parsed.options.reason,
        fingerprint: parsed.options.fingerprint,
      });
      const { record } = result;
      io.stdout.write(result.status === 'already-allowed'
        ? `Already allowed: ${record.path}:${record.line} ${record.rule} ${record.fingerprint} (${result.filePath})\n`
        : `Allowed ${record.path}:${record.line} ${record.rule} ${record.fingerprint} in ${result.filePath}\n`); // D-406
      if (result.status === 'allowed') {
        io.stdout.write(`Commit ${SECRET_CHECK_ALLOW_FILE} with the root. The record holds a hash of the match, never the match.\n`);
      }
      return 0;
    }
    const projectConfig = await readProjectConfigForSecretCheck(rootDir);
    const settings = resolveSecretCheckSettings(projectConfig?.metadata?.workflow?.secret_check);
    const result = await checkProjectMemorySecrets({ rootDir });
    if (parsed.options.json) {
      io.stdout.write(`${JSON.stringify(toPublicSecretCheckResult({ ...result, mode: settings.mode }), null, 2)}\n`);
    } else {
      io.stdout.write(renderSecretCheckText(result, settings.mode));
    }
    writeWarnings(io, [...settings.warnings, ...result.warnings]);
    return result.ok ? 0 : 1;
  }

  if (parsed.command === 'review-check') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await checkProjectSessionReview({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    if (parsed.options.json) {
      io.stdout.write(`${JSON.stringify(renderReviewCheckJson(result), null, 2)}\n`);
    } else {
      io.stdout.write(renderReviewCheckText(result));
    }
    writeWarnings(io, result.warnings);
    return result.ok ? 0 : 1;
  }

  if (parsed.command === 'review-relay') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await runReviewRelay({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    }, {
      io,
      env: runtime.env ?? process.env,
      confirm: runtime.confirm ?? defaultConfirm(io),
      platform: runtime.platform,
      table: runtime.relayProcessTable,
      supportedReviewerVersions: runtime.supportedReviewerVersions,
      supportedReviewerModels: runtime.supportedReviewerModels,
      userInfo: runtime.userInfo,
      signals: runtime.signals,
      // Test seams for the relay's own timing and failure paths.
      killGraceMs: runtime.relayKillGraceMs,
      groupSettleMs: runtime.relayGroupSettleMs,
      beforeStopSave: runtime.relayBeforeStopSave,
      onTurnRecord: runtime.relayOnTurnRecord,
    });
    return result.exitCode;
  }

  if (parsed.command === 'dispatch') {
    const { action } = parsed.options;
    if (action === 'ask-rules') {
      io.stdout.write(await renderAskRulesText({ ...parsed.options, ...(runtime.cwd ? { cwd: runtime.cwd } : {}) }, runtime.env ?? process.env));
      return 0;
    }
    if (action === 'check') {
      // D-431 item 1: read-only, so it runs anywhere and records nothing.
      const result = await runDispatchCheck({ ...parsed.options, ...(runtime.cwd ? { cwd: runtime.cwd } : {}) }, {
        env: runtime.env ?? process.env,
        platform: runtime.platform,
        supportedReviewerVersions: runtime.supportedReviewerVersions,
      });
      io.stdout.write(result.text);
      return result.exitCode;
    }
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const deps = {
      io,
      env: runtime.env ?? process.env,
      platform: runtime.platform,
      table: runtime.relayProcessTable,
      supportedReviewerVersions: runtime.supportedReviewerVersions,
      supportedReviewerModels: runtime.supportedReviewerModels,
      userInfo: runtime.userInfo,
      pollMs: runtime.dispatchPollMs,
      // A test seam for the recovery's serialization.
      hooks: runtime.dispatchHooks,
    };
    const options = { ...parsed.options, ...(runtime.cwd ? { cwd: runtime.cwd } : {}) };
    if (action === 'wait') return (await runDispatchWait(options, deps)).exitCode;
    if (action === 'recover') return (await runDispatchRecover(options, deps)).exitCode;
    return (await runDispatchGo(options, deps)).exitCode;
  }

  if (parsed.command === 'ready-for-review') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const context = await resolveActiveLaneContext({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    }, { purpose: 'mark ready for review' });
    const result = await writeReadyMark({
      rootDir: context.rootDir,
      laneId: context.sessionId,
      laneDir: context.laneDir,
      worktrees: context.metadata.worktrees ?? {},
      paths: parsed.options.paths ?? [],
      projectRepos: context.projectRepos,
      env: runtime.env ?? process.env,
    });
    if (parsed.options.json) {
      io.stdout.write(`${JSON.stringify({ root_dir: context.rootDir, lane_id: context.sessionId, ready_path: result.readyPath, ...result.mark, notes: result.notes }, null, 2)}\n`);
    } else {
      io.stdout.write(renderReadyMarkText(context, result));
    }
    writeWarnings(io, [...context.warnings, ...result.warnings]);
    return 0;
  }

  if (parsed.command === 'review-settings') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await runReviewSettings({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    if (parsed.options.json) {
      io.stdout.write(`${JSON.stringify({
        root_dir: result.rootDir,
        project_file: result.projectFilePath,
        check: result.check,
        check_source: result.checkSource, // D-433 item 2
        round_cap: result.roundCap,
        round_cap_source: result.roundCapSource,
        changed: result.changed,
        warnings: result.warnings,
      }, null, 2)}\n`);
    } else {
      io.stdout.write(renderReviewSettingsText(result));
    }
    writeWarnings(io, result.warnings);
    return 0;
  }

  if (parsed.command === 'connect-hosted') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const connectPlan = await resolveConnectHostedCliOptions(parsed.options, {
      cwd: runtime.cwd,
      io,
      runtime,
    });
    const result = await connectHostedProjectMemory({
      ...connectPlan,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    io.stdout.write(`Connected hosted VibeCompass for ${result.mode}\n`);
    if (result.modeChanged) {
      io.stdout.write(`Project mode: ${result.previousMode} -> ${result.mode}\n`);
    }
    io.stdout.write(`Updated ${result.projectFilePath}\n`);
    if (result.syncTarget) {
      io.stdout.write(`Sync target: ${result.syncTarget.name} (default: ${result.syncTarget.defaultTarget})\n`);
      io.stdout.write(`Select per command with --sync-target ${result.syncTarget.name}, or switch the default with: vibecompass sync-target ${result.syncTarget.name}\n`);
    }
    const capture = await captureSyncTokenAfterConnect(io, runtime, {
      binding: {
        apiUrl: connectPlan.sync.apiUrl,
        projectId: connectPlan.sync.projectId,
        credentialEnvVar: result.syncEnvVar,
        target: result.syncTarget?.name ?? null,
      },
      rootDir: parsed.options.rootDir,
      tokenStdin: Boolean(parsed.options.tokenStdin),
      noStore: Boolean(parsed.options.noStore),
      credentialStore: parsed.options.credentialStore,
      rootFlag: formatOptionalRootFlag(parsed.options.rootDir),
    });
    if (capture?.viaLogin) {
      return 0;
    }
    if (result.mode === 'local-primary') {
      io.stdout.write('Then run: vibecompass push\n');
      io.stdout.write('Hosted docs-review: vibecompass docs-review --submit-hosted\n');
    } else {
      io.stdout.write('Hosted docs-review: vibecompass docs-review --submit-hosted\n');
    }
    return 0;
  }

  if (parsed.command === 'login') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await loginHosted(parsed.options, {
      cwd: runtime.cwd,
      env: runtime.env,
      io,
      runtime,
    });
    writeLoginResult(io, result);
    return 0;
  }

  if (parsed.command === 'sync-credential') {
    return runSyncCredentialCommand(io, runtime, parsed.options);
  }

  if (parsed.command === 'sync-target') {
    const result = await setDefaultSyncTarget({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    if (parsed.options.targetName) {
      io.stdout.write(
        result.changed
          ? `Default sync target set to ${result.defaultTarget}\n`
          : `Default sync target already ${result.defaultTarget}\n`,
      );
      io.stdout.write(`Updated ${result.projectFilePath}\n`);
    } else {
      io.stdout.write(`Default sync target: ${result.defaultTarget ?? '(none)'}\n`);
    }
    for (const [name, target] of Object.entries(result.targets)) {
      const marker = name === result.defaultTarget ? '*' : ' ';
      io.stdout.write(`${marker} ${name}: ${target.api_url} (project ${target.project_id}, env ${target.credential_env_var})\n`);
    }
    return 0;
  }

  if (parsed.command === 'status') {
    const result = await getProjectStatus({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    if (parsed.options.json) {
      io.stdout.write(`${JSON.stringify(toStatusJson(result), null, 2)}\n`);
    } else {
      io.stdout.write(renderStatusText(result));
    }
    return 0;
  }

  if (parsed.command === 'refresh-workflow') {
    const result = await refreshWorkflow({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    writeRefreshWorkflowResult(io, result);
    return 0;
  }

  if (parsed.command === 'docs-update') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await planDocsUpdate({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    if (parsed.options.json) {
      io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      io.stdout.write(renderDocsUpdatePlan(result));
    }
    return 0;
  }

  if (parsed.command === 'brief' && (parsed.options.write || parsed.options.check)) {
    // Lane brief (D-364): --write regenerates the lane's brief.md under the
    // lane root's lock; --check reports its freshness and writes nothing. A
    // --source-root is only ever read.
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const cwd = runtime.cwd ? path.resolve(runtime.cwd) : process.cwd();
    const request = await resolveBriefRequest({
      rootDir: parsed.options.rootDir,
      sessionId: parsed.options.sessionId,
      cwd,
    });
    if (!request.laneId) {
      throw new Error(`brief ${parsed.options.write ? '--write' : '--check'} needs an active lane: pass --session <lane-id>, or run it from a lane worktree.`);
    }
    const sourceRootDir = parsed.options.sourceRootDir ? path.resolve(cwd, parsed.options.sourceRootDir) : undefined;
    if (parsed.options.check) {
      const inspection = await inspectLaneBrief({
        rootDir: request.rootDir,
        laneId: request.laneId,
        sourceRootDir,
        sourceSessionId: parsed.options.sourceSessionId,
      });
      if (parsed.options.json) {
        io.stdout.write(`${JSON.stringify({
          lane_id: request.laneId,
          path: inspection.path,
          exists: inspection.exists,
          stale: inspection.stale,
          reasons: inspection.reasons,
          status: inspection.status,
          generated_at: inspection.generatedAt,
        }, null, 2)}\n`);
      } else {
        const state = !inspection.exists ? 'missing' : inspection.stale ? 'stale' : 'current';
        io.stdout.write(`Brief: ${state}${inspection.status ? ` (status ${inspection.status}${inspection.generatedAt ? `, generated ${inspection.generatedAt}` : ''})` : ''} — ${inspection.path}\n`);
        for (const reason of inspection.exists ? inspection.reasons : []) {
          io.stdout.write(`- ${reason}\n`);
        }
      }
      writeWarnings(io, request.warnings);
      return 0;
    }

    const generated = await generateLaneBrief({
      rootDir: request.rootDir,
      laneId: request.laneId,
      sourceRootDir,
      sourceSessionId: parsed.options.sourceSessionId,
      ...(parsed.options.budget !== undefined ? { budget: parsed.options.budget } : {}),
    });
    if (parsed.options.json) {
      io.stdout.write(`${JSON.stringify({ lane_id: request.laneId, ...generated }, null, 2)}\n`);
    } else {
      const from = generated.source?.adapter ? ` from ${generated.source.root_dir}` : '';
      io.stdout.write(`Brief: ${generated.status}${generated.state === 'written' ? '' : ` (${generated.state}: ${generated.reason})`} — wrote ${generated.path}${from}\n`);
    }
    writeWarnings(io, [...request.warnings, ...generated.warnings]);
    return generated.state === 'written' ? 0 : 1;
  }

  if (parsed.command === 'brief') {
    // Strictly read-only (plan task A3): no manifest refresh, state write,
    // lane write, or agent-file sync, so it is safe against a legacy root.
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const request = await resolveBriefRequest({
      rootDir: parsed.options.rootDir,
      sessionId: parsed.options.sessionId,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    const result = await buildSessionBrief({
      rootDir: request.rootDir,
      laneId: request.laneId,
      task: parsed.options.task,
      files: parsed.options.files,
      featureSlugs: parsed.options.featureSlugs,
      claims: parsed.options.claims,
      budget: parsed.options.budget,
    });
    const markdown = renderBrief(result);
    if (parsed.options.json) {
      io.stdout.write(`${JSON.stringify({ ...result, lane_source: request.laneSource, cli_warnings: request.warnings, markdown }, null, 2)}\n`);
    } else {
      io.stdout.write(markdown);
    }
    writeWarnings(io, request.warnings);
    return 0;
  }

  if (parsed.command === 'close-session' || parsed.command === 'end-session') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await closeProjectSession({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
      // A dispatched close go's turn is known by its marker (D-425 item 11).
      env: runtime.env ?? process.env,
      ...(runtime.relayProcessTable ? { relayProcessTable: runtime.relayProcessTable } : {}),
    });
    io.stdout.write(`Closed session ${result.sessionDate}-${result.sessionNumber}\n`);
    io.stdout.write(`Wrote ${result.sessionFilePath}\n`);
    if (result.sessionFileNameShortened) {
      // D-411 item 2
      io.stdout.write('The title was shortened to 80 characters in the note\'s file name; the note\'s heading keeps the whole title.\n');
    }
    io.stdout.write(`Updated ${result.claudePath}\n`);
    io.stdout.write(`Review check: ${result.review.checkLine}\n`); // D-394
    if (result.secretCheck) {
      io.stdout.write(`Secret check: ${result.secretCheck.ran ? result.secretCheck.line : result.secretCheck.error ? 'could not run (see the warning)' : 'off (metadata.workflow.secret_check)'}\n`); // D-406
    }
    if (result.planTasks.length > 0) {
      // D-395: the note records the links; ticking stays with the plan's
      // author, once the work is merged and verified.
      io.stdout.write('Plan tasks: the note\'s ## Plan tasks lists the tasks this lane linked. close-session ticks nothing: tick each one in its plan once its work is merged and verified, or annotate it:\n'); // D-395
      for (const ref of result.planTasks) {
        io.stdout.write(`- ${ref}\n`);
      }
    }
    writeWorktreeCleanupResult(io, result.worktreeCleanup);
    writeRuntimeCleanupResult(io, result.runtimeCleanup);
    if (result.docsUpdatePlan) {
      io.stdout.write(renderDocsUpdatePlan(result.docsUpdatePlan));
    }
    writeDocumentMaintenanceCheckpoint(io, result.documentMaintenance);
    if (result.workflowGuidance.length > 0) {
      io.stdout.write('Workflow guidance:\n');
      for (const item of result.workflowGuidance) {
        io.stdout.write(`- ${item}\n`);
      }
    }
    writeWarnings(io, result.warnings);
    writeAgentFileSyncResult(io, result.agentFileSync);
    return 0;
  }

  if (parsed.command === 'continue-session') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await continueProjectSession({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    if (parsed.options.json) {
      const { manifest: _manifest, docsUpdatePlan: _plan, agentFileSync, ...json } = result;
      io.stdout.write(`${JSON.stringify({ ...json, agentFileSync: agentFileSync?.results ?? [] }, null, 2)}\n`);
      writeWarnings(io, result.warnings);
      return 0;
    }
    {
      // Text mode.
      io.stdout.write(`Continued lane ${result.sessionId} (session ${result.sessionDate}-${result.sessionNumber}, resume #${result.resumeCount}${result.laneAgeDays != null ? `, opened ${result.laneAgeDays} day${result.laneAgeDays === 1 ? '' : 's'} ago` : ''}; selected via ${result.selectionSource})\n`);
      io.stdout.write(`Working on: ${result.workingOn}${result.workingOnUpdated ? ' (updated)' : ''}\n`);
      // D-392: the lane resumes in its recorded role, so say which.
      io.stdout.write(result.role === 'project-manager'
        ? 'Role: project-manager — resume as project manager: change canonical memory only in this lane, write no product code, and leave other lanes\' scratch alone.\n' // D-392
        : `Role: ${result.role}\n`);
      if (result.planTasks.length > 0) {
        const added = new Set(result.planTasksAdded);
        io.stdout.write(`Plan tasks: ${result.planTasks.map((ref) => (added.has(ref) ? `${ref} (added)` : ref)).join(', ')}\n`);
      }
      io.stdout.write(`Updated ${result.claudePath}\n`);
      io.stdout.write('Read next:\n');
      io.stdout.write(`- ${result.wipFilePath}\n`);
      io.stdout.write(`- ${result.handoffFilePath}\n`);
      if (result.brief?.path && result.brief.state !== 'off' && !(result.brief.state === 'failed' && !result.brief.status)) {
        io.stdout.write(`- ${result.brief.path} (session brief — read before planning)\n`);
      }
      if (result.latestFinalizedSessionPath) {
        io.stdout.write(`- ${result.latestFinalizedSessionPath} (latest finalized note)\n`);
      }
      if (result.gitBinding) {
        const worktreeRepos = Object.keys(result.gitBinding.worktrees);
        io.stdout.write(`Git binding: branch "${result.gitBinding.branch}"${worktreeRepos.length > 0 ? ` with worktrees for ${worktreeRepos.join(', ')} under ${result.gitBinding.worktreeContainer}` : ' (no worktrees)'}\n`);
      }
      if (result.runtime) {
        io.stdout.write(`Runtime: port ${result.runtime.port}, temp dir ${result.runtime.tmpDir}\n`);
        io.stdout.write(`Export into a shell with: eval "$(vibecompass lane-env${result.otherLanes.length > 0 ? ` --session ${result.sessionId}` : ''})".\n`); // D-282
      }
      if (result.otherLanes.length > 0) {
        io.stdout.write(`Other active lanes (${result.otherLanes.length}) — pass --session ${result.sessionId} to lane-scoped commands, or run them from this lane's worktree:\n`);
        for (const lane of result.otherLanes) {
          io.stdout.write(`- ${lane.id}: ${lane.workingOn ?? 'No summary recorded'}\n`);
        }
      }
      writeLifecycleBriefResult(io, result.brief);
    }
    writeWarnings(io, result.warnings);
    writeAgentFileSyncResult(io, result.agentFileSync);
    return 0;
  }

  if (parsed.command === 'list-sessions') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await listProjectSessions({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    if (parsed.options.json) {
      io.stdout.write(`${JSON.stringify({ root_dir: result.rootDir, ...result.inventory }, null, 2)}\n`);
      return 0;
    }
    for (const line of renderLaneInventoryLines(result.inventory)) {
      io.stdout.write(`${line}\n`);
    }
    if (result.inventory.lanes.length > 1) {
      io.stdout.write('Multiple lanes are active: resume one with `vibecompass continue-session <lane-id>`; the current hint is not a selection.\n'); // D-277, D-353
    } else if (result.inventory.lanes.length === 1) {
      io.stdout.write(`Resume with \`vibecompass continue-session\` (single active lane resolves implicitly).\n`); // D-353
    }
    return 0;
  }

  if (parsed.command === 'switch-session') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await switchProjectSession({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    io.stdout.write(`Current session lane: ${result.current}\n`);
    io.stdout.write(`Updated ${result.claudePath}\n`);
    writeWarnings(io, result.warnings);
    writeAgentFileSyncResult(io, result.agentFileSync);
    return 0;
  }

  if (parsed.command === 'sync-agents') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await syncAgentInstructionFiles({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    writeAgentFileSyncResult(io, result);
    return 0;
  }

  if (parsed.command === 'docs-review') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await preflightDocsReview({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    }, {
      io,
      env: runtime.env,
      runtime,
    });
    io.stdout.write(`Docs-review: ${result.status}\n`);
    if (result.llm) {
      io.stdout.write(`LLM: ${result.llm}\n`);
    }
    if (result.model) {
      io.stdout.write(`Model: ${result.model}\n`);
    }
    if (result.runtime) {
      io.stdout.write(`Runtime: ${result.runtime.provider}\n`);
    }
    if (result.hosted) {
      io.stdout.write(`Hosted run: ${result.hosted.run_id}\n`);
      if (result.hosted.phase) {
        io.stdout.write(`Hosted phase: ${result.hosted.phase}\n`);
      }
    }
    if (result.localReview) {
      io.stdout.write(`Local review output: ${result.localReview.output_path}\n`);
    }
    if (result.sourceInventory) {
      io.stdout.write(`Source inventory: ${result.sourceInventory.summary.item_count} items`);
      if (result.sourceInventory.summary.warning_count > 0) {
        io.stdout.write(` (${result.sourceInventory.summary.warning_count} warnings)`);
      }
      io.stdout.write('\n');
    }
    if (result.rebuild) {
      io.stdout.write(`Rebuild scope: ${result.rebuild.scope_path}\n`);
      io.stdout.write(`Stale policy: ${result.rebuild.stale_policy}\n`);
      io.stdout.write(`Architecture docs: ${result.rebuild.architecture_doc_count}\n`);
      for (const entry of result.rebuild.architecture_docs) {
        io.stdout.write(`- ${entry.path} (${entry.action}${entry.archive_path ? ` -> ${entry.archive_path}` : ''})\n`);
      }
    }
    if (result.applied) {
      io.stdout.write(`Applied architecture docs: ${result.applied.architecture_docs.length}\n`);
      for (const entry of result.applied.architecture_docs) {
        io.stdout.write(`- ${entry.path} (${entry.status})\n`);
      }
      if (result.applied.coverage) {
        io.stdout.write(`Applied coverage plan: ${result.applied.coverage.area_count} areas`);
        if (typeof result.applied.coverage.coverage_score === 'number') {
          io.stdout.write(` (${Math.round(result.applied.coverage.coverage_score * 100)}% accepted)`);
        }
        io.stdout.write('\n');
      }
      if (Array.isArray(result.applied.decision_candidates) && result.applied.decision_candidates.length > 0) {
        io.stdout.write(`Applied decision recommendations: ${result.applied.decision_candidates.length}\n`);
        for (const entry of result.applied.decision_candidates) {
          io.stdout.write(`- D-${String(entry.decision_id).padStart(3, '0')}: ${entry.title} (${entry.target_path})\n`);
        }
      }
    }
    if (result.appliedDecisionArtifact) {
      io.stdout.write(`Applied decision artifact: ${result.appliedDecisionArtifact.artifact_id}\n`);
      io.stdout.write(`Decision: D-${String(result.appliedDecisionArtifact.decision_id).padStart(3, '0')}\n`);
      io.stdout.write(`Target: ${result.appliedDecisionArtifact.target_path}\n`);
    }
    writeWarnings(io, result.warnings);
    if (result.recorded !== false) {
      io.stdout.write(`Recorded ${result.statePath}\n`);
    }
    io.stdout.write(`${result.message}\n`);
    if (result.reviewPrompt) {
      io.stdout.write('Architecture review prompt:\n');
      io.stdout.write(`${result.reviewPrompt}\n`);
    }
    return 0;
  }

  if (parsed.command === 'push') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    let result;
    try {
      result = await pushProjectMemory(parsed.options, {
        cwd: runtime.cwd,
        env: runtime.env,
        runtime,
      });
    } catch (error) {
      // D-406 item 4: a push that fails after the check still prints its report.
      if (error?.secretCheck) writePushSecretCheck(io, error.secretCheck, { failed: true });
      throw error;
    }
    writePushSecretCheck(io, result.secretCheck);
    io.stdout.write(`Push: ${result.status}\n`);
    io.stdout.write(`Remote revision: ${result.remoteRevisionId}\n`);
    io.stdout.write(`Run: ${result.runId}\n`);
    if (result.appliedProposalIds.length > 0) {
      io.stdout.write(`Applied proposals: ${result.appliedProposalIds.join(', ')}\n`);
    }
    if (result.staleProposalIds.length > 0) {
      io.stdout.write(`Stale proposals: ${result.staleProposalIds.join(', ')}\n`);
    }
    for (const warning of result.warnings) {
      const where = warning.path ? ` (${warning.path})` : '';
      const cut = warning.message_truncated ? ' [shortened]' : '';
      io.stdout.write(`Note: ${warning.code}${where}: ${warning.message}${cut}\n`);
    }
    if (result.detailsIncomplete) {
      const missing = result.detailsIncomplete;
      const parts = [
        missing.warnings ? `${missing.warnings} warning${missing.warnings === 1 ? '' : 's'}` : null,
        missing.cutWarnings ? `the full text of ${missing.cutWarnings} shortened warning${missing.cutWarnings === 1 ? '' : 's'}` : null,
        missing.applied_proposal_ids ? `${missing.applied_proposal_ids} applied proposal id${missing.applied_proposal_ids === 1 ? '' : 's'}` : null,
        missing.stale_proposal_ids ? `${missing.stale_proposal_ids} stale proposal id${missing.stale_proposal_ids === 1 ? '' : 's'}` : null,
      ].filter(Boolean);
      io.stdout.write(`Details incomplete: couldn't fetch ${parts.join(', ')}; they're stored with run ${missing.runId}. The push itself succeeded.\n`);
    }
    io.stdout.write(`Recorded ${result.manifestPath}\n`);
    io.stdout.write(`${result.message}\n`);
    return 0;
  }

  if (parsed.command === 'promote-hosted' || parsed.command === 'demote-hosted') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const run = parsed.command === 'promote-hosted' ? promoteHosted : demoteHosted;
    let secretCheckPrinted = false;
    let result;
    try {
      result = await run(parsed.options, {
        cwd: runtime.cwd,
        env: runtime.env,
        runtime,
        // promote-hosted's baseline push ran the secret check: print it as push
        // does, as soon as the upload is done, so a later failure can't hide it.
        onBaselineSecretCheck: (secretCheck) => {
          secretCheckPrinted = true;
          writePushSecretCheck(io, secretCheck);
        },
      });
    } catch (error) {
      // A baseline push that failed after its check still prints the report.
      if (!secretCheckPrinted && error?.secretCheck) writePushSecretCheck(io, error.secretCheck, { failed: true });
      throw error;
    }
    io.stdout.write(`Mode transition: ${result.status}\n`);
    if (result.completeness) {
      io.stdout.write(`Carries over: ${result.completeness.carries_over}\n`);
      for (const [kind, total] of Object.entries(result.completeness.documents_by_kind ?? {})) {
        io.stdout.write(`  ${kind}: ${total}\n`);
      }
      io.stdout.write('Does not carry over:\n');
      for (const item of result.completeness.does_not_carry_over ?? []) {
        io.stdout.write(`  - ${item}\n`);
      }
    }
    for (const warning of result.warnings) {
      io.stdout.write(`Note: ${warning}\n`);
    }
    io.stdout.write(`${result.message}\n`);
    return 0;
  }

  if (parsed.command === 'sync-adopt') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await adoptRemoteHead(parsed.options, {
      cwd: runtime.cwd,
      env: runtime.env,
      runtime,
    });
    io.stdout.write(`Sync adopt: ${result.status}\n`);
    io.stdout.write(`Adopted head: ${result.remoteRevisionId}\n`);
    io.stdout.write(`Recorded ${result.manifestPath}\n`);
    for (const warning of result.warnings) {
      io.stdout.write(`Warning: ${warning}\n`);
    }
    io.stdout.write(`${result.message}\n`);
    return 0;
  }

  if (parsed.command === 'bootstrap') {
    const result = await bootstrapFromBundle(parsed.options, {
      cwd: runtime.cwd,
      env: runtime.env,
      runtime,
    });
    io.stdout.write(`Bootstrap: ${result.status}\n`);
    io.stdout.write(`Root: ${result.rootDir}\n`);
    io.stdout.write(`Documents: ${result.documentCount}\n`);
    if (result.mode) {
      io.stdout.write(`Mode: ${result.mode}\n`);
    }
    if (result.manifestPath) {
      io.stdout.write(`Recorded ${result.manifestPath}\n`);
    }
    for (const warning of result.warnings) {
      io.stdout.write(`Warning: ${warning}\n`);
    }
    io.stdout.write(`${result.message}\n`);
    return 0;
  }

  if (parsed.command === 'pull-preview') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await pullPreviewProjectMemory(parsed.options, {
      cwd: runtime.cwd,
      env: runtime.env,
      runtime,
    });
    io.stdout.write(`Pull-preview: ${result.status}\n`);
    io.stdout.write(`Preview token: ${result.previewToken}\n`);
    io.stdout.write(`Pending proposals: ${result.proposals.length}\n`);
    for (const proposal of result.proposals) {
      io.stdout.write(`- ${proposal.proposal_id}: ${proposal.summary}\n`);
    }
    if (result.conflicts.length > 0) {
      io.stdout.write(`Conflicts: ${result.conflicts.length}\n`);
      for (const conflict of result.conflicts) {
        io.stdout.write(`- ${conflict.code}: ${conflict.message}\n`);
      }
    }
    writeWarnings(io, result.warnings.map((warning) => `${warning.code}: ${warning.message}`));
    io.stdout.write(`Recorded ${result.manifestPath}\n`);
    io.stdout.write(`${result.message}\n`);
    return 0;
  }

  if (parsed.command === 'pull-export') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await pullExportProjectMemory(parsed.options, {
      cwd: runtime.cwd,
      env: runtime.env,
      runtime,
    });
    io.stdout.write(`Pull-export: ${result.status}\n`);
    io.stdout.write(`Run: ${result.runId}\n`);
    io.stdout.write(`Proposal IDs: ${result.proposalIds.join(', ')}\n`);
    io.stdout.write(`Operations: ${result.operationCount}\n`);
    io.stdout.write(`Wrote ${result.outputPath}\n`);
    io.stdout.write(`${result.message}\n`);
    return 0;
  }

  if (parsed.command === 'apply-export') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await applyPullExport(parsed.options, {
      cwd: runtime.cwd,
      env: runtime.env,
      runtime,
    });
    io.stdout.write(`Apply-export: ${result.status}\n`);
    for (const entry of result.applied) {
      io.stdout.write(`- ${entry.path} (${entry.status})\n`);
    }
    io.stdout.write(`Recorded ${result.outputPath}\n`);
    io.stdout.write(`${result.message}\n`);
    return 0;
  }

  if (parsed.command === 'rebuild-active-index') {
    const result = await rebuildActiveSessionIndex({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    if (result.removed) {
      io.stdout.write('No active lanes; removed sessions/active/index.yaml.\n');
    } else {
      io.stdout.write(`Rebuilt ${result.indexPath}\n`);
      io.stdout.write(`Current lane: ${result.current}\n`);
      for (const lane of result.lanes) {
        io.stdout.write(`- ${lane.id}${lane.workingOn ? `: ${lane.workingOn}` : ''}\n`);
      }
    }
    return 0;
  }

  if (parsed.command === 'write-lane-marker') {
    await writeCompatibilityPreflightWarnings(io, parsed.options, runtime);
    const result = await writeLaneMarkerForSession({
      ...parsed.options,
      ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
    });
    io.stdout.write(`Wrote lane marker for "${result.sessionId}" at ${result.markerPath}\n`);
    io.stdout.write(`Recorded the marker in the lane's session.yaml (token-matched removal at close-session).\n`);
    writeWarnings(io, result.warnings);
    return 0;
  }

  if (parsed.command === 'append-decision') {
    const cwd = runtime.cwd ? path.resolve(runtime.cwd) : process.cwd();
    if (!parsed.options.entryPath) {
      throw new Error('append-decision requires --entry <staged-entry-file>.');
    }
    // D-280 marker-aware root: an explicit --root wins, else the nearest
    // worktree lane marker supplies the root, so a builder appending a
    // decision mid-lane from inside a worktree needs neither --root nor
    // --session (matching lane-env / close-session).
    const markerContext = await resolveDecisionCommandContext(cwd, parsed.options);
    const rootDir = markerContext.rootDir;
    const entryContent = await readFile(path.resolve(cwd, parsed.options.entryPath), 'utf8');
    // D-283: refresh the grouped index when a group label is determinable —
    // explicit --group wins, else the resolvable lane context labels the
    // group. With neither, the append keeps the hand-refresh reminder.
    const labelResult = parsed.options.groupLabel
      ? { label: parsed.options.groupLabel, warnings: [] }
      : await resolveIndexGroupLabelSafely({ rootDir, cwd, sessionId: parsed.options.sessionId ?? null, marker: markerContext.marker });
    const groupLabel = labelResult.label;
    const result = await appendDecisionEntry({
      rootDir,
      target: parsed.options.target,
      entryContent,
      ...(groupLabel
        ? { indexRefresher: () => refreshGroupedDecisionIndex({ rootDir, groupLabel }) }
        : {}),
    });
    io.stdout.write(`Appended ${formatDecisionId(result.decisionId)} to ${result.targetPath}\n`);
    for (const warning of uniqueStrings([...markerContext.warnings, ...labelResult.warnings, ...result.warnings])) {
      io.stdout.write(`Warning: ${warning}\n`);
    }
    io.stdout.write(`${result.indexReminder}\n`);
    return 0;
  }

  if (parsed.command === 'refresh-decision-index') {
    const cwd = runtime.cwd ? path.resolve(runtime.cwd) : process.cwd();
    // D-280 marker-aware root, matching lane-env / close-session, so the
    // command works from inside a provisioned worktree with no flags.
    const markerContext = await resolveDecisionCommandContext(cwd, parsed.options);
    const rootDir = markerContext.rootDir;

    if (parsed.options.check) {
      const result = await checkGroupedDecisionIndex({ rootDir });
      writeWarnings(io, markerContext.warnings);
      if (result.ok) {
        io.stdout.write(
          `Grouped decision index check: clean (${result.stats.rowCount} rows in ${result.stats.groupCount} groups; ${result.stats.decisionCount} canonical decisions)\n`,
        );
        return 0;
      }
      io.stderr.write(`Grouped decision index check failed for ${result.indexPath}:\n`);
      for (const problem of result.problems) {
        io.stderr.write(`- ${problem}\n`);
      }
      return 1;
    }

    // Resolve the group label tolerantly: a no-op refresh (nothing missing)
    // must not fail just because 2+ lanes are active with no marker/--session.
    // The label is only load-bearing when rows are actually missing, and
    // refreshGroupedDecisionIndex raises the actionable "pass --group" problem
    // in exactly that case.
    const labelResult = parsed.options.groupLabel
      ? { label: parsed.options.groupLabel, warnings: [] }
      : await resolveIndexGroupLabelSafely({ rootDir, cwd, sessionId: parsed.options.sessionId ?? null, marker: markerContext.marker });
    const result = await refreshGroupedDecisionIndex({ rootDir, groupLabel: labelResult.label });
    writeWarnings(io, uniqueStrings([...markerContext.warnings, ...labelResult.warnings, ...result.warnings]));
    if (result.problems.length > 0) {
      io.stderr.write(`Grouped decision index refresh refused for ${result.indexPath} (fail-closed):\n`); // D-283
      for (const problem of result.problems) {
        io.stderr.write(`- ${problem}\n`);
      }
      return 1;
    }
    if (result.upToDate) {
      io.stdout.write(`decisions/INDEX.md is up to date (nothing missing).\n`);
    } else {
      io.stdout.write(`Refreshed ${result.indexPath} (structure-preserving)\n`); // D-283
      io.stdout.write(`Added under "## ${result.groupLabel}":\n`);
      for (const decision of result.added) {
        io.stdout.write(`- ${formatDecisionId(decision.id)} | ${decision.title} | ${decision.domain}.md\n`);
      }
    }
    return 0;
  }

  if (parsed.command === 'next-decision-id') {
    const cwd = runtime.cwd ? path.resolve(runtime.cwd) : process.cwd();
    const rootDir = path.resolve(cwd, parsed.options.rootDir ?? '.compass');
    const nextId = await readNextDecisionId(rootDir);
    io.stdout.write(`Advisory next decision ID: ${formatDecisionId(nextId)}\n`);
    io.stdout.write(
      'Allocation happens at write time under the memory-root lock. Use `vibecompass append-decision`, or re-read the log immediately before appending by hand.\n', // D-276
    );
    return 0;
  }

  throw new Error(`Unknown command "${parsed.command}".`);
}

export function parseCliArgs(argv) {
  const [command, ...rest] = argv;

  if (!command || command === 'help' || command === '--help' || command === '-h') {
    return { command: 'help' };
  }

  if (command === 'version' || command === '--version' || command === '-v') {
    return { command: 'version' };
  }

  if (command !== 'init') {
    if (command === 'start-session') {
      return parseStartSessionArgs(rest);
    }

    if (command === 'connect-hosted') {
      return parseConnectHostedArgs(rest);
    }

    if (command === 'sync-target') {
      return parseSyncTargetArgs(rest);
    }

    if (command === 'login') {
      return parseLoginArgs(rest);
    }

    if (command === 'sync-credential') {
      return parseSyncCredentialArgs(rest);
    }

    if (command === 'status') {
      return parseStatusArgs(rest);
    }

    if (command === 'refresh-workflow') {
      return parseRefreshWorkflowArgs(rest);
    }

    if (command === 'docs-update') {
      return parseDocsUpdateArgs(rest);
    }

    if (command === 'brief') {
      return parseBriefArgs(rest);
    }

    if (command === 'close-session' || command === 'end-session') {
      return parseCloseSessionArgs(rest);
    }

    if (command === 'list-sessions') {
      return parseListSessionsArgs(rest);
    }

    if (command === 'continue-session') {
      return parseContinueSessionArgs(rest);
    }

    if (command === 'switch-session') {
      return parseSwitchSessionArgs(rest);
    }

    if (command === 'rebuild-active-index') {
      return parseRebuildActiveIndexArgs(rest);
    }

    if (command === 'write-lane-marker') {
      return parseWriteLaneMarkerArgs(rest);
    }

    if (command === 'lane-env') {
      return parseLaneEnvArgs(rest);
    }

    if (command === 'review-check') {
      return parseReviewCheckArgs(rest);
    }

    if (command === 'review-settings') {
      return parseReviewSettingsArgs(rest);
    }

    if (command === 'ready-for-review') {
      return parseReadyForReviewArgs(rest);
    }

    if (command === 'review-relay') {
      return parseReviewRelayArgs(rest);
    }

    if (command === 'dispatch') {
      return parseDispatchArgs(rest);
    }

    if (command === 'secret-check') {
      return parseSecretCheckArgs(rest);
    }

    if (command === 'append-decision') {
      return parseAppendDecisionArgs(rest);
    }

    if (command === 'refresh-decision-index') {
      return parseRefreshDecisionIndexArgs(rest);
    }

    if (command === 'next-decision-id') {
      return parseNextDecisionIdArgs(rest);
    }

    if (command === 'sync-agents') {
      return parseSyncAgentsArgs(rest);
    }

    if (command === 'docs-review') {
      return parseDocsReviewArgs(rest);
    }

    if (command === 'push') {
      return parsePushArgs(rest);
    }

    if (command === 'promote-hosted' || command === 'demote-hosted') {
      return parseModeTransitionArgs(command, rest);
    }

    if (command === 'sync-adopt') {
      return parseSyncAdoptArgs(rest);
    }

    if (command === 'bootstrap') {
      return parseBootstrapArgs(rest);
    }

    if (command === 'pull-preview') {
      return parsePullPreviewArgs(rest);
    }

    if (command === 'pull-export') {
      return parsePullExportArgs(rest);
    }

    if (command === 'apply-export') {
      return parseApplyExportArgs(rest);
    }

    return { command };
  }

  const parsed = {
    repos: [],
    repoBranches: new Map(),
  };

  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];

    if (token === '--force') {
      parsed.force = true;
      continue;
    }

    if (token === '--replace-active-lanes') {
      parsed.replaceActiveLanes = true;
      continue;
    }

    if (token === '--guided') {
      parsed.guided = true;
      continue;
    }

    if (token === '--with-workflow') {
      parsed.withWorkflow = true;
      continue;
    }

    if (token === '--with-claude') {
      parsed.withClaude = true;
      continue;
    }

    if (token === '--with-agents') {
      parsed.withAgents = true;
      continue;
    }

    if (token === '--adopt-existing-agent-files') {
      parsed.adoptExistingAgentFiles = true;
      continue;
    }

    if (token === '--start-session') {
      parsed.startSession = true;
      continue;
    }

    if (token === '--close-session-git-publish') {
      parsed.closeSessionGitPublish = true;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = rest[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--tooling-root':
        parsed.toolingRootDir = value;
        break;
      case '--name':
        parsed.name = value;
        break;
      case '--slug':
        parsed.slug = value;
        break;
      case '--description':
        parsed.description = value;
        break;
      case '--placement':
        parsed.placementPattern = value;
        break;
      case '--mode':
        parsed.mode = value;
        break;
      case '--repo': {
        const [id, remote] = splitAssignment(value, '--repo');
        parsed.repos.push({ id, remote });
        break;
      }
      case '--repo-local': {
        const [id, repoPath] = splitAssignment(value, '--repo-local');
        parsed.repos.push({ id, source: 'local', path: repoPath });
        break;
      }
      case '--repo-branch': {
        const [id, defaultBranch] = splitAssignment(value, '--repo-branch');
        parsed.repoBranches.set(id, defaultBranch);
        break;
      }
      case '--sync-api-url':
        parsed.syncApiUrl = value;
        break;
      case '--sync-project-id':
        parsed.syncProjectId = value;
        break;
      case '--sync-credential-env-var':
        parsed.syncCredentialEnvVar = value;
        break;
      case '--session-working-on':
        parsed.sessionWorkingOn = value;
        break;
      case '--session-id':
        parsed.sessionId = value;
        break;
      case '--close-session-git-remote':
        parsed.closeSessionGitRemote = value;
        break;
      case '--review-round-cap':
        // D-420 item 3: refused before anything is written.
        parsed.reviewRoundCap = parseRoundCapValue(value, '--review-round-cap');
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  for (const repo of parsed.repos) {
    const defaultBranch = parsed.repoBranches.get(repo.id);
    if (defaultBranch) {
      repo.defaultBranch = defaultBranch;
    }
  }

  const syncValues = [
    parsed.syncApiUrl,
    parsed.syncProjectId,
    parsed.syncCredentialEnvVar,
  ].filter(Boolean);

  return {
    command: 'init',
    options: {
      guided: parsed.guided,
      rootDir: parsed.rootDir,
      toolingRootDir: parsed.toolingRootDir,
      name: parsed.name,
      slug: parsed.slug,
      description: parsed.description,
      placementPattern: parsed.placementPattern,
      mode: parsed.mode,
      repos: parsed.repos,
      force: parsed.force,
      replaceActiveLanes: parsed.replaceActiveLanes,
      startSession: parsed.startSession,
      sessionWorkingOn: parsed.sessionWorkingOn,
      sessionId: parsed.sessionId,
      closeSessionGitPublish: parsed.closeSessionGitPublish,
      closeSessionGitRemote: parsed.closeSessionGitRemote,
      ...(parsed.reviewRoundCap !== undefined ? { reviewRoundCap: parsed.reviewRoundCap } : {}),
      adoptExistingAgentFiles: parsed.adoptExistingAgentFiles,
      ...(parsed.withWorkflow || parsed.withClaude || parsed.withAgents
        ? {
            bootstrap: {
              workflow: parsed.withWorkflow,
              claude: parsed.withClaude,
              agents: parsed.withAgents,
            },
          }
        : {}),
      ...(syncValues.length > 0
        ? {
            sync: {
              apiUrl: parsed.syncApiUrl,
              projectId: parsed.syncProjectId,
              credentialEnvVar: parsed.syncCredentialEnvVar,
            },
          }
        : {}),
    },
  };
}

function parseStartSessionArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    // Boolean flags first (D-281): --worktree takes no value — the container
    // location is fixed to <workspace>/worktrees/<lane-id> per D-279.
    if (token === '--worktree') {
      parsed.worktree = true;
      continue;
    }
    if (token.startsWith('--worktree=')) {
      throw new Error('Flag "--worktree" takes no value; the worktree container is fixed to <workspace>/worktrees/<lane-id>.'); // D-279
    }
    if (token === '--no-brief') {
      parsed.brief = false;
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--tooling-root':
        parsed.toolingRootDir = value;
        break;
      case '--working-on':
        parsed.workingOn = value;
        break;
      case '--id':
        parsed.sessionId = value;
        break;
      case '--role':
        parsed.role = value;
        break;
      case '--feature':
        parsed.features = [...(parsed.features ?? []), value];
        break;
      case '--repo':
        parsed.repos = [...(parsed.repos ?? []), value];
        break;
      case '--claim':
        parsed.claims = [...(parsed.claims ?? []), value];
        break;
      case '--architecture-doc':
        parsed.architectureDocs = [...(parsed.architectureDocs ?? []), value];
        break;
      case '--plan-task':
        parsed.planTasks = [...(parsed.planTasks ?? []), value];
        break;
      case '--decision-domain':
      case '--decision-domain-file':
        parsed.decisionDomainFiles = [...(parsed.decisionDomainFiles ?? []), value];
        break;
      case '--branch':
        parsed.branch = value;
        break;
      case '--date':
        parsed.date = value;
        break;
      case '--last-thing-completed':
        parsed.lastThingCompleted = value;
        break;
      case '--blockers':
        parsed.blockers = value;
        break;
      case '--next-session-should':
        parsed.nextSessionShould = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'start-session',
    options: parsed,
  };
}

function parseLaneEnvArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    if (token === '--json') {
      parsed.json = true;
      continue;
    }

    if (token === '--no-conventional') {
      parsed.conventionalAliases = false;
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--session':
        parsed.sessionId = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'lane-env',
    options: parsed,
  };
}

const SECRET_CHECK_VALUE_FLAGS = ['--root', '--allow', '--reason', '--fingerprint'];
const SECRET_CHECK_FLAG_LIST = '--root, --json, --allow, --reason, and --fingerprint';

function parseSecretCheckArgs(argv) {
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--json') {
      parsed.json = true;
      continue;
    }
    // A stray or unknown argument is not repeated: it is the caller's text,
    // which can be a pasted key (D-406 item 6).
    if (!token.startsWith('--')) {
      throw new Error(`secret-check takes no other argument; its flags are ${SECRET_CHECK_FLAG_LIST}.`);
    }
    if (!SECRET_CHECK_VALUE_FLAGS.includes(token)) {
      throw new Error(`secret-check has no such flag; its flags are ${SECRET_CHECK_FLAG_LIST}.`);
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;
    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--allow':
        parsed.allow = value;
        break;
      case '--reason':
        parsed.reason = value;
        break;
      case '--fingerprint':
        parsed.fingerprint = value;
        break;
      default:
        throw new Error(`secret-check has no such flag; its flags are ${SECRET_CHECK_FLAG_LIST}.`);
    }
  }
  if ((parsed.reason !== undefined || parsed.fingerprint !== undefined) && !parsed.allow) {
    throw new Error('--reason and --fingerprint go with --allow <path>:<line>.');
  }
  if (parsed.allow && parsed.json) {
    throw new Error('--json reports the check; it does not go with --allow.');
  }
  return { command: 'secret-check', options: parsed };
}

async function readProjectConfigForSecretCheck(rootDir) {
  try {
    return parseSimpleYaml(await readFile(path.join(rootDir, 'project.yaml'), 'utf8'), { sourceName: 'project.yaml' });
  } catch {
    return null;
  }
}

/** `vibecompass secret-check` text output: paths, lines, and rules, never matched text (D-406 item 6). */
function renderSecretCheckText(result, mode) {
  const lines = [`Secret check: ${renderSecretCheckSummary(result)}`];
  for (const line of renderSecretMatchLines(result.unallowed)) {
    lines.push(`- ${line}`);
  }
  const ruleCounts = Object.entries(result.counts)
    .map(([rule, count]) => `${rule} ${count.matches}${count.allowed > 0 ? ` (${count.allowed} allowed)` : ''}`);
  if (ruleCounts.length > 0) {
    lines.push(`By rule: ${ruleCounts.join(', ')}`);
  }
  if (result.unusedAllows.length > 0) {
    lines.push(`${result.unusedAllows.length} record${result.unusedAllows.length === 1 ? '' : 's'} in ${SECRET_CHECK_ALLOW_FILE} match${result.unusedAllows.length === 1 ? 'es' : ''} nothing now (an edited or moved match needs a new record; these can be removed):`);
    for (const record of result.unusedAllows) {
      lines.push(`- ${record.path} ${record.rule} ${record.fingerprint}`);
    }
  }
  lines.push(`Push setting: metadata.workflow.secret_check is ${mode}${mode === 'block' ? ' (the default when unset): push refuses on a match no record allows' : mode === 'warn' ? ': push reports a match and uploads anyway' : ': push skips the check'}.`);
  if (!result.ok) {
    lines.push(`Next: ${SECRET_CHECK_NEXT_STEP}.`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * The push's secret-check lines (D-406 item 4); a block refusal never reaches
 * here. `failed` words the warn line for a push that then failed.
 */
function writePushSecretCheck(io, secretCheck, { failed = false } = {}) {
  if (!secretCheck) return;
  writeWarnings(io, secretCheck.warnings ?? []);
  if (!secretCheck.ran) {
    io.stdout.write('Secret check: off (metadata.workflow.secret_check)\n');
    return;
  }
  if (secretCheck.ok) {
    io.stdout.write(`Secret check: ${renderSecretCheckSummary(secretCheck)}\n`);
    return;
  }
  io.stdout.write(
    failed
      ? `Secret check (warn): ${renderSecretCheckSummary(secretCheck)}; the push went ahead because metadata.workflow.secret_check is warn, and then failed (below).\n`
      : `Secret check (warn): ${renderSecretCheckSummary(secretCheck)}; pushed anyway because metadata.workflow.secret_check is warn.\n`,
  );
  for (const line of renderSecretMatchLines(secretCheck.unallowed)) {
    io.stdout.write(`- ${line}\n`);
  }
  io.stdout.write(`Next: ${SECRET_CHECK_NEXT_STEP}.\n`);
}

function parseReviewCheckArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    if (token === '--json') {
      parsed.json = true;
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--session':
        parsed.sessionId = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'review-check',
    options: parsed,
  };
}

// D-394 item 10: each finding's state, the passes against the cap, the result.
function renderReviewCheckText(result) {
  const lines = [
    `Review check for lane ${result.sessionId} (${result.role} lane; check ${result.check}, round_cap ${result.roundCap})`,
    `Passes: ${result.passesLine}`,
  ];
  if (result.parsed.ok) {
    if (result.parsed.findings.length > 0) {
      lines.push('Findings:');
      for (const finding of result.parsed.findings) {
        lines.push(`- ${finding.id} (${finding.severity}) ${describeReviewFindingState(finding)}: ${finding.finding}`);
      }
    }
    for (const owner of result.parsed.ownerLines) {
      lines.push(`Owner, ${owner.owner}, ${owner.time}: ${owner.choiceText} — ${owner.reason}`);
    }
  } else {
    lines.push(`No parseable review record: wip.md line ${result.parsed.malformed.lineNumber} (${result.parsed.malformed.reason}): ${result.parsed.malformed.text}`);
  }
  lines.push(`Result: ${result.checkLine}`);
  for (const failure of result.failures) {
    lines.push(`- ${failure.message} — next: ${failure.nextStep}`);
  }
  return `${lines.join('\n')}\n`;
}

function describeReviewFindingState(finding) {
  if (finding.resolved) {
    return finding.resolution === 'deferral' ? 'resolved as a deferral' : `resolved (${finding.resolution})`;
  }
  if (finding.deferredByOwner) {
    return 'deferred by the owner';
  }
  return finding.waitingFor === 'builder'
    ? `${finding.latestStatus}, waiting for the builder`
    : `${finding.latestStatus}, waiting for the reviewer`;
}

function renderReviewCheckJson(result) {
  const parsed = result.parsed;
  return {
    root_dir: result.rootDir,
    lane_id: result.sessionId,
    role: result.role,
    check: result.check,
    round_cap: result.roundCap,
    result: result.status,
    ok: result.ok,
    check_line: result.checkLine,
    passes: parsed.ok ? parsed.passCount : null,
    passes_past_cap: countPassesPastCap(parsed, result.roundCap), // D-403 item 4
    another_rounds: parsed.ok ? parsed.anotherRounds : null,
    reviewers: parsed.ok ? parsed.reviewers : [],
    findings: parsed.ok
      ? parsed.findings.map((finding) => ({
          id: finding.id,
          severity: finding.severity,
          finding: finding.finding,
          state: describeReviewFindingState(finding),
          resolved: finding.resolved,
          resolution: finding.resolution,
          deferred_by_owner: finding.deferredByOwner,
          waiting_for: finding.waitingFor,
          last_disposition: finding.lastDisposition ? { status: finding.lastDisposition.status, reason: finding.lastDisposition.reason } : null,
          last_verdict: finding.lastVerdict ? { status: finding.lastVerdict.status, reason: finding.lastVerdict.reason } : null,
        }))
      : [],
    owner_lines: parsed.ok
      ? parsed.ownerLines.map((owner) => ({ time: owner.time, owner: owner.owner, choice: owner.choiceText, reason: owner.reason }))
      : [],
    malformed: parsed.malformed
      ? { line: parsed.malformed.lineNumber, text: parsed.malformed.text, reason: parsed.malformed.reason }
      : null,
    failures: result.failures.map((failure) => ({ kind: failure.kind, message: failure.message, next_step: failure.nextStep })),
    warnings: result.warnings,
  };
}

const REVIEW_RELAY_BOOLEAN_FLAGS = {
  '--recover': 'recover',
  '--past-cap': 'pastCap',
  '--one-pass': 'onePass',
  '--conversation-closed': 'conversationClosed',
  '--confirm-each-round': 'confirmEachRound',
  '--fresh-reviewer': 'freshReviewer',
};

function parseReviewRelayArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    if (Object.hasOwn(REVIEW_RELAY_BOOLEAN_FLAGS, token)) {
      parsed[REVIEW_RELAY_BOOLEAN_FLAGS[token]] = true;
      continue;
    }

    if (token.startsWith('--dangerously') || token === '--allow-dangerously-skip-permissions') {
      throw new Error(`${token} is refused: the review relay never passes a bypass flag.`); // D-419 item 8
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--session':
        parsed.sessionId = value;
        break;
      case '--reviewer':
        parsed.reviewer = value;
        break;
      case '--reviewer-model':
        parsed.reviewerModel = value;
        break;
      case '--reviewer-effort':
        parsed.reviewerEffort = value;
        break;
      case '--builder-mode':
        parsed.builderMode = value;
        break;
      case '--reviewer-timeout':
        parsed.reviewerTimeout = value;
        break;
      case '--builder-timeout':
        parsed.builderTimeout = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'review-relay',
    options: parsed,
  };
}

const DISPATCH_ACTIONS = ['start', 'answer', 'wait', 'recover', 'ask-rules', 'check'];

function parseDispatchArgs(argv) {
  const [action, ...rest] = argv;
  if (!DISPATCH_ACTIONS.includes(action)) {
    throw new Error(`dispatch needs one of ${DISPATCH_ACTIONS.join(', ')}; got ${action ? `"${action}"` : 'nothing'}.`);
  }
  const parsed = { action, allow: [] };
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (!token.startsWith('--')) {
      if (action === 'wait' && parsed.runId === undefined) {
        parsed.runId = token;
        continue;
      }
      throw new Error(`Unexpected argument "${token}".`);
    }
    if (token === '--close') {
      parsed.close = true;
      continue;
    }
    if (token === '--past-cap') {
      parsed.pastCap = true;
      continue;
    }
    const value = rest[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;
    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--session':
        parsed.sessionId = value;
        break;
      case '--prompt':
        parsed.promptFile = value;
        break;
      case '--sha256':
        parsed.sha256 = value;
        break;
      case '--text':
        parsed.text = value;
        break;
      case '--mode':
        parsed.mode = value;
        break;
      case '--reviewer':
        parsed.reviewer = value;
        break;
      case '--reviewer-model':
        parsed.reviewerModel = value;
        break;
      case '--reviewer-effort':
        parsed.reviewerEffort = value;
        break;
      case '--builder-effort':
        parsed.builderEffort = value;
        break;
      case '--allow':
        parsed.allow.push(value);
        break;
      case '--builder-timeout':
        parsed.builderTimeout = value;
        break;
      case '--reviewer-timeout':
        parsed.reviewerTimeout = value;
        break;
      case '--relay-builder-timeout':
        parsed.relayBuilderTimeout = value;
        break;
      case '--timeout':
        parsed.timeout = value;
        break;
      case '--settle':
        parsed.settle = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }
  const allowed = {
    start: ['rootDir', 'sessionId', 'promptFile', 'sha256', 'mode', 'reviewer', 'reviewerModel', 'reviewerEffort', 'builderEffort', 'allow', 'builderTimeout', 'reviewerTimeout', 'relayBuilderTimeout'],
    answer: ['rootDir', 'sessionId', 'text', 'close', 'pastCap', 'mode', 'reviewer', 'reviewerModel', 'reviewerEffort', 'builderEffort', 'allow', 'builderTimeout', 'reviewerTimeout', 'relayBuilderTimeout'],
    wait: ['rootDir', 'runId', 'timeout'],
    recover: ['rootDir', 'sessionId', 'settle'],
    'ask-rules': ['rootDir'],
    check: ['rootDir'],
  }[action];
  for (const key of Object.keys(parsed)) {
    if (key === 'action' || (key === 'allow' && parsed.allow.length === 0)) continue;
    if (!allowed.includes(key)) {
      throw new Error(`dispatch ${action} takes no ${key === 'close' ? '--close' : key === 'pastCap' ? '--past-cap' : `option for ${key}`}.`);
    }
  }
  return { command: 'dispatch', options: parsed };
}

async function renderAskRulesText(options = {}, env = process.env) {
  const rules = dispatchAskRules();
  // D-431 item 3: which settings files already hold them, read only from
  // each file's permissions.ask list; nothing else is read or printed.
  // With no --root, a lane marker that can't be read is named, and the
  // project's files are read from the current folder (pass 1, R1.6).
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const { rootDir, markerError } = await resolveCheckRoot(cwd, options.rootDir);
  const toolingRoot = rootDir ? await inferToolingRootForMemoryRoot(rootDir) : cwd;
  const report = await reportAskRules({ rules, env, toolingRoot });
  return [
    'Ask rules for the go commands, for you to add to your own Claude Code settings (permissions.ask). The package writes no settings.',
    'With them, a go command the project manager tries raises Claude Code\'s permission dialog instead of running; your own `!` line runs it as typed.',
    'Each matches the command\'s words as words of the command line, so a path that names them, such as review-relay.md, doesn\'t ask.',
    'Claude Code removes quotes before it matches a rule, so a search that holds the words as a separate word still asks, quoted or not. Only the package\'s own check of a refusal reads the raw text, quotes included.',
    'A rule covers the spellings Claude Code usually produces and isn\'t a boundary around the program: a go is still only your own act on the exact command.',
    '',
    JSON.stringify({ permissions: { ask: rules } }, null, 2),
    '',
    'Already in your settings? Read only from each file\'s permissions.ask list; nothing else in them is read or printed, and nothing is written:',
    ...(markerError ? [`- The lane marker near ${cwd} can't be read (${markerError}), so the project's files below are read from ${cwd}; pass --root <memory root> to name the project.`] : []),
    ...renderAskRulesReport(report, rules),
    '',
  ].join('\n');
}

function parseReadyForReviewArgs(argv) {
  const parsed = { paths: [] };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    if (token === '--json') {
      parsed.json = true;
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--session':
        parsed.sessionId = value;
        break;
      case '--path':
        parsed.paths.push(value);
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'ready-for-review',
    options: parsed,
  };
}

// D-419 item 4: the mark, its fingerprints, and what the work covered.
function renderReadyMarkText(context, result) {
  const { mark } = result;
  // The mark reads these and writes only ready.json (D-425 item 13): the
  // lines say what was fingerprinted, never that anything was changed.
  const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
  const lines = [
    `Marked lane ${context.sessionId} ready for review (round ${shortRound(mark.round_id)}).`,
    'Fingerprints of what the mark read (it changed none of these):',
    `- Handoff: ${mark.fingerprints.handoff.slice(0, 12)}, read from ${mark.covers.handoff}`,
    `- Review log: ${mark.fingerprints.record.slice(0, 12)}, read from ${mark.covers.record}`,
    `- Work: ${mark.fingerprints.work.slice(0, 12)}`,
  ];
  for (const worktree of mark.covers.worktrees) {
    const staged = worktree.staged === undefined ? 'its staged diff' : worktree.staged ? 'a staged diff' : 'nothing staged';
    const tracked = worktree.tracked === undefined ? 'its tracked files' : plural(worktree.tracked, 'tracked file');
    lines.push(`  - worktree ${worktree.repo} at ${worktree.head.slice(0, 12)}: ${staged}; ${tracked} read as they are in the working tree; ${plural(worktree.untracked, 'untracked file')}${worktree.submodules ? `; ${plural(worktree.submodules, 'checked-out submodule')}` : ''}`);
  }
  for (const item of mark.covers.paths) {
    if (item.kind === 'directory') {
      lines.push(`  - ${item.spec}/: ${item.covered} file${item.covered === 1 ? '' : 's'} covered${item.git ? `, ${item.ignored} ignored by git left out` : ''}`);
    } else if (item.kind === 'missing') {
      lines.push(`  - ${item.spec}: missing (counts as a deletion)`);
    } else if (item.kind === 'file') {
      lines.push(`  - ${item.spec}`);
    }
  }
  for (const note of result.notes) {
    lines.push(`  - note: ${note}`);
  }
  lines.push(mark.builder
    ? `Builder conversation: ${mark.builder.conversation_id} (Claude Code). The relay can loop with it once it is closed.`
    : 'No builder conversation recorded (CLAUDE_CODE_SESSION_ID is not set): the relay runs one pass.');
  lines.push(`Wrote ${result.readyPath}`);
  return `${lines.join('\n')}\n`;
}

function parseReviewSettingsArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    if (token === '--json') {
      parsed.json = true;
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--round-cap':
        // D-420 item 3: refused before anything is written.
        parsed.roundCap = parseRoundCapValue(value, '--round-cap');
        break;
      case '--check':
        // D-433 item 2: refused before anything is written.
        parsed.check = parseCheckValue(value, '--check');
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'review-settings',
    options: parsed,
  };
}

// D-420 item 2: the effective settings, and on a write what changed and when
// it takes effect. D-433 item 2: the check the same way, and its source.
function renderReviewSettingsText(result) {
  const lines = [];
  if (result.wroteCheck) {
    lines.push(result.checkChanged
      ? `Set metadata.workflow.review.check to ${result.check} in ${result.projectFilePath} (was ${result.previousCheck}${result.previousCheckSource === 'project.yaml' ? '' : `, ${result.previousCheckSource}`}).`
      : `metadata.workflow.review.check is already ${result.check} in ${result.projectFilePath}; nothing written for it.`);
  }
  if (result.wroteRoundCap) {
    lines.push(result.roundCapChanged
      ? `Set metadata.workflow.review.round_cap to ${result.roundCap} in ${result.projectFilePath} (was ${result.previousRoundCap}).`
      : `metadata.workflow.review.round_cap is already ${result.roundCap} in ${result.projectFilePath}; nothing written${result.wroteCheck ? ' for it' : ''}.`);
  }
  lines.push(`Review check: ${result.check}${result.checkSource === 'project.yaml' ? '' : ` (${result.checkSource})`}`);
  lines.push(`Review round cap: ${result.roundCap}${result.roundCapSource === 'project.yaml' ? '' : ` (${result.roundCapSource})`}`);
  if (result.checkChanged) {
    lines.push('close-session and review-check use the new check at once. context.md\'s Workflow defaults line shows it after the next `vibecompass refresh-workflow --apply`.'); // D-433 item 2, D-223
  }
  // With --round-cap alone this line prints as it always has; with --check
  // too, only when the cap changed.
  if (result.wroteRoundCap && (result.roundCapChanged || !result.wroteCheck)) {
    lines.push('The review check uses the new cap at once. context.md\'s Workflow defaults line shows it after the next `vibecompass refresh-workflow --apply`. A review relay already running keeps the cap it started with as its ceiling and stops at the lower of the two.'); // D-420 item 2, D-223
  }
  return `${lines.join('\n')}\n`;
}

function parseConnectHostedArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === '--token-stdin') {
      parsed.tokenStdin = true;
      continue;
    }

    if (token === '--no-store') {
      parsed.noStore = true;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--target':
        parsed.targetName = value;
        break;
      case '--sync-api-url':
        parsed.syncApiUrl = value;
        break;
      case '--sync-project-id':
        parsed.syncProjectId = value;
        break;
      case '--sync-credential-env-var':
        parsed.syncCredentialEnvVar = value;
        break;
      case '--credential-store':
        parsed.credentialStore = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  const syncValues = [
    parsed.syncApiUrl,
    parsed.syncProjectId,
    parsed.syncCredentialEnvVar,
  ].filter(Boolean);

  return {
    command: 'connect-hosted',
    options: {
      rootDir: parsed.rootDir,
      ...(parsed.tokenStdin ? { tokenStdin: true } : {}),
      ...(parsed.noStore ? { noStore: true } : {}),
      ...(parsed.credentialStore ? { credentialStore: parsed.credentialStore } : {}),
      ...(parsed.targetName ? { targetName: parsed.targetName } : {}),
      ...(syncValues.length > 0
        ? {
            sync: {
              apiUrl: parsed.syncApiUrl,
              projectId: parsed.syncProjectId,
              credentialEnvVar: parsed.syncCredentialEnvVar,
            },
          }
        : {}),
    },
  };
}

function parseLoginArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === '--no-browser') {
      parsed.noBrowser = true;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--sync-target':
        parsed.syncTarget = value;
        break;
      case '--api-url':
        parsed.apiUrl = value;
        break;
      case '--project-id':
        parsed.projectId = value;
        break;
      case '--sync-credential-env-var':
        parsed.credentialEnvVar = value;
        break;
      case '--label':
        parsed.label = value;
        break;
      case '--credential-store':
        parsed.credentialStore = value;
        break;
      case '--poll-timeout': {
        const seconds = Number(value);
        if (!Number.isFinite(seconds) || seconds <= 0) {
          throw new Error('--poll-timeout requires a positive number of seconds.');
        }
        parsed.pollTimeoutSeconds = seconds;
        break;
      }
      default:
        throw new Error(`Unknown flag "${token}" for login.`);
    }
  }

  return { command: 'login', options: parsed };
}

const SYNC_CREDENTIAL_ACTIONS = new Set(['set', 'remove', 'list']);

function parseSyncCredentialArgs(argv) {
  const parsed = { action: null };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === '--token-stdin') {
      parsed.tokenStdin = true;
      continue;
    }
    if (token === '--from-env') {
      parsed.fromEnv = true;
      continue;
    }
    if (token === '--json') {
      parsed.json = true;
      continue;
    }

    if (!token.startsWith('--')) {
      if (parsed.action !== null) {
        throw new Error(`Unexpected argument "${token}".`);
      }
      if (!SYNC_CREDENTIAL_ACTIONS.has(token)) {
        throw new Error(`Unknown sync-credential action "${token}". Use set, remove, or list.`);
      }
      parsed.action = token;
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--sync-target':
        parsed.syncTarget = value;
        break;
      case '--api-url':
        parsed.apiUrl = value;
        break;
      case '--project-id':
        parsed.projectId = value;
        break;
      case '--label':
        parsed.label = value;
        break;
      case '--credential-store':
        parsed.credentialStore = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}" for sync-credential.`);
    }
  }

  if (!parsed.action) {
    throw new Error('sync-credential requires an action: set, remove, or list.');
  }
  if ((parsed.apiUrl && !parsed.projectId) || (!parsed.apiUrl && parsed.projectId)) {
    throw new Error('--api-url and --project-id must be given together.');
  }

  return { command: 'sync-credential', options: parsed };
}

async function readRootSyncBindings(cwd, rootDirOption) {
  const rootDir = path.resolve(cwd, rootDirOption ?? '.compass');
  const projectFilePath = path.join(rootDir, 'project.yaml');
  let project;
  try {
    project = parseSimpleYaml(await readFile(projectFilePath, 'utf8'), { sourceName: projectFilePath });
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      return { rootDir, project: null, bindings: [] };
    }
    throw error;
  }
  const named = readSyncTargets(project);
  const bindings = [];
  if (named) {
    for (const name of Object.keys(named.targets)) {
      try {
        bindings.push(resolveSyncBinding(project, name));
      } catch {
        // incomplete target; skip in listings
      }
    }
  } else {
    const flat = resolveSyncBinding(project, null);
    if (flat) bindings.push(flat);
  }
  return { rootDir, project, bindings };
}

async function resolveSyncCredentialBinding(runtime, options) {
  if (options.apiUrl && options.projectId) {
    return {
      target: null,
      apiUrl: options.apiUrl,
      projectId: options.projectId,
      credentialEnvVar: 'VIBECOMPASS_SYNC_TOKEN',
    };
  }
  const cwd = runtime.cwd ? path.resolve(runtime.cwd) : process.cwd();
  const { rootDir, project } = await readRootSyncBindings(cwd, options.rootDir);
  if (!project) {
    throw new Error(`No project.yaml found in ${rootDir}. Run "vibecompass login" from an initialized root, or pass --api-url and --project-id.`);
  }
  const binding = resolveSyncBinding(project, options.syncTarget ?? null);
  if (!binding) {
    throw new Error('This root has no hosted sync binding yet. Run "vibecompass login" (recommended) or "vibecompass connect-hosted", or pass --api-url and --project-id.');
  }
  return binding;
}

function writeLoginResult(io, result) {
  io.stdout.write(`Signed in to ${result.apiUrl} for project ${result.project.name} (${result.project.id}).\n`);
  writeStoredCredentialLines(io, result.stored, {
    apiUrl: result.apiUrl,
    projectId: result.project.id,
    credentialEnvVar: result.binding?.syncEnvVar ?? result.previousBinding?.credentialEnvVar ?? 'VIBECOMPASS_SYNC_TOKEN',
  });
  if (result.binding) {
    io.stdout.write(`Connected hosted VibeCompass for ${result.binding.mode}\n`);
    if (result.binding.modeChanged) {
      io.stdout.write(`Project mode: ${result.binding.previousMode} -> ${result.binding.mode}\n`);
    }
    io.stdout.write(`Updated ${result.binding.projectFilePath}\n`);
    if (result.binding.syncTarget) {
      io.stdout.write(`Sync target: ${result.binding.syncTarget.name} (default: ${result.binding.syncTarget.defaultTarget})\n`);
    }
  }
  for (const warning of result.warnings) {
    io.stdout.write(`WARNING: ${warning}\n`);
  }
  const targetFlag = result.previousBinding?.target ?? result.binding?.syncTarget?.name;
  const targetSuffix = targetFlag ? ` --sync-target ${targetFlag}` : '';
  if (result.mode === 'local-primary') {
    io.stdout.write(`Then run: vibecompass push${targetSuffix}\n`);
  }
  io.stdout.write(`Hosted docs-review: vibecompass docs-review --submit-hosted${targetSuffix}\n`);
}

function writeStoredCredentialLines(io, stored, binding) {
  for (const warning of stored.warnings ?? []) {
    io.stdout.write(`WARNING: ${warning}\n`);
  }
  const where = stored.backend === 'keychain' ? `the ${stored.backendDescription}` : stored.storePath;
  io.stdout.write(`Stored the sync token for ${binding.apiUrl} (project ${binding.projectId}) in ${where}${stored.replaced ? ', replacing the previous entry' : ''}.\n`);
  io.stdout.write(`Hosted commands find it automatically in every terminal; ${binding.credentialEnvVar} still overrides it per shell.\n`);
}

async function captureSyncTokenAfterConnect(io, runtime, spec) {
  const { binding } = spec;
  const env = runtime.env ?? process.env;
  const targetFlag = binding.target ? ` --sync-target ${binding.target}` : '';
  const loginHint = `vibecompass login${spec.rootFlag}${targetFlag}`;

  if (spec.noStore) {
    io.stdout.write(`Token not stored (--no-store). Set ${binding.credentialEnvVar} in every shell that runs hosted commands, or later run: ${loginHint}\n`);
    return null;
  }

  let token = null;
  if (spec.tokenStdin) {
    token = await readSecretFromStdin(io, runtime);
    if (!token) {
      throw new Error('--token-stdin was given but no token arrived on stdin.');
    }
  } else if (typeof env[binding.credentialEnvVar] === 'string' && env[binding.credentialEnvVar].trim() !== '') {
    io.stdout.write(`${binding.credentialEnvVar} is set in this shell and takes precedence for hosted commands. Persist it for new terminals with: vibecompass sync-credential set${spec.rootFlag}${targetFlag} --from-env\n`);
    return null;
  } else if (canPromptSecret(io, runtime)) {
    // D-356: the recommended path is the browser sign-in. A pasted dashboard
    // token is the advanced alternative; Enter falls through to login.
    token = await promptSecret('Press Enter to sign in with your browser, or paste a dashboard token (input hidden)', io, runtime);
    if (!token) {
      const result = await loginHosted(
        {
          rootDir: spec.rootDir,
          ...(binding.target ? { syncTarget: binding.target } : {}),
          ...(spec.credentialStore ? { credentialStore: spec.credentialStore } : {}),
        },
        { cwd: runtime.cwd, env, io, runtime },
      );
      writeLoginResult(io, result);
      return { viaLogin: true, stored: result.stored };
    }
  } else {
    io.stdout.write(`Next step: sign in with "${loginHint}" (opens the dashboard and stores the sync token locally). CI or scripts: set ${binding.credentialEnvVar}, or pipe a dashboard token into "vibecompass connect-hosted ... --token-stdin".\n`);
    return null;
  }

  const stored = await storeSyncCredential(
    {
      apiUrl: binding.apiUrl,
      projectId: binding.projectId,
      token,
      label: `VibeCompass sync token (${binding.projectId})`,
      source: 'connect-hosted',
      backend: spec.credentialStore,
    },
    credentialStoreOptionsFrom({ env, runtime }),
  );
  writeStoredCredentialLines(io, stored, binding);
  return stored;
}

async function runSyncCredentialCommand(io, runtime, options) {
  const env = runtime.env ?? process.env;
  const storeOptions = credentialStoreOptionsFrom({ env, runtime });

  if (options.action === 'list') {
    const listing = await listSyncCredentials(storeOptions);
    const cwd = runtime.cwd ? path.resolve(runtime.cwd) : process.cwd();
    const { bindings } = await readRootSyncBindings(cwd, options.rootDir).catch(() => ({ bindings: [] }));
    const boundKeys = new Map();
    for (const binding of bindings) {
      try {
        boundKeys.set(credentialStoreKey(binding.apiUrl, binding.projectId), binding);
      } catch {
        // an unparseable binding URL cannot be annotated; the entry still lists
      }
    }
    if (options.json) {
      io.stdout.write(`${JSON.stringify({ storePath: listing.storePath, entries: listing.entries }, null, 2)}\n`);
      return 0;
    }
    io.stdout.write(`Credential store: ${listing.storePath} (${listing.entries.length} ${listing.entries.length === 1 ? 'entry' : 'entries'})\n`);
    if (listing.entries.length === 0) {
      io.stdout.write('No stored sync tokens. Run "vibecompass login" to sign in from this terminal.\n');
      return 0;
    }
    for (const entry of listing.entries) {
      const bound = boundKeys.get(entry.key);
      const boundNote = bound ? (bound.target ? ` — bound here as target ${bound.target}` : ' — bound here') : '';
      io.stdout.write(
        `- ${entry.apiUrl} project ${entry.projectId}: ${entry.backend}, prefix ${entry.tokenPrefix ?? '?'}, stored ${entry.storedAt ?? '?'} via ${entry.source ?? '?'}${boundNote}\n`,
      );
    }
    return 0;
  }

  const binding = await resolveSyncCredentialBinding(runtime, options);

  if (options.action === 'remove') {
    const result = await removeSyncCredential(binding, storeOptions);
    io.stdout.write(
      result.removed
        ? `Removed the stored sync token for ${binding.apiUrl} (project ${binding.projectId}) from the ${result.backend === 'keychain' ? 'OS keychain' : 'credential store file'}.\n`
        : `No stored sync token for ${binding.apiUrl} (project ${binding.projectId}).\n`,
    );
    io.stdout.write('Revoke the credential on the hosted dashboard under Setup -> Hosted sync if it should stop working everywhere.\n');
    return 0;
  }

  let token = null;
  if (options.tokenStdin) {
    token = await readSecretFromStdin(io, runtime);
    if (!token) {
      throw new Error('--token-stdin was given but no token arrived on stdin.');
    }
  } else if (options.fromEnv) {
    token = typeof env[binding.credentialEnvVar] === 'string' ? env[binding.credentialEnvVar].trim() : '';
    if (!token) {
      throw new Error(`--from-env requires ${binding.credentialEnvVar} to be set in this shell.`);
    }
  } else if (canPromptSecret(io, runtime)) {
    token = await promptSecret('Paste the sync token from the dashboard (input hidden)', io, runtime);
    if (!token) {
      throw new Error('No token entered.');
    }
  } else {
    throw new Error('sync-credential set needs a token: run it in an interactive terminal, pipe one with --token-stdin, or use --from-env.');
  }

  const stored = await storeSyncCredential(
    {
      apiUrl: binding.apiUrl,
      projectId: binding.projectId,
      token,
      label: options.label ?? `VibeCompass sync token (${binding.projectId})`,
      source: 'sync-credential',
      backend: options.credentialStore,
    },
    storeOptions,
  );
  writeStoredCredentialLines(io, stored, binding);
  return 0;
}

function parseStatusArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === '--json') {
      parsed.json = true;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--tooling-root':
        parsed.toolingRootDir = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'status',
    options: parsed,
  };
}

function parseRefreshWorkflowArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === '--dry-run') {
      parsed.apply = false;
      continue;
    }

    if (token === '--apply') {
      parsed.apply = true;
      continue;
    }

    if (token === '--update-package-stamp') {
      parsed.updatePackageStamp = true;
      continue;
    }

    if (token === '--allow-downgrade-templates') {
      parsed.allowDowngradeTemplates = true;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--tooling-root':
        parsed.toolingRootDir = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'refresh-workflow',
    options: parsed,
  };
}

function parseCloseSessionArgs(argv) {
  const parsed = {
    completed: [],
    decisions: [],
    models: [],
    blockers: [],
    nextSteps: [],
    reviewNotes: [],
    documentMaintenance: {},
  };
  // Repeatable CLI flags stay singular for readability, but map to plural arrays in the JS API.

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--tooling-root':
        parsed.toolingRootDir = value;
        break;
      case '--title':
        parsed.title = value;
        break;
      case '--worked-on':
        parsed.workedOn = value;
        break;
      case '--session':
        parsed.sessionId = value;
        break;
      case '--completed':
        parsed.completed.push(value);
        break;
      case '--decision':
        parsed.decisions.push(value);
        break;
      case '--model':
        parsed.models.push(value);
        break;
      case '--blocker':
        parsed.blockers.push(value);
        break;
      case '--next-step':
        parsed.nextSteps.push(value);
        break;
      case '--review-override':
        parsed.reviewOverride = value;
        break;
      case '--review-note':
        parsed.reviewNotes.push(value);
        break;
      case '--last-thing-completed':
        parsed.lastThingCompleted = value;
        break;
      case '--next-session-should':
        parsed.nextSessionShould = value;
        break;
      case '--architecture-docs':
        parsed.documentMaintenance.architectureDocs = value;
        break;
      case '--decision-log':
        parsed.documentMaintenance.decisionLog = value;
        break;
      case '--session-maintenance':
        parsed.documentMaintenance.sessionMaintenance = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'close-session',
    options: parsed,
  };
}

function parseDocsUpdateArgs(argv) {
  const parsed = {
    changedFiles: [],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--json') {
      parsed.json = true;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--session':
        parsed.sessionId = value;
        break;
      case '--changed':
        parsed.changedFiles.push(value);
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'docs-update',
    options: parsed,
  };
}

function parseBriefArgs(argv) {
  const parsed = {
    files: [],
    featureSlugs: [],
    claims: [],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--json') {
      parsed.json = true;
      continue;
    }
    if (token === '--write' || token === '--check') {
      parsed[token.slice(2)] = true;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--session':
        parsed.sessionId = value;
        break;
      case '--source-root':
        parsed.sourceRootDir = value;
        break;
      case '--source-session':
        parsed.sourceSessionId = value;
        break;
      case '--task':
        parsed.task = value;
        break;
      case '--files':
      case '--file':
        // `--files a b c` and repeated `--files a --files b` both work.
        parsed.files.push(value);
        while (argv[index + 1] !== undefined && !argv[index + 1].startsWith('--')) {
          index += 1;
          parsed.files.push(argv[index]);
        }
        break;
      case '--feature':
        parsed.featureSlugs.push(value);
        break;
      case '--claim':
        parsed.claims.push(value);
        break;
      case '--budget':
        if (!/^\d+$/.test(value)) {
          throw new Error(`--budget must be a whole number of estimated tokens (got "${value}").`);
        }
        parsed.budget = Number(value);
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  if (parsed.write && parsed.check) {
    throw new Error('Choose one of --write (regenerate the lane brief) or --check (report its freshness).');
  }
  if (parsed.write || parsed.check) {
    const laneDerived = [
      parsed.task !== undefined && '--task',
      parsed.files.length > 0 && '--files',
      parsed.featureSlugs.length > 0 && '--feature',
      parsed.claims.length > 0 && '--claim',
      parsed.check && parsed.budget !== undefined && '--budget',
    ].filter(Boolean);
    if (laneDerived.length > 0) {
      throw new Error(
        `${laneDerived.join(', ')} cannot be combined with ${parsed.write ? '--write' : '--check'}: a lane brief takes its task from the lane's working-on, its files from the lane's claims, and its features from the lane's feature slugs (update them with continue-session --working-on or the lane metadata).`,
      );
    }
  } else if (parsed.sourceRootDir || parsed.sourceSessionId) {
    throw new Error('--source-root and --source-session apply only to --write or --check; to print a brief of another root, pass --root.');
  }
  if (parsed.sourceSessionId && !parsed.sourceRootDir) {
    throw new Error('--source-session requires --source-root.');
  }

  return {
    command: 'brief',
    options: parsed,
  };
}

function parseListSessionsArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    if (token === '--json') {
      parsed.json = true;
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'list-sessions',
    options: parsed,
  };
}

function parseRebuildActiveIndexArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--current':
        parsed.current = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return { command: 'rebuild-active-index', options: parsed };
}

function parseWriteLaneMarkerArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--session':
        parsed.sessionId = value;
        break;
      case '--dir':
        parsed.dir = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return { command: 'write-lane-marker', options: parsed };
}

function parseAppendDecisionArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--target':
        parsed.target = value;
        break;
      case '--entry':
        parsed.entryPath = value;
        break;
      case '--group':
        parsed.groupLabel = value;
        break;
      case '--session':
        parsed.sessionId = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return { command: 'append-decision', options: parsed };
}

function parseRefreshDecisionIndexArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    if (token === '--check') {
      parsed.check = true;
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--session':
        parsed.sessionId = value;
        break;
      case '--group':
        parsed.groupLabel = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return { command: 'refresh-decision-index', options: parsed };
}

/**
 * D-280 marker-aware root resolution for the decision-log commands
 * (append-decision, refresh-decision-index): an explicit --root wins, else the
 * nearest worktree lane marker supplies the memory root, else cwd/.compass.
 * Returns the resolved root plus any marker warnings.
 */
async function resolveDecisionCommandContext(cwd, options) {
  const markerContext = await resolveLaneMarkerContext({
    cwd,
    explicitRootDir: options.rootDir ?? null,
    explicitSessionId: options.sessionId ?? null,
  });
  const rootDir = markerContext.rootDir;
  const warnings = [...markerContext.warnings];

  // D-277/D-280: validate an explicit selection signal up front, before the
  // command decides whether it needs a group label. A `--session` naming a
  // non-active lane, or a resolved worktree marker that is stale (names a
  // non-active lane), must fail the command closed even when an explicit
  // `--group` skips label resolution and even for read-only `--check`. The
  // 2+-lane no-selection ambiguity carries no explicit signal and is left for
  // tolerant label handling (a no-op refresh must still succeed there).
  if (options.sessionId || markerContext.marker) {
    const sessions = await listProjectSessions({ rootDir, cwd });
    const selection = resolveLaneSelection({
      explicitSessionId: options.sessionId ?? null,
      marker: markerContext.marker,
      laneIds: sessions.lanes.map((lane) => lane.id),
      rootDir,
      purpose: 'run this decision-log command in',
    });
    warnings.push(...selection.warnings);
  }

  return { rootDir, marker: markerContext.marker, warnings };
}

/**
 * D-283 auto-labeling for the decision-log commands. Tolerance is narrow: only
 * the "2+ active lanes with no explicit selection" ambiguity degrades to "no
 * label" (so a no-op refresh still succeeds and an append still lands with the
 * hand-refresh reminder). An *explicit* selection signal — a `--session` value
 * or a resolved worktree marker — must still fail closed on a bad selection
 * (a `--session` typo naming a non-active lane, or a stale marker) per
 * D-277/D-280; swallowing those would let `append-decision --session <typo>`
 * silently append a canonical decision against the wrong/no lane. Selection
 * warnings are returned so they are no longer discarded.
 */
async function resolveIndexGroupLabelSafely(options) {
  const hasExplicitSelection = Boolean(options.sessionId) || Boolean(options.marker);
  if (hasExplicitSelection) {
    // Let a bad explicit selection propagate and fail the command closed.
    const resolved = await resolveDefaultIndexGroupLabel(options);
    return { label: resolved?.label ?? null, warnings: resolved?.warnings ?? [] };
  }

  try {
    const resolved = await resolveDefaultIndexGroupLabel(options);
    return { label: resolved?.label ?? null, warnings: resolved?.warnings ?? [] };
  } catch {
    // Only the 2+-lane no-selection ambiguity reaches here.
    return { label: null, warnings: [] };
  }
}

function parseNextDecisionIdArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return { command: 'next-decision-id', options: parsed };
}

function parseContinueSessionArgs(argv) {
  const parsed = {};
  const positional = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }

    if (token === '--json') {
      parsed.json = true;
      continue;
    }
    if (token === '--no-brief') {
      parsed.brief = false;
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--tooling-root':
        parsed.toolingRootDir = value;
        break;
      case '--session':
        parsed.sessionId = value;
        break;
      case '--source-root':
        parsed.sourceRootDir = value;
        break;
      case '--source-session':
        parsed.sourceSessionId = value;
        break;
      case '--working-on':
        parsed.workingOn = value;
        break;
      case '--plan-task':
        parsed.planTasks = [...(parsed.planTasks ?? []), value];
        break;
      case '--date':
        parsed.date = value;
        break;
      case '--last-thing-completed':
        parsed.lastThingCompleted = value;
        break;
      case '--blockers':
        parsed.blockers = value;
        break;
      case '--next-session-should':
        parsed.nextSessionShould = value;
        break;
      case '--role':
        throw new Error('continue-session takes no --role: a lane keeps the role it was opened with, and no command changes it.'); // D-392
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  if (positional.length > 1) {
    throw new Error(`Unexpected argument "${positional[1]}".`);
  }

  if (parsed.sessionId && positional[0] && parsed.sessionId !== positional[0]) {
    throw new Error(`Conflicting lane IDs: positional "${positional[0]}" and --session "${parsed.sessionId}".`);
  }

  if (!parsed.sessionId && positional[0]) {
    parsed.sessionId = positional[0];
  }

  if (parsed.brief === false && (parsed.sourceRootDir || parsed.sourceSessionId)) {
    throw new Error('--no-brief cannot be combined with --source-root or --source-session.');
  }
  if (parsed.sourceSessionId && !parsed.sourceRootDir) {
    throw new Error('--source-session requires --source-root.');
  }

  return {
    command: 'continue-session',
    options: parsed,
  };
}

function parseSwitchSessionArgs(argv) {
  const parsed = {};
  const positional = [];

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--session':
        parsed.sessionId = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  if (positional.length > 1) {
    throw new Error(`Unexpected argument "${positional[1]}".`);
  }

  if (!parsed.sessionId && positional[0]) {
    parsed.sessionId = positional[0];
  }

  return {
    command: 'switch-session',
    options: parsed,
  };
}

function parseSyncAgentsArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === '--dry-run') {
      parsed.dryRun = true;
      continue;
    }

    if (token === '--adopt-existing') {
      parsed.adoptExisting = true;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--tooling-root':
        parsed.toolingRootDir = value;
        break;
      case '--format':
        parsed.format = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'sync-agents',
    options: parsed,
  };
}

function parseDocsReviewArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === '--guided') {
      parsed.guided = true;
      continue;
    }

    if (token === '--submit-hosted') {
      parsed.submitHosted = true;
      continue;
    }

    if (token === '--poll-hosted') {
      parsed.pollHosted = true;
      continue;
    }

    if (token === '--complete') {
      parsed.complete = true;
      continue;
    }

    if (token === '--run-local-anthropic') {
      parsed.runLocalAnthropic = true;
      continue;
    }

    if (token === '--run-local') {
      parsed.runLocal = true;
      continue;
    }

    if (token === '--apply-output') {
      parsed.applyOutput = true;
      continue;
    }

    if (token === '--rebuild') {
      parsed.rebuild = true;
      continue;
    }

    if (token === '--dry-run') {
      parsed.dryRun = true;
      continue;
    }

    if (token === '--apply') {
      parsed.apply = true;
      continue;
    }

    if (token === '--apply-decision-artifact') {
      parsed.applyDecisionArtifact = true;
      continue;
    }

    if (token === '--refresh-index') {
      parsed.refreshIndex = true;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--llm':
        parsed.llm = value;
        break;
      case '--model':
        parsed.model = value;
        break;
      case '--anthropic-env-var':
        parsed.anthropicEnvVar = value;
        break;
      case '--provider':
        parsed.provider = value;
        break;
      case '--output':
        parsed.outputPath = value;
        break;
      case '--path':
        parsed.scopePath = value;
        break;
      case '--stale-policy':
        parsed.stalePolicy = value;
        break;
      case '--artifact':
        parsed.artifactId = value;
        break;
      case '--sync-target':
        parsed.syncTarget = value;
        break;
      case '--source-root': {
        const [repoId, sourceRootPath] = splitAssignment(value, '--source-root');
        parsed.sourceRootOverrides = [
          ...(parsed.sourceRootOverrides ?? []),
          { repoId, path: sourceRootPath },
        ];
        break;
      }
      case '--max-tokens':
        parsed.maxTokens = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'docs-review',
    options: parsed,
  };
}

function parseModeTransitionArgs(command, argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    if (token === '--resume') {
      parsed.resume = true;
      continue;
    }
    if (token === '--abort') {
      parsed.abort = true;
      continue;
    }
    if (token === '--accept-divergence') {
      parsed.acceptDivergence = true;
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--sync-target':
        parsed.syncTarget = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}" for ${command}.`);
    }
  }

  return { command, options: parsed };
}

function parseSyncAdoptArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    if (token === '--accept-divergence') {
      parsed.acceptDivergence = true;
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--sync-target':
        parsed.syncTarget = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}" for sync-adopt.`);
    }
  }

  return {
    command: 'sync-adopt',
    options: parsed,
  };
}

function parseBootstrapArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }
    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--bundle':
        parsed.bundlePath = value;
        break;
      case '--sync-target':
        parsed.syncTarget = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}" for bootstrap.`);
    }
  }

  return {
    command: 'bootstrap',
    options: parsed,
  };
}

function parsePushArgs(argv) {
  return {
    command: 'push',
    options: parseRootAndSyncTargetArgs(argv, 'push'),
  };
}

function parseRootAndSyncTargetArgs(argv, commandName) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--sync-target':
        parsed.syncTarget = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}" for ${commandName}.`);
    }
  }

  return parsed;
}

function parseSyncTargetArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      if (parsed.targetName !== undefined) {
        throw new Error(`Unexpected argument "${token}".`);
      }
      parsed.targetName = token;
      continue;
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}" for sync-target.`);
    }
  }

  return {
    command: 'sync-target',
    options: parsed,
  };
}

function parsePullPreviewArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--no-pending-proposals') {
      parsed.includePendingProposals = false;
      continue;
    }

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--sync-target':
        parsed.syncTarget = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'pull-preview',
    options: parsed,
  };
}

function parsePullExportArgs(argv) {
  const parsed = {
    proposalIds: [],
  };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--sync-target':
        parsed.syncTarget = value;
        break;
      case '--preview-token':
        parsed.previewToken = value;
        break;
      case '--proposal':
        parsed.proposalIds.push(value);
        break;
      case '--output':
        parsed.outputPath = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'pull-export',
    options: parsed,
  };
}

function parseApplyExportArgs(argv) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      case '--output':
        parsed.outputPath = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}".`);
    }
  }

  return {
    command: 'apply-export',
    options: parsed,
  };
}

function parseRootOnlyArgs(argv, commandName) {
  const parsed = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected argument "${token}".`);
    }

    const value = argv[index + 1];
    if (value === undefined) {
      throw new Error(`Flag "${token}" requires a value.`);
    }
    index += 1;

    switch (token) {
      case '--root':
        parsed.rootDir = value;
        break;
      default:
        throw new Error(`Unknown flag "${token}" for ${commandName}.`);
    }
  }

  return parsed;
}

function writeAgentFileSyncResult(io, result) {
  if (!result) {
    return;
  }

  io.stdout.write('Agent instruction files:\n');
  for (const item of result.results) {
    const suffix = item.warning ? ` — ${item.warning}` : '';
    const stream = item.warning ? io.stderr : io.stdout;
    stream.write(`- ${item.relativePath}: ${item.status}${suffix}\n`);
    if (item.instructionsCurrent === false) {
      // D-411 item 3
      io.stdout.write('  its managed instructions differ from this package\'s; they change only through `vibecompass refresh-workflow` (run --dry-run first, then --apply) or `vibecompass sync-agents`.\n');
    }
    if (item.conflicts?.length > 0) {
      const lineNumbers = item.conflicts.map((conflict) => conflict.line).join(', ');
      io.stderr.write(`  possible workflow overlap on lines ${lineNumbers}; review existing instructions if behavior conflicts.\n`);
    }
  }
}

function writeRefreshWorkflowResult(io, result) {
  io.stdout.write(`${result.dryRun ? 'Planned' : 'Applied'} workflow refresh for ${result.rootDir}\n`);
  writeCompatibilityWarnings(io, result.compatibility);
  io.stdout.write('Project package stamp:\n');
  const projectSuffix = result.projectFile.warning ? ` — ${result.projectFile.warning}` : '';
  const projectStatus = result.dryRun && result.projectFile.changed
    ? `dry-run-${result.projectFile.status}`
    : result.projectFile.status;
  io.stdout.write(`- project.yaml: ${projectStatus}${projectSuffix}\n`);

  io.stdout.write('Workflow files:\n');
  for (const file of result.workflowFiles) {
    const suffix = file.warning ? ` — ${file.warning}` : '';
    io.stdout.write(`- ${file.relativePath}: ${result.dryRun && file.changed ? `dry-run-${file.status}` : file.status}${suffix}\n`);
  }

  io.stdout.write('State manifest:\n');
  io.stdout.write(`- ${result.manifest.path}: ${result.manifest.status} (${result.manifest.documentCount} canonical docs, ${result.manifest.warningCount} warnings)\n`);
  writeAgentFileSyncResult(io, result.agentFileSync);
}

// D-281 close-side worktree cleanup summary. Status lines stay on stdout;
// the actionable per-worktree guidance travels on result.warnings (stderr).
const SURVIVING_WORKTREE_REASON_LABELS = {
  'container-unverified': 'container marker unverified',
  'outside-container': 'outside the lane container',
  'cwd-inside': 'current working directory is inside it',
  'not-absolute': 'recorded path not absolute',
  dirty: 'uncommitted changes',
  'status-unknown': 'cleanliness unknown',
  'no-source-recorded': 'no recorded source repo',
  'git-refused': 'git refused the removal',
};

function writeWorktreeCleanupResult(io, worktreeCleanup) {
  if (!worktreeCleanup) {
    return;
  }

  io.stdout.write('Worktree cleanup:\n');
  for (const removed of worktreeCleanup.removed) {
    io.stdout.write(`- ${removed.repoId}: removed ${removed.worktreePath}\n`);
  }
  for (const surviving of worktreeCleanup.surviving) {
    const label = SURVIVING_WORKTREE_REASON_LABELS[surviving.reason] ?? surviving.reason;
    io.stdout.write(`- ${surviving.repoId}: kept ${surviving.worktreePath} (${label})\n`);
  }
  if (worktreeCleanup.markerRemoved) {
    io.stdout.write('- lane marker removed (token-matched)\n');
  } else if (worktreeCleanup.markerKept) {
    io.stdout.write('- lane marker kept while worktrees survive\n'); // D-281
  }
  if (worktreeCleanup.containerRemoved) {
    io.stdout.write('- container removed (empty)\n');
  }
  if (worktreeCleanup.branch) {
    io.stdout.write(`- branch "${worktreeCleanup.branch}" left in place (close-session never deletes branches)\n`); // D-281
  }
}

// D-282 close-side lane temp-dir cleanup summary. A missing recorded dir is
// benign crash residue and prints nothing, matching recorded-but-missing
// worktrees; guard refusals print the kept path with a short label while the
// actionable guidance travels on result.warnings (stderr).
const KEPT_LANE_TMP_REASON_LABELS = {
  'not-absolute': 'recorded path not absolute',
  'outside-namespace': 'outside the lane temp namespace',
  'lane-id-mismatch': "does not end in the lane's id",
  'cwd-inside': 'current working directory is inside it',
  'remove-failed': 'removal failed',
};

function writeRuntimeCleanupResult(io, runtimeCleanup) {
  if (!runtimeCleanup) {
    return;
  }

  if (runtimeCleanup.removed) {
    io.stdout.write(`Lane temp dir: removed ${runtimeCleanup.tmpDir}\n`);
    return;
  }

  if (runtimeCleanup.reason === 'missing') {
    return;
  }

  const label = KEPT_LANE_TMP_REASON_LABELS[runtimeCleanup.reason] ?? runtimeCleanup.reason;
  io.stdout.write(`Lane temp dir: kept ${runtimeCleanup.tmpDir} (${label})\n`);
}

function shellQuoteSingle(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/** Preserves order, drops duplicate warning strings (D-283 eager validation
 * can surface the same selection warning twice). */
function uniqueStrings(items) {
  return [...new Set(items)];
}

function writeDocumentMaintenanceCheckpoint(io, documentMaintenance) {
  if (!documentMaintenance) {
    return;
  }

  io.stdout.write('Document maintenance checkpoint:\n');
  io.stdout.write(`- Architecture docs: ${documentMaintenance.architectureDocs}\n`);
  io.stdout.write(`- Decision log: ${documentMaintenance.decisionLog}\n`);
  io.stdout.write(`- Session handoff/scratch: ${documentMaintenance.sessionMaintenance}\n`);
}

async function writeCompatibilityPreflightWarnings(io, options = {}, runtime = {}) {
  const result = await inspectProjectCompatibility({
    ...options,
    ...(runtime.cwd ? { cwd: runtime.cwd } : {}),
  });
  writeCompatibilityWarnings(io, result);
}

function writeCompatibilityWarnings(io, result) {
  const warnings = formatCompatibilityWarnings(result);
  if (warnings.length === 0) {
    return;
  }

  io.stderr.write('Compatibility warnings:\n');
  writeWarnings(io, warnings);
  io.stderr.write('Run `vibecompass status` for detail.\n');
}

function writeWarnings(io, warnings = []) {
  for (const warning of warnings) {
    io.stderr.write(`Warning: ${warning}\n`);
  }
}

/** One status line for the lifecycle brief (D-364); failures also arrive as warnings. */
function writeLifecycleBriefResult(io, brief) {
  if (!brief) return;
  const location = brief.path ? ` — ${brief.path}` : '';
  const from = brief.source?.adapter ? ` (from ${brief.source.root_dir})` : '';
  switch (brief.state) {
    case 'off':
      io.stdout.write(`Brief: off (${brief.reason})\n`);
      return;
    case 'kept':
      io.stdout.write(`Brief: current, kept (status ${brief.status ?? 'unknown'}${brief.generatedAt ? `, generated ${brief.generatedAt}` : ''})${location}\n`);
      return;
    case 'regenerated':
      io.stdout.write(`Brief: regenerated, ${brief.status}${from} (was stale: ${(brief.staleReasons ?? []).join('; ') || 'unknown'})${location}\n`);
      return;
    case 'written':
      io.stdout.write(`Brief: ${brief.status}${from}${location}\n`);
      return;
    default:
      io.stdout.write(brief.status
        ? `Brief: incomplete (${brief.state}: ${brief.reason})${location}\n`
        : 'Brief: not written (see warning)\n');
  }
}

function splitAssignment(value, flagName) {
  const separatorIndex = value.indexOf('=');
  if (separatorIndex <= 0 || separatorIndex === value.length - 1) {
    if (flagName === '--repo' && separatorIndex > 0 && separatorIndex === value.length - 1) {
      throw new Error(
        '--repo remote resolved to empty. For a non-Git folder, use --repo-local <id=path> instead of --repo <id=remote>.',
      );
    }
    throw new Error(`${flagName} expects id=value.`);
  }

  return [value.slice(0, separatorIndex), value.slice(separatorIndex + 1)];
}

function usageText() {
  return [
    'Usage:',
    '  vibecompass --version',
    '  vibecompass version',
    '  vibecompass init --name <project-name> --mode <local-only|local-primary|hosted-only> --repo <id=remote> [options]',
    '  vibecompass login [--sync-target <name>] [--api-url <url>] [--no-browser] [options]',
    '                                        Recommended: connect this root to hosted VibeCompass from your browser',
    '  vibecompass sync-target [<name>] [options]',
    '  vibecompass connect-hosted [options]  Advanced: bind with a dashboard token (login does this for you)',
    '  vibecompass sync-credential <set|remove|list> [--sync-target <name>] [options]',
    '                                        Advanced: manage stored tokens for CI or scripts',
    '  vibecompass status [options]',
    '  vibecompass refresh-workflow [--dry-run|--apply] [options]',
    '  vibecompass docs-update [--session <lane-id>] [options]',
    '  vibecompass brief --task <text> [--files <repo:path>...] [--feature <slug>] [--claim <path>] [--session <lane-id>] [--budget <n>] [--json] [options]',
    '                                        Read-only session brief: relevant memory, packed into an estimated token budget',
    '  vibecompass brief --write|--check [--session <lane-id>] [--source-root <path> [--source-session <lane-id>]] [--budget <n>] [--json] [options]',
    '                                        Regenerate the lane\'s sessions/active/<lane-id>/brief.md, or report whether it is stale', // D-364
    '  vibecompass start-session --id <lane-id> --working-on <text> [--role <builder|project-manager>] [--plan-task "<plan-path>#<ID>"...] [--branch <name> [--worktree]] [--no-brief] [options]',
    '  vibecompass close-session --title <text> --completed <text> --architecture-docs <status> --decision-log <status> --session-maintenance <status> [options]',
    '  vibecompass end-session --title <text> --completed <text> --architecture-docs <status> --decision-log <status> --session-maintenance <status> [options]  # alias',
    '  vibecompass continue-session [<lane-id>] [--session <lane-id>] [--working-on <text>] [--plan-task "<plan-path>#<ID>"...] [--no-brief | --source-root <path>] [--json] [options]',
    '  vibecompass list-sessions [--json] [options]',
    '  vibecompass switch-session <id> [options]',
    '  vibecompass rebuild-active-index [--current <lane-id>] [options]',
    '  vibecompass write-lane-marker --session <lane-id> [--dir <path>] [options]',
    '  vibecompass lane-env [--session <lane-id>] [--json] [--no-conventional] [options]',
    '  vibecompass review-check [--session <lane-id>] [--json] [options]',
    '                                        Read-only: parse and check the lane\'s review log as close-session would; exits 1 when the check fails', // D-394
    '  vibecompass review-relay --session <lane-id> --reviewer-model <model> [--reviewer-effort <level>] [--recover] [--past-cap] [--one-pass] [--conversation-closed] [--confirm-each-round] [options]',
    '                                        Owner: relay review rounds for one lane, a read-only reviewer\'s pass and the builder\'s answer; macOS only', // D-419
    '  vibecompass dispatch start --session <lane-id> --prompt <file> --sha256 <digest> [--mode auto|acceptEdits|default] [--reviewer codex --reviewer-model <model> [--reviewer-effort <level>]] [--builder-effort <level>] [options]',
    '  vibecompass dispatch answer --session <lane-id> --text <owner\'s words> [--reviewer codex --reviewer-model <model> [--reviewer-effort <level>] [--past-cap] | --close] [--builder-effort <level>] [options]',
    '  vibecompass dispatch wait <run-id> | dispatch recover --session <lane-id> | dispatch ask-rules',
    '                                        Owner\'s go: start a lane\'s builder headless, or send it your answer, detached; wait reads the stop; macOS only', // D-424, D-425
    '  vibecompass dispatch check [--root <path>]',
    '                                        Read-only: can the dispatch run here with the Codex reviewer? Exits 0 if so, 1 with what\'s missing', // D-431
    '  vibecompass ready-for-review [--session <lane-id>] [--path <repo-id>:<path>|<root-path>...] [--json] [options]',
    '                                        Builder: mark the round ready for review (fingerprints the handoff, the record, and the work)', // D-419
    '  vibecompass review-settings [--check <warn|block|off>] [--round-cap <n>] [--json] [options]',
    '                                        Show the review check and round cap; --check sets the check and --round-cap the cap (1-10) in project.yaml', // D-420, D-433
    '  vibecompass append-decision --target <domain.md> --entry <staged-entry.md> [--group <label>] [options]',
    '  vibecompass refresh-decision-index [--check] [--session <lane-id>] [--group <label>] [options]',
    '  vibecompass next-decision-id [options]',
    '  vibecompass sync-agents [options]',
    '  vibecompass push [options]',
    '                                        Checks every canonical document for common key formats first; refuses to upload on a match by default', // D-406
    '                                        A push over 4 MB goes compressed in parts (up to 25 MB compressed, 50 MB uncompressed, 4 MB per document)', // D-422
    '  vibecompass secret-check [--json] [--allow <path>:<line> [--fingerprint <fp>] --reason <text>] [options]',
    '                                        Read-only: the check push runs, over the whole root; exits 1 on a match no record allows. --allow records a match that is not a secret', // D-406
    '  vibecompass bootstrap --bundle <file> [--root <dir>]',
    '  vibecompass sync-adopt [--accept-divergence] [options]',
    '  vibecompass promote-hosted [--resume|--abort] [options]',
    '  vibecompass demote-hosted [--accept-divergence] [options]',
    '  vibecompass pull-preview [options]',
    '  vibecompass pull-export [options]',
    '  vibecompass apply-export [options]',
    '  vibecompass docs-review --guided [options]',
    '',
    'Init options:',
    '  --root <path>                        Project-memory root. Defaults to .compass',
    '  --tooling-root <path>                Owner directory for workflow files and placement defaults',
    '  --slug <slug>                        Optional project slug',
    '  --description <text>                 Optional short project description',
    '  --placement <workspace-root|dedicated-memory-repo|primary-repo>',
    '                                        Optional explicit placement pattern',
    '  --guided                             Ask placement and setup questions interactively',
    '  --repo <id=remote>                   Repeatable Git-backed repo descriptor',
    '  --repo-local <id=path>               Repeatable local folder source for non-Git projects',
    '  --repo-branch <id=branch>            Optional per-repo default branch',
    '  --sync-api-url <url>                 Optional hosted sync api_url',
    '  --sync-project-id <id>               Optional hosted sync project_id',
    '  --sync-credential-env-var <name>     Optional hosted sync env var reference',
    '  --with-workflow                      Scaffold context.md and workflow guide files',
    '  --with-claude                        Create a starter CLAUDE.md if missing',
    '  --with-agents                        Create a starter AGENTS.md if missing',
    '  --adopt-existing-agent-files         Adopt existing unmarked agent files after init',
    '  --start-session                      Open the first builder session after init',
    '  --session-working-on <text>          Required with --start-session outside guided mode',
    '  --session-id <lane-id>                Required with --start-session; names the first builder lane',
    '  --close-session-git-publish          Include a Git publish step in the stored close-session workflow',
    '  --close-session-git-remote <name>    Default Git remote name for that close-session publish step',
    '  --review-round-cap <n>               Review passes before the builder stops and asks the owner, 1-10 (default 3); writes metadata.workflow.review.round_cap', // D-420
    '  --force                              Overwrite an existing project.yaml',
    '  --replace-active-lanes               Allow --force to replace a root that has active session lanes',
    '',
    'Connect-hosted options (advanced; on a terminal, Enter at the token prompt starts the browser sign-in):',
    '  --root <path>                        Project-memory root. Defaults to .compass',
    '  --target <name>                      Add or update a named sync target (e.g. dev, prod)',
    '                                        First named target becomes the default; flat sync fields mirror the default target',
    '  --sync-api-url <url>                 Hosted sync api_url',
    '  --sync-project-id <id>               Hosted sync project_id',
    '  --sync-credential-env-var <name>     Hosted sync env var reference',
    '  --token-stdin                        Store the sync token read from stdin (first non-empty line)',
    '  --no-store                           Do not store a token; rely on the env var only',
    '  --credential-store <auto|keychain|file>',
    '                                        Where to keep the token. auto prefers the OS keychain', // D-355
    '                                        Without --target, replaces any existing flat project.yaml sync binding',
    '',
    'Sync-target options:',
    '  vibecompass sync-target              List named sync targets and the current default',
    '  vibecompass sync-target <name>       Switch the default sync target (re-mirrors flat sync fields)',
    '  --root <path>                        Project-memory root. Defaults to .compass',
    '',
    'Login options (recommended path):', // D-355, D-356
    '  vibecompass login                    Sign in from the terminal: opens the dashboard, you approve a short code, the sync token is stored locally',
    '  --root <path>                        Project-memory root. Defaults to .compass',
    '  --sync-target <name>                 Sign in for a named sync target (add --api-url to create a new one)',
    '  --api-url <url>                      Hosted URL for an unbound root or a new target. Defaults to https://vibecompass.dev',
    '  --project-id <id>                    Pre-select a hosted project on the approval page',
    '  --sync-credential-env-var <name>     Override env-var name recorded in a new binding. Defaults to VIBECOMPASS_SYNC_TOKEN',
    '  --label <text>                       Device label shown in the dashboard. Defaults to the hostname',
    '  --credential-store <auto|keychain|file>',
    '                                        Where to keep the token. auto prefers the OS keychain',
    '  --poll-timeout <seconds>             Stop waiting for approval after this long. Defaults to the code lifetime',
    '  --no-browser                         Print the link without opening a browser',
    '',
    'Sync-credential options (advanced):', // D-355
    '  vibecompass sync-credential set      Store a dashboard token for the bound project (hidden prompt, --token-stdin, or --from-env)',
    '  vibecompass sync-credential remove   Forget the stored token for the bound project',
    '  vibecompass sync-credential list     List stored tokens (metadata only, never values)',
    '  --root <path>                        Project-memory root. Defaults to .compass',
    '  --sync-target <name>                 Address a named sync target',
    '  --api-url <url> --project-id <id>    Address a hosted project without a bound root',
    '  --token-stdin                        Read the token from stdin (first non-empty line)',
    '  --from-env                           Store the value currently in the binding env var',
    '  --credential-store <auto|keychain|file>',
    '                                        Where to keep the token. auto prefers the OS keychain',
    '  --label <text>                       Label recorded with the stored token',
    '  --json                               list: print entries as JSON',
    '',
    'Status options:',
    '  --root <path>                        Project-memory root. Defaults to .compass',
    '  --tooling-root <path>                Directory where agent files are inspected. Defaults to cwd',
    '  --json                               Print the typed status model as JSON',
    '',
    'Refresh-workflow options:',
    '  --root <path>                        Project-memory root. Defaults to .compass',
    '  --tooling-root <path>                Directory where agent files are refreshed. Defaults to cwd',
    '  --dry-run                            Show planned refresh without changing files (default)',
    '  --apply                              Apply the planned workflow refresh',
    '  --update-package-stamp               Update an existing project.yaml package_version stamp',
    '  --allow-downgrade-templates          Allow applying templates with a CLI older than the root stamp',
    '',
    'Docs-update options:',
    '  --root <path>                        Project-memory root. Explicit --root wins; otherwise the nearest worktree lane marker supplies it, else .compass',
    '  --session <lane-id>                  Active session lane to inspect. Omitted: nearest worktree lane marker, else the single active lane; 2+ active lanes require --session or a marker', // D-277
    '  --changed <repo:path|path>           Repeatable explicit changed path; defaults to git status when omitted',
    '  --json                               Print the typed docs-update plan as JSON',
    '',
    'Start-session options:',
    '  --root <path>                        Project-memory root. Defaults to .compass',
    '  --tooling-root <path>                Tooling root that contains CLAUDE.md. Defaults to cwd; follows the memory root placement when a marker supplies the root or cwd has no CLAUDE.md under an explicit --root',
    '  --working-on <text>                  Required active-session summary',
    '  --id <lane-id>                       Required active session lane ID',
    '  --role <builder|project-manager>     The lane\'s role, recorded in session.yaml (default builder). A project manager opens its own short lanes with --role project-manager; a lane keeps its role, and continue-session resumes it in that role', // D-392
    '  --feature <slug>                     Repeatable feature slug for the lane',
    '  --repo <id>                          Repeatable repo ID for the lane',
    '  --claim <path>                       Repeatable path claim for overlap warnings',
    '  --architecture-doc <path>            Repeatable architecture doc path the lane expects to edit',
    '  --plan-task "<plan-path>#<ID>"       Repeatable plan task the lane works on, such as "architecture/<domain>/<feature>/<plan>.md#PM3"; quote it, since # is a glob character in zsh', // D-395
    '                                        The plan must be a root-relative .md file under architecture/ whose ## Next steps has a task line for <ID> (- [ ] <ID> — <scope>); otherwise nothing is written', // D-393
    '                                        A ticked task warns and is kept. Stored as plan_tasks in session.yaml; the plan joins architecture_docs; close-session lists the links in the note',
    '  --decision-domain-file <domain.md>   Repeatable decision domain file the lane expects to edit (alias: --decision-domain)',
    '  --branch <name>                      Opt-in git binding: create or reuse this branch in every bound --repo; requires at least one --repo', // D-281
    '                                       A new branch starts at the checkout\'s HEAD, or at its upstream when HEAD is behind it (fetched first, no prompts, 15-second limit; offline, and always on Windows, it compares with the upstream as last fetched); an existing branch is used as it is', // D-411, D-413
    '  --worktree                           With --branch: provision per-repo worktrees under <workspace>/worktrees/<lane-id>/<repo-id> and write the lane marker into the container', // D-279
    '  --date <YYYY-MM-DD>                  Optional explicit session date',
    '  --last-thing-completed <text>        Optional override for the CLAUDE.md current-session block',
    '  --blockers <text>                    Optional current blockers summary',
    '  --next-session-should <text>         Optional current-session handoff summary',
    '  --no-brief                           Skip the lane brief for this command (sessions/active/<lane-id>/brief.md); lifecycle commands write it only when project.yaml sets brief.enabled: true (opt-in)', // D-359, D-364, D-368
    '',
    'Close-session options (also accepted by end-session):',
    '  --root <path>                        Project-memory root. Explicit --root wins; otherwise the nearest worktree lane marker supplies it, else .compass',
    '  --tooling-root <path>                Tooling root that contains CLAUDE.md. Defaults to cwd; follows the memory root placement when a marker supplies the root or cwd has no CLAUDE.md under an explicit --root',
    '  --title <text>                       Required display title for the finalized session note; the note\'s file name keeps at most 80 characters of it, and its heading keeps all of it', // D-411
    '  --worked-on <text>                   Optional override for "What we worked on"',
    '  --session <lane-id>                  Active session lane to close. Omitted: nearest worktree lane marker, else the single active lane; 2+ active lanes require --session or a marker', // D-277
    '  --completed <text>                   Repeatable completed item',
    '  --decision <text>                    Repeatable decision reference or summary',
    '  --model <text>                       Optional repeatable model contribution entry',
    '  --blocker <text>                     Repeatable blocker or open question',
    '  --next-step <text>                   Repeatable next-session step',
    '  --review-override <reason>           Close despite a failed review check, block mode included; only on the owner\'s instruction, with the owner\'s reason in the owner\'s words', // D-394
    '  --review-note <text>                 Repeatable line added at the end of the note\'s ## Review section',
    '  --architecture-docs <status>         Required checkpoint: updated|not-needed|deferred',
    '  --decision-log <status>              Required checkpoint: updated|not-needed|deferred',
    '  --session-maintenance <status>       Required checkpoint: updated|not-needed|deferred',
    '  --last-thing-completed <text>        Optional override for the CLAUDE.md completed summary',
    '  --next-session-should <text>         Optional override for the CLAUDE.md next-session summary',
    '',
    'Continue-session options:', // D-353
    '  --root <path>                        Project-memory root. Explicit --root wins; otherwise the nearest worktree lane marker supplies it, else .compass',
    '  --tooling-root <path>                Tooling root that contains CLAUDE.md. Defaults to cwd; follows the memory root placement when a marker supplies the root',
    '  --session <lane-id>                  Lane to resume; positional ID is also accepted. Omitted: nearest worktree lane marker, else the single active lane; 2+ active lanes fail closed and print the lane inventory', // D-277
    '  --working-on <text>                  Optional refreshed lane scope; rewrites working_on in session.yaml, the index, wip.md, and CLAUDE.md',
    '  --plan-task "<plan-path>#<ID>"       Repeatable: link another plan task, validated as start-session does; links are only added, never removed', // D-395
    '  --date <YYYY-MM-DD>                  Optional explicit resume date (the lane keeps its opening date and session number)',
    '  --last-thing-completed <text>        Optional override for the CLAUDE.md current-session block',
    '  --blockers <text>                    Optional current blockers summary',
    '  --next-session-should <text>         Optional current-session handoff summary',
    '  --json                               Print the resume result (lane, paths, runtime, other lanes, brief, warnings) as JSON',
    '  --no-brief                           Leave the lane brief as it is; with project.yaml brief.enabled: true (opt-in) resume keeps a current brief and regenerates a missing or stale one', // D-368
    '  --source-root <path>                 Dual-root dogfood: build the brief from this memory root\'s matching lane (same id, session date, and number) and write it only into this lane; the source root is only read', // D-255
    '  --source-session <lane-id>           With --source-root: the source lane id, which must equal the resumed lane',
    '',
    'Brief options:',
    '  --root <path>                        Project-memory root. Explicit --root wins; otherwise the nearest worktree lane marker supplies it, else .compass',
    '  --session <lane-id>                  Lane to brief. Omitted: nearest worktree lane marker, else the single active lane; 2+ active lanes require --session or a marker', // D-277
    '  --task <text>                        Task text (print mode). Omitted: the lane\'s working-on',
    '  --files <repo:path>...               Files the task touches (print mode)',
    '  --feature <slug>, --claim <path>     Repeatable feature slug and path claim (print mode)',
    '  --budget <n>                         Estimated-token budget (default 6000, minimum 800)',
    '  --write                              Regenerate the lane\'s brief.md from its working-on, claims, and feature slugs, under the root lock',
    '  --check                              Report whether the lane\'s brief.md is current or stale against its header bindings; writes nothing',
    '  --source-root <path>                 With --write/--check: read this memory root\'s matching lane instead (dual-root dogfood); never written', // D-255
    '  --source-session <lane-id>           With --source-root: the source lane id, which must equal the lane being briefed',
    '  --json                               Print the result as JSON',
    '',
    'List/switch-session options:',
    '  --root <path>                        Project-memory root. Defaults to .compass',
    '  --session <lane-id>                  Lane ID for switch-session; positional ID is also accepted',
    '  --json                               list-sessions: print the lane inventory as JSON (every lane carries its role and planTasks, a list of { plan, id })', // D-392, D-395
    '                                        list-sessions shows a stage: line for a lane with a ready-for-review mark or relay state (--json stage and stageReason, null otherwise)', // D-419
    '',
    'Rebuild-active-index options:',
    '  --root <path>                        Project-memory root. Defaults to .compass',
    '  --current <lane-id>                  Explicit current-lane selection; required when multiple lanes are active and the existing pointer is invalid',
    '',
    'Write-lane-marker options:', // D-280
    '  --session <lane-id>                  Required active lane the marker binds to',
    '  --dir <path>                         Marker target directory; defaults to cwd. Must be path-disjoint from the memory root',
    '  --root <path>                        Project-memory root. Explicit --root wins; otherwise the nearest worktree lane marker supplies it, else .compass',
    '',
    'Lane-env options:', // D-282
    '  --root <path>                        Project-memory root. Explicit --root wins; otherwise the nearest worktree lane marker supplies it, else .compass',
    '  --session <lane-id>                  Lane to export. Omitted: nearest worktree lane marker, else the single active lane; 2+ active lanes require --session or a marker', // D-277
    '  --json                               Print the runtime assignment as JSON instead of shell export lines',
    '  --no-conventional                    Omit the conventional PORT/TMPDIR alias exports',
    '                                        Consume with: eval "$(vibecompass lane-env)"; defaults come from project.yaml runtime.{port_base,port_step,tmp_base}; use --worktree for independent same-repo dev servers',
    '',
    'Review-check options:', // D-394
    '  --root <path>                        Project-memory root. Explicit --root wins; otherwise the nearest worktree lane marker supplies it, else .compass',
    '  --session <lane-id>                  Lane to check. Omitted: nearest worktree lane marker, else the single active lane; 2+ active lanes require --session or a marker', // D-277
    '  --json                               Print the parse and check as JSON: findings with their states, owner lines, passes, failures',
    '                                        The check reads wip.md › ## Review log and project.yaml metadata.workflow.review (check warn|block|off, round_cap 1-10); it writes nothing',
    '',
    'Review-relay options (the owner runs it; it never closes, pushes, merges, publishes, or releases):', // D-419
    '  --session <lane-id>                  Required every time, even with one active lane: the builder lane to relay',
    '  --root <path>                        Project-memory root. Explicit --root wins; otherwise the nearest worktree lane marker supplies it, else .compass',
    '  --reviewer <codex|claude>            The reviewer tool (default codex); it runs read-only, only on a version listed as supported, and writes no file',
    `                                        Listed on macOS: ${describeListedReviewers('darwin')}`,
    '  --reviewer-model <model>             The reviewer\'s model; required for Codex, which the relay starts without your Codex settings\' model',
    '  --reviewer-effort <level>            Codex\'s reasoning effort for this run, one the model lists in Codex\'s bundled catalog (codex debug models --bundled),',
    '                                        such as medium, xhigh, or max; checked before anything starts. Default: the model\'s own',
    '  --fresh-reviewer                     Start a new reviewer thread instead of resuming the lane\'s',
    '  --one-pass                           Run one pass and stop, even when the mark names a Claude Code conversation (keep its window open)',
    '  --conversation-closed                Confirm, for the loop, that the builder\'s conversation is closed and was started in this folder',
    '  --confirm-each-round                 In the loop, wait for Enter after each pass\'s findings before the builder\'s turn',
    '  --builder-mode <default|acceptEdits|auto>',
    '                                        The builder turn\'s permission mode (default: default); bypass modes are refused',
    '  --past-cap                           Once the lane has reached the cap: one pass past it, recorded with an owner line (and in the loop, when it leaves findings, the builder\'s answer)',
    '  --reviewer-timeout <minutes>         End a reviewer turn after this long (default 45)',
    '  --builder-timeout <minutes>          End a builder turn after this long (default 60)',
    '  --recover                            Start no agent: finish a recorded write and report an interrupted turn, then exit',
    '                                        The run is the owner\'s go for passes up to the cap, counting those in the log. With a mark that names a closed Claude Code',
    '                                        conversation it loops (a pass, then the builder\'s fixed address-review turn) until a clean pass or the cap; otherwise one pass.',
    '                                        Each stop prints the reason, the open findings, the choices, and in the loop `claude --resume <id>`. macOS only for now',
    '',
    'Dispatch options (start and answer are the owner\'s go commands, given as your own `!` line or permission-dialog approval on the exact command):', // D-424, D-425
    '  --session <lane-id>                  Required: the lane the go names. A start needs a lane id that isn\'t open; an answer needs the lane\'s dispatched builder',
    '  --root <path>                        Project-memory root. Explicit --root wins; otherwise the nearest worktree lane marker supplies it, else .compass',
    '  --prompt <file> --sha256 <digest>    start: the build prompt and its SHA-256 (shasum -a 256 <file>); a file whose digest differs is refused, and the checked bytes are sent',
    '  --text <words>                       answer: the owner\'s text, sent inside the fixed frame "The owner answers:"',
    '  --close                              answer: a close go; only its turn may close the lane',
    '  --past-cap                           answer, with a reviewer: once the lane has reached the cap, a go for one pass past it. The builder answers what waits',
    '                                        for it and marks, and the relay runs that one pass, recorded with an owner line, and, when the pass leaves findings, the builder\'s answer to it.',
    '                                        Refused below the cap',
    '  --mode <auto|acceptEdits|default>    The builder\'s permission mode (default auto; an answer defaults to the lane start\'s); bypass modes are refused',
    '  --reviewer <codex|claude> --reviewer-model <model>',
    '                                        Let the review relay follow each turn that marks a round, up to the cap, in the same run',
    '  --reviewer-effort <level>            The Codex reviewer\'s reasoning effort, one the model lists in Codex\'s bundled catalog; needs a reviewer.',
    '                                        Default: the model\'s own; an answer that names none takes the lane start\'s',
    '  --builder-effort <low|medium|high|xhigh|max>',
    '                                        Claude Code\'s --effort for every builder turn of the run, relayed turns included. Default: your own',
    '                                        Claude Code settings; an answer that names none takes the lane start\'s',
    '  --allow <rule>                       Repeatable: a Claude Code allow rule for this go\'s turn, such as "Bash(npm test *)"',
    '  --builder-timeout <minutes>          End the go\'s builder turn after this long (default 240)',
    '  --reviewer-timeout, --relay-builder-timeout <minutes>',
    '                                        The relay\'s turn limits inside the run (defaults 45 and 60)',
    '  wait <run-id> [--timeout <minutes>]  Read-only: block until the run stops, then print the stop; a run that ended prints its last stop from the run history.',
    '                                        Exits 0 when it printed a stop the run recorded, whatever its kind; 2 at its own --timeout; 1 when it has no',
    '                                        recorded stop to print (no such run, or the run\'s process ended without recording one)',
    '  recover --session <lane-id>          Inspect a run that stopped without recording its end and settle it; never signals, never starts a turn',
    '  recover … --settle <turn-id>         The owner settles a turn recorded without its process once no process carries its id (its prompt was never sent)',
    '  ask-rules                            Print the ask rules for running the relay and the go commands, for you to add to your own settings, and',
    '                                        which of your settings files already hold them (read only from each file\'s permissions.ask list)', // D-431
    '  check                                Read-only: the platform, the claude and codex the OS runs with their versions (any other install is listed',
    '                                        by path, never run), which settings files hold the ask rules, and the review settings. Exits 0 when the',
    '                                        dispatch can run here with the Codex reviewer, 1 with what\'s missing; the ask rules and review settings are',
    '                                        reported, never required', // D-431, D-432
    '                                        Each go checks first (the digest, Claude Code 2.1.330 or later, the lane, any live run), records the go, then starts the run detached and',
    '                                        prints its id. Each stop prints the reason, the builder\'s last message, refusals, open findings, and the choices, each with its exact go',
    '',
    'Ready-for-review options:', // D-419
    '  --root <path>                        Project-memory root. Explicit --root wins; otherwise the nearest worktree lane marker supplies it, else .compass',
    '  --session <lane-id>                  Lane to mark. Omitted: nearest worktree lane marker, else the single active lane; 2+ active lanes require --session or a marker',
    '  --path <repo-id>:<path>|<path>       Repeatable: a file or folder under review outside the lane\'s worktrees, in a project.yaml repository or relative to the memory root',
    '                                        Writes sessions/active/<lane-id>/ready.json: SHA-256 of handoff.md › ## Builder → Reviewer, of wip.md › ## Review log, and of the work',
    '                                        (each worktree\'s HEAD, staged diff, tracked and untracked files, and checked-out submodules, plus each --path), the round id they make, and the',
    '                                        builder\'s Claude Code conversation when CLAUDE_CODE_SESSION_ID is set. Refused while a finding waits for the builder\'s response',
    '                                        and no owner line defers it, and when the lane has no worktree and no --path. In a hand-run lane it changes only the stage',
    '  --json                               Print the mark as JSON',
    '',
    'Review-settings options:', // D-420
    '  --root <path>                        Project-memory root. Explicit --root wins; otherwise the nearest worktree lane marker supplies it, else .compass',
    '  --check <warn|block|off>             Set metadata.workflow.review.check under the memory-root lock; every other key is kept. On a failed review check, warn', // D-433
    '                                        closes and records the failures in the note, block refuses to close, and off skips the check',
    '  --round-cap <n>                      Set metadata.workflow.review.round_cap, a whole number from 1 to 10, under the memory-root lock; every other key is kept',
    '                                        Without --check or --round-cap the command writes nothing; with both, one write. The check uses a new value at once;',
    '                                        context.md shows it after the next refresh-workflow --apply',
    '  --json                               Print check, round_cap, where each came from, and any warning as JSON',
    '',
    'Secret-check options:', // D-406
    '  --root <path>                        Project-memory root. Explicit --root wins; otherwise the nearest worktree lane marker supplies it, else .compass',
    '  --json                               Print every match (path, line, column, rule, fingerprint, allowed), counts per rule, and unused records as JSON',
    '  --allow <path>:<line>                Record the match on that line as not a secret, in secret-check-allow.yaml at the root; a record holds the path, rule, and a hash of the match, never the match',
    '  --fingerprint <fp>                   With --allow: choose one match when the line has several (the refusal lists each one\'s column, rule, and fingerprint)',
    '  --reason <text>                      Required with --allow: one line saying why the match is not a secret',
    '                                        The rules are common key formats: private keys, provider tokens, URL passwords, and values after secret-named keys. Output names the path, line, and rule, never the matched text',
    '                                        project.yaml metadata.workflow.secret_check sets what push does on a match: block (the default) refuses, warn uploads anyway, off skips; close-session warns',
    '',
    'Decision-log options (append-decision / next-decision-id):',
    '  --root <path>                        Project-memory root. Defaults to .compass',
    '  --target <domain.md>                 Decision domain file under decisions/ (e.g. cross-cutting.md); never INDEX.md',
    '  --entry <path>                       Staged entry file starting with "### D-NEXT — <title>"; the D-number is allocated atomically at write time', // D-276
    '  --group <label>                      Grouped index group label for the index refresh (e.g. "2026-07-03 — Session 3 (lane-x lane)"); defaults to the resolvable lane context', // D-283
    '  --session <lane-id>                  append-decision: lane whose date/session/id labels the index group; defaults to the nearest worktree lane marker, else the single active lane. A --session naming a lane that is not active fails before anything is appended', // D-277
    '',
    'Refresh-decision-index options:', // D-283
    '  --root <path>                        Project-memory root. Defaults to .compass',
    '  --check                              Validate the grouped index against canonical decision entries without writing',
    '  --session <lane-id>                  Lane whose date/session/id labels a new group; defaults to the nearest worktree lane marker, else the single active lane', // D-277
    '  --group <label>                      Explicit group label for appended rows; wins over the lane-derived label',
    '                                        Structure-preserving: existing groups/rows are kept verbatim; unparseable structure fails closed',
    '',
    'Sync-agents options:',
    '  --root <path>                        Project-memory root. Defaults to .compass',
    '  --tooling-root <path>                Directory where agent files are written. Defaults to cwd',
    '  --format <name>                      Optional format: claude_md, agents_md, cursor_rules, copilot_instructions',
    '  --adopt-existing                     Append managed blocks to existing unmarked files',
    '  --dry-run                            Show planned writes without changing files',
    '                                       sync-agents and refresh-workflow --apply write each whole managed block; start-session, continue-session, switch-session, and close-session write only its project facts (the memory root\'s path, the project name, the Project Snapshot) and create a missing file', // D-411
    '',
    'Sync transport options:',
    '  push --root <path>                   Push canonical local project memory to hosted, after the secret check (see Secret-check options)',
    '  --sync-target <name>                 Use a named sync target for this command (push, pull-preview, pull-export, docs-review)',
    '  pull-preview --root <path>           Preview hosted proposals and remote state',
    '  pull-preview --no-pending-proposals  Exclude pending proposals from preview',
    '  pull-export --proposal <id>          Export a selected proposal; repeatable',
    '  pull-export --preview-token <token>  Export from a specific preview token',
    '  pull-export --output <path>          Output path under root; defaults to state/pull-export.json',
    '  apply-export --output <path>         Apply exported bundle; defaults to state/pull-export.json',
    '',
    'Docs-review options:',
    '  --root <path>                        Project-memory root. Defaults to .compass',
    '  --guided                             Accepted for the explicit comprehensive-review workflow',
    '  --submit-hosted                      Submit the generated review request to hosted sync',
    '  --poll-hosted                        Poll hosted docs-review run status and update state/docs-review.json',
    '  --complete                           Mark accepted docs-review changes as completed locally',
    '  --run-local                          Run the generated review request with a local provider',
    '  --source-root <id=path>              Repeatable run-local source root override for Git-backed repos',
    '  --provider <name>                    Local provider for --run-local. Currently: anthropic',
    '  --run-local-anthropic                Compatibility alias for --run-local --provider anthropic',
    '  --apply-output                       Apply accepted architecture doc blocks from review output',
    '  --output <path>                      Review output path for --apply-output; defaults to state/docs-review-output.md',
    '  --rebuild                            Preview or prepare an explicit architecture-doc rebuild',
    '  --dry-run                            Preview docs-review rebuild changes; default with --rebuild',
    '  --apply                              Apply docs-review rebuild preparation; only valid with --rebuild',
    '  --path <architecture/path>           Scope --rebuild to an architecture directory',
    '  --stale-policy <keep|archive>        Rebuild stale-doc handling; defaults to keep',
    '  --apply-decision-artifact            Append an accepted hosted decision artifact locally',
    '  --artifact <id>                      Artifact ID for --apply-decision-artifact',
    '  --refresh-index                      Also regenerate decisions/INDEX.md after applying a decision artifact',
    '  --llm <name>                         Preferred LLM/provider to run the external architecture review',
    '  --model <name>                       Model name to record for the review',
    '  --anthropic-env-var <name>           Env var to use for local Anthropic docs-review runtime',
    '  --max-tokens <number>                Local Anthropic max_tokens, 1024-32000. Defaults to 16000',
  ].join('\n');
}

function createDefaultIo() {
  return {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  };
}

function formatOptionalRootFlag(rootDir) {
  if (!rootDir || rootDir === '.compass') {
    return '';
  }

  return ` --root ${rootDir}`;
}

function writeExistingInitProjectResult(io, existingProject) {
  const rootFlag = formatOptionalRootFlag(existingProject.displayPath);
  const active = existingProject.activeSummary ?? { count: 0, current: null };

  if (existingProject.status === 'ambiguous') {
    (io.stderr ?? process.stderr).write(
      [
        'Multiple VibeCompass project memory roots found:',
        ...existingProject.candidates.map((candidate) => `- ${candidate.displayPath}`),
        'Pass --root explicitly to choose one.',
        '',
      ].join('\n'),
    );
    return 1;
  }

  if (existingProject.status === 'unreadable') {
    (io.stderr ?? process.stderr).write('VibeCompass project memory already exists, but project.yaml is unreadable.\n');
    (io.stderr ?? process.stderr).write(`Root: ${existingProject.displayPath}\n`);
    (io.stderr ?? process.stderr).write(`Project file: ${existingProject.projectFilePath}\n`);
    (io.stderr ?? process.stderr).write(`Error: ${existingProject.errorMessage}\n`);
    if (active.count > 0) {
      (io.stderr ?? process.stderr).write(`Active lanes: ${formatActiveLaneSummary(active)}\n`);
      (io.stderr ?? process.stderr).write('Close active lanes before replacing this root, or pass --force --replace-active-lanes if replacement is intentional.\n');
    } else {
      (io.stderr ?? process.stderr).write('Fix project.yaml manually, or rerun with --force if replacement is intentional.\n');
    }
    return 1;
  }

  const config = existingProject.projectConfig;
  const repos = Array.isArray(config.repos)
    ? config.repos.map((repo) => repo.id).filter(Boolean)
    : [];
  io.stdout.write('VibeCompass is already initialized — here is how to continue.\n');
  io.stdout.write(`Project: ${config.name ?? 'Unknown'}\n`);
  io.stdout.write(`Mode: ${config.mode ?? 'Unknown'}\n`);
  io.stdout.write(`Root: ${existingProject.displayPath}\n`);
  io.stdout.write(`Repos: ${repos.length > 0 ? repos.join(', ') : 'None recorded'}\n`);
  io.stdout.write(`Active lanes: ${formatActiveLaneSummary(active)}\n`);
  io.stdout.write('Next commands:\n');
  io.stdout.write(`- vibecompass status${rootFlag}\n`);
  io.stdout.write(`- vibecompass list-sessions${rootFlag}\n`);
  io.stdout.write(`- vibecompass start-session${rootFlag} --id LANE_ID --working-on "TASK"\n`);
  io.stdout.write(`- vibecompass docs-review${rootFlag} --guided\n`);
  io.stdout.write(`- vibecompass sync-agents${rootFlag}\n`);
  if (['local-primary', 'hosted-only'].includes(config.mode)) {
    io.stdout.write(`- vibecompass connect-hosted${rootFlag}\n`);
  }
  return 0;
}

function formatActiveLaneSummary(activeSummary) {
  if (!activeSummary || activeSummary.count === 0) {
    return 'none';
  }

  return `${activeSummary.count}${activeSummary.current ? ` (current: ${activeSummary.current})` : ''}`;
}

async function main() {
  try {
    const exitCode = await runCli(process.argv.slice(2));
    process.exitCode = exitCode;
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}

if (isDirectExecution(process.argv[1], import.meta.url)) {
  main();
}

export function isDirectExecution(entryPath, moduleUrl = import.meta.url) {
  if (!entryPath) {
    return false;
  }

  try {
    return moduleUrl === pathToFileURL(realpathSync(entryPath)).href;
  } catch {
    return false;
  }
}
