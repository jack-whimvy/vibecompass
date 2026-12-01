import { checkProjectMemorySecrets, renderSecretCheckSummary, renderSecretMatchLines } from './secret-check.js';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, readdir, realpath, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { refreshLaneBriefForLifecycle } from './brief-lifecycle.js';
import { scanProjectMemory } from './project-memory.js';
import {
  buildDeferredFindingNextSteps,
  evaluateReviewRecord,
  formatReviewFailure,
  renderReviewSection,
} from './review-log.js';
import { parseSimpleYaml } from './simple-yaml.js';
import { buildCloseSessionGuidance, resolveWorkflowSettings } from './workflow.js';
import { syncAgentInstructionFiles } from './generators/agent-files/index.js';
import { START_MARKER } from './generators/agent-files/markers.js';
import { planDocsUpdate } from './docs-update.js';
import {
  captureBaseRevisions,
  normalizeBranchName,
  preflightGitBinding,
  provisionGitBinding,
  refreshUpstreamsForBinding,
  removeLaneWorktreesAtClose,
  rollbackGitBinding,
} from './git-binding.js';
import { memoryRootCreatedByLock, withMemoryRootLock } from './serialization.js';
import { findDuplicateDecisionIds, formatDecisionId } from './decisions.js';
import {
  assignLanePort,
  buildLaneTmpDir,
  computeLaneTmpRootKey,
  removeLaneTmpDirAtClose,
  resolveRuntimeSettings,
} from './lane-runtime.js';
import {
  LANE_MARKER_FILENAME,
  assertLaneMarkerSnapshotCurrent,
  assertMarkerTargetDisjoint,
  findEnclosingGitDir,
  readLaneMarker,
  renderLaneMarker,
  resolveLaneMarkerContext,
  resolveLaneSelection,
  validateLaneId,
} from './lane-marker.js';
import { PACKAGE_VERSION } from './version.js';
import { computeLaneStage, laneHasRelayFiles, renderStage } from './relay-stage.js';
import { createProcessTable, inspectRelayForClose, readRelayState, readRelayView, removeConversationLockForLane } from './relay-state.js';
import { inspectDispatchForClose, inspectDispatchForStart, laneDispatchDir, readDispatchView, reconcileRunHistory, renderGoLines, writeClosedMark } from './dispatch-state.js';
import { formatRecordTime } from './relay-record.js';
import { cliSpelling, shellWord } from './relay-adapters.js';
import { formatPlanTaskRef, resolvePlanTaskRefs, splitPlanTaskRef } from './plan-tasks.js';
// This lazy-only cycle is intentional: manifest.js reads lane state from this
// module, and session command handlers rewrite the derived manifest after
// lane mutations. Keep both sides free of top-level calls into the other.
import { writeStateManifest } from './manifest.js';

const CURRENT_SESSION_REQUIRED_FIELDS = ['Date:', 'Working on:', 'Last thing completed:', 'Blockers:', 'Next session should:'];
const WIP_HEADER_PATTERN = /^# WIP — (\d{4}-\d{2}-\d{2}) \(session (\d+)\)$/m;
const SESSION_FILENAME_PATTERN = /^(\d{4}-\d{2}-\d{2})-(\d+)-([a-z0-9-]+)\.md$/i;
// D-392: a lane records the role it was opened with. A lane without the field
// (every lane opened before roles existed) is a builder lane.
export const LANE_ROLES = ['builder', 'project-manager'];
export const DEFAULT_LANE_ROLE = 'builder';
const DOCUMENT_MAINTENANCE_STATUSES = new Set(['updated', 'not-needed', 'deferred']);
const DOCUMENT_MAINTENANCE_FIELDS = [
  {
    key: 'architectureDocs',
    label: 'Architecture docs',
    flag: '--architecture-docs',
  },
  {
    key: 'decisionLog',
    label: 'Decision log',
    flag: '--decision-log',
  },
  {
    key: 'sessionMaintenance',
    label: 'Session handoff/scratch',
    flag: '--session-maintenance',
  },
];
export async function startProjectSession(options) {
  const { normalized, markerContext } = await resolveSessionCommandContext(options);
  const upstreamFetches = await refreshBindingUpstreamsBeforeLock(normalized, options);
  return withMemoryRootLock(normalized.rootDir, 'start-session', () =>
    startProjectSessionLocked(normalized, options, markerContext, upstreamFetches));
}

/**
 * D-411 item 1: with --branch, fetch each bound repo's upstream before the
 * memory-root lock, so a slow remote never holds the lock. Best effort and
 * never throws: anything start-session would refuse anyway (a bad branch
 * name, an existing lane, an unreadable project.yaml) fetches nothing, and
 * the locked preflight reports it as before.
 */
async function refreshBindingUpstreamsBeforeLock(normalized, options) {
  if (!options?.branch) {
    return {};
  }
  try {
    const laneId = normalizeOptionalString(options?.sessionId);
    if (laneId && (await fileExists(path.join(normalized.activeSessionsDir, laneId)))) {
      return {};
    }
    const branch = await normalizeBranchName(options.branch);
    const projectConfig = await readProjectConfig(normalized.projectFilePath);
    return await refreshUpstreamsForBinding({
      workspaceDir: path.dirname(normalized.rootDir),
      repoIds: normalizeStringArray(options?.repos),
      projectRepos: Array.isArray(projectConfig?.repos) ? projectConfig.repos : [],
      branch,
      // Test seams; production uses the default limit and the real platform.
      timeoutMs: options?.upstreamFetchTimeoutMs,
      platform: options?.upstreamFetchPlatform,
    });
  } catch {
    return {};
  }
}

/**
 * Pre-lock command context (D-280): an explicit --root always wins; otherwise
 * lane-scoped commands adopt the nearest valid worktree lane marker's
 * memory_root, and only when no marker resolves does the `cwd/.compass`
 * default apply. Commands that never resolve a lane from the marker skip the
 * marker walk entirely when --root is explicit, so internal callers that
 * always pass rootDir (manifest/status refresh) keep their existing behavior.
 */
async function resolveSessionCommandContext(options, { needMarkerForLane = false } = {}) {
  let markerContext;
  if (options?.rootDir && !needMarkerForLane) {
    const cwd = options?.cwd ? path.resolve(options.cwd) : process.cwd();
    markerContext = { cwd, rootDir: path.resolve(cwd, options.rootDir), rootSource: 'flag', marker: null, warnings: [] };
  } else {
    markerContext = await resolveLaneMarkerContext({
      cwd: options?.cwd,
      explicitRootDir: options?.rootDir ?? null,
      explicitSessionId: normalizeOptionalString(options?.sessionId),
    });
  }

  const inferredToolingRootDir = await inferToolingRootDirForContext(options, markerContext);
  const normalized = normalizeSessionPaths({
    ...options,
    cwd: markerContext.cwd,
    rootDir: markerContext.rootDir,
    ...(inferredToolingRootDir ? { toolingRootDir: inferredToolingRootDir } : {}),
  });
  return { normalized, markerContext };
}

/**
 * The tooling root (CLAUDE.md home) defaults to cwd, but follows the memory
 * root's placement in two cases: when the marker supplied the root (a
 * worktree cwd must update the real Current-session block), and when an
 * explicit --root is used from a cwd with no CLAUDE.md (e.g. the corrupt-
 * marker bypass run from a worktree) — a case where the cwd default could
 * only fail at readClaudeFile, so inferring is strictly recovery, never a
 * behavior change for working flows.
 */
async function inferToolingRootDirForContext(options, markerContext) {
  if (options?.toolingRootDir) {
    return undefined;
  }

  if (markerContext.rootSource === 'marker') {
    return inferToolingRootForMemoryRoot(markerContext.rootDir);
  }

  if (markerContext.rootSource === 'flag' && !(await fileExists(path.join(markerContext.cwd, 'CLAUDE.md')))) {
    return inferToolingRootForMemoryRoot(markerContext.rootDir);
  }

  return undefined;
}

/**
 * The `<owner>/.compass` placement keeps CLAUDE.md one level above the memory
 * root; the dedicated-memory-repo placement keeps it inside the root itself.
 * Prefer whichever directory actually holds a CLAUDE.md, falling back to the
 * parent (the actionable readClaudeFile error and --tooling-root remain the
 * escape hatch for layouts with no CLAUDE.md at either).
 * Exported for read-only surfaces (status) that adopt a marker-supplied root
 * and must follow the same placement rule for the tooling root.
 */
export async function inferToolingRootForMemoryRoot(rootDir) {
  if (await fileExists(path.join(rootDir, 'CLAUDE.md'))) {
    return rootDir;
  }

  return path.dirname(rootDir);
}

