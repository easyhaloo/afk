import { readFile } from 'node:fs/promises';
import { Command } from 'commander';
import {
  authorizePrd,
  checkPrdEntryContract,
  closePrdDelivery,
  convergePrdBaseline,
  getPrdStatus,
  publishPrdIntegrationRequests,
  reconcilePrdDelivery,
  runPrdLocalE2e,
  runPrdStagingE2e,
  type PrdLocalE2eConfig,
  type StagingEnvironmentConfig,
} from '@afk/runtime/execution';
import type { CommandRegistrationContext } from '../command-registry.js';
import { detail, handleCommandError, success, warning } from '../output.js';

type PrdEntryCheckReport = Awaited<ReturnType<typeof checkPrdEntryContract>>;
type PrdAuthorizeResult = Awaited<ReturnType<typeof authorizePrd>>;
type PrdStatusReport = Awaited<ReturnType<typeof getPrdStatus>>;
type PrdConvergeBaselineResult = Awaited<ReturnType<typeof convergePrdBaseline>>;
type PrdPublishRequestsResult = Awaited<ReturnType<typeof publishPrdIntegrationRequests>>;
type PrdReconcileDeliveryResult = Awaited<ReturnType<typeof reconcilePrdDelivery>>;
type PrdCloseDeliveryResult = Awaited<ReturnType<typeof closePrdDelivery>>;
type PrdLocalE2eResult = Awaited<ReturnType<typeof runPrdLocalE2e>>;
type PrdStagingE2eResult = Awaited<ReturnType<typeof runPrdStagingE2e>>;
type CheckStatus = PrdEntryCheckReport['checks'][number]['status'];

interface RawLocalE2eConfig {
  isolate?: unknown;
  startCommand?: unknown;
  healthUrl?: unknown;
  healthTimeoutMs?: unknown;
  verificationCommands?: unknown;
  env?: unknown;
}

interface VerifyCommandOptions {
  id: string;
  mode: string;
  config?: string;
  sha?: string;
  start?: string;
  healthUrl?: string;
  healthTimeoutMs?: number;
  verify?: string[];
  isolate?: boolean;
  worktree?: string;
  json?: boolean;
}

const CHECK_STATUS_LABELS: Record<CheckStatus, string> = {
  passed: '[PASS]',
  failed: '[FAIL]',
  deferred: '[DEFERRED]',
};

function formatCheckLine(check: PrdEntryCheckReport['checks'][number]): string {
  return `${CHECK_STATUS_LABELS[check.status]} ${check.check}: ${check.message}`;
}

function renderEntryCheckReport(report: PrdEntryCheckReport): void {
  if (report.passed) success(`PRD entry contract passed for ${report.prdId}`);
  else warning(`PRD entry contract failed for ${report.prdId}`);

  if (report.baselineBranch) detail(`Baseline branch: ${report.baselineBranch}`);
  detail(`PRD FRs: ${report.prdFrIds.length}; ACs: ${report.prdAcIds.length}; E2E: ${report.e2eDeclarationStatus}`);

  for (const check of report.checks) {
    const line = formatCheckLine(check);
    if (check.status === 'failed') warning(line);
    else detail(line);
    for (const entry of check.details ?? []) detail(`  ${entry}`);
  }

  if (report.uncoveredFrIds.length) {
    warning(`Uncovered FRs: ${report.uncoveredFrIds.join(', ')}`);
  }
  if (report.danglingTraceIds.length) {
    warning(`Dangling traces: ${report.danglingTraceIds.join(', ')}`);
  }
  for (const violation of report.sliceDorViolations) {
    warning(`Slice DoR violation (${violation.workItemId}): ${violation.reasons.join('; ')}`);
  }
}

function renderAuthorizeResult(result: PrdAuthorizeResult): void {
  if (result.status === 'authorized') {
    success(`PRD baseline auto-merge authorized for ${result.prdId}`);
  } else {
    success(`PRD baseline auto-merge authorization revoked for ${result.prdId}`);
  }

  detail(`Status: ${result.status}`);
  detail(`PRD body digest: ${result.prdBodyDigest}`);
  if (result.requirementIds.length) {
    detail(`Requirement IDs: ${result.requirementIds.join(', ')}`);
  }
  detail(`Notification sent: ${result.notificationSent ? 'yes' : 'no'}`);
}

