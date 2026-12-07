import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { inspectProjectCompatibility } from './compatibility.js';
import { inspectGitFolder, resolveRepoSourceDir } from './git-binding.js';
import { sha256Text } from './hash.js';
import { resolveLaneMarkerContext } from './lane-marker.js';
import { parseSimpleYaml } from './simple-yaml.js';
import { resolveSyncBinding } from './sync-binding.js';
import { describeCredentialSource, resolveSyncCredential } from './credential-store.js';
import { inferToolingRootForMemoryRoot, listProjectSessions } from './session.js';
import { syncAgentInstructionFiles } from './generators/agent-files/index.js';
import { scanProjectMemory } from './project-memory.js';

export async function getProjectStatus(options = {}) {
  const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
  const rootContext = await resolveStatusRootContext(cwd, options.rootDir);
  const rootDir = rootContext.rootDir;
  const toolingRootDir = options.toolingRootDir
    ? path.resolve(cwd, options.toolingRootDir)
    : rootContext.rootSource === 'marker'
      ? await inferToolingRootForMemoryRoot(rootDir)
      : cwd;

  const compatibility = await inspectProjectCompatibility({
    rootDir,
    cwd,
    ...(options.packageVersion ? { packageVersion: options.packageVersion } : {}),
  });
  const [project, sessions, docsReview, agentFiles, projectMemory] = await Promise.all([
    readProjectSummary(compatibility.projectFilePath),
    readSessionsStatus(rootDir),
    readDocsReviewStatus(rootDir),
    readAgentFileStatus(rootDir, toolingRootDir),
    readProjectMemoryStatus(rootDir),
  ]);
  const [hostedSync, versionControl] = await Promise.all([
    readHostedModeCheck(compatibility.projectFilePath, project.mode ?? null, options),
    readVersionControlStatus(rootDir, project),
  ]);

  return {
    generatedAt: new Date().toISOString(),
    rootDir,
    toolingRootDir,
    project,
    hostedSync,
    compatibility: {
      cliPackageVersion: compatibility.cliPackageVersion,
      package: compatibility.package,
      state: compatibility.state,
      warnings: [
        ...(rootContext.markerError
          ? [{
              code: 'lane-marker-unreadable',
              message: `A lane marker near ${cwd} could not be resolved (${rootContext.markerError}); reporting on ${rootDir} instead. Lane-scoped commands will fail closed on it.`,
            }]
          : []),
        ...compatibility.warnings,
      ],
    },
    versionControl,
    sessions,
    docsReview,
    agentFiles,
    projectMemory,
    recommendations: buildRecommendations({
      project,
      compatibility,
      sessions,
      docsReview,
      agentFiles,
      projectMemory,
      hostedSync,
    }),
  };
}

/**
 * D-280: status adopts the nearest valid marker's memory root when --root is
 * omitted, matching lane-scoped commands, so `status` from a worktree cwd
 * reports the bound root instead of a nonexistent `cwd/.compass`. Status is
 * read-only and must not fail on a corrupt or foreign marker — resolution
 * failures fall back to the cwd default.
 */
async function resolveStatusRootContext(cwd, explicitRootDir) {
  if (explicitRootDir) {
    return { rootDir: path.resolve(cwd, explicitRootDir), rootSource: 'flag', markerError: null };
  }

  try {
    const context = await resolveLaneMarkerContext({ cwd });
    return { rootDir: context.rootDir, rootSource: context.rootSource, markerError: null };
  } catch (error) {
    return {
      rootDir: path.resolve(cwd, '.compass'),
      rootSource: 'default',
      markerError: error instanceof Error ? error.message : String(error),
    };
  }
}

