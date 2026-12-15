import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { aggregate, baselineFromReport, baselineRuntimeMismatch, compareWithBase, enforceBaseline, main, markdown, mergeCoverageReports, metrics, sourcePackage, sourceRoots, summarize, writeBaseline } from './coverage-report.mjs';

const root = '/workspace';
const entry = (covered, total) => Object.fromEntries(metrics.map(metric => [metric, { covered, total, pct: 99 }]));
const expected = Object.values(sourceRoots).map(path => `${path}/index.ts`);
const summary = () => Object.fromEntries(expected.map(path => [join(root, path), entry(1, 2)]));

test('aggregates raw counters, including untested files, instead of averaging rounded percentages', () => {
  const input = summary();
  input[join(root, expected[0])] = entry(0, 100);
  input.total = entry(999, 1000);
  const report = aggregate(input, expected, { root });
  assert.deepEqual(report.total.lines, { covered: 6, total: 112, pct: 5.35 });
  assert.deepEqual(report.packages.core.untestedFiles, [expected[0]]);
  assert.equal(report.packages.cli.lines.pct, 50);
  assert.equal(summarize([entry(57, 100)]).lines.pct, 57);
  assert.equal(report.policy.packageBaselines, null);
  assert.match(markdown(report), /Desktop.*excluded/);
  assert.match(markdown(report), /Scope: core, application, workflow-graph, delivery, learning, runtime, CLI\. Desktop/);
});

test('rejects missing files, entire missing packages, extra paths and out-of-scope sources', () => {
  const input = summary();
  delete input[join(root, expected[0])];
  assert.throws(() => aggregate(input, expected, { root }), /missing 1/);
  assert.throws(() => aggregate(input, expected.slice(1), { root }), /Missing package coverage: core/);
  assert.throws(() => aggregate(summary(), expected.slice(1), { root }), /unexpected 1/);
  assert.throws(() => aggregate({ ...summary(), '/workspace/apps/desktop/src/index.ts': entry(1, 2) }, expected, { root }), /Out-of-scope/);
});

test('validates counters and treats sources without executable code as n/a', () => {
  assert.throws(() => summarize([{ ...entry(1, 2), branches: { total: 2, covered: 3 } }]), /Invalid coverage counts/);
  assert.throws(() => summarize([{ ...entry(1, 2), lines: { total: NaN, covered: 0 } }]), /Invalid coverage counts/);
  assert.deepEqual(summarize([entry(0, 0)]).lines, { total: 0, covered: 0, pct: null });
  assert.equal(sourcePackage('packages/core/src/value.test.ts'), undefined);
  assert.equal(sourcePackage('packages/core/src/value.d.ts'), undefined);
  assert.equal(sourcePackage('apps/cli/src/view.tsx'), 'cli');
});

test('changed-file gates apply only to selected source files and configured metrics', () => {
  const report = aggregate(summary(), expected, {
    root, changedFiles: [expected[0], expected[0], 'README.md', 'deleted.ts'], thresholds: { lines: 60, branches: 50 },
  });
  assert.equal(report.changed.length, 1);
  assert.deepEqual(report.violations, [`${expected[0]}: lines 50% < 60%`]);
  assert.equal(aggregate(summary(), expected, { root, changedFiles: expected, thresholds: { lines: 50 } }).violations.length, 0);
  for (const thresholds of [{ lines: -1 }, { lines: 101 }, { lines: NaN }, { misspelled: 50 }]) {
    assert.throws(() => aggregate(summary(), expected, { root, thresholds }), /Invalid changed-file threshold/);
  }
});

test('measured baselines gate every package and metric without averaging away regressions', () => {
  const minimum = Object.fromEntries(metrics.map(metric => [metric, 50]));
  const baseline = { version: 1, provenance: { source: 'test', node: process.version, platform: `${process.platform}-${process.arch}` }, total: minimum,
    packages: Object.fromEntries(Object.keys(sourceRoots).map(name => [name, minimum])) };
  const report = aggregate(summary(), expected, { root });
  assert.equal(enforceBaseline(report, baseline).violations.length, 0);
  report.packages.cli.functions.pct = 49.99;
  enforceBaseline(report, baseline);
  assert.deepEqual(report.violations, ['cli: functions 49.99% < baseline 50%']);
  assert.throws(() => enforceBaseline(report, { ...baseline, packages: {} }), /Invalid/);
  assert.throws(() => enforceBaseline(report, { ...baseline, total: { lines: 50 } }), /Invalid/);
  assert.throws(() => enforceBaseline(report, { ...baseline, total: { ...minimum, branches: -1 } }), /Invalid/);
  assert.match(markdown(report), /enforced from the checked-in measured baseline/);
});