async function startProjectSessionLocked(normalized, options, markerContext, upstreamFetches = {}) {
  await assertLaneMarkerSnapshotCurrent(markerContext);
  const workingOn = requireNonEmptyString(options?.workingOn, 'start-session requires a non-empty workingOn value.');
  const role = normalizeStartSessionRole(options?.role);
  const sessionDate = normalizeSessionDate(options?.date);

  await ensureInitializedProjectMemory(normalized.rootDir);
  const claude = await readClaudeFile(normalized.claudePath);
  const sessionId = await resolveStartSessionId(normalized, options);
  const lanePaths = getLanePaths(normalized, sessionId);
  const features = normalizeStringArray(options?.features);
  const repos = normalizeStringArray(options?.repos);
  const claims = normalizeStringArray(options?.claims);
  const architectureDocs = normalizeStringArray(options?.architectureDocs).map(normalizeArchitectureDocPath);
  const decisionDomainFiles = normalizeStringArray(options?.decisionDomainFiles ?? options?.decisionDomains)
    .map(normalizeDecisionDomainFile);
  const existingLanes = await listActiveSessionLanes(normalized);
  // D-353: an already-open lane is resumed, never re-opened; fail closed
  // before any preflight so the root stays untouched.
  if (existingLanes.some((lane) => lane.id === sessionId)) {
    throw new Error(
      `Active session lane "${sessionId}" already exists. Resume it with \`vibecompass continue-session ${sessionId}\`, or choose a different --id for new work.`, // D-353
    );
  }
  // D-395: every --plan-task is validated before the first write, and each
  // plan's path joins architecture_docs so the brief and the overlap
  // warnings below see the plan.
  const planTaskResolution = await resolvePlanTaskRefs({
    rootDir: normalized.rootDir,
    refs: Array.isArray(options?.planTasks) ? options.planTasks : [],
  });
  const planTasks = planTaskResolution.tasks.map((task) => task.ref);
  for (const task of planTaskResolution.tasks) {
    if (!architectureDocs.includes(task.plan)) {
      architectureDocs.push(task.plan);
    }
  }
  const priorIndex = await readActiveSessionIndex(normalized);
  const resumeAlternativeWarnings = buildResumeAlternativeWarnings(
    existingLanes,
    resolveValidatedCurrentLane(priorIndex.current, existingLanes),
    await computeLaneStages(normalized, existingLanes, options),
  );
  const overlapWarnings = buildOverlapWarnings({
    sessionId,
    features,
    repos,
    claims,
    architectureDocs,
    decisionDomainFiles,
    existingLanes,
    hasWorktree: options?.worktree === true,
  });
  const highestDecisionId = await readHighestDecisionId(normalized.rootDir);
  const projectConfig = await readProjectConfig(normalized.projectFilePath);
  const baseRevisionCapture = await captureBaseRevisions({
    workspaceDir: path.dirname(normalized.rootDir),
    repoIds: repos,
    projectRepos: Array.isArray(projectConfig?.repos) ? projectConfig.repos : [],
  });

  // D-282 per-lane runtime assignment, computed in preflight inside the
  // memory-root lock so sibling lanes' recorded ports are stable while the
  // lowest free slot is picked. Assignment is lane coordination on this root,
  // not an OS-level reservation — no port is probed or bound here.
  const runtimeSettings = resolveRuntimeSettings(projectConfig);
  const laneRuntime = {
    port: assignLanePort({
      existingLanes,
      portBase: runtimeSettings.portBase,
      portStep: runtimeSettings.portStep,
    }),
    tmpDir: buildLaneTmpDir({
      tmpBase: runtimeSettings.tmpBase,
      rootKey: await computeLaneTmpRootKey(normalized.rootDir),
      laneId: sessionId,
    }),
  };

  // D-281 opt-in git binding: normalize + preflight before the first write so
  // a refused binding leaves the root untouched.
  if (options?.worktree && !options?.branch) {
    throw new Error('--worktree requires --branch; a worktree checks out the lane branch.');
  }
  let gitBinding = null;
  if (options?.branch) {
    const branch = await normalizeBranchName(options.branch);
    const workspaceDir = path.dirname(normalized.rootDir);
    const containerDir = path.join(workspaceDir, 'worktrees', sessionId);
    const useWorktree = options.worktree === true;
    const preflight = await preflightGitBinding({
      workspaceDir,
      rootDir: normalized.rootDir,
      branch,
      worktree: useWorktree,
      repoIds: repos,
      projectRepos: Array.isArray(projectConfig?.repos) ? projectConfig.repos : [],
      existingLanes,
      containerDir,
      upstreamFetches,
    });
    gitBinding = {
      branch,
      containerDir: useWorktree ? containerDir : null,
      repoPlans: preflight.repoPlans,
      warnings: preflight.warnings,
      marker: useWorktree
        ? {
            path: path.join(containerDir, LANE_MARKER_FILENAME),
            token: randomUUID(),
            createdAt: formatLocalDateTime(new Date()),
          }
        : null,
    };
    // Bound repos base on what the binding checks out (create: start point;
    // reuse: existing branch tip), overriding the plain HEAD capture.
    for (const plan of preflight.repoPlans) {
      baseRevisionCapture.baseRevisions[plan.repoId] = plan.baseRevision;
    }
  }

  // A lane id with dispatch state, after every other check: a closed lane's
  // state goes first (pass 6, R6.1), and a dispatched lane start's id opens
  // only from that run's live turn (pass 7, R7.1), so no lane inherits or
  // takes another's builder conversation.
  const dispatchRefusal = await inspectDispatchForStart({
    rootDir: normalized.rootDir,
    laneId: sessionId,
    env: options?.env ?? process.env,
    table: options?.relayProcessTable ?? createProcessTable(),
    recover: `${cliSpelling()} dispatch recover --root ${shellWord(normalized.rootDir)} --session ${shellWord(sessionId)}`,
  });
  if (dispatchRefusal) {
    throw new Error(`start-session is refused: ${dispatchRefusal}`);
  }

  const nextSessionNumber = await getNextSessionNumber(normalized.sessionsDir, sessionDate);
  const currentSession = parseCurrentSessionBlock(claude.content, { optional: true });
  const updatedClaude = replaceCurrentSessionBlock(claude.content, {
    date: `${sessionDate} (session ${nextSessionNumber}, lane ${sessionId})`,
    workingOn: `${workingOn} [${sessionId}]`,
    lastThingCompleted:
      normalizeOptionalString(options?.lastThingCompleted) ??
      currentSession?.lastThingCompleted ??
      'Project memory bootstrap completed.',
    blockers: normalizeOptionalString(options?.blockers) ?? 'No blocker yet.',
    nextSessionShould:
      normalizeOptionalString(options?.nextSessionShould) ??
      'Finish the active session and close it with a finalized session note.',
  }, {
    lanes: [
      ...existingLanes.map((lane) => ({ id: lane.id, workingOn: lane.workingOn })),
      { id: sessionId, workingOn },
    ],
    selectedId: sessionId,
  });

  // D-282: the lane temp dir is created before the first root write, so a
  // creation failure aborts start-session with the root untouched (empty
  // parent namespace dirs left behind by a failure are benign).
  await mkdir(laneRuntime.tmpDir, { recursive: true }).catch((error) => {
    throw new Error(
      `Could not create the lane temp directory ${laneRuntime.tmpDir}: ${error instanceof Error ? error.message : String(error)}. Configure project.yaml runtime.tmp_base if the default namespace is not writable.`, // D-282
    );
  });

  await mkdir(normalized.activeSessionsDir, { recursive: true });
  await mkdir(lanePaths.laneDir, { recursive: false }).catch((error) => {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') {
      throw new Error(`Active session lane "${sessionId}" already exists. Resume it with \`vibecompass continue-session ${sessionId}\`, or choose a different --id for new work.`); // D-353
    }

    throw error;
  });
  await writeFile(normalized.claudePath, updatedClaude, 'utf8');
  await writeFile(
    lanePaths.sessionFilePath,
    renderLaneMetadata({
      sessionId,
      role,
      sessionDate,
      sessionNumber: nextSessionNumber,
      workingOn,
      features,
      repos,
      claims,
      architectureDocs,
      planTasks,
      decisionDomainFiles,
      baseRevisions: baseRevisionCapture.baseRevisions,
      runtime: laneRuntime,
      // Record-before-create (D-281): the full binding plan — including the
      // marker path/token — is in session.yaml before any git artifact or
      // marker file exists, so a crash leaves only benign recorded-but-missing
      // entries.
      ...(gitBinding
        ? {
            branch: gitBinding.branch,
            worktreeContainer: gitBinding.containerDir,
            worktrees: gitBinding.containerDir
              ? Object.fromEntries(gitBinding.repoPlans.map((plan) => [plan.repoId, plan.worktreePath]))
              : null,
            worktreeSources: gitBinding.containerDir
              ? Object.fromEntries(gitBinding.repoPlans.map((plan) => [plan.repoId, plan.sourceDir]))
              : null,
            laneMarker: gitBinding.marker,
          }
        : {}),
      highestDecisionId,
    }),
    'utf8',
  );
  await writeFile(
    lanePaths.wipFilePath,
    renderWipTemplate({
      sessionDate,
      sessionNumber: nextSessionNumber,
      workingOn,
      sessionId,
    }),
    'utf8',
  );
  await writeFile(
    lanePaths.handoffFilePath,
    renderHandoffTemplate({
      sessionDate,
      sessionNumber: nextSessionNumber,
      workingOn,
      sessionId,
    }),
    'utf8',
  );
  const priorIndexContent = await readFile(normalized.activeSessionsIndexPath, 'utf8').catch(() => null);
  await upsertActiveSessionIndex(normalized, {
    id: sessionId,
    status: 'active',
    workingOn,
  }, { current: sessionId });

  if (gitBinding) {
    const progress = { worktrees: [], createdBranches: [] };
    try {
      if (gitBinding.containerDir) {
        await mkdir(gitBinding.containerDir, { recursive: true });
        await writeFile(
          gitBinding.marker.path,
          renderLaneMarker({
            laneId: sessionId,
            memoryRoot: normalized.rootDir,
            token: gitBinding.marker.token,
            createdAt: gitBinding.marker.createdAt,
            createdBy: PACKAGE_VERSION,
          }),
          'utf8',
        );
      }
      await provisionGitBinding({ branch: gitBinding.branch, repoPlans: gitBinding.repoPlans }, progress);
    } catch (error) {
      // D-281: start-session is atomic — unwind git artifacts created this
      // call, then the lane files, CLAUDE.md, and index this call wrote.
      const rollbackNotes = await rollbackGitBinding(progress, gitBinding.branch);
      if (gitBinding.containerDir) {
        await rm(gitBinding.containerDir, { recursive: true, force: true }).catch(() => {});
      }
      await rm(lanePaths.laneDir, { recursive: true, force: true }).catch(() => {});
      // D-282: the lane temp dir was created this call; unwind it with the rest.
      await rm(laneRuntime.tmpDir, { recursive: true, force: true }).catch(() => {});
      await writeFile(normalized.claudePath, claude.content, 'utf8').catch(() => {});
      if (priorIndexContent === null) {
        await rm(normalized.activeSessionsIndexPath, { force: true }).catch(() => {});
      } else {
        await writeFile(normalized.activeSessionsIndexPath, priorIndexContent, 'utf8').catch(() => {});
      }
      await refreshStateManifestSafely(normalized.rootDir);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${message}\nGit binding failed; start-session was rolled back and lane "${sessionId}" was not created.` +
          (rollbackNotes.length > 0 ? `\nRollback notes: ${rollbackNotes.join('; ')}` : '') +
          '\nIf a crash interrupts this rollback, run `vibecompass rebuild-active-index` and close the lane normally.',
      );
    }
  }

  const manifestRefresh = await refreshStateManifestSafely(normalized.rootDir);
  const auditWarnings = await buildDocsReviewWarnings(normalized);
  const metadataWarnings = collectLaneMetadataWarnings(existingLanes);
  const agentFileSync = await syncAgentInstructionFilesSafely({
    rootDir: normalized.rootDir,
    toolingRootDir: normalized.toolingRootDir,
  });
  // D-359/D-364/D-368: the opt-in lane brief is written only after every
  // lifecycle write succeeded, still inside the memory-root lock; it never
  // throws, so a brief failure cannot overturn the start.
  const brief = await refreshLaneBriefForLifecycle({
    trigger: 'start',
    rootDir: normalized.rootDir,
    laneId: sessionId,
    disabled: options?.brief === false,
    buildBrief: options?.briefBuilder,
  });

  return {
    rootDir: normalized.rootDir,
    toolingRootDir: normalized.toolingRootDir,
    claudePath: normalized.claudePath,
    sessionId,
    role,
    planTasks,
    sessionFilePath: lanePaths.sessionFilePath,
    wipFilePath: lanePaths.wipFilePath,
    handoffFilePath: lanePaths.handoffFilePath,
    sessionDate,
    sessionNumber: nextSessionNumber,
    runtime: laneRuntime,
    warnings: [
      ...markerContext.warnings,
      ...metadataWarnings,
      ...resumeAlternativeWarnings,
      ...overlapWarnings,
      ...baseRevisionCapture.warnings,
      ...runtimeSettings.warnings,
      ...(gitBinding?.warnings ?? []),
      ...planTaskResolution.warnings,
      ...manifestRefresh.warnings,
      ...auditWarnings,
      ...brief.warnings,
    ],
    brief,
    ...(gitBinding
      ? {
          gitBinding: {
            branch: gitBinding.branch,
            worktreeContainer: gitBinding.containerDir,
            markerPath: gitBinding.marker?.path ?? null,
            repos: gitBinding.repoPlans.map((plan) => ({
              repoId: plan.repoId,
              mode: plan.mode,
              baseRevision: plan.baseRevision,
              worktreePath: plan.worktreePath,
            })),
          },
        }
      : {}),
    manifest: manifestRefresh.manifest,
    agentFileSync,
  };
}

export async function closeProjectSession(options) {
  const { normalized, markerContext } = await resolveSessionCommandContext(options, { needMarkerForLane: true });
  return withMemoryRootLock(normalized.rootDir, 'close-session', () =>
    closeProjectSessionLocked(normalized, options, markerContext));
}

async function closeProjectSessionLocked(normalized, options, markerContext) {
  await assertLaneMarkerSnapshotCurrent(markerContext);
  const title = requireNonEmptyString(options?.title, 'session close requires a non-empty title.');
  const completed = normalizeStringArray(options?.completed);
  const models = normalizeStringArray(options?.models);
  const nextSteps = normalizeStringArray(options?.nextSteps);
  const decisions = normalizeStringArray(options?.decisions);
  const blockers = normalizeStringArray(options?.blockers);
  const reviewNotes = normalizeStringArray(options?.reviewNotes);
  const reviewOverride = normalizeReviewOverride(options?.reviewOverride);

  if (completed.length === 0) {
    throw new Error('session close requires at least one completed item.');
  }

  if (nextSteps.length === 0) {
    throw new Error('session close requires at least one next-step entry.');
  }

  await ensureInitializedProjectMemory(normalized.rootDir, { allowMissingProjectFile: true });

  const duplicateDecisionIds = await findDuplicateDecisionIds(normalized.rootDir);
  if (duplicateDecisionIds.length > 0) {
    throw new Error(
      `close-session is blocked: duplicate decision IDs detected — ${duplicateDecisionIds
        .map((duplicate) => `${formatDecisionId(duplicate.id)} (${duplicate.occurrences.join(', ')})`)
        .join('; ')}. Repair the canonical decision files by hand before closing; duplicates are never auto-renumbered.`, // D-276
    );
  }

  const claude = await readClaudeFile(normalized.claudePath);
  const projectConfig = await readProjectConfig(normalized.projectFilePath);
  const workflowSettings = resolveWorkflowSettings(projectConfig);
  const laneSelection = await resolveExistingSessionId(normalized, options, markerContext, 'close');
  const sessionId = laneSelection.sessionId;
  const lanePaths = sessionId ? getLanePaths(normalized, sessionId) : normalized;
  const closingLaneMetadata = sessionId ? await readLaneMetadata(lanePaths.sessionFilePath) : null;
  // Fail closed on a null-degraded lane parse, mirroring the write-lane-marker
  // rebind guard: a degraded parse reads as "no worktrees recorded", so
  // closing would destroy session.yaml — the only record of the worktree
  // paths, sources, container, and marker token — while the worktrees (and
  // any uncommitted work in them) survive unmanaged behind a permanently
  // stale marker (D-281).
  if (closingLaneMetadata && closingLaneMetadata.warnings.length > 0) {
    throw new Error(
      `Lane "${sessionId}"'s session.yaml could not be parsed (${closingLaneMetadata.warnings[0]}); refusing to close — a null-degraded parse would hide recorded worktrees and closing would destroy the removal-guard records while the worktrees survive. Repair the lane metadata first, then rerun close-session.`, // D-281
    );
  }
  const documentMaintenance = normalizeDocumentMaintenanceCheckpoint(options?.documentMaintenance);
  const docsUpdate = await planDocsUpdateSafely({
    rootDir: normalized.rootDir,
    cwd: normalized.cwd,
    sessionId,
    // close-session already resolved (and warned about) the lane selection;
    // the embedded plan must not repeat the flag-vs-marker warning.
    suppressLaneWarnings: true,
    // Test injection seam; production callers should let close-session use the default planner.
    planner: options?.docsUpdatePlanner,
  });

  if (!(await fileExists(lanePaths.wipFilePath))) {
    throw new Error(
      `No active session scratchpad exists at ${lanePaths.wipFilePath}. Start a session before trying to close it.`,
    );
  }

  // D-419 item 10: refused while a live relay holds the lane, an interrupted
  // turn's group is active or uncertain, or a relayed write has no end state.
  // A lane that never ran the relay has no relay files and closes as before.
  let relayState = null;
  let dispatchCheck = { refusal: null, closeGo: null, record: null };
  if (sessionId) {
    // D-425 item 11: refused while a dispatched run is live or left a run
    // unsettled; the one exception is the live turn of that run's close go,
    // bound by its marker, the record, and this process's parent chain.
    dispatchCheck = await inspectDispatchForClose({
      rootDir: normalized.rootDir,
      laneId: sessionId,
      env: options?.env ?? process.env,
      table: options?.relayProcessTable ?? createProcessTable(),
      recover: `${cliSpelling()} dispatch recover --root ${shellWord(normalized.rootDir)} --session ${shellWord(sessionId)}`,
    });
    if (dispatchCheck.refusal) {
      throw new Error(dispatchCheck.refusal);
    }
    const relayRefusal = await inspectRelayForClose({ laneDir: lanePaths.laneDir, laneId: sessionId, table: options?.relayProcessTable, allowRunId: dispatchCheck.closeGo?.run.id ?? null });
    if (relayRefusal) {
      throw new Error(relayRefusal);
    }
    relayState = await readRelayState(lanePaths.laneDir).catch(() => null);
  }
  const wipContent = await readFile(lanePaths.wipFilePath, 'utf8');
  const activeSession = parseActiveSession(wipContent, lanePaths.wipFilePath);
  // D-394 item 6: the review check runs after wip.md is read and before
  // anything is written; in block mode a failure refuses the close here.
  const review = evaluateReviewRecord(wipContent, {
    settings: workflowSettings.review,
    role: closingLaneMetadata?.role ?? DEFAULT_LANE_ROLE,
    laneId: sessionId,
    override: reviewOverride,
  });
  if (review.status === 'failed' && !reviewOverride && review.settings.check === 'block') {
    throw new Error(renderReviewBlockRefusal(review, sessionId));
  }
  const currentSession = parseCurrentSessionBlock(claude.content, { optional: true });
  const workedOn =
    normalizeOptionalString(options?.workedOn) ??
    extractSectionBody(wipContent, 'Working on') ??
    currentSession?.workingOn;

  if (!workedOn) {
    throw new Error('session close could not determine what the session worked on. Pass workedOn explicitly.');
  }

  const { slug: sessionSlug, shortened: sessionSlugShortened } = buildSessionNoteSlug(title);
  if (!sessionSlug) {
    throw new Error('session close title must contain at least one letter or number.');
  }

  const sessionRelativePath = toPosix(
    path.join('sessions', `${activeSession.sessionDate}-${activeSession.sessionNumber}-${sessionSlug}.md`),
  );
  const sessionFilePath = path.join(normalized.rootDir, sessionRelativePath);

  if (await fileExists(sessionFilePath)) {
    throw new Error(
      `Session note already exists at ${sessionFilePath}. If a previous close-session was interrupted after writing the note (for example during worktree removal), move or delete that file and rerun close-session — recorded-but-missing worktrees from the interrupted run are benign.`,
    );
  }

  const deferredFindingSteps = buildDeferredFindingNextSteps(review, nextSteps);
  await writeFile(
    sessionFilePath,
    renderSessionNote({
      sessionDate: activeSession.sessionDate,
      sessionNumber: activeSession.sessionNumber,
      title,
      workedOn,
      planTasks: closingLaneMetadata?.planTasks ?? [],
      completed,
      decisions,
      models: models.length > 0 ? models : ['Not recorded.'],
      review: renderReviewSection(review, reviewNotes, renderGoLines({ record: dispatchCheck.record, relayRuns: relayState?.runs ?? [], formatTime: formatRecordTime })),
      documentMaintenance,
      blockers,
      nextSteps: [...nextSteps, ...deferredFindingSteps],
    }),
    'utf8',
  );

  // A close go's turn tells its run where the note went; the run's own state
  // and locks stay until it ends. A lane closed by hand, with every run ended,
  // takes its dispatch state with it: its gos are in the note, its runs in the
  // history (D-425 item 11).
  if (sessionId && dispatchCheck.closeGo) {
    await writeClosedMark(normalized.rootDir, sessionId, { note: sessionRelativePath, run_id: dispatchCheck.closeGo.run.id });
  } else if (sessionId && dispatchCheck.record) {
    // Every ended run's history line first: the folder going is the record's
    // only copy otherwise (pass 2, R1.3).
    await reconcileRunHistory(normalized.rootDir, sessionId);
    await rm(laneDispatchDir(normalized.rootDir, sessionId), { recursive: true, force: true });
  }

  const hadHandoff = await fileExists(lanePaths.handoffFilePath);
  const markerCleanupWarnings = [];
  let activeSessionIndex = null;
  let worktreeCleanup = null;
  let runtimeCleanup = null;
  if (sessionId) {
    // D-281 close-side guarded removal (S3-3): runs after the session note is
    // written (a failed note write leaves everything intact) and before the
    // lane records are destroyed. A crash between removal and the lane-dir
    // delete leaves only benign recorded-but-missing entries.
    const removal = closingLaneMetadata
      ? await removeLaneWorktreesAtClose({
          laneId: sessionId,
          worktrees: closingLaneMetadata.worktrees,
          worktreeSources: closingLaneMetadata.worktreeSources,
          worktreeContainer: closingLaneMetadata.worktreeContainer,
          recordedMarker: closingLaneMetadata.laneMarker,
          cwd: normalized.cwd,
        })
      : { attempted: false, removed: [], surviving: [], warnings: [] };
    markerCleanupWarnings.push(...removal.warnings);

    let markerRemoved = false;
    let markerKept = false;
    let containerRemoved = false;
    if (removal.surviving.length > 0) {
      // D-281: keep the marker while any recorded worktree survives, so the
      // leftover worktrees keep an actionable fail-closed breadcrumb instead
      // of a silent wrong-root fallback. Only claim the marker "was kept"
      // when it actually exists — removal may have been refused precisely
      // because the marker is missing.
      if (closingLaneMetadata?.laneMarker?.path && (await fileExists(closingLaneMetadata.laneMarker.path))) {
        markerKept = true;
        markerCleanupWarnings.push(
          `Lane "${sessionId}" closed with ${removal.surviving.length} surviving worktree(s); the container marker at ${closingLaneMetadata.laneMarker.path} was kept as a breadcrumb. After removing the worktrees, delete the marker and the container directory manually.`, // D-281
        );
      }
    } else {
      if (closingLaneMetadata?.laneMarker?.path) {
        const cleanup = await removeRecordedLaneMarker(closingLaneMetadata.laneMarker);
        markerRemoved = cleanup.removed;
        markerCleanupWarnings.push(...cleanup.warnings);
      }
      if (removal.attempted && closingLaneMetadata?.worktreeContainer) {
        // rmdir-if-empty: never recursive — a stray user file in the
        // container keeps it in place with a note rather than being deleted.
        const containerCleanup = await removeEmptyWorktreeContainer(closingLaneMetadata.worktreeContainer, normalized.cwd);
        containerRemoved = containerCleanup.removed;
        markerCleanupWarnings.push(...containerCleanup.warnings);
      }
    }
    if (markerContext.marker?.laneId === sessionId) {
      const contextMarkerPath = path.resolve(markerContext.marker.markerPath);
      const recordedMarkerPath = closingLaneMetadata?.laneMarker?.path
        ? path.resolve(closingLaneMetadata.laneMarker.path)
        : null;
      if (contextMarkerPath !== recordedMarkerPath && (await fileExists(contextMarkerPath))) {
        markerCleanupWarnings.push(
          `Lane marker at ${contextMarkerPath} names the closed lane "${sessionId}" but was not recorded in session.yaml; close-session left it in place. Remove it manually or recreate it with \`vibecompass write-lane-marker\` before reusing that directory.`,
        );
      }
    }
    if (removal.attempted) {
      worktreeCleanup = {
        branch: closingLaneMetadata?.branch ?? null,
        removed: removal.removed,
        surviving: removal.surviving,
        markerRemoved,
        // Explicit kept status (reviewer pass): "kept" requires the marker
        // file to exist — surviving worktrees with a missing marker must not
        // render a phantom breadcrumb line.
        markerKept,
        containerRemoved,
      };
    }

    // D-282 guarded lane temp-dir removal: runs before the lane record —
    // the only pointer to the temp dir — is destroyed. The namespace is
    // verified from the recorded path's own <root-key>/<lane-id> tail against
    // the env-independent rootKey, never a close-time recompute of tmp_base
    // (os.tmpdir() reads TMPDIR, which lane-env pollutes). Lanes without a
    // recorded runtime block (pre-S4) close exactly as before.
    if (closingLaneMetadata?.runtime?.tmpDir) {
      runtimeCleanup = await removeLaneTmpDirAtClose({
        recordedTmpDir: closingLaneMetadata.runtime.tmpDir,
        laneId: sessionId,
        rootKey: await computeLaneTmpRootKey(normalized.rootDir),
        cwd: normalized.cwd,
      });
      markerCleanupWarnings.push(...runtimeCleanup.warnings);
    }

    // D-278: a conversation lock that names this lane goes with it.
    if (relayState) {
      await removeConversationLockForLane({ state: relayState, rootDir: normalized.rootDir, laneId: sessionId, userInfo: options?.relayUserInfo, table: options?.relayProcessTable, exceptRunId: dispatchCheck.closeGo?.run.id ?? null }).catch(() => null);
    }
    await rm(lanePaths.laneDir, { recursive: true, force: true });
    activeSessionIndex = await removeActiveSessionFromIndex(normalized, sessionId);
  } else {
    await rm(lanePaths.wipFilePath, { force: true });
    if (hadHandoff) {
      await rm(lanePaths.handoffFilePath, { force: true });
    }
  }

  const closedSummary = `Closed session ${activeSession.sessionNumber} and wrote \`${sessionRelativePath}\`.`;
  const survivingLanes = activeSessionIndex?.lanes ?? [];
  const survivorListing = { lanes: survivingLanes.map((lane) => ({ id: lane.id, workingOn: lane.workingOn })), selectedId: activeSessionIndex?.current ?? null };
  const updatedClaude = replaceCurrentSessionBlock(
    claude.content,
    activeSessionIndex?.current
      ? buildCurrentSessionFieldsForLane(survivingLanes.find((lane) => lane.id === activeSessionIndex.current), {
          lastThingCompleted: normalizeOptionalString(options?.lastThingCompleted) ?? closedSummary,
        })
      : survivingLanes.length >= 2
        ? {
            date: `${activeSession.sessionDate} (session ${activeSession.sessionNumber})`,
            workingOn:
              'Multiple lanes remain active. Select one explicitly with `vibecompass switch-session <lane-id>`, --session, or a worktree lane marker.',
            lastThingCompleted: normalizeOptionalString(options?.lastThingCompleted) ?? closedSummary,
            blockers: blockers.length > 0 ? summarizeList(blockers) : 'No blocker remains.',
            nextSessionShould:
              normalizeOptionalString(options?.nextSessionShould) ??
              'Pick the next lane explicitly (no implicit current-lane fallback while multiple lanes are active).', // D-277
          }
        : {
            date: `${activeSession.sessionDate} (session ${activeSession.sessionNumber})`,
            workingOn: 'Session closed. Ready for the next builder session.',
            lastThingCompleted: normalizeOptionalString(options?.lastThingCompleted) ?? closedSummary,
            blockers: blockers.length > 0 ? summarizeList(blockers) : 'No blocker remains.',
            nextSessionShould:
              normalizeOptionalString(options?.nextSessionShould) ?? summarizeOrderedList(nextSteps),
          },
    survivorListing,
  );

  await writeFile(normalized.claudePath, updatedClaude, 'utf8');
  const manifestRefresh = await refreshStateManifestSafely(normalized.rootDir);
  // D-406 item 3: after the note is written, the whole root is checked and
  // each match no record allows is a warning. It never refuses the close or
  // changes what close wrote; off skips it.
  const secretCheck = await runCloseSecretCheckSafely(normalized.rootDir, workflowSettings.secretCheck);
  const agentFileSync = await syncAgentInstructionFilesSafely({
    rootDir: normalized.rootDir,
    toolingRootDir: normalized.toolingRootDir,
  });

  return {
    rootDir: normalized.rootDir,
    toolingRootDir: normalized.toolingRootDir,
    claudePath: normalized.claudePath,
    projectFilePath: normalized.projectFilePath,
    sessionId,
    sessionFilePath,
    sessionRelativePath,
    sessionFileNameShortened: sessionSlugShortened,
    sessionDate: activeSession.sessionDate,
    sessionNumber: activeSession.sessionNumber,
    documentMaintenance,
    planTasks: closingLaneMetadata?.planTasks ?? [],
    review: {
      check: review.settings.check,
      roundCap: review.settings.roundCap,
      outcome: review.outcome,
      checkLine: review.checkLine,
      passesLine: review.passesLine,
      failures: review.failures.map(formatReviewFailure),
      deferredFindingSteps,
    },
    docsUpdatePlan: docsUpdate.plan,
    secretCheck: secretCheck.summary,
    workflowGuidance: buildCloseSessionGuidance(workflowSettings, {
      projectConfig,
      rootFlag: buildRootFlagForGuidance(normalized),
    }),
    worktreeCleanup,
    runtimeCleanup,
    warnings: [
      ...markerContext.warnings,
      ...laneSelection.warnings,
      ...review.settings.warnings,
      ...(review.status === 'failed' && !reviewOverride
        ? review.failures.map((failure) => `Review check failed (warn): ${formatReviewFailure(failure)}`) // D-394
        : []),
      ...markerCleanupWarnings,
      ...secretCheck.warnings,
      // A:192 (D-281): the pre-close staleness set computed by docs-update is
      // re-emitted at close as warnings, so the closer sees it even when the
      // embedded plan scrolls past.
      ...collectStalenessWarnings(docsUpdate.plan),
      ...docsUpdate.warnings,
      ...manifestRefresh.warnings,
    ],
    manifest: manifestRefresh.manifest,
    agentFileSync,
    removedScratchFiles: [
      lanePaths.wipFilePath,
      ...(hadHandoff ? [lanePaths.handoffFilePath] : []),
    ],
  };
}