export function renderStatusText(status) {
  if (status.project.status === 'unreadable') {
    return [
      'VibeCompass status',
      `Status: not initialized`,
      `Generated: ${status.generatedAt}`,
      `Root: ${status.rootDir}`,
      `Message: Not a VibeCompass project memory root. Run \`vibecompass init --guided\` to set one up.`,
      '',
      'Recommended next commands:',
      '- vibecompass init --guided',
      '',
    ].join('\n');
  }

  const summary = hasStatusDrift(status) ? 'drift detected' : 'ok';
  const lines = [
    'VibeCompass status',
    `Status: ${summary}`,
    `Generated: ${status.generatedAt}`,
    `Project: ${status.project.name ?? 'Unknown'}`,
    `Mode: ${status.project.mode ?? 'Unknown'}`,
    ...(status.hostedSync?.status === 'ok' && status.hostedSync.mismatch
      ? [
          `WARNING: mode mismatch — local project.yaml says "${status.hostedSync.localMode}" but the hosted project is "${status.hostedSync.hostedMode}". The two mode records are unreconciled: sync and dashboard actions will refuse until they agree. Do not hand-edit mode; a supported promote/demote flow flips both records together.`,
        ]
      : status.hostedSync?.status === 'unreachable'
        ? [`Hosted mode check: unreachable (${status.hostedSync.detail}).`]
        : []),
    ...formatHostedSyncLines(status.hostedSync),
    `Root: ${status.rootDir}`,
    `Repos: ${status.project.repos.length > 0 ? status.project.repos.map((repo) => repo.id).join(', ') : 'None recorded'}`,
    `Active lanes: ${formatActiveLanes(status.sessions)}`,
    '',
    'Package:',
    `- CLI version: ${status.compatibility.cliPackageVersion}`,
    `- Root stamp: ${formatPackageStatus(status.compatibility.package)}`,
    ...(status.compatibility.state.packageObservedVersion
      ? [`- Local observed: ${status.compatibility.state.packageObservedVersion} (from state/manifest.json)`]
      : []),
    `- State manifest: ${formatStateStatus(status.compatibility.state)}`,
  ];

  // D-431 item 4: the version-control warnings print here too, and, as
  // warnings only, leave the Status line and the exit code as they are.
  const warnings = [...status.compatibility.warnings, ...(status.versionControl?.warnings ?? [])];
  if (warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const warning of warnings) {
      lines.push(`- ${warning.message}`);
    }
  }

  lines.push(
    '',
    'Docs review:',
    `- ${formatDocsReviewStatus(status.docsReview)}`,
    ...(status.docsReview.outputDrift?.hasDrift
      ? [`- Output drift: ${status.docsReview.outputDrift.reasons.join('; ')}`]
      : []),
    '',
    'Project memory:',
    ...formatProjectMemoryStatus(status.projectMemory),
    '',
    'Agent files:',
    ...formatAgentFileStatus(status.agentFiles),
  );

  if (status.recommendations.length > 0) {
    lines.push('', 'Recommended next commands:');
    for (const recommendation of status.recommendations) {
      lines.push(`- ${recommendation}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

export function toStatusJson(status) {
  // Keep this as an explicit public-output shape. Nested status fields must
  // remain free of raw manifests, preview tokens, and resolved env values.
  return {
    generatedAt: status.generatedAt,
    rootDir: status.rootDir,
    hostedSync: status.hostedSync ?? null,
    toolingRootDir: status.toolingRootDir,
    project: status.project,
    compatibility: status.compatibility,
    versionControl: status.versionControl ?? null,
    sessions: status.sessions,
    docsReview: status.docsReview,
    agentFiles: status.agentFiles,
    projectMemory: status.projectMemory,
    recommendations: status.recommendations,
  };
}

/**
 * Mode-mismatch diagnostic (plan 3.8): compares the local project.yaml mode
 * against the hosted project's mode via the side-effect-free sync status
 * endpoint. A hand-edited mode previously wedged a project with opaque 409s
 * on both sides and no diagnostic anywhere. Network problems degrade to an
 * "unreachable" note — status stays offline-safe.
 */
async function readHostedModeCheck(projectFilePath, localMode, options = {}) {
  let binding;
  try {
    const config = parseSimpleYaml(await readFile(projectFilePath, 'utf8'), {
      sourceName: projectFilePath,
    });
    binding = resolveSyncBinding(config, null);
  } catch {
    return { status: 'not-configured' };
  }
  if (!binding) return { status: 'not-configured' };

  const bindingSummary = {
    apiUrl: binding.apiUrl,
    projectId: binding.projectId,
    target: binding.target ?? null,
    credentialEnvVar: binding.credentialEnvVar,
  };
  // D-355: report only the source of the credential (env / keychain / file /
  // missing), never its value.
  const resolution = await resolveSyncCredential(binding, {
    env: options.env ?? process.env,
    ...(options.credentialStore ?? {}),
  });
  const credential = resolution.credential;
  const credentialSource = credential ? resolution.source : 'missing';
  const credentialSourceLabel = credential ? describeCredentialSource(resolution) : 'missing';
  if (!credential) {
    return {
      status: 'no-credential',
      credentialEnvVar: binding.credentialEnvVar,
      credentialSource,
      credentialSourceLabel,
      ...(resolution.detail ? { detail: resolution.detail } : {}),
      binding: bindingSummary,
    };
  }

  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return { status: 'not-configured', credentialSource, credentialSourceLabel, binding: bindingSummary };
  }

  const baseUrl = binding.apiUrl.endsWith('/') ? binding.apiUrl : `${binding.apiUrl}/`;
  const endpoint = new URL(
    `api/sync/projects/${encodeURIComponent(binding.projectId)}/status`,
    baseUrl,
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetchImpl(endpoint.href, {
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${credential}`,
      },
      signal: controller.signal,
    });
    if (!response.ok) {
      return { status: 'unreachable', detail: `HTTP ${response.status}`, credentialSource, credentialSourceLabel, binding: bindingSummary };
    }
    const data = typeof response.json === 'function' ? await response.json() : {};
    const hostedMode = typeof data.mode === 'string' ? data.mode : null;
    return {
      status: 'ok',
      hostedMode,
      localMode,
      mismatch: Boolean(hostedMode && localMode && hostedMode !== localMode),
      credentialSource,
      credentialSourceLabel,
      binding: bindingSummary,
    };
  } catch (error) {
    return { status: 'unreachable', detail: error?.message ?? 'network error', credentialSource, credentialSourceLabel, binding: bindingSummary };
  } finally {
    clearTimeout(timer);
  }
}