function renderPrdStatusReport(report: PrdStatusReport): void {
  if (report.state === 'blocked') {
    warning(`PRD ${report.prdId} status: ${report.state}`);
  } else {
    success(`PRD ${report.prdId} status: ${report.state}`);
  }

  if (report.baselineBranch) {
    detail(`Baseline branch: ${report.baselineBranch}`);
  }
  detail(`E2E mode: ${report.e2eMode ?? 'unspecified'}; rework cycle: ${report.e2eReworkCycle}/${report.maxE2eReworkCycles}`);
  if (report.waitReason) {
    detail(`Wait reason: ${report.waitReason}`);
  }

  const { total, integrated, done, active, blocked } = report.sliceCounts;
  detail(`Slices: total=${total}, integrated=${integrated}, done=${done}, active=${active}, blocked=${blocked}`);
  if (report.pendingSliceIds.length) {
    detail(`Pending slices: ${report.pendingSliceIds.join(', ')}`);
  }

  const totalReqs = report.coverageMatrix.length;
  const coveredReqs = report.coverageMatrix.filter(entry => entry.covered).length;
  const integratedReqs = report.coverageMatrix.filter(entry => entry.allIntegratedOrDone).length;
  detail(`Coverage matrix: ${coveredReqs}/${totalReqs} covered, ${integratedReqs}/${totalReqs} integrated/done`);

  const uncoveredReqs = report.coverageMatrix
    .filter(entry => !entry.covered)
    .map(entry => entry.requirementId);
  if (uncoveredReqs.length) {
    warning(`Uncovered requirements: ${uncoveredReqs.join(', ')}`);
  }

  if (!report.integrationRequests.length) {
    detail('Integration MRs: none');
    return;
  }

  detail(`Integration MRs (${report.integrationRequests.length}):`);
  for (const request of report.integrationRequests) {
    const link = request.url ? ` (${request.url})` : '';
    detail(`  ${request.projectKey} [${request.state}] ${request.changeId}: ${request.sourceBranch} -> ${request.targetBranch}${link}`);
  }
}

function renderConvergeBaselineResult(result: PrdConvergeBaselineResult): void {
  if (result.converged) {
    success(`PRD baseline converged for ${result.prdId} (${result.state})`);
  } else {
    warning(`PRD baseline not converged for ${result.prdId} (${result.state})`);
  }

  detail(`Baseline branch: ${result.baselineBranch}`);
  if (result.syncedProjects.length) {
    detail(`Synced projects: ${result.syncedProjects.join(', ')}`);
  }
  if (result.conflictSliceIds.length) {
    warning(`Conflict slices: ${result.conflictSliceIds.join(', ')}`);
  }
  if (result.evaluation.blockedReason) {
    warning(`Blocked reason: ${result.evaluation.blockedReason}`);
  }
  if (result.evaluation.pendingSliceIds.length) {
    detail(`Pending slices: ${result.evaluation.pendingSliceIds.join(', ')}`);
  }
  if (result.evaluation.uncoveredFrIds.length) {
    warning(`Uncovered FRs: ${result.evaluation.uncoveredFrIds.join(', ')}`);
  }
}

function renderPublishRequestsResult(result: PrdPublishRequestsResult): void {
  success(`Published PRD integration requests for ${result.prdId} (${result.state})`);
  if (!result.requests.length) {
    detail('Integration requests: none');
    return;
  }

  detail(`Integration requests (${result.requests.length}):`);
  for (const request of result.requests) {
    const link = request.url ? ` (${request.url})` : '';
    detail(`  ${request.projectKey} [${request.state}] ${request.changeId}${link}`);
  }
}

function renderReconcileDeliveryResult(result: PrdReconcileDeliveryResult): void {
  if (result.delivered) {
    success(`PRD ${result.prdId} delivered (${result.state})`);
  } else {
    warning(`PRD ${result.prdId} delivery pending (${result.state})`);
  }

  if (result.transitionedSliceIds.length) {
    detail(`Transitioned slices: ${result.transitionedSliceIds.join(', ')}`);
  }
  if (result.pendingProjects.length) {
    detail(`Pending projects: ${result.pendingProjects.join(', ')}`);
  }
}