/**
 * D-281 rmdir-if-empty: after the worktrees and the container marker are
 * gone, an empty container is removed non-recursively. Anything left inside
 * (stray user files) keeps the container in place with a note — close-out
 * never deletes content it did not create. The D-281 cwd clause applies here
 * too: POSIX happily rmdirs the invoking process's own working directory,
 * which would strand the caller's shell in a deleted path.
 */
async function removeEmptyWorktreeContainer(containerDir, cwd) {
  const realContainer = await canonicalizePathBestEffort(containerDir);
  const realCwd = await canonicalizePathBestEffort(cwd ?? process.cwd());
  const cwdRelative = path.relative(realContainer, realCwd);
  if (cwdRelative === '' || (!cwdRelative.startsWith('..') && !path.isAbsolute(cwdRelative))) {
    return {
      removed: false,
      warnings: [
        `Worktree container ${containerDir} was left in place: the current working directory is inside it. cd out of the container, then delete it manually.`, // D-281
      ],
    };
  }

  try {
    await rmdir(containerDir);
    return { removed: true, warnings: [] };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { removed: false, warnings: [] };
    }

    return {
      removed: false,
      warnings: [
        `Worktree container ${containerDir} was left in place: it is not empty (close-session only removes an empty container). Inspect and delete it manually.`, // D-281
      ],
    };
  }
}

async function canonicalizePathBestEffort(value) {
  try {
    return await realpath(value);
  } catch {
    return path.resolve(value);
  }
}

/** Flattens the docs-update pre-close staleness set into close warnings (A:192 re-emission). */
function collectStalenessWarnings(plan, label = 'Pre-close staleness') {
  const staleness = plan?.staleness;
  if (!staleness) {
    return [];
  }

  return (staleness.entries ?? []).map((entry) => `${label}: ${entry}`);
}

function normalizeDocumentMaintenanceCheckpoint(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value)
    ? value
    : {};
  const missing = [];
  const invalid = [];
  const checkpoint = {};

  for (const field of DOCUMENT_MAINTENANCE_FIELDS) {
    const normalized = normalizeOptionalString(source[field.key]);
    if (!normalized) {
      missing.push(`${field.flag} <updated|not-needed|deferred>`);
      continue;
    }

    if (!DOCUMENT_MAINTENANCE_STATUSES.has(normalized)) {
      invalid.push(`${field.flag}=${normalized}`);
      continue;
    }

    checkpoint[field.key] = normalized;
  }

  if (missing.length > 0 || invalid.length > 0) {
    const details = [
      missing.length > 0
        ? `Missing document-maintenance checkpoint status: ${missing.join(', ')}.`
        : null,
      invalid.length > 0
        ? `Invalid document-maintenance checkpoint status: ${invalid.join(', ')}. Allowed values: updated, not-needed, deferred.`
        : null,
      'The package validates the close-session checkpoint, but the closer remains responsible for semantic doc updates.',
    ].filter(Boolean);

    throw new Error(details.join(' '));
  }

  return checkpoint;
}

/**
 * Read-only lane runtime export (D-282): resolves the lane per D-277/D-280
 * (explicit --session, else nearest worktree marker, else single active lane)
 * and returns the recorded runtime assignment plus a ready-to-export env map.
 * The conventional PORT/TMPDIR aliases let unmodified dev servers and tools
 * pick the assignment up; pass conventionalAliases: false to omit them.
 */
export async function readLaneEnvironment(options = {}) {
  const { normalized, markerContext } = await resolveSessionCommandContext(options, { needMarkerForLane: true });
  await ensureInitializedProjectMemory(normalized.rootDir, { allowMissingProjectFile: true });
  const lanes = await listActiveSessionLanes(normalized);
  const explicitId = normalizeOptionalString(options?.sessionId);
  const selection = resolveLaneSelection({
    explicitSessionId: explicitId ? validateLaneId(explicitId) : null,
    marker: markerContext.marker,
    laneIds: lanes.map((lane) => lane.id),
    rootDir: normalized.rootDir,
    purpose: 'export runtime env for',
  });

  if (!selection.sessionId) {
    throw new Error('No active session lane exists. Run `vibecompass start-session` first (runtime assignments are per-lane).'); // D-282
  }

  const lane = lanes.find((item) => item.id === selection.sessionId);
  if (lane.warnings.length > 0) {
    throw new Error(
      `Lane "${selection.sessionId}"'s session.yaml could not be parsed (${lane.warnings[0]}); repair the lane metadata before exporting its runtime env.`,
    );
  }

  if (!lane.runtime || !Number.isInteger(lane.runtime.port) || !lane.runtime.tmpDir) {
    throw new Error(
      `Lane "${selection.sessionId}" has no recorded runtime assignment (lanes started before per-lane runtime assignments existed have none). Close and re-open the lane to assign one.`, // D-282
    );
  }

  const conventionalAliases = options.conventionalAliases !== false;
  const env = {
    VIBECOMPASS_LANE_ID: selection.sessionId,
    VIBECOMPASS_LANE_PORT: String(lane.runtime.port),
    VIBECOMPASS_LANE_TMPDIR: lane.runtime.tmpDir,
    ...(conventionalAliases
      ? {
          PORT: String(lane.runtime.port),
          TMPDIR: lane.runtime.tmpDir,
        }
      : {}),
  };

  return {
    rootDir: normalized.rootDir,
    sessionId: selection.sessionId,
    port: lane.runtime.port,
    tmpDir: lane.runtime.tmpDir,
    env,
    warnings: [
      ...markerContext.warnings,
      ...selection.warnings,
      ...buildSharedCheckoutWarnings({
        sessionId: selection.sessionId,
        repos: lane.repos ?? [],
        claims: lane.claims ?? [],
        existingLanes: lanes.filter((item) => item.id !== selection.sessionId),
        hasWorktree: Boolean(lane.worktreeContainer),
        context: 'lane-env',
      }),
    ],
  };
}

/**
 * D-394 item 10: `review-check` runs close-session's parse and check on an
 * open lane without closing it. Read-only: it takes no lock and writes nothing.
 */
export async function checkProjectSessionReview(options = {}) {
  const { normalized, markerContext } = await resolveSessionCommandContext(options, { needMarkerForLane: true });
  await ensureInitializedProjectMemory(normalized.rootDir, { allowMissingProjectFile: true });
  const lanes = await listActiveSessionLanes(normalized);
  const explicitId = normalizeOptionalString(options?.sessionId);
  const selection = resolveLaneSelection({
    explicitSessionId: explicitId ? validateLaneId(explicitId) : null,
    marker: markerContext.marker,
    laneIds: lanes.map((lane) => lane.id),
    rootDir: normalized.rootDir,
    purpose: 'check the review record of',
  });

  if (!selection.sessionId) {
    throw new Error('No active session lane exists, so there is no review log to check. Run `vibecompass start-session` first.');
  }

  const lane = lanes.find((item) => item.id === selection.sessionId);
  const lanePaths = getLanePaths(normalized, selection.sessionId);
  if (!(await fileExists(lanePaths.wipFilePath))) {
    throw new Error(`Lane "${selection.sessionId}" has no wip.md at ${lanePaths.wipFilePath}, so there is no review log to check.`);
  }

  const projectConfig = await readProjectConfig(normalized.projectFilePath);
  const workflowSettings = resolveWorkflowSettings(projectConfig);
  const wipContent = await readFile(lanePaths.wipFilePath, 'utf8');
  const review = evaluateReviewRecord(wipContent, {
    settings: workflowSettings.review,
    role: lane.role ?? DEFAULT_LANE_ROLE,
    laneId: selection.sessionId,
  });

  return {
    rootDir: normalized.rootDir,
    sessionId: selection.sessionId,
    wipFilePath: lanePaths.wipFilePath,
    role: review.role,
    check: review.settings.check,
    roundCap: review.settings.roundCap,
    status: review.status,
    ok: review.status !== 'failed',
    checkLine: review.checkLine,
    passesLine: review.passesLine,
    parsed: review.parsed,
    failures: review.failures,
    warnings: [...markerContext.warnings, ...selection.warnings, ...review.settings.warnings],
  };
}