async function readProjectSummary(projectFilePath) {
  try {
    const config = parseSimpleYaml(await readFile(projectFilePath, 'utf8'), {
      sourceName: projectFilePath,
    });
    return {
      status: 'ok',
      name: typeof config.name === 'string' ? config.name : null,
      mode: typeof config.mode === 'string' ? config.mode : null,
      repos: Array.isArray(config.repos)
        ? config.repos
            .filter((repo) => repo && typeof repo === 'object')
            .map((repo) => ({
              id: typeof repo.id === 'string' ? repo.id : null,
              source: typeof repo.source === 'string' ? repo.source : (typeof repo.remote === 'string' ? 'git' : 'local'),
              remote: typeof repo.remote === 'string' ? repo.remote : null,
              path: typeof repo.path === 'string' ? repo.path : null,
              defaultBranch: typeof repo.default_branch === 'string' ? repo.default_branch : null,
            }))
            .filter((repo) => repo.id)
        : [],
      sync: config.sync && typeof config.sync === 'object'
        ? {
            provider: typeof config.sync.provider === 'string' ? config.sync.provider : null,
            apiUrl: typeof config.sync.api_url === 'string' ? config.sync.api_url : null,
            projectId: typeof config.sync.project_id === 'string' ? config.sync.project_id : null,
            credentialSource: typeof config.sync.credential_source === 'string' ? config.sync.credential_source : null,
            credentialEnvVar: typeof config.sync.credential_env_var === 'string' ? config.sync.credential_env_var : null,
            defaultTarget:
              typeof config.sync.default_target === 'string' ? config.sync.default_target : null,
            targets:
              config.sync.targets && typeof config.sync.targets === 'object'
                ? Object.entries(config.sync.targets)
                    .filter(([, target]) => target && typeof target === 'object')
                    .map(([name, target]) => ({
                      name,
                      apiUrl: typeof target.api_url === 'string' ? target.api_url : null,
                      projectId: typeof target.project_id === 'string' ? target.project_id : null,
                      credentialEnvVar:
                        typeof target.credential_env_var === 'string' ? target.credential_env_var : null,
                    }))
                : [],
          }
        : null,
    };
  } catch (error) {
    return {
      status: 'unreadable',
      name: null,
      mode: null,
      repos: [],
      sync: null,
      errorMessage: error instanceof Error ? error.message : 'Unable to read project.yaml.',
    };
  }
}

async function readSessionsStatus(rootDir) {
  try {
    const sessions = await listProjectSessions({ rootDir });
    return {
      status: 'ok',
      current: sessions.current,
      lanes: sessions.lanes.map((lane) => ({
        id: lane.id,
        status: lane.status,
        workingOn: lane.workingOn,
      })),
    };
  } catch (error) {
    return {
      status: 'unreadable',
      current: null,
      lanes: [],
      errorMessage: error instanceof Error ? error.message : 'Unable to read active sessions.',
    };
  }
}