test('requires nonempty artifacts, inventories real source, and writes JSON/Markdown reports', context => {
  context.mock.method(console, 'log', () => {});
  const directory = mkdtempSync(join(tmpdir(), 'coverage-report-'));
  try {
    mkdirSync(join(directory, 'coverage'));
    for (const path of Object.values(sourceRoots)) {
      mkdirSync(join(directory, path), { recursive: true });
      writeFileSync(join(directory, path, 'index.ts'), 'export const value = 1;\n');
      writeFileSync(join(directory, path, 'index.test.ts'), '');
      writeFileSync(join(directory, path, 'types.d.ts'), '');
      writeFileSync(join(directory, path, 'type-only.ts'), 'export interface Options { enabled: boolean }\n');
    }
    assert.throws(() => main(directory, {}), /ENOENT/);
    writeFileSync(join(directory, 'coverage', 'coverage-summary.json'), JSON.stringify(Object.fromEntries(expected.map(path => [join(directory, path), entry(1, 2)]))));
    writeFileSync(join(directory, 'coverage', 'lcov.info'), '');
    writeFileSync(join(directory, 'coverage', 'index.html'), '<html>coverage</html>');
    assert.throws(() => main(directory, {}), /Missing or empty.*lcov/);
    writeFileSync(join(directory, 'coverage', 'lcov.info'), 'TN:\n');
    assert.throws(() => main(directory, { COVERAGE_CHANGED_LINES: '80' }), /COVERAGE_BASE_REF/);
    const report = main(directory, {});
    assert.equal(report.total.lines.pct, 50);
    const saved = JSON.parse(readFileSync(join(directory, 'coverage', 'report.json'), 'utf8'));
    assert.equal(saved.packages.runtime.files, 2);
    assert.deepEqual(saved.packages.runtime.nonExecutableFiles, [`${sourceRoots.runtime}/type-only.ts`]);
    assert.match(readFileSync(join(directory, 'coverage', 'report.md'), 'utf8'), /not changed-line coverage/);
    execFileSync('git', ['init', '--quiet', directory]);
    const base = execFileSync('git', ['hash-object', '-w', '-t', 'tree', '--stdin'], {
      cwd: directory, input: '', encoding: 'utf8',
    }).trim();
    assert.throws(() => main(directory, { COVERAGE_BASE_REF: base, COVERAGE_CHANGED_LINES: '60' }), /7 changed-file coverage threshold/);
    const gated = JSON.parse(readFileSync(join(directory, 'coverage', 'report.json'), 'utf8'));
    assert.equal(gated.changed.length, 14);
    assert.equal(gated.violations.length, 7);
    writeFileSync(join(directory, sourceRoots.cli, 'untested.ts'), 'export const untested = true;\n');
    assert.throws(() => main(directory, {}), /missing 1.*untested.ts/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('rejects baselines measured on another runtime', () => {
  const minimum = Object.fromEntries(metrics.map(metric => [metric, 50]));
  const baseline = { version: 1, provenance: { source: 'test', node: 'v22.23.5', platform: 'linux-x64' }, total: minimum,
    packages: Object.fromEntries(Object.keys(sourceRoots).map(name => [name, minimum])) };
  const linux = { version: 'v22.23.5', platform: 'linux', arch: 'x64' };
  assert.equal(enforceBaseline(aggregate(summary(), expected, { root }), baseline, linux).violations.length, 0);
  assert.throws(
    () => enforceBaseline(aggregate(summary(), expected, { root }), baseline, { version: 'v24.18.0', platform: 'darwin', arch: 'arm64' }),
    /runtime mismatch/,
  );
  assert.throws(
    () => enforceBaseline(aggregate(summary(), expected, { root }), { ...baseline, provenance: { source: 'test' } }, linux),
    /runtime mismatch/,
  );
});

test('derives baselines from measured reports and only writes them in CI', () => {
  const directory = mkdtempSync(join(tmpdir(), 'coverage-baseline-'));
  try {
    mkdirSync(join(directory, 'coverage'), { recursive: true });
    mkdirSync(join(directory, 'scripts'), { recursive: true });
    const report = aggregate(summary(), expected, { root });
    const baseline = baselineFromReport(report, { commit: 'abc12345', date: '2026-12-15', node: 'v22.23.5', platform: 'linux-x64' });
    assert.deepEqual(Object.keys(baseline.packages), Object.keys(sourceRoots));
    assert.equal(baseline.packages.cli.lines, 50);
    assert.equal(baseline.provenance.node, 'v22.23.5');
    writeFileSync(join(directory, 'coverage', 'report.json'), JSON.stringify(report));
    assert.throws(() => writeBaseline(directory, {}), /Refusing to write coverage baseline outside CI/);
    const written = writeBaseline(directory, { CI: 'true', GITHUB_SHA: 'deadbeefcafe' });
    assert.equal(JSON.parse(readFileSync(written.path, 'utf8')).provenance.commit, 'deadbeef');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('compares coverage against the base report with tolerance and skips new packages', () => {
  const head = aggregate(summary(), expected, { root });
  const base = JSON.parse(JSON.stringify(head));
  base.packages.cli.lines.pct = 55;
  delete base.packages.delivery;
  const report = compareWithBase(head, base, { tolerance: 0.25, label: 'main@abc' });
  assert.deepEqual(report.violations, ['cli: lines 50% < base 55% (tolerance 0.25pp)']);
  assert.equal(report.policy.baseComparison.label, 'main@abc');
  assert.deepEqual(report.policy.baseComparison.skipped, [{ name: 'delivery', reason: 'not present in base report' }]);
  const within = JSON.parse(JSON.stringify(base));
  within.packages.cli.lines.pct = 50.2;
  assert.deepEqual(compareWithBase(aggregate(summary(), expected, { root }), within, { tolerance: 0.25 }).violations, []);
  assert.throws(() => compareWithBase(head, base, { tolerance: -1 }), /Invalid base comparison tolerance/);
});

test('keeps coverage scope, CI shard matrices, and Vitest config on one source of truth', () => {
  const repositoryRoot = fileURLToPath(new URL('..', import.meta.url));
  for (const workflow of ['.github/workflows/ci.yml', '.github/workflows/coverage-baseline.yml']) {
    const content = readFileSync(join(repositoryRoot, workflow), 'utf8');
    const projects = [...content.matchAll(/projects:\s*([^\n]+)/g)].map(match => match[1].split(',').map(name => name.trim()));
    assert.deepEqual([...new Set(projects.flat().filter(name => name !== 'repository'))].sort(), Object.keys(sourceRoots).sort());
    assert.equal(projects.flat().filter(name => name === 'repository').length, 1);
  }
  assert.match(readFileSync(join(repositoryRoot, 'vitest.coverage.config.ts'), 'utf8'), /coverage-scope\.mjs/);
  const baseline = JSON.parse(readFileSync(join(repositoryRoot, 'scripts/coverage-baseline.json'), 'utf8'));
  assert.deepEqual(Object.keys(baseline.packages).sort(), Object.keys(sourceRoots).sort());
  assert.equal(baselineRuntimeMismatch(baseline, { version: baseline.provenance.node, platform: 'linux', arch: 'x64' }), undefined);
});

test('merges sharded coverage-final.json files losslessly into unified artifacts and report', context => {
  context.mock.method(console, 'log', () => {});
  const directory = mkdtempSync(join(tmpdir(), 'coverage-merge-'));
  try {
    const shardA = join(directory, 'shards', 'shard-a');
    const shardB = join(directory, 'shards', 'shard-b');
    mkdirSync(shardA, { recursive: true });
    mkdirSync(shardB, { recursive: true });
    const fileCoverage = (filePath, s0, s1) => ({
      path: filePath,
      statementMap: {
        0: { start: { line: 1, column: 0 }, end: { line: 1, column: 20 } },
        1: { start: { line: 2, column: 0 }, end: { line: 2, column: 20 } },
      },
      fnMap: {},
      branchMap: {},
      s: { 0: s0, 1: s1 },
      f: {},
      b: {},
    });
    const mapA = {};
    const mapB = {};
    for (const sourceRoot of Object.values(sourceRoots)) {
      const filePath = join(directory, sourceRoot, 'index.ts');
      mkdirSync(join(directory, sourceRoot), { recursive: true });
      writeFileSync(filePath, 'export const a = 1;\nexport const b = 2;\n');
      mapA[filePath] = fileCoverage(filePath, 1, 0);
      mapB[filePath] = fileCoverage(filePath, 0, 1);
    }
    writeFileSync(join(shardA, 'coverage-final.json'), JSON.stringify(mapA));
    writeFileSync(join(shardB, 'coverage-final.json'), JSON.stringify(mapB));
    const report = mergeCoverageReports(directory, [join(directory, 'shards')], {});
    assert.equal(report.total.lines.pct, 100);
    assert.equal(report.total.statements.covered, 14);
    assert.equal(report.total.statements.total, 14);
    assert.ok(readFileSync(join(directory, 'coverage', 'lcov.info'), 'utf8').length > 0);
    assert.ok(readFileSync(join(directory, 'coverage', 'index.html'), 'utf8').includes('<!doctype html>'));
    assert.equal(JSON.parse(readFileSync(join(directory, 'coverage', 'report.json'), 'utf8')).total.lines.pct, 100);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