export async function listProjectSessions(options = {}) {
  const { normalized } = await resolveSessionCommandContext(options);
  await ensureInitializedProjectMemory(normalized.rootDir, { allowMissingProjectFile: true });
  const index = await readActiveSessionIndex(normalized);
  const lanes = await listActiveSessionLanes(normalized);
  const stages = await computeLaneStages(normalized, lanes, options);

  const current = resolveValidatedCurrentLane(index.current, lanes);
  return {
    rootDir: normalized.rootDir,
    current,
    lanes,
    inventory: buildLaneInventory(lanes, current, stages),
  };
}

/**
 * D-419 item 11: each lane's stage, null for a lane with no mark or relay
 * state, so an install that never marks a lane sees no new line.
 */
async function computeLaneStages(normalized, lanes, options = {}) {
  const stages = new Map();
  const projectConfig = await readProjectConfig(normalized.projectFilePath);
  const projectRepos = Array.isArray(projectConfig?.repos) ? projectConfig.repos : [];
  for (const lane of lanes) {
    const laneDir = getLanePaths(normalized, lane.id).laneDir;
    const dispatch = await readDispatchView(normalized.rootDir, lane.id, { table: createProcessTable() }).catch(() => null);
    if (!dispatch && !(await laneHasRelayFiles(laneDir))) {
      stages.set(lane.id, null);
      continue;
    }
    let wipContent = null;
    try {
      wipContent = await readFile(path.join(laneDir, 'wip.md'), 'utf8');
    } catch {
      wipContent = null;
    }
    const relay = await readRelayViewSafely(normalized.rootDir, lane.id, laneDir);
    stages.set(lane.id, await computeLaneStage({
      rootDir: normalized.rootDir,
      laneDir,
      wipContent,
      worktrees: lane.worktrees ?? {},
      projectRepos,
      env: options.env ?? process.env,
      relay,
      dispatch,
    }));
  }
  return stages;
}

// The relay's state for the stage; none until a relay has run on the lane.
async function readRelayViewSafely(_rootDir, _laneId, laneDir) {
  try {
    return await readRelayView(laneDir);
  } catch {
    return null;
  }
}

/**
 * The selected active lane with what the relay commands need: its folder,
 * metadata, the project config, and the tooling root. `requireExplicit`
 * refuses an implicit selection (the relay names its lane every time).
 */
export async function resolveActiveLaneContext(options = {}, { purpose = 'use', requireExplicit = false } = {}) {
  const { normalized, markerContext } = await resolveSessionCommandContext(options, { needMarkerForLane: true });
  await ensureInitializedProjectMemory(normalized.rootDir, { allowMissingProjectFile: true });
  const lanes = await listActiveSessionLanes(normalized);
  const explicitId = normalizeOptionalString(options?.sessionId);
  if (requireExplicit && !explicitId) {
    throw new Error(`Name the lane to ${purpose} with --session <lane-id>, even when it is the only active lane.`);
  }
  const selection = resolveLaneSelection({
    explicitSessionId: explicitId ? validateLaneId(explicitId) : null,
    marker: requireExplicit ? null : markerContext.marker,
    laneIds: lanes.map((lane) => lane.id),
    rootDir: normalized.rootDir,
    purpose,
  });
  if (!selection.sessionId) {
    throw new Error(`No active session lane exists to ${purpose}. Run \`vibecompass start-session\` first.`);
  }
  const lane = lanes.find((item) => item.id === selection.sessionId);
  if (!lane) {
    throw new Error(`No active session lane "${selection.sessionId}" exists under ${normalized.activeSessionsDir}.`);
  }
  const lanePaths = getLanePaths(normalized, selection.sessionId);
  const metadata = await readLaneMetadata(lanePaths.sessionFilePath);
  const projectConfig = await readProjectConfig(normalized.projectFilePath);
  return {
    rootDir: normalized.rootDir,
    cwd: normalized.cwd,
    sessionId: selection.sessionId,
    lane,
    laneDir: lanePaths.laneDir,
    wipFilePath: lanePaths.wipFilePath,
    handoffFilePath: lanePaths.handoffFilePath,
    metadata,
    projectConfig,
    projectRepos: Array.isArray(projectConfig?.repos) ? projectConfig.repos : [],
    workflowSettings: resolveWorkflowSettings(projectConfig),
    warnings: [...markerContext.warnings, ...selection.warnings, ...metadata.warnings],
  };
}

/**
 * D-277: the index pointer is only reported as current when it names an
 * existing active lane; a single active lane may be current implicitly, but
 * with two or more lanes an invalid/missing pointer is never repaired by
 * picking one — current becomes null until an explicit selection.
 */
function resolveValidatedCurrentLane(pointer, lanes) {
  if (pointer && lanes.some((lane) => lane.id === pointer)) {
    return pointer;
  }

  return lanes.length === 1 ? lanes[0].id : null;
}

export async function switchProjectSession(options = {}) {
  const { normalized, markerContext } = await resolveSessionCommandContext(options);
  return withMemoryRootLock(normalized.rootDir, 'switch-session', () =>
    switchProjectSessionLocked(normalized, options, markerContext));
}

async function switchProjectSessionLocked(normalized, options, markerContext) {
  await assertLaneMarkerSnapshotCurrent(markerContext);
  const sessionId = validateLaneId(requireNonEmptyString(options?.sessionId, 'switch-session requires a session ID.'));
  const lanes = await listActiveSessionLanes(normalized);
  const lane = lanes.find((item) => item.id === sessionId);

  if (!lane) {
    throw new Error(`Active session lane "${sessionId}" does not exist.`);
  }

  // D-280 disagreement warning: switching to a lane other than the one the
  // enclosing marker binds proceeds, but names both lanes.
  const selection = resolveLaneSelection({
    explicitSessionId: sessionId,
    marker: markerContext?.marker ?? null,
    laneIds: lanes.map((item) => item.id),
    rootDir: normalized.rootDir,
    purpose: 'switch to',
  });

  await upsertActiveSessionIndex(normalized, null, { current: sessionId });
  const claude = await readClaudeFile(normalized.claudePath);
  await writeFile(
    normalized.claudePath,
    replaceCurrentSessionBlock(
      claude.content,
      buildCurrentSessionFieldsForLane(lane, {
        lastThingCompleted: `Switched current lane to ${sessionId}.`,
      }),
      { lanes: lanes.map((item) => ({ id: item.id, workingOn: item.workingOn })), selectedId: sessionId },
    ),
    'utf8',
  );
  const manifestRefresh = await refreshStateManifestSafely(normalized.rootDir);
  const agentFileSync = await syncAgentInstructionFilesSafely({
    rootDir: normalized.rootDir,
    toolingRootDir: normalized.toolingRootDir,
  });

  return {
    rootDir: normalized.rootDir,
    claudePath: normalized.claudePath,
    current: sessionId,
    lanes,
    warnings: [...markerContext.warnings, ...selection.warnings, ...manifestRefresh.warnings],
    manifest: manifestRefresh.manifest,
    agentFileSync,
  };
}

/**
 * D-353: resumes an already-open lane. Lane selection is the D-277 resolver
 * (explicit id → worktree marker → single active lane); with two or more
 * active lanes and no selection the command fails closed, but the error
 * carries the rendered lane inventory so the caller can choose without a
 * second command. Resuming never renumbers or re-dates the lane — the wip
 * header, session number, and eventual finalized-note name stay anchored to
 * the opening date; only the continuity surfaces (index pointer, Current
 * session block, wip log, session.yaml resume bookkeeping) move.
 */
export async function continueProjectSession(options = {}) {
  const { normalized, markerContext } = await resolveSessionCommandContext(options, { needMarkerForLane: true });
  return withMemoryRootLock(normalized.rootDir, 'continue-session', () =>
    continueProjectSessionLocked(normalized, options, markerContext));
}

async function continueProjectSessionLocked(normalized, options, markerContext) {
  await assertLaneMarkerSnapshotCurrent(markerContext);
  await ensureInitializedProjectMemory(normalized.rootDir, { allowMissingProjectFile: true });
  const lanes = await listActiveSessionLanes(normalized);
  const index = await readActiveSessionIndex(normalized);
  const inventory = buildLaneInventory(lanes, resolveValidatedCurrentLane(index.current, lanes), await computeLaneStages(normalized, lanes, options));

  if (lanes.length === 0) {
    throw new Error(
      'No active session lane exists to continue. Open one with `vibecompass start-session --id <lane-id> --working-on "..."`.', // D-353
    );
  }

  const explicitId = normalizeOptionalString(options?.sessionId);
  if (!explicitId && !markerContext.marker && lanes.length > 1) {
    throw new Error(
      [
        `Multiple active session lanes exist; continue-session will not guess which one to resume.`, // D-277, D-353
        ...renderLaneInventoryLines(inventory),
        'Choose explicitly: `vibecompass continue-session <lane-id>`, or run the command from a directory bound to the intended lane (worktree lane marker).',
        'The `current` pointer above is a continuity hint, not a selection.',
      ].join('\n'),
    );
  }
  // An unknown explicit id fails closed with the same inventory the multi-lane
  // refusal prints, so the caller can correct the id without a second command.
  if (explicitId && !lanes.some((item) => item.id === validateLaneId(explicitId))) {
    throw new Error(
      [
        `Session lane "${explicitId}" is not an active lane in ${normalized.rootDir}.`,
        ...renderLaneInventoryLines(inventory),
        'Resume one of the lanes above with `vibecompass continue-session <lane-id>`.',
      ].join('\n'),
    );
  }

  const selection = resolveLaneSelection({
    explicitSessionId: explicitId ? validateLaneId(explicitId) : null,
    marker: markerContext.marker,
    laneIds: lanes.map((lane) => lane.id),
    rootDir: normalized.rootDir,
    purpose: 'continue',
  });
  const lane = lanes.find((item) => item.id === selection.sessionId);
  if (lane.warnings.length > 0) {
    throw new Error(
      `Lane "${lane.id}"'s session.yaml could not be parsed (${lane.warnings[0]}); repair the lane metadata before continuing it, or close the lane.`,
    );
  }

  const lanePaths = getLanePaths(normalized, lane.id);
  const missingScratch = [];
  if (!(await fileExists(lanePaths.wipFilePath))) {
    missingScratch.push(lanePaths.wipFilePath);
  }
  if (!(await fileExists(lanePaths.handoffFilePath))) {
    missingScratch.push(lanePaths.handoffFilePath);
  }
  if (missingScratch.length > 0) {
    throw new Error(
      `Lane "${lane.id}" is missing ${missingScratch.join(' and ')}. Recreate the scratch file(s) from the templates in context.md (or close the lane) before continuing it.`,
    );
  }

  // Every required input is read and every output is prepared before the
  // first write, so a deterministic refusal (missing CLAUDE.md, unparseable
  // scratch, metadata that would not round-trip) leaves all lane, index, and
  // tooling bytes untouched.
  const wipContent = await readFile(lanePaths.wipFilePath, 'utf8');
  const activeSession = parseActiveSession(wipContent, lanePaths.wipFilePath);
  const sessionContent = await readFile(lanePaths.sessionFilePath, 'utf8');
  const claude = await readClaudeFile(normalized.claudePath);
  const currentSession = parseCurrentSessionBlock(claude.content, { optional: true });

  const sessionDate = lane.sessionDate ?? activeSession.sessionDate;
  const sessionNumber = lane.sessionNumber || activeSession.sessionNumber;
  const resumeDate = normalizeSessionDate(options?.date);
  const resumedAt = formatLocalDateTime(new Date());
  const resumeCount = (lane.resumeCount ?? 0) + 1;
  const workingOnUpdate = normalizeOptionalString(options?.workingOn);
  const workingOn = workingOnUpdate ?? lane.workingOn ?? 'No summary recorded';
  const otherLanes = lanes.filter((item) => item.id !== lane.id);

  // D-395: --plan-task adds links, and nothing removes one. New refs are
  // validated before the first write, each plan's path joins
  // architecture_docs when it is missing, and both lists are rewritten from
  // their stored values so every other field stays as it is.
  const planTaskResolution = await resolvePlanTaskRefs({
    rootDir: normalized.rootDir,
    refs: Array.isArray(options?.planTasks) ? options.planTasks : [],
  });
  const storedLaneData = parseSimpleYaml(sessionContent, { sourceName: lanePaths.sessionFilePath });
  const storedPlanTasks = Array.isArray(storedLaneData.plan_tasks) ? storedLaneData.plan_tasks : [];
  const storedArchitectureDocs = Array.isArray(storedLaneData.architecture_docs) ? storedLaneData.architecture_docs : [];
  const planTasksAdded = planTaskResolution.tasks
    .map((task) => task.ref)
    .filter((ref) => !(lane.planTasks ?? []).includes(ref));
  const planDocsAdded = [...new Set(planTaskResolution.tasks.map((task) => task.plan))]
    .filter((plan) => !(lane.architectureDocs ?? []).includes(plan));
  const planTasks = [...(lane.planTasks ?? []), ...planTasksAdded];

  const updatedSessionContent = upsertTopLevelYamlLists(
    upsertTopLevelYamlScalars(
      sessionContent,
      {
        ...(workingOnUpdate ? { working_on: quoteYamlString(workingOnUpdate) } : {}),
        resumed_at: resumedAt,
        resume_count: String(resumeCount),
      },
      lanePaths.sessionFilePath,
    ),
    {
      ...(planTasksAdded.length > 0 ? { plan_tasks: [...storedPlanTasks, ...planTasksAdded] } : {}),
      ...(planDocsAdded.length > 0 ? { architecture_docs: [...storedArchitectureDocs, ...planDocsAdded] } : {}),
    },
    lanePaths.sessionFilePath,
  );
  const otherLaneNote = otherLanes.length > 0
    ? `; ${otherLanes.length} other active lane${otherLanes.length === 1 ? '' : 's'}: ${otherLanes.map((item) => item.id).join(', ')}`
    : '';
  const logLine = `- Resumed lane on ${resumeDate} (continue-session #${resumeCount}${otherLaneNote})${workingOnUpdate ? `. Working on updated: ${workingOnUpdate}` : ''}${planTasksAdded.length > 0 ? `. Plan tasks linked: ${planTasksAdded.join(', ')}` : ''}`;
  const updatedWipContent = appendWipLogLine(
    workingOnUpdate ? replaceWipSectionBody(wipContent, 'Working on', workingOnUpdate) : wipContent,
    logLine,
  );
  // Continuity fields carry over only when the block already described this
  // exact lane (a prefix match such as `billing` vs `billing-tax` must not).
  const blockNamesThisLane = parseCurrentSessionLaneId(currentSession?.date) === lane.id;
  const updatedClaudeContent = replaceCurrentSessionBlock(
    claude.content,
    {
      date: `${sessionDate} (session ${sessionNumber}, lane ${lane.id}; resumed ${resumeDate})`,
      workingOn: `${workingOn} [${lane.id}]`,
      lastThingCompleted:
        normalizeOptionalString(options?.lastThingCompleted) ??
        (blockNamesThisLane ? currentSession.lastThingCompleted : null) ??
        `Resumed lane ${lane.id} (continue-session #${resumeCount}).`,
      blockers:
        normalizeOptionalString(options?.blockers) ??
        (blockNamesThisLane ? currentSession.blockers : null) ??
        'No blocker recorded for the selected lane.',
      nextSessionShould:
        normalizeOptionalString(options?.nextSessionShould) ??
        (blockNamesThisLane ? currentSession.nextSessionShould : null) ??
        'Continue this lane from its wip.md/handoff.md and close it with a finalized session note.',
    },
    {
      lanes: lanes.map((item) => ({ id: item.id, workingOn: item.id === lane.id ? workingOn : item.workingOn })),
      selectedId: lane.id,
    },
  );

  await writeFile(lanePaths.sessionFilePath, updatedSessionContent, 'utf8');
  await writeFile(lanePaths.wipFilePath, updatedWipContent, 'utf8');
  await upsertActiveSessionIndex(normalized, { id: lane.id, status: 'active', workingOn }, { current: lane.id });
  await writeFile(normalized.claudePath, updatedClaudeContent, 'utf8');

  const docsUpdate = await planDocsUpdateSafely({
    rootDir: normalized.rootDir,
    cwd: normalized.cwd,
    sessionId: lane.id,
    suppressLaneWarnings: true,
    planner: options?.docsUpdatePlanner,
  });
  const manifestRefresh = await refreshStateManifestSafely(normalized.rootDir);
  const agentFileSync = await syncAgentInstructionFilesSafely({
    rootDir: normalized.rootDir,
    toolingRootDir: normalized.toolingRootDir,
  });
  // D-359/D-364: keep a current lane brief, regenerate a missing or stale
  // one. `--source-root` (D-255 dogfood) is read only when named here; it is
  // never inferred from the existing brief's header.
  const brief = await refreshLaneBriefForLifecycle({
    trigger: 'continue',
    rootDir: normalized.rootDir,
    laneId: lane.id,
    disabled: options?.brief === false,
    sourceRootDir: options?.sourceRootDir ? path.resolve(normalized.cwd, options.sourceRootDir) : undefined,
    sourceSessionId: normalizeOptionalString(options?.sourceSessionId) ?? undefined,
    buildBrief: options?.briefBuilder,
  });
  const finalizedSessions = await listFinalizedSessions(normalized.sessionsDir);
  const latestFinalized = finalizedSessions.length > 0 ? finalizedSessions[finalizedSessions.length - 1] : null;
  // The returned inventory is the post-resume state (what list-sessions shows
  // now), not the pre-mutation snapshot used for the refusal messages.
  const lanesAfter = await listActiveSessionLanes(normalized);
  const inventoryAfter = buildLaneInventory(lanesAfter, lane.id, await computeLaneStages(normalized, lanesAfter, options));

  return {
    rootDir: normalized.rootDir,
    toolingRootDir: normalized.toolingRootDir,
    claudePath: normalized.claudePath,
    sessionId: lane.id,
    // D-392: the lane resumes in the role it was opened with; nothing here
    // can change it.
    role: lane.role,
    selectionSource: selection.source,
    sessionFilePath: lanePaths.sessionFilePath,
    wipFilePath: lanePaths.wipFilePath,
    handoffFilePath: lanePaths.handoffFilePath,
    latestFinalizedSessionPath: latestFinalized ? path.join(normalized.sessionsDir, latestFinalized.fileName) : null,
    sessionDate,
    sessionNumber,
    resumeDate,
    resumedAt,
    resumeCount,
    workingOn,
    workingOnUpdated: Boolean(workingOnUpdate),
    planTasks,
    planTasksAdded,
    startedAt: lane.startedAt ?? null,
    laneAgeDays: computeLaneAgeDays(sessionDate, resumeDate),
    runtime: lane.runtime ?? null,
    gitBinding: lane.branch
      ? {
          branch: lane.branch,
          worktreeContainer: lane.worktreeContainer ?? null,
          worktrees: lane.worktrees ?? {},
        }
      : null,
    otherLanes: inventoryAfter.lanes.filter((item) => item.id !== lane.id),
    inventory: inventoryAfter,
    docsUpdatePlan: docsUpdate.plan,
    brief,
    warnings: [
      ...markerContext.warnings,
      ...selection.warnings,
      ...collectLaneMetadataWarnings(otherLanes),
      ...collectStalenessWarnings(docsUpdate.plan, 'Resume staleness'),
      ...buildSharedCheckoutWarnings({
        sessionId: lane.id,
        repos: lane.repos ?? [],
        claims: lane.claims ?? [],
        existingLanes: otherLanes,
        hasWorktree: Boolean(lane.worktreeContainer),
        context: 'continue-session',
      }),
      ...planTaskResolution.warnings,
      ...docsUpdate.warnings,
      ...manifestRefresh.warnings,
      ...brief.warnings,
    ],
    manifest: manifestRefresh.manifest,
    agentFileSync,
  };
}