async function readDocsReviewStatus(rootDir) {
  const markerPath = path.join(rootDir, 'state', 'docs-review.json');
  try {
    const marker = JSON.parse(await readFile(markerPath, 'utf8'));
    const outputDrift = await readDocsReviewOutputDrift(rootDir, marker);
    return {
      status: typeof marker.status === 'string' ? marker.status : 'unknown',
      markerPath,
      completedAt: typeof marker.completed_at === 'string' ? marker.completed_at : null,
      provider: typeof marker.provider === 'string' ? marker.provider : null,
      model: typeof marker.model === 'string' ? marker.model : null,
      applied: marker.applied ?? null,
      outputDrift,
    };
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return {
        status: 'missing',
        markerPath,
      };
    }

    return {
      status: 'unreadable',
      markerPath,
      errorMessage: error instanceof Error ? error.message : 'Unable to read docs-review marker.',
    };
  }
}

async function readDocsReviewOutputDrift(rootDir, marker) {
  const applied = marker?.applied;
  if (!applied || typeof applied !== 'object') {
    return { status: 'not-tracked', hasDrift: false, reasons: [] };
  }

  const reasons = [];
  if (typeof applied.output_path === 'string' && typeof applied.output_hash === 'string') {
    try {
      const outputContent = await readFile(applied.output_path, 'utf8');
      const currentOutputHash = sha256Text(outputContent);
      if (currentOutputHash !== applied.output_hash) {
        reasons.push('state/docs-review-output.md changed since apply');
      }
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
        reasons.push('state/docs-review-output.md is missing since apply');
      } else {
        reasons.push('state/docs-review-output.md could not be read for drift check');
      }
    }
  }

  return {
    status: reasons.length > 0 ? 'drift' : 'current',
    hasDrift: reasons.length > 0,
    reasons,
  };
}

/**
 * D-431 item 4: warnings for a repository project.yaml lists whose folder
 * isn't there or isn't a git repository's top level, and for a memory root in
 * no git repository. Each repository is looked for where the package always
 * looks for it: beside the memory root, at its path, else its id. Warnings
 * only: git stays optional for lanes.
 */
async function readVersionControlStatus(rootDir, project) {
  if (project.status !== 'ok') return { status: 'skipped', warnings: [] };
  const workspaceDir = path.dirname(rootDir);
  const root = await inspectGitFolder(rootDir);
  if (root.state === 'no-git') {
    return {
      status: 'no-git',
      warnings: [{ code: 'git-unavailable', message: 'git wasn\'t found on PATH, so the repositories project.yaml lists and the memory root weren\'t checked for version control.' }],
    };
  }
  const warnings = [];
  if (root.state === 'none') {
    warnings.push({ code: 'memory-root-outside-git', path: rootDir, message: `The memory root ${rootDir} isn't in a git repository, so project memory keeps no history. Run git init there, or in a folder that holds it, to keep one.` });
  } else if (root.state === 'unknown') {
    warnings.push({ code: 'memory-root-git-unreadable', path: rootDir, message: `git couldn't read the memory root ${rootDir} (${root.reason}), so its version control wasn't checked.` });
  }
  // `path: .` names the folder beside the memory root, so it fits when that
  // folder is the repository holding the memory root.
  const rootRepoIsWorkspace = Boolean(root.toplevel) && (await realOrResolved(root.toplevel)) === (await realOrResolved(workspaceDir));
  const repos = project.repos ?? [];
  const states = await Promise.all(repos.map(async (repo) => {
    const dir = resolveRepoSourceDir(workspaceDir, repo.id, repos);
    return { repo, dir, ...(await inspectGitFolder(dir)) };
  }));
  for (const { repo, dir, state, toplevel, reason } of states) {
    const name = `Repository "${repo.id}" in project.yaml`;
    if (state === 'missing') {
      const hint = repo.path
        ? ''
        : ` With no path, a repository is looked for at its id beside the memory root; give it a path relative to ${workspaceDir}${rootRepoIsWorkspace ? ', such as "path: ." for the repository that holds the memory root' : ''}.`;
      warnings.push({ code: 'repo-folder-missing', repo: repo.id, path: dir, message: `${name} has no folder at ${dir}: a lane can't bind a branch there.${hint}` });
    } else if (state === 'none') {
      warnings.push({ code: 'repo-outside-git', repo: repo.id, path: dir, message: `${name} is at ${dir}, which isn't in a git repository: a lane can't bind a branch there, and its files keep no history.` });
    } else if (state === 'inside') {
      warnings.push({ code: 'repo-not-top-level', repo: repo.id, path: dir, message: `${name} is at ${dir}, which is inside the git repository at ${toplevel}, not its top level: a lane can't bind a branch there.` });
    } else if (state === 'unknown') {
      warnings.push({ code: 'repo-git-unreadable', repo: repo.id, path: dir, message: `git couldn't read ${name.charAt(0).toLowerCase()}${name.slice(1)} at ${dir} (${reason}), so its version control wasn't checked.` });
    }
  }
  return { status: 'ok', warnings };
}