function renderCloseDeliveryResult(result: PrdCloseDeliveryResult): void {
  if (result.delivered) {
    success(
      result.closed
        ? `PRD ${result.prdId} delivered and closed (${result.state})`
        : `PRD ${result.prdId} delivered (${result.state})`,
    );
  } else {
    warning(`PRD ${result.prdId} delivery pending (${result.state})`);
  }

  detail(`Closed: ${result.closed ? 'yes' : 'no'}`);
  detail(`Retro triggered: ${result.retroTriggered ? 'yes' : 'no'}`);
  if (result.transitionedSliceIds.length) {
    detail(`Transitioned slices: ${result.transitionedSliceIds.join(', ')}`);
  }
  if (result.pendingProjects.length) {
    detail(`Pending projects: ${result.pendingProjects.join(', ')}`);
  }
  if (result.retroSummary) {
    detail(`Retro summary: ${result.retroSummary}`);
  }
}

function splitShellWords(input: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: '\'' | '"' | null = null;
  let escaped = false;

  for (let index = 0; index < input.length; index++) {
    const char = input[index]!;

    if (escaped) {
      current += char;
      hasToken = true;
      escaped = false;
      continue;
    }

    if (quote === '\'') {
      if (char === '\'') {
        quote = null;
      } else {
        current += char;
      }
      continue;
    }

    if (quote === '"') {
      if (char === '"') {
        quote = null;
      } else if (char === '\\') {
        const next = input[index + 1];
        if (next === '"' || next === '\\') {
          escaped = true;
        } else {
          current += char;
        }
      } else {
        current += char;
      }
      continue;
    }

    if (char === '\\') {
      escaped = true;
      hasToken = true;
      continue;
    }

    if (char === '\'' || char === '"') {
      quote = char;
      hasToken = true;
      continue;
    }

    if (/\s/.test(char)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }

    current += char;
    hasToken = true;
  }

  if (escaped) {
    throw new Error('Trailing backslash in command string');
  }
  if (quote !== null) {
    throw new Error(`Unterminated ${quote === '\'' ? 'single' : 'double'} quote in command string`);
  }
  if (hasToken) {
    tokens.push(current);
  }

  return tokens;
}

function validateCommandTokens(tokens: unknown, label: string): string[] {
  if (
    !Array.isArray(tokens) ||
    tokens.length === 0 ||
    !tokens.every((part): part is string => typeof part === 'string') ||
    tokens[0].trim().length === 0
  ) {
    throw new Error(`${label} must be a non-empty array of strings`);
  }
  return tokens;
}

function parseCommandSpec(raw: string, sourceLabel: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`${sourceLabel} command cannot be empty`);
  }

  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error(`${sourceLabel} JSON array is invalid`);
    }
    return validateCommandTokens(parsed, `${sourceLabel} JSON array`);
  }

  const tokens = splitShellWords(trimmed);
  if (tokens.length === 0 || tokens[0]!.trim().length === 0) {
    throw new Error(`${sourceLabel} command cannot be empty`);
  }
  return tokens;
}

function parseKeyValueEntries(rawEntries: unknown, label: string): Array<{ key: string; value: string }> {
  if (!Array.isArray(rawEntries)) {
    throw new Error(`${label} must be an array of { key, value } entries`);
  }

  return rawEntries.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`${label}[${index}] must be an object`);
    }
    const candidate = entry as { key?: unknown; value?: unknown };
    if (typeof candidate.key !== 'string' || candidate.key.trim().length === 0) {
      throw new Error(`${label}[${index}].key must be a non-empty string`);
    }
    if (typeof candidate.value !== 'string') {
      throw new Error(`${label}[${index}].value must be a string`);
    }
    return { key: candidate.key, value: candidate.value };
  });
}

function requireNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function requirePositiveNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number`);
  }
  return value;
}

async function readJsonObjectFile(configPath: string, label: string): Promise<Record<string, unknown>> {
  const content = await readFile(configPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new Error(`Invalid JSON in ${label} '${configPath}'`);
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${label} '${configPath}' must contain a JSON object`);
  }

  return parsed as Record<string, unknown>;
}

