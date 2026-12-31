import { workspaceDataDirectory } from '@afk/runtime/infrastructure/workspace';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import type { CommandRegistrationContext } from '../command-registry.js';
import {
  RETRO_REPORT_HTML_FILE,
  executeAnalysis,
  findStateRoot,
  renderRetroHtml,
  retroReportSchema as reportSchema,
  runRetroReport,
  type RetroReport,
  type RunRetroReportOptions,
} from '@afk/runtime/execution';

async function runRetro(options: RunRetroReportOptions): Promise<RetroReport> {
  return runRetroReport(options, { executeAnalysis });
}

function emit(value: unknown, json = false): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(value)}\n`);
    return;
  }

  if (!value || typeof value !== 'object') {
    process.stdout.write(`${String(value)}\n`);
    return;
  }

  const report = value as {
    summary?: unknown;
    retroId?: unknown;
    htmlPath?: unknown;
    metrics?: Record<string, unknown>;
    findings?: Array<{ severity?: unknown; title?: unknown; recommendation?: unknown }>;
  };
  const lines = [typeof report.summary === 'string' ? report.summary : 'Retro report'];
  if (typeof report.retroId === 'string') lines.push(`Report: ${report.retroId}`);
  if (report.metrics) {
    lines.push('', 'Metrics');
    for (const [name, metric] of Object.entries(report.metrics)) lines.push(`  ${name}: ${String(metric)}`);
  }
  if (report.findings?.length) {
    lines.push('', `Findings (${report.findings.length})`);
    for (const finding of report.findings) {
      lines.push(`  - [${String(finding.severity ?? 'unknown')}] ${String(finding.title ?? 'Untitled finding')}`);
      if (typeof finding.recommendation === 'string') lines.push(`    ${finding.recommendation}`);
    }
  }
  if (typeof report.htmlPath === 'string') lines.push('', `HTML report: ${report.htmlPath}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

export function registerRetroCommands(program: Command, _context: CommandRegistrationContext = {}): void {
  const retro = program.command('retro').description('Analyze an AFK run from bounded evidence');
  retro.command('run')
    .description('Read a completed run and generate a retro report')
    .requiredOption('--run-id <id>', 'AFK run ID')
    .requiredOption('--workspace <path>', 'Workspace containing .afk state')
    .option('--execution-id <id>', 'Execution journal ID; defaults to run ID')
    .option('--work-item-id <id>', 'Canonical work item ID')
    .option('--provider <provider>', 'claude-code, codex, or opencode', 'claude-code')
    .option('--transcript <path>', 'Explicit transcript path for fixture/replay runs')
    .option('--root <path>', 'AFK event-store root')
    .option('--json', 'Emit JSON')
    .action(async options => {
      const executionId = options.executionId ?? options.runId;
      const report = await runRetro({ ...options, executionId });
      const stateRoot = await findStateRoot(options.workspace, executionId);
      emit({ ...report, htmlPath: join(workspaceDataDirectory(stateRoot), 'retro', report.retroId, RETRO_REPORT_HTML_FILE) }, options.json);
    });

  retro.command('show <report>')
    .description('Show a saved retro report')
    .option('--json', 'Emit JSON')
    .action(async (reportPath, options) => emit(JSON.parse(await fs.readFile(reportPath, 'utf8')), options.json));
}

export { reportSchema, renderRetroHtml, runRetro };