async function realOrResolved(dir) {
  try {
    return await realpath(dir);
  } catch {
    return path.resolve(dir);
  }
}

async function readAgentFileStatus(rootDir, toolingRootDir) {
  try {
    const result = await syncAgentInstructionFiles({
      rootDir,
      toolingRootDir,
      dryRun: true,
    });
    return {
      status: 'ok',
      dryRun: true,
      results: result.results.map((item) => ({
        format: item.format,
        relativePath: item.relativePath,
        status: item.changed || item.warning ? item.status : 'current',
        warning: item.warning,
        changed: item.changed,
        conflicts: item.conflicts ?? [],
      })),
    };
  } catch (error) {
    return {
      status: 'unavailable',
      dryRun: true,
      results: [],
      errorMessage: error instanceof Error ? error.message : 'Unable to inspect agent files.',
    };
  }
}

async function readProjectMemoryStatus(rootDir) {
  try {
    const scan = await scanProjectMemory(rootDir);
    const architectureDocs = scan.documents.filter((document) => document.kind === 'architecture');
    const architectureWarnings = scan.warnings
      .filter((warning) => warning.path?.startsWith('architecture/'))
      .map((warning) => ({
        path: warning.path,
        code: warning.code,
        message: warning.message,
      }));

    return {
      status: scan.errors.length > 0 ? 'errors' : 'ok',
      architectureDocCount: architectureDocs.length,
      architectureWarningCount: architectureWarnings.length,
      warningSample: architectureWarnings.slice(0, 10),
      truncatedWarningCount: Math.max(0, architectureWarnings.length - 10),
      errorCount: scan.errors.length,
      errorSample: scan.errors.slice(0, 10).map((error) => ({
        path: error.path,
        code: error.code,
        message: error.message,
      })),
      truncatedErrorCount: Math.max(0, scan.errors.length - 10),
    };
  } catch (error) {
    return {
      status: 'unavailable',
      architectureDocCount: 0,
      architectureWarningCount: 0,
      warningSample: [],
      truncatedWarningCount: 0,
      errorCount: 0,
      errorSample: [],
      truncatedErrorCount: 0,
      errorMessage: error instanceof Error ? error.message : 'Unable to scan project memory.',
    };
  }
}

function formatHostedSyncLines(hostedSync) {
  if (!hostedSync?.binding) {
    return [];
  }
  const { binding } = hostedSync;
  const where = `${binding.apiUrl} (project ${binding.projectId}${binding.target ? `, target ${binding.target}` : ''})`;
  const credential = hostedSync.credentialSource === 'missing'
    ? `missing${hostedSync.detail ? ` (${hostedSync.detail})` : ''} — run \`vibecompass login\` to sign in from this terminal`
    : hostedSync.credentialSourceLabel ?? hostedSync.credentialSource;
  return [
    `Hosted sync: ${where}`,
    `Sync credential: ${credential}`,
  ];
}

function buildRecommendations({ project, compatibility, sessions, docsReview, agentFiles, projectMemory, hostedSync }) {
  const recommendations = [];
  if (project.status === 'unreadable') {
    recommendations.push('vibecompass init --guided');
    return recommendations;
  }

  if (hostedSync?.status === 'no-credential') {
    recommendations.push('vibecompass login');
  }

  const packageStatus = compatibility.package.status;
  const stateStatus = compatibility.state.status;
  if (['legacy', 'behind', 'ahead', 'invalid'].includes(packageStatus) || ['missing', 'unreadable', 'unsupported'].includes(stateStatus)) {
    recommendations.push('vibecompass refresh-workflow --dry-run');
  }

  if (docsReview.status === 'missing' || docsReview.status === 'rebuild-ready') {
    recommendations.push('vibecompass docs-review --guided');
  } else if (docsReview.outputDrift?.hasDrift) {
    recommendations.push('vibecompass docs-review --apply-output');
  }

  if (agentFiles.status === 'ok' && agentFiles.results.some((item) => item.changed || item.warning)) {
    recommendations.push('vibecompass sync-agents --dry-run');
  }

  if (projectMemory.status === 'errors') {
    recommendations.push('vibecompass status --json');
  } else if (projectMemory.architectureWarningCount > 0) {
    recommendations.push(
      sessions.status === 'ok' && sessions.current
        ? `vibecompass docs-update --session ${sessions.current}`
        : sessions.status === 'ok' && sessions.lanes.length >= 2
          ? 'vibecompass list-sessions'
          : 'vibecompass docs-review --guided',
    );
  }

  if (sessions.status === 'ok' && sessions.lanes.length === 0) {
    recommendations.push('vibecompass start-session --id LANE_ID --working-on "TASK"');
  } else if (sessions.status === 'ok' && sessions.lanes.length >= 2) {
    recommendations.push('vibecompass list-sessions');
  }

  return [...new Set(recommendations)];
}