async function readLocalE2eConfigFile(configPath: string): Promise<Partial<PrdLocalE2eConfig>> {
  const raw = await readJsonObjectFile(configPath, 'E2E config file') as RawLocalE2eConfig;
  const config: Partial<PrdLocalE2eConfig> = {};

  if (raw.isolate !== undefined) {
    if (typeof raw.isolate !== 'boolean') {
      throw new Error('E2E config isolate must be a boolean');
    }
    config.isolate = raw.isolate;
  }

  if (raw.startCommand !== undefined) {
    config.startCommand = validateCommandTokens(raw.startCommand, 'E2E config startCommand');
  }

  if (raw.healthUrl !== undefined) {
    config.healthUrl = requireNonEmptyString(raw.healthUrl, 'E2E config healthUrl');
  }

  if (raw.healthTimeoutMs !== undefined) {
    config.healthTimeoutMs = requirePositiveNumber(raw.healthTimeoutMs, 'E2E config healthTimeoutMs');
  }

  if (raw.verificationCommands !== undefined) {
    if (!Array.isArray(raw.verificationCommands)) {
      throw new Error('E2E config verificationCommands must be an array of commands');
    }
    config.verificationCommands = raw.verificationCommands.map((entry, index) =>
      validateCommandTokens(entry, `E2E config verificationCommands[${index}]`),
    );
  }

  if (raw.env !== undefined) {
    config.env = parseKeyValueEntries(raw.env, 'E2E config env');
  }

  return config;
}

function parseStagingRecipe(rawRecipe: unknown, index: number): StagingEnvironmentConfig['recipes'][number] {
  if (typeof rawRecipe !== 'object' || rawRecipe === null || Array.isArray(rawRecipe)) {
    throw new Error(`Staging E2E config recipes[${index}] must be an object`);
  }
  const recipe = rawRecipe as Record<string, unknown>;
  const project = requireNonEmptyString(recipe.project, `Staging E2E config recipes[${index}].project`);
  if (recipe.mode !== 'pipeline-deploy' && recipe.mode !== 'build-then-deploy') {
    throw new Error(`Staging E2E config recipes[${index}].mode must be 'pipeline-deploy' or 'build-then-deploy'`);
  }

  let build: StagingEnvironmentConfig['recipes'][number]['build'];
  if (recipe.build !== undefined) {
    if (typeof recipe.build !== 'object' || recipe.build === null || Array.isArray(recipe.build)) {
      throw new Error(`Staging E2E config recipes[${index}].build must be an object`);
    }
    const rawBuild = recipe.build as Record<string, unknown>;
    build = {
      provider: requireNonEmptyString(rawBuild.provider, `Staging E2E config recipes[${index}].build.provider`),
      ...(rawBuild.job !== undefined
        ? { job: requireNonEmptyString(rawBuild.job, `Staging E2E config recipes[${index}].build.job`) }
        : {}),
      ...(rawBuild.artifactFile !== undefined
        ? { artifactFile: requireNonEmptyString(rawBuild.artifactFile, `Staging E2E config recipes[${index}].build.artifactFile`) }
        : {}),
    };
  }

  if (typeof recipe.deployment !== 'object' || recipe.deployment === null || Array.isArray(recipe.deployment)) {
    throw new Error(`Staging E2E config recipes[${index}].deployment must be an object`);
  }
  const rawDeployment = recipe.deployment as Record<string, unknown>;
  const deployment: StagingEnvironmentConfig['recipes'][number]['deployment'] = {
    provider: requireNonEmptyString(rawDeployment.provider, `Staging E2E config recipes[${index}].deployment.provider`),
    environment: requireNonEmptyString(rawDeployment.environment, `Staging E2E config recipes[${index}].deployment.environment`),
    ...(rawDeployment.cluster !== undefined
      ? { cluster: requireNonEmptyString(rawDeployment.cluster, `Staging E2E config recipes[${index}].deployment.cluster`) }
      : {}),
    ...(rawDeployment.namespace !== undefined
      ? { namespace: requireNonEmptyString(rawDeployment.namespace, `Staging E2E config recipes[${index}].deployment.namespace`) }
      : {}),
    ...(rawDeployment.workload !== undefined
      ? { workload: requireNonEmptyString(rawDeployment.workload, `Staging E2E config recipes[${index}].deployment.workload`) }
      : {}),
    ...(rawDeployment.pipelineVars !== undefined
      ? {
          pipelineVars: parseKeyValueEntries(
            rawDeployment.pipelineVars,
            `Staging E2E config recipes[${index}].deployment.pipelineVars`,
          ),
        }
      : {}),
  };

  return {
    project,
    mode: recipe.mode,
    ...(build !== undefined ? { build } : {}),
    deployment,
  };
}