/**
 * Lane inventory (D-353): the one summary shape shared by `list-sessions`,
 * the continue-session multi-lane failure, and the start-session resume
 * hint, so every surface an agent might read describes lanes the same way.
 */
function buildLaneInventory(lanes, current, stages = new Map()) {
  return {
    current: current ?? null,
    lanes: [...lanes]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((lane) => ({
        // D-419 item 11: null for a lane with no mark or relay state.
        stage: stages.get(lane.id)?.stage ?? null,
        stageReason: stages.get(lane.id)?.reason ?? null,
        id: lane.id,
        role: lane.role ?? DEFAULT_LANE_ROLE,
        workingOn: lane.workingOn ?? null,
        sessionDate: lane.sessionDate ?? null,
        sessionNumber: lane.sessionNumber || null,
        startedAt: lane.startedAt ?? null,
        resumedAt: lane.resumedAt ?? null,
        resumeCount: lane.resumeCount ?? 0,
        branch: lane.branch ?? null,
        worktreeContainer: lane.worktreeContainer ?? null,
        worktreeRepos: Object.keys(lane.worktrees ?? {}),
        runtimePort: lane.runtime?.port ?? null,
        // D-395: `{ plan, id }` per linked task, empty when the lane has none.
        planTasks: (lane.planTasks ?? []).map(splitPlanTaskRef),
        lastLogEntry: lane.lastLogEntry ?? null,
        isCurrentHint: current != null && lane.id === current,
        warnings: lane.warnings ?? [],
      })),
  };
}

export function renderLaneInventoryLines(inventory) {
  const lines = [`Active session lanes${inventory.current ? ` (current hint: ${inventory.current})` : ''}:`];
  if (inventory.lanes.length === 0) {
    lines.push('- None');
    return lines;
  }

  for (const lane of inventory.lanes) {
    const marker = lane.isCurrentHint ? '*' : '-';
    lines.push(`${marker} ${lane.id}: ${lane.workingOn ?? 'No summary recorded'}${lane.isCurrentHint ? ' [current hint]' : ''}`);
    const facts = [];
    // D-392: builder is the default and goes unlabeled; any other role is
    // named so a reader never resumes it as a builder lane by mistake.
    if (lane.role && lane.role !== DEFAULT_LANE_ROLE) {
      facts.push(`role ${lane.role}`);
    }
    if (lane.sessionDate) {
      facts.push(`opened ${lane.sessionDate}${lane.sessionNumber ? ` (session ${lane.sessionNumber})` : ''}`);
    }
    if (lane.resumeCount > 0) {
      facts.push(`resumed ${lane.resumeCount}×${lane.resumedAt ? ` (last ${lane.resumedAt})` : ''}`);
    }
    if (lane.branch) {
      facts.push(`branch ${lane.branch}${lane.worktreeRepos.length > 0 ? ` (worktrees: ${lane.worktreeRepos.join(', ')})` : ''}`);
    }
    if (lane.runtimePort != null) {
      facts.push(`port ${lane.runtimePort}`);
    }
    if (facts.length > 0) {
      lines.push(`    ${facts.join('; ')}`);
    }
    if (lane.planTasks?.length > 0) {
      lines.push(`    tasks: ${lane.planTasks.map(formatPlanTaskRef).join(', ')}`);
    }
    if (lane.stage) {
      lines.push(`    stage: ${renderStage({ stage: lane.stage, reason: lane.stageReason })}`); // D-419 item 11
    }
    if (lane.lastLogEntry) {
      lines.push(`    last log: ${lane.lastLogEntry}`);
    }
    for (const warning of lane.warnings) {
      lines.push(`    warning: ${warning}`);
    }
  }

  return lines;
}

function buildResumeAlternativeWarnings(existingLanes, currentHint = null, stages = new Map()) {
  if (existingLanes.length === 0) {
    return [];
  }

  const ids = existingLanes.map((lane) => lane.id).sort((left, right) => left.localeCompare(right));
  const inventoryLines = renderLaneInventoryLines(buildLaneInventory(existingLanes, currentHint, stages)).map((line) => `  ${line}`);
  return [
    [
      `${ids.length} lane${ids.length === 1 ? ' is' : 's are'} already active (${ids.join(', ')}). Opening a second lane is fine for new work; to resume existing work instead, run \`vibecompass continue-session <lane-id>\`.`, // D-353
      ...inventoryLines,
    ].join('\n'),
  ];
}

/**
 * Replaces or appends top-level scalar lines in a lane session.yaml without
 * re-rendering the file, so keys this writer does not know about survive.
 * Values are written verbatim through a function replacer (callers quote
 * where needed; `$&`-style replacement tokens in user text are never
 * interpreted). Key matching accepts the horizontal spacing parseSimpleYaml
 * accepts (`key :`) and is CRLF-tolerant, so an existing spaced key is
 * replaced rather than duplicated. The result is parsed before it is returned
 * and an unparseable result is refused, so the caller never writes metadata
 * that the next reader would null-degrade.
 */
function upsertTopLevelYamlScalars(content, scalars, sourceName = 'session.yaml') {
  let next = content;
  for (const [key, value] of Object.entries(scalars)) {
    const pattern = new RegExp(`^${key}[ \\t]*:[^\\r\\n]*(\\r?\\n|$)`, 'm');
    const line = `${key}: ${value}\n`;
    if (pattern.test(next)) {
      next = next.replace(pattern, () => line);
    } else {
      next = `${next.endsWith('\n') || next.length === 0 ? next : `${next}\n`}${line}`;
    }
  }

  try {
    parseSimpleYaml(next, { sourceName });
  } catch (error) {
    throw new Error(
      `continue-session refused to write ${sourceName}: the updated lane metadata would not parse (${error instanceof Error ? error.message : String(error)}). Nothing was written.`,
    );
  }

  return next;
}

/**
 * The list counterpart of upsertTopLevelYamlScalars (D-395): replaces a
 * top-level key and its block of items (indented lines, column-0 `- ` items,
 * and blank or comment lines between them), or appends the key when it is
 * missing, and leaves every other line as it was. The line ending follows the
 * file's. The result must parse and hold exactly the values written, or
 * nothing is written.
 */
function upsertTopLevelYamlLists(content, lists, sourceName = 'session.yaml') {
  let next = content;
  for (const [key, values] of Object.entries(lists)) {
    const eol = next.includes('\r\n') ? '\r\n' : '\n';
    const rendered = renderYamlArray(key, values).split('\n');
    const lines = next.split(/\r?\n/);
    const trailingNewline = lines.length > 0 && lines[lines.length - 1] === '';
    if (trailingNewline) {
      lines.pop();
    }
    const keyPattern = new RegExp(`^${key}[ \\t]*:`);
    const start = lines.findIndex((line) => keyPattern.test(line));
    if (start === -1) {
      lines.push(...rendered);
    } else {
      let end = start;
      for (let index = start + 1; index < lines.length; index += 1) {
        const line = lines[index];
        if (/^\s*$/.test(line) || /^\s*#/.test(line)) {
          continue;
        }
        if (/^[ \t]/.test(line) || line.startsWith('- ') || line === '-') {
          end = index;
          continue;
        }
        break;
      }
      lines.splice(start, end - start + 1, ...rendered);
    }
    next = `${lines.join(eol)}${eol}`;
  }

  let parsed;
  try {
    parsed = parseSimpleYaml(next, { sourceName });
  } catch (error) {
    throw new Error(
      `continue-session refused to write ${sourceName}: the updated lane metadata would not parse (${error instanceof Error ? error.message : String(error)}). Nothing was written.`,
    );
  }
  for (const [key, values] of Object.entries(lists)) {
    const stored = Array.isArray(parsed[key]) ? parsed[key] : [];
    if (JSON.stringify(stored) !== JSON.stringify(values)) {
      throw new Error(`continue-session refused to write ${sourceName}: ${key} would not read back as written. Nothing was written.`);
    }
  }

  return next;
}

/**
 * Extracts the lane id recorded in a Current session block Date field
 * (`YYYY-MM-DD (session N, lane <id>[; resumed YYYY-MM-DD])`). Returns null
 * when the field has no lane clause, so callers compare full ids for
 * equality instead of substring-matching.
 */
function parseCurrentSessionLaneId(dateField) {
  if (typeof dateField !== 'string') {
    return null;
  }

  const match = dateField.match(/\blane ([a-z0-9][a-z0-9-]*)(?=[;)\s]|$)/);
  return match ? match[1] : null;
}

function findWipSection(content, sectionTitle) {
  const lines = content.split('\n');
  const heading = `## ${sectionTitle}`.toLowerCase();
  const start = lines.findIndex((line) => line.trim().toLowerCase() === heading);
  if (start < 0) {
    return null;
  }

  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s+/.test(lines[index])) {
      end = index;
      break;
    }
  }

  return { lines, start, end };
}

function appendWipLogLine(content, logLine) {
  const section = findWipSection(content, 'Log');
  if (!section) {
    const base = content.endsWith('\n') ? content : `${content}\n`;
    return `${base}\n## Log\n${logLine}\n`;
  }

  const { lines, start, end } = section;
  let bodyEnd = end;
  while (bodyEnd > start + 1 && lines[bodyEnd - 1].trim() === '') {
    bodyEnd -= 1;
  }
  const body = lines.slice(start + 1, bodyEnd);
  // A template placeholder ("- None yet.") is replaced by the first real entry.
  const kept = body.length === 1 && /^-\s*none yet\.?$/i.test(body[0].trim()) ? [] : body;
  const trailer = end < lines.length ? [''] : [];
  return [...lines.slice(0, start + 1), ...kept, logLine, ...trailer, ...lines.slice(end)].join('\n');
}

function replaceWipSectionBody(content, sectionTitle, bodyText) {
  const section = findWipSection(content, sectionTitle);
  if (!section) {
    return content;
  }

  const { lines, start, end } = section;
  const trailer = end < lines.length ? [''] : [];
  return [...lines.slice(0, start + 1), bodyText, ...trailer, ...lines.slice(end)].join('\n');
}

function extractLastLogEntry(content) {
  const section = findWipSection(content, 'Log');
  if (!section) {
    return null;
  }

  const { lines, start, end } = section;
  for (let index = end - 1; index > start; index -= 1) {
    const trimmed = lines[index].trim();
    if (trimmed.length > 0) {
      return trimmed.length > 200 ? `${trimmed.slice(0, 197)}...` : trimmed;
    }
  }

  return null;
}

function computeLaneAgeDays(openedDate, resumeDate) {
  const opened = Date.parse(`${openedDate}T00:00:00Z`);
  const resumed = Date.parse(`${resumeDate}T00:00:00Z`);
  if (!Number.isFinite(opened) || !Number.isFinite(resumed)) {
    return null;
  }

  return Math.max(0, Math.round((resumed - opened) / 86_400_000));
}

/**
 * Rebuilds `sessions/active/index.yaml` from the active lane directories plus
 * an explicit current-lane selection (D-266/D-277 recovery path). The current
 * pointer is never derived from enumeration alone: an explicit `current` wins,
 * a still-valid existing pointer is preserved, and only a single surviving
 * lane may become current implicitly.
 */
export async function rebuildActiveSessionIndex(options = {}) {
  const { normalized } = await resolveSessionCommandContext(options);
  return withMemoryRootLock(normalized.rootDir, 'rebuild-active-index', async () => {
    await ensureInitializedProjectMemory(normalized.rootDir, { allowMissingProjectFile: true });
    const lanes = await listActiveSessionLanes(normalized);
    const requested = options?.current == null || options.current === ''
      ? null
      : validateLaneId(requireNonEmptyString(options.current, 'rebuild-active-index requires a non-empty --current lane ID when provided.'));

    if (requested && !lanes.some((lane) => lane.id === requested)) {
      throw new Error(`Active session lane "${requested}" does not exist; cannot set it as the current lane.`);
    }

    if (lanes.length === 0) {
      await rm(normalized.activeSessionsIndexPath, { force: true });
      return {
        rootDir: normalized.rootDir,
        indexPath: normalized.activeSessionsIndexPath,
        current: null,
        lanes,
        removed: true,
      };
    }

    const existing = await readActiveSessionIndex(normalized);
    const current =
      requested ??
      (lanes.some((lane) => lane.id === existing.current) ? existing.current : null) ??
      (lanes.length === 1 ? lanes[0].id : null);

    if (!current) {
      throw new Error(
        'rebuild-active-index needs an explicit --current <lane-id> because more than one lane is active and the existing pointer is not valid (the current lane is an explicit selection, not a derived default).', // D-277
      );
    }

    await mkdir(normalized.activeSessionsDir, { recursive: true });
    await writeFile(normalized.activeSessionsIndexPath, renderActiveSessionIndex(current, lanes), 'utf8');
    return {
      rootDir: normalized.rootDir,
      indexPath: normalized.activeSessionsIndexPath,
      current,
      lanes,
      removed: false,
    };
  });
}

