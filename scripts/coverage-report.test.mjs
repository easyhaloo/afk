import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { aggregate, enforceBaseline, main, markdown, mergeCoverageReports, metrics, sourcePackage, sourceRoots, summarize } from './coverage-report.mjs';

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
  const baseline = { version: 1, provenance: { source: 'test' }, total: minimum,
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