async function readStagingE2eConfigFile(configPath: string): Promise<StagingEnvironmentConfig> {
  const raw = await readJsonObjectFile(configPath, 'staging E2E config file');
  const environmentName = requireNonEmptyString(raw.environmentName, 'Staging E2E config environmentName');

  if (raw.shared !== undefined && typeof raw.shared !== 'boolean') {
    throw new Error('Staging E2E config shared must be a boolean');
  }
  const shared = raw.shared ?? true;

  const maxOccupancyMs = raw.maxOccupancyMs !== undefined
    ? requirePositiveNumber(raw.maxOccupancyMs, 'Staging E2E config maxOccupancyMs')
    : undefined;

  const baseUrl = raw.baseUrl !== undefined
    ? requireNonEmptyString(raw.baseUrl, 'Staging E2E config baseUrl')
    : undefined;

  if (!Array.isArray(raw.recipes) || raw.recipes.length === 0) {
    throw new Error('Staging E2E config recipes must be a non-empty array');
  }
  const recipes = raw.recipes.map((entry, index) => parseStagingRecipe(entry, index));

  if (!Array.isArray(raw.verificationCommands) || raw.verificationCommands.length === 0) {
    throw new Error('Staging E2E config verificationCommands must be a non-empty array of commands');
  }
  const verificationCommands = raw.verificationCommands.map((entry, index) =>
    validateCommandTokens(entry, `Staging E2E config verificationCommands[${index}]`),
  );

  return {
    environmentName,
    shared,
    ...(maxOccupancyMs !== undefined ? { maxOccupancyMs } : {}),
    recipes,
    verificationCommands,
    ...(baseUrl !== undefined ? { baseUrl } : {}),
  };
}

async function resolveLocalE2eConfig(options: VerifyCommandOptions): Promise<PrdLocalE2eConfig> {
  const fileConfig: Partial<PrdLocalE2eConfig> = options.config
    ? await readLocalE2eConfigFile(options.config)
    : {};

  const isolate: boolean | undefined = options.isolate !== undefined
    ? Boolean(options.isolate)
    : fileConfig.isolate;
  const startCommand: string[] | undefined = options.start !== undefined
    ? parseCommandSpec(options.start, '--start')
    : fileConfig.startCommand;
  const verificationCommands: string[][] | undefined = options.verify !== undefined
    ? options.verify.map(command => parseCommandSpec(command, '--verify'))
    : fileConfig.verificationCommands;

  const healthUrl: string | undefined = options.healthUrl !== undefined
    ? options.healthUrl.trim()
    : fileConfig.healthUrl;
  if (options.healthUrl !== undefined && !healthUrl) {
    throw new Error('--health-url must be a non-empty string');
  }

  const healthTimeoutMs: number | undefined = options.healthTimeoutMs !== undefined
    ? options.healthTimeoutMs
    : fileConfig.healthTimeoutMs;
  if (healthTimeoutMs !== undefined && (!Number.isFinite(healthTimeoutMs) || healthTimeoutMs <= 0)) {
    throw new Error('--health-timeout-ms must be a positive number');
  }

  if (!startCommand?.length) {
    throw new Error('Local E2E requires a non-empty startCommand (provide --start or --config)');
  }
  if (!verificationCommands?.length || verificationCommands.some(command => command.length === 0)) {
    throw new Error('Local E2E requires at least one non-empty verification command (provide --verify or --config)');
  }

  return {
    startCommand,
    verificationCommands,
    ...(isolate !== undefined ? { isolate } : {}),
    ...(healthUrl !== undefined ? { healthUrl } : {}),
    ...(healthTimeoutMs !== undefined ? { healthTimeoutMs } : {}),
    ...(fileConfig.env !== undefined ? { env: fileConfig.env } : {}),
  };
}

function renderVerifyResult(result: PrdLocalE2eResult): void {
  if (result.passed) {
    success(`PRD local E2E passed for ${result.prdId} (${result.state})`);
  } else {
    warning(`PRD local E2E failed for ${result.prdId} (${result.state})`);
  }

  if (result.failureClass) {
    warning(`Failure class: ${result.failureClass}`);
  }
  detail(`E2E rework cycle: ${result.e2eReworkCycle}`);
  detail(`Cleaned up: ${result.cleanedUp ? 'yes' : 'no'}`);
  if (result.reportSummary) {
    detail(`Summary: ${result.reportSummary}`);
  }

  for (const check of result.checks) {
    const exitNote = check.exitCode !== undefined ? ` (exit ${check.exitCode})` : '';
    const line = `${check.passed ? '[PASS]' : '[FAIL]'} ${check.command.join(' ')}${exitNote}`;
    if (check.passed) detail(line);
    else warning(line);
    if (check.error) warning(`  ${check.error}`);
  }

  if (result.reworkSliceIds.length) {
    warning(`Rework slices: ${result.reworkSliceIds.join(', ')}`);
  }
}