/**
 * Writes the worktree lane marker for an active lane (D-280). Markers are
 * never written implicitly: this explicit command and S3 worktree
 * provisioning are the only producers. The target must be path-disjoint from
 * the memory root, and the lane's session.yaml records the marker under a
 * `lane_marker:` block map so close-session and S3 removal can token-match.
 */
export async function writeLaneMarkerForSession(options) {
  // needMarkerForLane: the enclosing marker is consulted even under an
  // explicit --root so the D-280 flag-vs-marker disagreement warning fires
  // when this command binds a different lane than the invoking context.
  const { normalized, markerContext } = await resolveSessionCommandContext(options, { needMarkerForLane: true });
  return withMemoryRootLock(normalized.rootDir, 'write-lane-marker', () =>
    writeLaneMarkerForSessionLocked(normalized, options, markerContext));
}

async function writeLaneMarkerForSessionLocked(normalized, options, markerContext) {
  await assertLaneMarkerSnapshotCurrent(markerContext);
  const sessionId = validateLaneId(
    requireNonEmptyString(options?.sessionId, 'write-lane-marker requires --session <lane-id> so the marker binds to an explicit lane.'),
  );
  await ensureInitializedProjectMemory(normalized.rootDir, { allowMissingProjectFile: true });
  const warnings = [...markerContext.warnings];
  const lanes = await listActiveSessionLanes(normalized);
  // Shared D-277/D-280 selection: validates the explicit lane is active and
  // emits the disagreement warning when an enclosing marker names another lane.
  const selection = resolveLaneSelection({
    explicitSessionId: sessionId,
    marker: markerContext.marker,
    laneIds: lanes.map((lane) => lane.id),
    rootDir: normalized.rootDir,
    purpose: 'bind the marker to',
  });
  warnings.push(...selection.warnings);

  const lanePaths = getLanePaths(normalized, sessionId);
  if (!(await fileExists(lanePaths.sessionFilePath))) {
    throw new Error(
      `Lane "${sessionId}" has no session.yaml at ${lanePaths.sessionFilePath}; the marker cannot be recorded. Repair the lane (rebuild-active-index) before writing a marker.`,
    );
  }

  const targetDir = path.resolve(normalized.cwd, options?.dir ?? '.');
  const targetStat = await stat(targetDir).catch(() => null);
  if (!targetStat) {
    throw new Error(
      `write-lane-marker target directory ${targetDir} does not exist. Create it first; markers are never provisioned implicitly.`, // D-280
    );
  }
  if (!targetStat.isDirectory()) {
    throw new Error(`write-lane-marker target ${targetDir} is not a directory.`);
  }

  await assertMarkerTargetDisjoint(targetDir, normalized.rootDir);
  const gitDir = await findEnclosingGitDir(targetDir);
  if (gitDir) {
    warnings.push(
      `Marker target ${targetDir} sits inside a git work tree (${gitDir}); lane markers are local-only — make sure ${LANE_MARKER_FILENAME} is git-ignored there.`, // D-278
    );
  }

  const markerPath = path.join(targetDir, LANE_MARKER_FILENAME);
  if (await fileExists(markerPath)) {
    try {
      const existing = await readLaneMarker(markerPath);
      if (existing.laneId !== sessionId) {
        warnings.push(`Replaced the marker at ${markerPath} previously bound to lane "${existing.laneId}".`);
      }
    } catch {
      warnings.push(`Replaced an unreadable marker at ${markerPath}.`);
    }
  }

  const laneMetadata = await readLaneMetadata(lanePaths.sessionFilePath);
  // Fail closed when the lane metadata is unreadable: a null-degraded parse
  // would hide a recorded worktree container and let a rebind orphan the
  // removal guard (D-281).
  if (laneMetadata.warnings.length > 0) {
    throw new Error(
      `Lane "${sessionId}"'s session.yaml could not be parsed (${laneMetadata.warnings[0]}); refusing to rebind its marker — a provisioned worktree container would be undetectable. Repair the lane metadata first.`, // D-281
    );
  }
  // D-281: a provisioned lane's container marker is what authorizes guarded
  // worktree removal at close; rebinding would token-delete it and orphan
  // the worktrees permanently.
  if (laneMetadata.worktreeContainer) {
    throw new Error(
      `Lane "${sessionId}" has a provisioned worktree container at ${laneMetadata.worktreeContainer}; its marker is managed by start/close-session and rebinding it would orphan the worktree-removal guard. Close the lane to remove the worktrees instead.`, // D-281
    );
  }
  if (laneMetadata.laneMarker?.path && path.resolve(laneMetadata.laneMarker.path) !== markerPath) {
    const cleanup = await removeRecordedLaneMarker(laneMetadata.laneMarker);
    warnings.push(...cleanup.warnings);
  }

  const token = randomUUID();
  const createdAt = formatLocalDateTime(new Date());
  const sessionYaml = await readFile(lanePaths.sessionFilePath, 'utf8');
  // Record before writing the marker file: a crash between the two leaves the
  // benign recorded-but-missing state (cleanup is a no-op) instead of an
  // unrecorded on-disk marker that nothing can remove or report.
  await writeFile(
    lanePaths.sessionFilePath,
    upsertLaneMarkerBlock(sessionYaml, { path: markerPath, token, createdAt }),
    'utf8',
  );
  await writeFile(
    markerPath,
    renderLaneMarker({
      laneId: sessionId,
      memoryRoot: normalized.rootDir,
      token,
      createdAt,
      createdBy: PACKAGE_VERSION,
    }),
    'utf8',
  );

  return {
    rootDir: normalized.rootDir,
    sessionId,
    markerPath,
    token,
    warnings,
  };
}

/**
 * Removes a lane's recorded marker file only when the on-disk token still
 * matches the recorded token (D-280 guarded removal); anything else is
 * reported and left in place.
 */