function hasStatusDrift(status) {
  return (
    status.compatibility.warnings.length > 0 ||
    status.docsReview.status !== 'completed' ||
    Boolean(status.docsReview.outputDrift?.hasDrift) ||
    status.projectMemory.status !== 'ok' ||
    status.projectMemory.architectureWarningCount > 0 ||
    status.agentFiles.status !== 'ok' ||
    status.agentFiles.results.some((item) => item.changed || item.warning)
  );
}

function formatActiveLanes(sessions) {
  if (sessions.status !== 'ok') {
    return `unavailable (${sessions.errorMessage})`;
  }

  if (sessions.lanes.length === 0) {
    return 'none';
  }

  return `${sessions.lanes.length}${sessions.current ? ` (current: ${sessions.current})` : ''}`;
}

function formatPackageStatus(packageStatus) {
  if (packageStatus.status === 'legacy') {
    return 'legacy/unknown';
  }
  if (packageStatus.status === 'unknown') {
    return `unknown (${packageStatus.errorMessage})`;
  }
  if (packageStatus.status === 'invalid') {
    return `invalid (${String(packageStatus.rootVersion)})`;
  }
  return `${packageStatus.rootVersion ?? 'none'} (${packageStatus.status})`;
}

function formatStateStatus(stateStatus) {
  if (stateStatus.status === 'current') {
    return `state_version ${stateStatus.observedVersion} (current)`;
  }
  if (stateStatus.status === 'unsupported') {
    return `state_version ${stateStatus.observedVersion ?? 'missing'} (unsupported; expected ${stateStatus.expectedVersion})`;
  }
  if (stateStatus.status === 'unreadable') {
    return `unreadable (${stateStatus.errorMessage})`;
  }
  if (stateStatus.status === 'missing') {
    return 'no manifest yet (will be created on first command that writes state)';
  }
  return stateStatus.status;
}

function formatDocsReviewStatus(docsReview) {
  if (docsReview.status === 'missing') {
    return 'No docs-review marker found';
  }
  if (docsReview.status === 'unreadable') {
    return `Marker unreadable (${docsReview.errorMessage})`;
  }
  return `${docsReview.status}${docsReview.completedAt ? ` at ${docsReview.completedAt}` : ''}`;
}

function formatProjectMemoryStatus(projectMemory) {
  if (projectMemory.status === 'unavailable') {
    return [`- unavailable (${projectMemory.errorMessage})`];
  }

  const lines = [
    `- Architecture docs: ${projectMemory.architectureDocCount}`,
    `- Architecture warnings: ${projectMemory.architectureWarningCount}`,
  ];

  for (const warning of projectMemory.warningSample) {
    lines.push(`- ${warning.path}: ${warning.code} — ${warning.message}`);
  }

  if (projectMemory.truncatedWarningCount > 0) {
    lines.push(`- ${projectMemory.truncatedWarningCount} more architecture warning(s) omitted; use --json for the full status sample.`);
  }

  if (projectMemory.errorCount > 0) {
    lines.push(`- Scan errors: ${projectMemory.errorCount}`);
    for (const error of projectMemory.errorSample) {
      lines.push(`- ${error.path}: ${error.code} — ${error.message}`);
    }
  }

  return lines;
}

function formatAgentFileStatus(agentFiles) {
  if (agentFiles.status !== 'ok') {
    return [`- unavailable (${agentFiles.errorMessage})`];
  }

  if (agentFiles.results.length === 0) {
    return ['- none configured'];
  }

  return agentFiles.results.map((item) => {
    const warning = item.warning ? ` — ${item.warning}` : '';
    return `- ${item.relativePath}: ${item.status}${warning}`;
  });
}