function renderStagingVerifyResult(result: PrdStagingE2eResult): void {
  if (result.status === 'passed') {
    success(`PRD staging E2E passed for ${result.prdId} (${result.state})`);
  } else if (result.status === 'queued') {
    warning(`[QUEUED] PRD staging E2E queued for ${result.prdId} (${result.state})`);
  } else {
    warning(`PRD staging E2E ${result.status} for ${result.prdId} (${result.state})`);
  }

  if (result.waitReason) {
    detail(`Wait reason: ${result.waitReason}`);
  }
  if (result.failureClass) {
    warning(`Failure class: ${result.failureClass}`);
  }
  detail(`E2E rework cycle: ${result.e2eReworkCycle}; env retries: ${result.envRetryCount}`);
  if (result.deployedProjects.length) {
    detail(`Deployed projects: ${result.deployedProjects.join(', ')}`);
  }
  detail(`Restored integration baseline: ${result.restoredIntegrationBaseline ? 'yes' : 'no'}`);
  if (result.interferenceDetected) {
    warning('Interference detected: yes');
  } else {
    detail('Interference detected: no');
  }
  if (result.reportSummary) {
    detail(`Summary: ${result.reportSummary}`);
  }
  if (result.reworkSliceIds.length) {
    warning(`Rework slices: ${result.reworkSliceIds.join(', ')}`);
  }
}