async function removeRecordedLaneMarker(recorded) {
  const warnings = [];
  if (!recorded?.path) {
    return { removed: false, warnings };
  }

  if (!(await fileExists(recorded.path))) {
    return { removed: false, warnings };
  }

  try {
    const marker = await readLaneMarker(recorded.path);
    if (recorded.token && marker.token === recorded.token) {
      await rm(recorded.path, { force: true });
      return { removed: true, warnings };
    }

    warnings.push(
      `Lane marker at ${recorded.path} left in place: its token does not match the lane's recorded marker (only token-matched markers are removed).`, // D-280
    );
  } catch (error) {
    warnings.push(
      `Lane marker at ${recorded.path} left in place: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return { removed: false, warnings };
}

/** Replaces (or appends) the `lane_marker:` block map in a session.yaml body. */
function upsertLaneMarkerBlock(content, marker) {
  // CRLF-tolerant to match parseSimpleYaml's /\r?\n/ splitting; a missed
  // strip here would append a duplicate key and void the whole lane metadata.
  const stripped = content.replace(/^lane_marker:\r?\n(?:[ \t]+.*\r?\n?)*/m, '');
  const base = stripped.endsWith('\n') ? stripped : `${stripped}\n`;
  const block = [
    'lane_marker:',
    `  path: ${quoteYamlString(marker.path)}`,
    `  token: ${quoteYamlString(marker.token)}`,
    `  created_at: ${marker.createdAt}`,
    '',
  ].join('\n');

  return `${base}${block}`;
}

async function refreshStateManifestSafely(rootDir) {
  try {
    const manifest = await writeStateManifest(rootDir);
    return {
      manifest,
      warnings: [],
    };
  } catch (error) {
    return {
      manifest: null,
      warnings: [
        `State manifest refresh skipped: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

async function planDocsUpdateSafely(options) {
  try {
    const planner = typeof options.planner === 'function' ? options.planner : planDocsUpdate;
    return {
      plan: await planner({
        rootDir: options.rootDir,
        cwd: options.cwd,
        sessionId: options.sessionId,
        suppressLaneWarnings: options.suppressLaneWarnings === true,
      }),
      warnings: [],
    };
  } catch (error) {
    return {
      plan: null,
      warnings: [
        `Docs-update plan skipped: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

// D-411 item 3: the lifecycle commands' only path to the agent files. It
// writes each existing block's bound values (root path, project name, Project
// Snapshot) and creates a missing enabled file; the instructions change only
// at `refresh-workflow --apply` or `sync-agents`.
async function syncAgentInstructionFilesSafely(options) {
  try {
    return await syncAgentInstructionFiles({ ...options, mode: 'bound-values' });
  } catch (error) {
    return {
      rootDir: options.rootDir,
      toolingRootDir: options.toolingRootDir,
      dryRun: false,
      results: [
        {
          format: 'all',
          path: options.toolingRootDir,
          relativePath: '.',
          status: 'warning',
          warning: `Agent instruction file sync skipped: ${error instanceof Error ? error.message : String(error)}`,
          changed: false,
        },
      ],
    };
  }
}

async function buildDocsReviewWarnings(normalized) {
  const markerPath = path.join(normalized.rootDir, 'state', 'docs-review.json');
  try {
    const marker = JSON.parse(await readFile(markerPath, 'utf8'));
    if (marker && marker.status === 'completed') {
      return [];
    }
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) {
      return [
        `Docs-review marker at ${markerPath} is unreadable. Starter docs are not a comprehensive architecture review; run "vibecompass docs-review --guided" before risky implementation work.`,
      ];
    }
  }

  return [
    `No docs-review marker found at ${markerPath}. Starter docs are not a comprehensive architecture review; run "vibecompass docs-review --guided" before risky implementation work.`,
  ];
}

function normalizeSessionPaths(options) {
  const cwd = options?.cwd ? path.resolve(options.cwd) : process.cwd();
  const rootDir = path.resolve(cwd, options?.rootDir ?? '.compass');
  const toolingRootDir = options?.toolingRootDir
    ? path.resolve(cwd, options.toolingRootDir)
    : cwd;

  return {
    cwd,
    rootDir,
    toolingRootDir,
    projectFilePath: path.resolve(rootDir, 'project.yaml'),
    claudePath: path.resolve(toolingRootDir, 'CLAUDE.md'),
    sessionsDir: path.resolve(rootDir, 'sessions'),
    activeSessionsDir: path.resolve(rootDir, 'sessions/active'),
    activeSessionsIndexPath: path.resolve(rootDir, 'sessions/active/index.yaml'),
    wipFilePath: path.resolve(rootDir, 'sessions/wip.md'),
    handoffFilePath: path.resolve(rootDir, 'sessions/handoff.md'),
  };
}

function getLanePaths(normalized, sessionId) {
  const laneDir = path.resolve(normalized.activeSessionsDir, sessionId);

  return {
    laneDir,
    sessionFilePath: path.resolve(laneDir, 'session.yaml'),
    wipFilePath: path.resolve(laneDir, 'wip.md'),
    handoffFilePath: path.resolve(laneDir, 'handoff.md'),
  };
}

async function ensureInitializedProjectMemory(rootDir, options = {}) {
  // The lock makes a missing root to hold its state/ and removes it again at
  // release (PC1), so a root it created is still missing here.
  if (!(await fileExists(rootDir)) || (await memoryRootCreatedByLock(rootDir))) {
    throw new Error(
      `No project memory root was found at ${rootDir}. Run "vibecompass init" before using session commands.`,
    );
  }

  const projectFilePath = path.join(rootDir, 'project.yaml');
  if (!options.allowMissingProjectFile && !(await fileExists(projectFilePath))) {
    throw new Error(
      `No project.yaml was found at ${projectFilePath}. Run "vibecompass init" before using session commands.`,
    );
  }
}

async function readProjectConfig(projectFilePath) {
  try {
    const source = await readFile(projectFilePath, 'utf8');
    return parseSimpleYaml(source, { sourceName: projectFilePath });
  } catch {
    return null;
  }
}

function buildRootFlagForGuidance(normalized) {
  return `--root ${toPosix(path.relative(normalized.cwd, normalized.rootDir) || '.')}`;
}

async function readClaudeFile(claudePath) {
  if (!(await fileExists(claudePath))) {
    throw new Error(
      `No CLAUDE.md was found at ${claudePath}. Re-run "vibecompass init --with-claude" or create the file before using session commands.`,
    );
  }

  return {
    path: claudePath,
    content: await readFile(claudePath, 'utf8'),
  };
}

function parseCurrentSessionBlock(content, options = {}) {
  const sessionFence = findCurrentSessionFence(content);
  if (!sessionFence) {
    if (options.optional) {
      return null;
    }

    throw new Error('CLAUDE.md is missing a recognizable "## Current session" fenced block.');
  }

  const fields = {};
  for (const rawLine of sessionFence.body.trim().split('\n')) {
    const separatorIndex = rawLine.indexOf(':');
    if (separatorIndex <= 0) {
      continue;
    }

    const label = rawLine.slice(0, separatorIndex).trim().toLowerCase();
    const value = rawLine.slice(separatorIndex + 1).trim();
    fields[label] = value;
  }

  return {
    date: fields.date ?? null,
    workingOn: fields['working on'] ?? null,
    lastThingCompleted: fields['last thing completed'] ?? null,
    blockers: fields.blockers ?? null,
    nextSessionShould: fields['next session should'] ?? null,
  };
}

function replaceCurrentSessionBlock(content, fields, laneListing = null) {
  const sessionFence = findCurrentSessionFence(content);
  const blockBody = renderCurrentSessionBlockBody(fields, laneListing);

  if (!sessionFence) {
    return insertCurrentSessionBlock(content, blockBody);
  }

  return `${content.slice(0, sessionFence.bodyStart)}${blockBody}${content.slice(sessionFence.bodyEnd)}`;
}

/**
 * D-277: with two or more active lanes the block becomes a derived multi-lane
 * listing (one line per active lane plus the selected lane); with at most one
 * lane it keeps the exact legacy five-field shape. The five field labels stay
 * present in both shapes so parseCurrentSessionBlock/findCurrentSessionFence
 * keep working on either.
 */
function renderCurrentSessionBlockBody(fields, laneListing = null) {
  const lines = [`Date: ${fields.date}`];

  if (laneListing && Array.isArray(laneListing.lanes) && laneListing.lanes.length >= 2) {
    lines.push('Active lanes:');
    for (const lane of [...laneListing.lanes].sort((left, right) => left.id.localeCompare(right.id))) {
      const selectedSuffix = laneListing.selectedId === lane.id ? ' [selected]' : '';
      lines.push(`- ${lane.id} — ${lane.workingOn ?? 'No summary recorded'}${selectedSuffix}`);
    }
  }

  lines.push(
    `Working on: ${fields.workingOn}`,
    `Last thing completed: ${fields.lastThingCompleted}`,
    `Blockers: ${fields.blockers}`,
    `Next session should: ${fields.nextSessionShould}`,
  );

  return lines.join('\n');
}

function insertCurrentSessionBlock(content, blockBody) {
  const currentSessionBlock = [
    '## Current session',
    '',
    '**Update this block at the start and end of every session.**',
    '',
    '```',
    blockBody,
    '```',
    '',
  ].join('\n');
  const markerIndex = content.indexOf(START_MARKER);
  const normalizedContent = content.endsWith('\n') ? content : `${content}\n`;

  if (markerIndex >= 0) {
    const beforeMarker = content.slice(0, markerIndex).trimEnd();
    const fromMarker = content.slice(markerIndex);
    return `${beforeMarker}\n\n${currentSessionBlock}${fromMarker}`;
  }

  return `${normalizedContent}\n${currentSessionBlock}`;
}

function buildCurrentSessionFieldsForLane(lane, overrides = {}) {
  if (!lane) {
    throw new Error('Cannot update the Current session block without active lane metadata.');
  }

  const sessionDate = lane.sessionDate ?? normalizeSessionDate();
  const sessionNumber = lane.sessionNumber || 0;
  const workingOn = lane.workingOn ?? 'No summary recorded.';

  return {
    date: `${sessionDate} (session ${sessionNumber}, lane ${lane.id})`,
    workingOn: `${workingOn} [${lane.id}]`,
    lastThingCompleted:
      overrides.lastThingCompleted ?? 'Current lane selected from `sessions/active/index.yaml`.',
    blockers: overrides.blockers ?? 'No blocker recorded for the selected lane.',
    nextSessionShould:
      overrides.nextSessionShould ?? 'Continue the selected active lane from `sessions/active/index.yaml`.',
  };
}

async function getNextSessionNumber(sessionsDir, sessionDate) {
  const sessions = await listFinalizedSessions(sessionsDir);
  const activeSessions = await listActiveSessionLanes({ sessionsDir, activeSessionsDir: path.join(sessionsDir, 'active') });
  const todaysSessions = [
    ...sessions,
    ...activeSessions,
  ].filter((session) => session.sessionDate === sessionDate);
  const highestNumber = todaysSessions.reduce((max, session) => Math.max(max, session.sessionNumber), 0);
  return highestNumber + 1;
}

async function resolveStartSessionId(normalized, options) {
  const explicitId = normalizeOptionalString(options?.sessionId);
  if (explicitId) {
    return validateLaneId(explicitId);
  }

  if ((await fileExists(normalized.wipFilePath)) || (await fileExists(normalized.handoffFilePath))) {
    throw new Error(
      `Legacy active session scratch files already exist under ${normalized.sessionsDir}. Close or recover that session before starting a lane.`,
    );
  }

  throw new Error('start-session requires --id <lane-id> so each active lane has a meaningful name.');
}

async function resolveExistingSessionId(normalized, options, markerContext, purpose) {
  const explicitId = normalizeOptionalString(options?.sessionId);
  const lanes = await listActiveSessionLanes(normalized);

  return resolveLaneSelection({
    explicitSessionId: explicitId ? validateLaneId(explicitId) : null,
    marker: markerContext?.marker ?? null,
    laneIds: lanes.map((lane) => lane.id),
    rootDir: normalized.rootDir,
    purpose,
  });
}

async function listActiveSessionLanes(normalized) {
  try {
    const entries = await readdir(normalized.activeSessionsDir, { withFileTypes: true });
    const lanes = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }

      const sessionId = entry.name;
      const lanePaths = getLanePaths(normalized, sessionId);
      const metadata = await readLaneMetadata(lanePaths.sessionFilePath);
      const wipSession = await readLaneWipSession(lanePaths.wipFilePath);
      lanes.push({
        id: sessionId,
        status: metadata.status ?? 'active',
        role: metadata.role,
        workingOn: metadata.workingOn ?? null,
        features: metadata.features,
        repos: metadata.repos,
        claims: metadata.claims,
        architectureDocs: metadata.architectureDocs,
        planTasks: metadata.planTasks,
        decisionDomainFiles: metadata.decisionDomainFiles,
        startedAt: metadata.startedAt,
        resumedAt: metadata.resumedAt ?? null,
        resumeCount: metadata.resumeCount ?? 0,
        lastLogEntry: wipSession?.lastLogEntry ?? null,
        decisionSnapshot: metadata.decisionSnapshot,
        branch: metadata.branch ?? null,
        worktreeContainer: metadata.worktreeContainer ?? null,
        worktrees: metadata.worktrees ?? {},
        worktreeSources: metadata.worktreeSources ?? {},
        baseRevisions: metadata.baseRevisions ?? {},
        runtime: metadata.runtime ?? null,
        warnings: metadata.warnings,
        sessionDate: metadata.sessionDate ?? wipSession?.sessionDate ?? null,
        sessionNumber: metadata.sessionNumber ?? wipSession?.sessionNumber ?? 0,
      });
    }

    return lanes.sort((left, right) => left.id.localeCompare(right.id));
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return [];
    }

    throw error;
  }
}

async function readLaneWipSession(wipFilePath) {
  try {
    const content = await readFile(wipFilePath, 'utf8');
    return {
      ...parseActiveSession(content, wipFilePath),
      lastLogEntry: extractLastLogEntry(content),
    };
  } catch {
    return null;
  }
}

async function readLaneMetadata(sessionFilePath) {
  try {
    const content = await readFile(sessionFilePath, 'utf8');
    const data = parseSimpleYaml(content, { sourceName: sessionFilePath });
    return {
      status: normalizeOptionalString(data.status),
      role: readLaneRole(data.role),
      workingOn: normalizeOptionalString(data.working_on),
      features: normalizeStringArray(data.feature_slugs),
      repos: normalizeStringArray(data.repos),
      claims: normalizeStringArray(data.claimed_paths),
      architectureDocs: normalizeStringArray(data.architecture_docs).map(normalizeArchitectureDocPath),
      // D-395: absent on lanes opened before plan task links existed, which
      // have no links.
      planTasks: normalizeStringArray(data.plan_tasks),
      decisionDomainFiles: normalizeStringArray(data.decision_domain_files).map(normalizeDecisionDomainFile),
      startedAt: normalizeOptionalString(data.started_at),
      // D-353 resume bookkeeping; absent on lanes opened before continue-session existed.
      resumedAt: normalizeOptionalString(data.resumed_at),
      resumeCount: Math.max(0, Math.trunc(parseNullableNumber(data.resume_count) ?? 0)),
      decisionSnapshot: {
        highestDecisionId: parseNullableNumber(data.decision_snapshot?.highest_decision_id),
      },
      laneMarker: data.lane_marker && typeof data.lane_marker === 'object'
        ? {
            path: normalizeOptionalString(data.lane_marker.path),
            token: normalizeOptionalString(data.lane_marker.token),
            createdAt: normalizeOptionalString(data.lane_marker.created_at),
          }
        : null,
      branch: normalizeOptionalString(data.branch),
      worktreeContainer: normalizeOptionalString(data.worktree_container),
      worktrees: normalizeStringMap(data.worktrees),
      worktreeSources: normalizeStringMap(data.worktree_sources),
      baseRevisions: normalizeStringMap(data.base_revisions),
      runtime: data.runtime && typeof data.runtime === 'object' && !Array.isArray(data.runtime)
        ? {
            port: parseNullableNumber(data.runtime.port),
            tmpDir: normalizeOptionalString(data.runtime.tmp_dir),
          }
        : null,
      sessionDate: normalizeOptionalString(data.session_date),
      sessionNumber: typeof data.session_number === 'number' ? data.session_number : Number(data.session_number) || null,
      warnings: [],
    };
  } catch (error) {
    return {
      status: null,
      role: DEFAULT_LANE_ROLE,
      workingOn: null,
      features: [],
      repos: [],
      claims: [],
      architectureDocs: [],
      planTasks: [],
      decisionDomainFiles: [],
      startedAt: null,
      resumedAt: null,
      resumeCount: 0,
      decisionSnapshot: {
        highestDecisionId: null,
      },
      laneMarker: null,
      branch: null,
      worktreeContainer: null,
      worktrees: {},
      worktreeSources: {},
      baseRevisions: {},
      runtime: null,
      sessionDate: null,
      sessionNumber: null,
      warnings: [
        `Could not parse ${sessionFilePath}: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

/**
 * One-level block map of string values (worktrees, worktree_sources,
 * base_revisions). Unquoted all-digit values come back numerically coerced
 * from parseScalar — normalize them back to strings.
 */
function normalizeStringMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }

  const result = {};
  for (const [key, entry] of Object.entries(value)) {
    const normalized = normalizeOptionalString(typeof entry === 'number' ? String(entry) : entry);
    if (normalized) {
      result[key] = normalized;
    }
  }

  return result;
}

async function readActiveSessionIndex(normalized) {
  try {
    const data = parseSimpleYaml(await readFile(normalized.activeSessionsIndexPath, 'utf8'), {
      sourceName: normalized.activeSessionsIndexPath,
    });
    return {
      current: normalizeOptionalString(data.current),
    };
  } catch {
    return {
      current: null,
    };
  }
}

async function upsertActiveSessionIndex(normalized, lane, options = {}) {
  // D-277: callers must select `current` explicitly; the upsert never derives
  // a current lane from the lane being written or a stale existing pointer.
  if (!('current' in options)) {
    throw new Error('upsertActiveSessionIndex requires an explicit current-lane selection.');
  }

  const lanes = await listActiveSessionLanes(normalized);
  const laneMap = new Map(lanes.map((item) => [item.id, item]));
  if (lane) {
    laneMap.set(lane.id, {
      id: lane.id,
      status: lane.status,
      workingOn: lane.workingOn,
    });
  }

  await mkdir(normalized.activeSessionsDir, { recursive: true });
  await writeFile(normalized.activeSessionsIndexPath, renderActiveSessionIndex(options.current, [...laneMap.values()]), 'utf8');
}

/**
 * Removes a closed lane from the active index and returns the surviving lane
 * state used to refresh the Current session block. `lanes` contains the full
 * lane metadata read from each sibling lane's `session.yaml` / `wip.md`.
 */
async function removeActiveSessionFromIndex(normalized, sessionId) {
  const index = await readActiveSessionIndex(normalized);
  const lanes = (await listActiveSessionLanes(normalized)).filter((lane) => lane.id !== sessionId);
  // D-277: a surviving pointer is kept only when it names a surviving lane; a
  // sole survivor may become current implicitly, but with 2+ survivors the
  // pointer goes null until an explicit switch-session / marker selection.
  // This also repairs stale pointers that named an already-missing lane.
  const keptPointer =
    index.current && index.current !== sessionId && lanes.some((lane) => lane.id === index.current)
      ? index.current
      : null;
  const current = keptPointer ?? (lanes.length === 1 ? lanes[0].id : null);
  if (lanes.length === 0) {
    await rm(normalized.activeSessionsIndexPath, { force: true });
    return {
      current: null,
      lanes,
    };
  }

  await writeFile(normalized.activeSessionsIndexPath, renderActiveSessionIndex(current, lanes), 'utf8');
  return {
    current,
    lanes,
  };
}

async function listFinalizedSessions(sessionsDir) {
  try {
    const entries = await readdir(sessionsDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name.match(SESSION_FILENAME_PATTERN))
      .filter(Boolean)
      .map((match) => ({
        fileName: match[0],
        sessionDate: match[1],
        sessionNumber: Number(match[2]),
        slug: match[3],
      }))
      .sort((left, right) => {
        if (left.sessionDate !== right.sessionDate) {
          return left.sessionDate.localeCompare(right.sessionDate);
        }

        return left.sessionNumber - right.sessionNumber;
      });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return [];
    }

    throw error;
  }
}

function parseActiveSession(wipContent, wipFilePath = 'sessions/active/<lane-id>/wip.md') {
  const match = wipContent.match(WIP_HEADER_PATTERN);
  if (!match) {
    throw new Error(`${wipFilePath} is missing the expected "# WIP — YYYY-MM-DD (session N)" header.`);
  }

  return {
    sessionDate: match[1],
    sessionNumber: Number(match[2]),
  };
}

function extractSectionBody(content, sectionTitle) {
  const heading = `## ${sectionTitle}`.toLowerCase();
  const lines = content.split('\n');
  const collected = [];
  let inSection = false;

  for (const line of lines) {
    if (/^##\s+/.test(line)) {
      if (inSection) {
        break;
      }

      inSection = line.trim().toLowerCase() === heading;
      continue;
    }

    if (inSection) {
      collected.push(line);
    }
  }

  const body = collected.join('\n').trim();
  return body.length > 0 ? body : null;
}

function findCurrentSessionFence(content) {
  const headingIndex = content.indexOf('## Current session');
  if (headingIndex < 0) {
    return null;
  }

  const afterHeading = content.slice(headingIndex);
  const fencePattern = /```[^\n]*\n([\s\S]*?)\n```/g;

  for (const match of afterHeading.matchAll(fencePattern)) {
    const body = match[1];
    if (!CURRENT_SESSION_REQUIRED_FIELDS.every((field) => body.includes(field))) {
      continue;
    }

    const fullMatch = match[0];
    const fullMatchIndex = match.index ?? 0;
    const bodyOffset = fullMatch.indexOf(body);
    const bodyStart = headingIndex + fullMatchIndex + bodyOffset;

    return {
      body,
      bodyStart,
      bodyEnd: bodyStart + body.length,
    };
  }

  return null;
}

function renderWipTemplate(options) {
  return `# WIP — ${options.sessionDate} (session ${options.sessionNumber})

Session lane: ${options.sessionId}

## Working on
${options.workingOn}

## Log
- Opened session ${options.sessionNumber}. Working on: ${options.workingOn}

## Reviewer input needed
- None yet.

## Context used
- Optional: the docs and decisions this lane actually relied on (path or D-number, and what for) — an audit trail for the session brief; list what you used, not everything the brief showed.

## Review log
`;
}

function renderHandoffTemplate(options) {
  return `# Handoff — ${options.sessionDate} (session ${options.sessionNumber})

Session lane: ${options.sessionId}

## Builder → Reviewer

### What changed
- Opened session ${options.sessionNumber}. No implementation work has been recorded yet.

### What needs review
- None yet.

### What's next
- ${options.workingOn}

## Reviewer → Builder

### Findings summary
- Review not requested yet.

### Recommended next step
- Continue the builder work and request review after the first substantive change block.
`;
}

function renderLaneMetadata(options) {
  return [
    `id: ${options.sessionId}`,
    'status: active',
    `role: ${quoteYamlString(options.role ?? DEFAULT_LANE_ROLE)}`,
    `session_date: ${options.sessionDate}`,
    `session_number: ${options.sessionNumber}`,
    `working_on: ${quoteYamlString(options.workingOn)}`,
    renderYamlArray('feature_slugs', options.features),
    renderYamlArray('repos', options.repos),
    renderYamlArray('claimed_paths', options.claims),
    renderYamlArray('architecture_docs', options.architectureDocs),
    // D-395: the lane's plan task links, as `<plan-path>#<ID>` refs.
    renderYamlArray('plan_tasks', options.planTasks),
    renderYamlArray('decision_domain_files', options.decisionDomainFiles),
    `started_at: ${formatLocalDateTime(new Date())}`,
    // D-282: the runtime assignment travels with the lane record (local-only
    // per D-278) so lane-env and close-time cleanup read it back.
    ...(options.runtime
      ? [
          'runtime:',
          `  port: ${options.runtime.port}`,
          `  tmp_dir: ${quoteYamlString(options.runtime.tmpDir)}`,
        ]
      : []),
    ...(options.branch ? [`branch: ${quoteYamlString(options.branch)}`] : []),
    ...(options.worktreeContainer ? [`worktree_container: ${quoteYamlString(options.worktreeContainer)}`] : []),
    ...renderYamlBlockMapLines('worktrees', options.worktrees),
    ...renderYamlBlockMapLines('worktree_sources', options.worktreeSources),
    ...renderYamlBlockMapLines('base_revisions', options.baseRevisions),
    ...(options.laneMarker
      ? [
          'lane_marker:',
          `  path: ${quoteYamlString(options.laneMarker.path)}`,
          `  token: ${quoteYamlString(options.laneMarker.token)}`,
          `  created_at: ${options.laneMarker.createdAt}`,
        ]
      : []),
    'decision_snapshot:',
    `  highest_decision_id: ${options.highestDecisionId ?? 'null'}`,
    '',
  ].join('\n');
}

/**
 * One-level block map of id keys to quoted string values, omitted entirely
 * when empty. Writers validate keys with isSimpleYamlKeySafe before recording
 * them — an unparseable key would null-degrade the whole lane for readers.
 */
function renderYamlBlockMapLines(key, map) {
  const entries = map ? Object.entries(map).filter(([, value]) => value !== null && value !== undefined) : [];
  if (entries.length === 0) {
    return [];
  }

  return [
    `${key}:`,
    ...entries.map(([mapKey, value]) => `  ${mapKey}: ${quoteYamlString(String(value))}`),
  ];
}

function renderActiveSessionIndex(current, lanes) {
  const lines = [
    `current: ${current ?? 'null'}`,
    'lanes:',
  ];

  for (const lane of lanes.sort((left, right) => left.id.localeCompare(right.id))) {
    lines.push(`  - id: ${lane.id}`);
    lines.push(`    status: ${lane.status ?? 'active'}`);
    lines.push(`    working_on: ${quoteYamlString(lane.workingOn ?? '')}`);
  }

  return `${lines.join('\n')}\n`;
}

function renderYamlArray(key, values) {
  if (!values || values.length === 0) {
    return `${key}: []`;
  }

  return [
    `${key}:`,
    ...values.map((value) => `  - ${quoteYamlString(value)}`),
  ].join('\n');
}

function quoteYamlString(value) {
  return JSON.stringify(value);
}

function renderSessionNote(options) {
  return `# Session — ${options.sessionDate}-${options.sessionNumber} — ${options.title}

## What we worked on
${options.workedOn}
${renderPlanTasksSection(options.planTasks)}
## Completed
${renderBulletList(options.completed)}

## Decisions made
${renderBulletList(options.decisions, 'No new decisions were logged in this session.')}

## Models used
${renderBulletList(options.models)}

## Review
${options.review}

## Document maintenance checkpoint
${renderDocumentMaintenanceCheckpoint(options.documentMaintenance)}

## Blockers / open questions
${renderBulletList(options.blockers, 'No blocker remains.')}

## Next session should start with
${renderOrderedList(options.nextSteps)}
`;
}

// D-395: written only when the lane links plan tasks, one bullet per ref, so
// a note from an unlinked lane is unchanged.
function renderPlanTasksSection(planTasks) {
  if (!planTasks || planTasks.length === 0) {
    return '';
  }

  return `\n## Plan tasks\n${renderBulletList(planTasks)}\n`;
}

function renderDocumentMaintenanceCheckpoint(documentMaintenance) {
  return DOCUMENT_MAINTENANCE_FIELDS
    .map((field) => `- ${field.label}: ${documentMaintenance[field.key]}`)
    .join('\n');
}

function renderBulletList(items, fallback) {
  if (items.length === 0) {
    return `- ${fallback}`;
  }

  return items.map((item) => `- ${item}`).join('\n');
}

function renderOrderedList(items) {
  return items.map((item, index) => `${index + 1}. ${item}`).join('\n');
}

function summarizeList(items) {
  return items.join('; ');
}

function summarizeOrderedList(items) {
  return items.map((item, index) => `${index + 1}. ${item}`).join(' ');
}

function slugifyTitle(value) {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// D-411 item 2: the note's file name holds at most this many slug characters;
// the note's heading keeps the whole title.
export const SESSION_NOTE_SLUG_MAX_LENGTH = 80;

/**
 * D-411 item 2: a slug over the cap is cut at the last hyphen at or before
 * character 80, or at character 80 when no hyphen comes earlier, and a
 * trailing hyphen is dropped. Names stay distinct through their
 * `<date>-<n>-` prefix, which is unique in a root, so no hash is added.
 */
export function buildSessionNoteSlug(title) {
  const full = slugifyTitle(title);
  if (full.length <= SESSION_NOTE_SLUG_MAX_LENGTH) {
    return { slug: full, shortened: false };
  }

  const head = full.slice(0, SESSION_NOTE_SLUG_MAX_LENGTH);
  const lastHyphen = head.lastIndexOf('-');
  const cut = lastHyphen > 0 ? head.slice(0, lastHyphen) : head;
  return { slug: cut.replace(/-+$/g, ''), shortened: true };
}

/**
 * D-394 item 8: `--review-override "<reason>"` carries the owner's reason in
 * the owner's words, so an empty reason is refused before anything else.
 */
function normalizeReviewOverride(value) {
  if (value === undefined || value === null) {
    return null;
  }

  const reason = normalizeOptionalString(value);
  if (!reason) {
    throw new Error('--review-override needs the owner\'s reason, in the owner\'s words.'); // D-394 item 8
  }

  return reason;
}

function renderReviewBlockRefusal(review, sessionId) {
  const laneRef = sessionId ?? '<lane-id>';
  return [
    `close-session refused: the review check failed and project.yaml sets metadata.workflow.review.check to block. Nothing was written or deleted.`, // D-394
    ...review.failures.map((failure) => `- ${formatReviewFailure(failure)}`),
    `Run \`vibecompass review-check --session ${laneRef}\` to see the record. Only the owner closes past a failed check: --review-override "<the owner's reason>".`,
  ].join('\n');
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((item) => normalizeOptionalString(item))
    .filter(Boolean);
}

function normalizeSessionDate(value) {
  if (typeof value === 'string') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new Error('Session date must use YYYY-MM-DD.');
    }

    return value;
  }

  const date = value instanceof Date ? value : new Date();
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

async function readHighestDecisionId(rootDir) {
  try {
    const scanResult = await scanProjectMemory(rootDir);
    const decisionIds = scanResult.documents.flatMap((document) => document.extracted?.decision_ids ?? []);
    return decisionIds.reduce((max, id) => Math.max(max, id), 0) || null;
  } catch {
    return null;
  }
}

function buildOverlapWarnings(options) {
  const warnings = [];
  for (const lane of options.existingLanes) {
    const sharedFeatures = intersect(options.features, lane.features ?? []);
    if (sharedFeatures.length > 0) {
      warnings.push(
        `Active session lane "${options.sessionId}" overlaps "${lane.id}" on feature(s): ${sharedFeatures.join(', ')}.`,
      );
    }

    const claimOverlaps = findClaimOverlaps(
      options.claims,
      options.repos,
      lane.claims ?? [],
      lane.repos ?? [],
    );
    for (const overlap of claimOverlaps) {
      warnings.push(
        `Active session lane "${options.sessionId}" overlaps "${lane.id}" on claimed path ${overlap.repo}:${overlap.path}.`,
      );
    }

    const sharedArchitectureDocs = intersect(options.architectureDocs ?? [], lane.architectureDocs ?? []);
    if (sharedArchitectureDocs.length > 0) {
      warnings.push(
        `Active session lane "${options.sessionId}" overlaps "${lane.id}" on architecture doc(s): ${sharedArchitectureDocs.join(', ')}.`,
      );
    }

    const sharedDecisionDomainFiles = intersect(options.decisionDomainFiles ?? [], lane.decisionDomainFiles ?? []);
    if (sharedDecisionDomainFiles.length > 0) {
      warnings.push(
        `Active session lane "${options.sessionId}" overlaps "${lane.id}" on decision domain file(s): ${sharedDecisionDomainFiles.join(', ')}.`,
      );
    }

    const sharedRepos = intersect(options.repos, lane.repos ?? []);
    warnings.push(...buildSharedCheckoutWarnings({
      sessionId: options.sessionId,
      repos: options.repos,
      claims: options.claims,
      existingLanes: [lane],
      hasWorktree: options.hasWorktree,
      context: 'start-session',
    }));

    const bothLackClaims = options.claims.length === 0 && (lane.claims ?? []).length === 0;
    if (
      sharedRepos.length > 0 &&
      (options.hasWorktree || lane.worktreeContainer) &&
      bothLackClaims
    ) {
      warnings.push(
        `Active session lane "${options.sessionId}" shares repo(s) ${sharedRepos.join(', ')} with "${lane.id}" without path claims; add --claim values to clarify ownership.`,
      );
      continue;
    }

    const disambiguatedByFeatures =
      options.features.length > 0 &&
      (lane.features ?? []).length > 0 &&
      sharedFeatures.length === 0;
    const disambiguatedByClaims = hasNarrowNonOverlappingClaims({
      sharedRepos,
      leftClaims: options.claims,
      leftRepos: options.repos,
      rightClaims: lane.claims ?? [],
      rightRepos: lane.repos ?? [],
    });
    if (
      sharedRepos.length > 0 &&
      claimOverlaps.length === 0 &&
      !disambiguatedByFeatures &&
      !disambiguatedByClaims
    ) {
      warnings.push(
        `Active session lane "${options.sessionId}" shares repo(s) ${sharedRepos.join(', ')} with "${lane.id}" without narrower non-overlapping ownership; ownership is ambiguous. Add --claim paths or --feature slugs to both lanes to clarify ownership.`,
      );
    }
  }

  return warnings;
}

function buildSharedCheckoutWarnings(options) {
  if (options.hasWorktree) {
    return [];
  }

  const warnings = [];
  for (const lane of options.existingLanes) {
    if (lane.worktreeContainer) {
      continue;
    }

    const sharedRepos = intersect(options.repos, lane.repos ?? []);
    if (sharedRepos.length === 0) {
      continue;
    }

    const ownershipHint = options.claims.length === 0 && (lane.claims ?? []).length === 0
      ? ' Add --claim values when shared-checkout work is intentional so ownership is reviewable.'
      : '';
    const runtimeHint = options.context === 'lane-env'
      ? ' The exported PORT is a runtime assignment, not an independently runnable dev server for a shared checkout.'
      : '';
    warnings.push(
      `Active session lane "${options.sessionId}" shares repo(s) ${sharedRepos.join(', ')} with unbound lane "${lane.id}" in the same checkout. ` +
        `Use --branch <name> --worktree when lanes need independent files or dev servers; worktrees are the isolation boundary.${runtimeHint}${ownershipHint}`,
    );
  }

  return warnings;
}

function collectLaneMetadataWarnings(lanes) {
  return lanes.flatMap((lane) => lane.warnings ?? []);
}

function intersect(left, right) {
  const rightSet = new Set(right);
  return left.filter((item) => rightSet.has(item));
}

function findClaimOverlaps(leftClaims, leftRepos, rightClaims, rightRepos) {
  const overlaps = [];
  for (const left of expandClaims(leftClaims, leftRepos)) {
    for (const right of expandClaims(rightClaims, rightRepos)) {
      if (left.repo !== right.repo) {
        continue;
      }

      if (pathPrefixesOverlap(left.path, right.path)) {
        overlaps.push({
          repo: left.repo,
          path: left.path.length <= right.path.length ? left.path : right.path,
        });
      }
    }
  }

  return overlaps;
}

function hasNarrowNonOverlappingClaims(options) {
  if (options.sharedRepos.length === 0) {
    return false;
  }

  const leftClaims = expandClaims(options.leftClaims, options.leftRepos);
  const rightClaims = expandClaims(options.rightClaims, options.rightRepos);
  return options.sharedRepos.every((repo) => {
    const leftForRepo = leftClaims.filter((claim) => claim.repo === repo);
    const rightForRepo = rightClaims.filter((claim) => claim.repo === repo);
    if (leftForRepo.length === 0 || rightForRepo.length === 0) {
      return false;
    }

    return leftForRepo.every((left) =>
      rightForRepo.every((right) => !pathPrefixesOverlap(left.path, right.path)));
  });
}

function expandClaims(claims, repos) {
  const normalizedRepos = normalizeStringArray(repos);
  return normalizeStringArray(claims)
    .flatMap((claim) => parseClaim(claim, normalizedRepos))
    .filter(Boolean);
}

function parseClaim(value, repos = []) {
  const source = String(value ?? '').trim();
  if (!source) {
    return [];
  }

  const normalizedRepos = normalizeStringArray(repos);
  const separatorIndex = source.indexOf(':');
  const repoId = separatorIndex > 0 ? source.slice(0, separatorIndex) : '';
  const rawClaimPath = separatorIndex > 0 ? source.slice(separatorIndex + 1) : '';
  if (separatorIndex > 0 && !rawClaimPath) {
    return [];
  }

  if (
    separatorIndex > 0 &&
    rawClaimPath &&
    (!isWindowsDrivePath(source) || (normalizedRepos.includes(repoId) && rawClaimPath.startsWith('/')))
  ) {
    const normalizedPath = normalizeClaimPath(rawClaimPath);
    if (!normalizedPath) {
      return [];
    }

    return [{
      repo: repoId,
      path: normalizedPath,
    }];
  }

  const normalized = normalizeClaimPath(source);
  if (!normalized) {
    return [];
  }

  return normalizedRepos.map((repo) => ({
    repo,
    path: normalized,
  }));
}

function normalizeClaimPath(value) {
  return String(value ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
}

function normalizeArchitectureDocPath(value) {
  return normalizeClaimPath(value);
}

function normalizeDecisionDomainFile(value) {
  const normalized = normalizeClaimPath(value);
  return normalized.startsWith('decisions/') ? normalized : `decisions/${normalized}`;
}

function isWindowsDrivePath(value) {
  return /^[A-Za-z]:[\\/]/.test(String(value ?? ''));
}

function pathPrefixesOverlap(left, right) {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

function parseNullableNumber(value) {
  if (value === null || value === undefined) {
    return null;
  }

  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function formatLocalDateTime(date) {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absOffset = Math.abs(offsetMinutes);
  const offset = `${sign}${String(Math.floor(absOffset / 60)).padStart(2, '0')}:${String(absOffset % 60).padStart(2, '0')}`;

  return [
    date.getFullYear(),
    '-',
    String(date.getMonth() + 1).padStart(2, '0'),
    '-',
    String(date.getDate()).padStart(2, '0'),
    'T',
    String(date.getHours()).padStart(2, '0'),
    ':',
    String(date.getMinutes()).padStart(2, '0'),
    ':',
    String(date.getSeconds()).padStart(2, '0'),
    offset,
  ].join('');
}

/**
 * D-392: `start-session --role`. Omitted means builder; anything other than a
 * known role fails before the first write, so a typo never opens a lane.
 */
function normalizeStartSessionRole(value) {
  if (value === undefined || value === null) {
    return DEFAULT_LANE_ROLE;
  }

  const role = typeof value === 'string' ? value.trim() : '';
  if (!LANE_ROLES.includes(role)) {
    throw new Error(
      `Unknown lane role ${JSON.stringify(typeof value === 'string' ? value : String(value))}. --role takes ${LANE_ROLES.join(' or ')} (default ${DEFAULT_LANE_ROLE}).`, // D-392
    );
  }

  return role;
}

/**
 * Readers never fail on the role: a missing field is a builder lane (every
 * lane opened before roles existed), and so is any value start-session would
 * not have written, since only a project-manager lane resumes in another role.
 */
function readLaneRole(value) {
  return typeof value === 'string' && LANE_ROLES.includes(value.trim()) ? value.trim() : DEFAULT_LANE_ROLE;
}

function requireNonEmptyString(value, message) {
  const normalized = normalizeOptionalString(value);
  if (!normalized) {
    throw new Error(message);
  }

  return normalized;
}

function normalizeOptionalString(value) {
  if (typeof value !== 'string') {
    return null;
  }

  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function fileExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

async function runCloseSecretCheckSafely(rootDir, settings) {
  const settingWarnings = settings?.warnings ?? [];
  if (settings?.mode === 'off') {
    return { summary: { ran: false, mode: 'off' }, warnings: settingWarnings };
  }
  try {
    const result = await checkProjectMemorySecrets({ rootDir });
    return {
      summary: {
        ran: true,
        mode: settings?.mode ?? 'block',
        ok: result.ok,
        line: renderSecretCheckSummary(result),
        unallowed: result.unallowed.map(({ path: matchPath, line, rule }) => ({ path: matchPath, line, rule })),
      },
      warnings: [
        ...settingWarnings,
        ...result.warnings,
        ...renderSecretMatchLines(result.unallowed).map(
          (line) => `Secret check: ${line}; ${settings?.mode === 'warn'
            ? 'push will upload it and report it, because metadata.workflow.secret_check is warn'
            : 'push will refuse until it is removed or allowed'} (vibecompass secret-check lists every match).`, // D-406
        ),
      ],
    };
  } catch (error) {
    return {
      summary: { ran: false, mode: settings?.mode ?? 'block', error: true },
      warnings: [
        ...settingWarnings,
        `Secret check could not run at close: ${error instanceof Error ? error.message : String(error)} Run vibecompass secret-check before pushing.`, // D-406
      ],
    };
  }
}