export function registerPrdCommands(program: Command, _composition: CommandRegistrationContext = {}): void {
  const prd = program.command('prd')
    .description('Manage, authorize, verify, converge, and close PRDs');

  prd.command('check')
    .description('Verify a PRD entry contract before scheduling execution')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--json', 'Emit the entry check report as JSON')
    .action(async options => {
      try {
        const report = await checkPrdEntryContract({ prdId: options.id });
        if (options.json) console.log(JSON.stringify(report, null, 2));
        else renderEntryCheckReport(report);
        if (!report.passed) process.exitCode = 1;
      } catch (error) {
        handleCommandError(error);
      }
    });

  prd.command('authorize')
    .description('Authorize or revoke PRD baseline auto-merge for an approved PRD')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--approval-evidence <path>', 'Path to approval evidence file (required when authorizing)')
    .option('--revoke', 'Revoke an existing PRD baseline auto-merge authorization')
    .option('--reason <text>', 'Reason for revocation')
    .option('--agent <name>', 'Agent name recording the authorization')
    .option('--session <id>', 'Session ID recording the authorization')
    .option('--json', 'Emit JSON output')
    .action(async options => {
      try {
        if (!options.revoke && !options.approvalEvidence?.trim()) {
          throw new Error('--approval-evidence is required when authorizing');
        }
        const result = await authorizePrd({
          prdId: options.id,
          ...(options.approvalEvidence !== undefined ? { approvalEvidencePath: options.approvalEvidence } : {}),
          ...(options.revoke ? { revoke: true } : {}),
          ...(options.reason !== undefined ? { reason: options.reason } : {}),
          ...(options.agent !== undefined ? { agent: options.agent } : {}),
          ...(options.session !== undefined ? { sessionId: options.session } : {}),
        });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else renderAuthorizeResult(result);
      } catch (error) {
        handleCommandError(error);
      }
    });

  prd.command('status')
    .description('Inspect PRD lifecycle state, slice counts, coverage matrix, and integration MRs')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--json', 'Emit PRD status report as JSON')
    .action(async options => {
      try {
        const report = await getPrdStatus({ prdId: options.id });
        if (options.json) console.log(JSON.stringify(report, null, 2));
        else renderPrdStatusReport(report);
      } catch (error) {
        handleCommandError(error);
      }
    });

  prd.command('converge')
    .description('Converge PRD baseline, publish integration MRs, or reconcile delivery')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--integration-branch <branch>', 'Override integration branch name (defaults to repository default)')
    .option('--publish', 'Publish prd/<n> -> integration-line merge requests after convergence')
    .option('--reconcile', 'Reconcile human-merged integration MRs to delivered and batch-done slices')
    .option('--json', 'Emit JSON result')
    .action(async options => {
      try {
        if (options.reconcile) {
          const result = await reconcilePrdDelivery({ prdId: options.id });
          if (options.json) console.log(JSON.stringify(result, null, 2));
          else renderReconcileDeliveryResult(result);
          return;
        }

        if (options.publish) {
          const result = await publishPrdIntegrationRequests({
            prdId: options.id,
            ...(options.integrationBranch !== undefined ? { integrationBranch: options.integrationBranch } : {}),
          });
          if (options.json) console.log(JSON.stringify(result, null, 2));
          else renderPublishRequestsResult(result);
          return;
        }

        const result = await convergePrdBaseline({
          prdId: options.id,
          ...(options.integrationBranch !== undefined ? { integrationBranch: options.integrationBranch } : {}),
        });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else renderConvergeBaselineResult(result);
        if (!result.converged) process.exitCode = 1;
      } catch (error) {
        handleCommandError(error);
      }
    });

  prd.command('verify')
    .description('Run PRD-level E2E verification before publishing integration MRs')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--mode <mode>', 'E2E verification mode (local | staging)', 'local')
    .option('--config <path>', 'Path to JSON file containing PrdLocalE2eConfig or StagingEnvironmentConfig')
    .option('--sha <sha>', 'Commit SHA to build and deploy in staging mode')
    .option('--start <command>', 'Local service start command (split by shell words or JSON array)')
    .option('--health-url <url>', 'Health check URL for the local service')
    .option('--health-timeout-ms <ms>', 'Health check timeout in milliseconds', Number)
    .option('--verify <command...>', 'E2E verification command(s) to run')
    .option('--isolate', 'Start isolated dependencies via afk isolate before running E2E')
    .option('--worktree <path>', 'Worktree path to run local E2E in')
    .option('--json', 'Emit JSON result')
    .action(async (options: VerifyCommandOptions) => {
      try {
        if (options.mode !== 'local' && options.mode !== 'staging') {
          throw new Error(`Unsupported E2E mode '${options.mode}'. Supported modes: local, staging.`);
        }

        if (options.mode === 'staging') {
          const configPath = options.config?.trim();
          if (!configPath) {
            throw new Error('Staging E2E requires --config <path> pointing to a StagingEnvironmentConfig JSON file');
          }
          const sha = options.sha?.trim();
          if (options.sha !== undefined && !sha) {
            throw new Error('--sha must be a non-empty commit SHA');
          }

          const config = await readStagingE2eConfigFile(configPath);
          const result = await runPrdStagingE2e({
            prdId: options.id,
            config,
            ...(sha !== undefined ? { sha } : {}),
          });

          if (options.json) console.log(JSON.stringify(result, null, 2));
          else renderStagingVerifyResult(result);
          if (result.status !== 'passed' && result.status !== 'queued') {
            process.exitCode = 1;
          }
          return;
        }

        const worktreePath = options.worktree?.trim();
        if (options.worktree !== undefined && !worktreePath) {
          throw new Error('--worktree must be a non-empty path');
        }

        const config = await resolveLocalE2eConfig(options);
        const result = await runPrdLocalE2e({
          prdId: options.id,
          config,
          ...(worktreePath !== undefined ? { worktreePath } : {}),
        });

        if (options.json) console.log(JSON.stringify(result, null, 2));
        else renderVerifyResult(result);
        if (!result.passed) process.exitCode = 1;
      } catch (error) {
        handleCommandError(error);
      }
    });

  prd.command('close')
    .description('Close a delivered PRD after integration MR merge and optionally trigger retro')
    .requiredOption('--id <prd>', 'Canonical PRD work item ID')
    .option('--retro', 'Trigger retrospective workflow/hook after delivery closure')
    .option('--json', 'Emit JSON output')
    .action(async options => {
      try {
        const result = await closePrdDelivery({
          prdId: options.id,
          triggerRetro: Boolean(options.retro),
        });
        if (options.json) console.log(JSON.stringify(result, null, 2));
        else renderCloseDeliveryResult(result);
        if (!result.delivered) process.exitCode = 1;
      } catch (error) {
        handleCommandError(error);
      }
    });
}
