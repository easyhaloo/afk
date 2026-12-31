import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  if (!process.argv[index + 1]) throw new Error(`${name} requires a path`);
  return resolve(process.argv[index + 1]);
}

function hasOption(name) {
  return process.argv.includes(name);
}

function flag(name) {
  return process.argv.includes(name);
}

const root = option('--root', resolve(new URL('../packages/runtime/src/', import.meta.url).pathname));
const baselinePath = option('--baseline', resolve(new URL('./architecture-legacy-baseline.json', import.meta.url).pathname));
const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
const legacyFiles = new Set(baseline.legacyFiles);
const legacyImports = baseline.legacyImports;
const legacyPatterns = baseline.legacyPatterns;
const legacyStateMappings = baseline.legacyStateMappings ?? {};
const checkPackages = flag('--check-packages') || flag('--require-packages');
const requirePackages = flag('--require-packages');
const packageRoots = [
  {
    name: 'core',
    path: option('--core-root', resolve(new URL('../packages/core/', import.meta.url).pathname)),
    required: requirePackages,
  },
  {
    name: 'application',
    path: option('--application-root', resolve(new URL('../packages/application/', import.meta.url).pathname)),
    required: requirePackages,
  },
];
const layers = ['cli', 'domain', 'core', 'application', 'infrastructure', 'shared', 'views'];
const forbiddenPatterns = [
  { pattern: /Record\s*<\s*string\s*,\s*unknown\s*>/g, message: 'generic Record<string, unknown> used in source' },
  { pattern: /from\s+['"]\.\.?\/.*client-factory(?:\.js)?['"]/g, message: 'legacy client-factory import remains' },
];
const domGlobals = ['document', 'window', 'navigator', 'localStorage', 'sessionStorage', 'HTMLElement', 'Element'];
const desktopRoot = option('--desktop-root', resolve(new URL('../apps/desktop/', import.meta.url).pathname));
const cliRoot = option('--cli-root', resolve(new URL('../apps/cli/src/', import.meta.url).pathname));
const buildOutputDirectories = new Set(['.dev', 'dist', 'dist-electron', 'node_modules', 'coverage', 'release', 'test-results', 'screenshots']);
const backlogStateKeys = new Set(['ready', 'rework', 'in_progress', 'verification', 'merge_ready', 'done', 'blocked']);
const requiredStateMappingKeys = ['in_progress', 'verification', 'merge_ready'];
const stateMappingLiteralPattern = /\{([^{}]*)\}/g;
// A machine-readable state projection (`in_progress: 'implementing'`) maps onto
// bare lowercase tokens; i18n labels and CSS class names never look like that.
const stateMappingPairPattern = /^\s*([A-Za-z_$][\w$]*)\s*:\s*(['"])([a-z][a-z0-9_]*)\2\s*$/;

const sourceFiles = [];
const violations = new Set();
const observedLegacyFiles = new Set();
const observedLegacyImports = new Map();
const observedLegacyPatterns = new Map();
const observedStateMappings = new Map();
const observedLegacyStateMappings = new Map();
const skippedPackageRoots = [];
const desktopSourceFiles = [];

function addViolation(message) {
  violations.add(message);
}

function sourcePath(file) {
  return relative(root, file).split(sep).join('/');
}

function isLegacy(file) {
  return sourcePath(file).startsWith('lib/');
}

function walk(directory) {
  sourceFiles.push(...collectSourceFiles(directory));
}

function collectSourceFiles(directory) {
  const files = [];
  const visit = currentDirectory => {
    for (const entry of readdirSync(currentDirectory)) {
      const fullPath = join(currentDirectory, entry);
      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        if (buildOutputDirectories.has(entry)) continue;
        visit(fullPath);
        continue;
      }
      if (fullPath.endsWith('.ts') || fullPath.endsWith('.tsx')) files.push(fullPath);
    }
  };
  visit(directory);
  return files;
}

/**
 * A multi-word module name identifies one concept, so it must not appear in
 * two directories of the same package: `resource-registry` in the application
 * layer and again in the infrastructure layer reads as one thing that exists
 * twice, and grep cannot tell the two apart.
 *
 * A single generic word is a per-directory convention (`index`, `types`,
 * `registry`, `provider`, ...) and is allowed to repeat.
 */
function checkDuplicateModuleNames(scope, files) {
  const directoriesByName = new Map();
  for (const file of files) {
    const name = basename(file).replace(/\.tsx?$/, '');
    if (name.endsWith('.test')) continue;
    if (!name.includes('-')) continue;
    if (!directoriesByName.has(name)) directoriesByName.set(name, new Set());
    directoriesByName.get(name).add(dirname(file));
  }
  for (const [name, directories] of directoriesByName) {
    if (directories.size < 2) continue;
    const locations = [...directories].sort().join(', ');
    addViolation(`duplicate module name "${name}" in ${scope}: ${locations}`);
  }
}

function resolveImport(fromFile, specifier) {
  if (!specifier.startsWith('.')) return null;
  const normalized = specifier.endsWith('.js') ? specifier.slice(0, -3) : specifier;
  const base = resolve(dirname(fromFile), normalized);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    join(base, 'index.ts'),
    join(base, 'index.tsx'),
  ];
  return candidates.find(candidate => existsSync(candidate) && statSync(candidate).isFile()) ?? null;
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/.*$/gm, '$1');
}

function moduleSpecifiers(source, file) {
  const specifiers = [];
  const visit = node => {
    let specifier;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier;
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) specifier = node.arguments[0];
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) specifier = node.argument.literal;
    if (specifier && ts.isStringLiteralLike(specifier)) specifiers.push(specifier.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
  return specifiers;
}

function isTestFile(filePath) {
  return /(?:\.test|\.spec|\.integration\.test)\.(?:ts|tsx)$/.test(filePath);
}

function layerOf(filePath) {
  const pathFromRoot = relative(root, filePath);
  const firstSegment = pathFromRoot.split(/[\\/]/)[0];
  return layers.includes(firstSegment) ? firstSegment : null;
}

function dependencyLayer(fromLayer, toLayer) {
  if (!fromLayer || !toLayer || fromLayer === toLayer) return true;

  const allowed = {
    cli: new Set(['application', 'domain', 'infrastructure', 'shared', 'views']),
    domain: new Set(['core', 'shared']),
    core: new Set(['shared']),
    application: new Set(['core', 'domain', 'infrastructure', 'shared']),
    infrastructure: new Set(['core', 'domain', 'shared']),
    shared: new Set(),
    views: new Set(['application', 'domain', 'shared', 'infrastructure']),
  };
  return allowed[fromLayer]?.has(toLayer) ?? false;
}

/**
 * Structural fingerprint of a backlog->core state mapping: an object literal
 * whose entries are all `identifier: 'token'` pairs keyed by the canonical
 * backlog state vocabulary and valued by machine-readable core state tokens.
 * Matching on the key set (not on file names or on the mapped values) means a
 * drifted copy is still recognised as a copy, while plain `BacklogState[]`
 * enumeration lists, i18n label tables and the smaller execution-mode mapping
 * are not mistaken for it.
 */
function stateMappingSignatures(source) {
  const signatures = [];
  for (const match of source.matchAll(stateMappingLiteralPattern)) {
    const pairs = match[1]
      .split(',')
      .map(entry => entry.trim())
      .filter(entry => entry.length > 0)
      .map(entry => stateMappingPairPattern.exec(entry));
    if (pairs.length < requiredStateMappingKeys.length || pairs.some(pair => !pair)) continue;
    const keys = new Set(pairs.map(pair => pair[1]));
    if (keys.size !== pairs.length) continue;
    if (!requiredStateMappingKeys.every(key => keys.has(key))) continue;
    if (![...keys].every(key => backlogStateKeys.has(key))) continue;
    signatures.push([...keys].sort().join(','));
  }
  return signatures;
}

function recordStateMappings(fullPath, source) {
  for (const signature of stateMappingSignatures(source)) {
    const declaringFiles = observedStateMappings.get(signature) ?? new Set();
    declaringFiles.add(fullPath);
    observedStateMappings.set(signature, declaringFiles);
  }
}

function checkStateMappingDuplicates() {
  for (const [signature, declaringFiles] of observedStateMappings) {
    if (declaringFiles.size < 2) continue;

    const files = [...declaringFiles].sort();
    const message = `duplicate backlog->core state mapping (${signature}) declared in ${files.join(', ')}; define it once and import it`;
    if (files.every(file => isLegacy(file))) {
      const key = files.map(sourcePath).sort().join(', ');
      observedLegacyStateMappings.set(key, files.length);
      if (files.length > (legacyStateMappings[key] ?? 0)) addViolation(`${files[0]}: unapproved legacy duplicate state mapping: ${message}`);
      continue;
    }
    addViolation(`${files[0]}: ${message}`);
  }
}

function checkFile(fullPath) {
  const rawSource = readFileSync(fullPath, 'utf8');
  const source = stripComments(rawSource);
  const fromLayer = layerOf(fullPath);
  const testFile = isTestFile(fullPath);
  const filename = sourcePath(fullPath);
  if (isLegacy(fullPath)) {
    observedLegacyFiles.add(filename);
    if (!legacyFiles.has(filename)) addViolation(`${fullPath}: unapproved legacy file: ${filename}`);
  }

  for (const rule of forbiddenPatterns) {
    const matches = [...source.matchAll(rule.pattern)].length;
    if (matches && !isLegacy(fullPath)) addViolation(`${fullPath}: ${rule.message}`);
    if (isLegacy(fullPath) && matches) {
      const key = `${filename} -> ${rule.message}`;
      observedLegacyPatterns.set(key, matches);
      if (matches > (legacyPatterns[key] ?? 0)) addViolation(`${fullPath}: unapproved legacy pattern: ${rule.message}`);
    }
    rule.pattern.lastIndex = 0;
  }

  recordStateMappings(fullPath, source);

  for (const specifier of moduleSpecifiers(rawSource, fullPath)) {
    if (!specifier.startsWith('.')) continue;

    const resolved = resolveImport(fullPath, specifier);
    if (!resolved) {
      addViolation(`${fullPath}: unresolved relative import '${specifier}'`);
      continue;
    }

    if (!isLegacy(fullPath) && isLegacy(resolved)) {
      const key = `${filename} -> ${sourcePath(resolved)}`;
      const count = (observedLegacyImports.get(key) ?? 0) + 1;
      observedLegacyImports.set(key, count);
      if (count > (legacyImports[key] ?? 0)) addViolation(`${fullPath}: unapproved legacy import: ${key}`);
    }

    if (testFile) continue;

    const toLayer = layerOf(resolved);
    if (fromLayer && toLayer && !dependencyLayer(fromLayer, toLayer)) {
      addViolation(`${fullPath}: forbidden dependency ${fromLayer} -> ${toLayer} via '${specifier}'`);
    }
  }
}

function isWithin(child, parent) {
  const childRelativePath = relative(parent, child);
  return childRelativePath === ''
    || (!childRelativePath.startsWith(`..${sep}`) && childRelativePath !== '..' && !isAbsolute(childRelativePath));
}

function packageSourceRoot(packageRoot) {
  const srcRoot = join(packageRoot, 'src');
  if (existsSync(srcRoot) && statSync(srcRoot).isDirectory()) return srcRoot;
  if (collectSourceFiles(packageRoot).length > 0) return packageRoot;
  return null;
}

function packageDependencyViolation(packageName, specifier) {
  addViolation(`${packageName} package must not depend on '${specifier}'`);
}

function checkPackageManifest(packageName, packageRoot) {
  const manifestPath = join(packageRoot, 'package.json');
  if (!existsSync(manifestPath)) return;

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    addViolation(`${manifestPath}: invalid package.json`);
    return;
  }

  const allowedDependencies = packageName === 'application' ? new Set(['@afk/core']) : new Set();
  const dependencies = {
    ...(manifest.dependencies ?? {}),
    ...(manifest.optionalDependencies ?? {}),
  };
  for (const dependency of Object.keys(dependencies)) {
    if (!allowedDependencies.has(dependency)) packageDependencyViolation(packageName, dependency);
  }
}

function checkPackage(packageName, packageRoot) {
  const sourceRoot = packageSourceRoot(packageRoot);
  if (!sourceRoot) {
    addViolation(`Missing ${packageName} package source root: ${join(packageRoot, 'src')}`);
    return;
  }

  checkPackageManifest(packageName, packageRoot);
  const allowedExternalDependencies = packageName === 'application' ? new Set(['@afk/core']) : new Set();
  const packageFiles = collectSourceFiles(sourceRoot).filter(file => !isTestFile(file));
  checkDuplicateModuleNames(`packages/${packageName}/src`, packageFiles);
  for (const fullPath of packageFiles) {
    const rawSource = readFileSync(fullPath, 'utf8');
    const source = stripComments(rawSource);
    for (const globalName of domGlobals) {
      if (new RegExp(`\\b${globalName}\\b`).test(source)) addViolation(`${packageName} package must not use DOM global '${globalName}'`);
    }
    for (const specifier of moduleSpecifiers(rawSource, fullPath)) {
      if (specifier.startsWith('.')) {
        const resolved = resolveImport(fullPath, specifier);
        if (!resolved) {
          addViolation(`${fullPath}: unresolved relative import '${specifier}'`);
          continue;
        }
        if (!isWithin(resolved, packageRoot)) {
          addViolation(`${fullPath}: ${packageName} package must not import outside its package root via '${specifier}'`);
        }
        continue;
      }

      const isElectronImport = specifier === 'electron' || specifier.startsWith('electron/');
      const isReactImport = specifier === 'react' || specifier.startsWith('react/');
      if (isBuiltin(specifier) || isElectronImport || isReactImport) {
        packageDependencyViolation(packageName, specifier);
        continue;
      }
      if (!allowedExternalDependencies.has(specifier)) packageDependencyViolation(packageName, specifier);
    }
  }
}

if (!existsSync(root)) {
  console.error(`Missing source root: ${root}`);
  process.exit(1);
}

walk(root);
for (const sourceFile of sourceFiles) checkFile(sourceFile);
checkDuplicateModuleNames('packages/runtime/src', sourceFiles);
// Include sibling workspace packages in duplicate-module-name checks so split
// packages do not silently drift into parallel implementations. Their strict
// dependency rules are tracked separately while existing Node/zod imports
// (e.g. workflow-graph's node:crypto & zod, learning's node:fs/publication-lock,
// delivery's CI HTTP adapters) remain to be migrated.
for (const pkg of ['learning', 'delivery', 'workflow-graph']) {
  const pkgSrc = resolve(new URL(`../packages/${pkg}/src/`, import.meta.url).pathname);
  if (existsSync(pkgSrc) && statSync(pkgSrc).isDirectory()) {
    checkDuplicateModuleNames(`packages/${pkg}/src`, collectSourceFiles(pkgSrc));
  }
}
// The desktop client is a separate source tree that the layering rules above
// do not govern, but it is exactly where a second copy of a shared mapping
// table tends to appear, so it feeds the duplicate-mapping rule only.
if (existsSync(desktopRoot) && statSync(desktopRoot).isDirectory()) {
  desktopSourceFiles.push(...collectSourceFiles(desktopRoot));
  for (const sourceFile of desktopSourceFiles) {
    recordStateMappings(sourceFile, stripComments(readFileSync(sourceFile, 'utf8')));
  }
}
checkDuplicateModuleNames('apps/desktop', desktopSourceFiles);
if (existsSync(cliRoot) && statSync(cliRoot).isDirectory()) {
  checkDuplicateModuleNames('apps/cli/src', collectSourceFiles(cliRoot));
}
checkStateMappingDuplicates();
if (checkPackages) {
  for (const packageRoot of packageRoots) {
    if (!existsSync(packageRoot.path) || !statSync(packageRoot.path).isDirectory()) {
      if (packageRoot.required) addViolation(`Missing ${packageRoot.name} package root: ${packageRoot.path}`);
      else skippedPackageRoots.push(packageRoot.path);
      continue;
    }
    checkPackage(packageRoot.name, packageRoot.path);
  }
}
for (const file of legacyFiles) {
  if (!observedLegacyFiles.has(file)) addViolation(`stale legacy file baseline: ${file}`);
}
for (const [key, count] of Object.entries(legacyImports)) {
  if ((observedLegacyImports.get(key) ?? 0) < count) addViolation(`stale legacy import baseline: ${key}`);
}
for (const [key, count] of Object.entries(legacyPatterns)) {
  if ((observedLegacyPatterns.get(key) ?? 0) < count) addViolation(`stale legacy pattern baseline: ${key}`);
}
for (const [key, count] of Object.entries(legacyStateMappings)) {
  if ((observedLegacyStateMappings.get(key) ?? 0) < count) addViolation(`stale legacy state mapping baseline: ${key}`);
}

if (violations.size > 0) {
  console.error(`Architecture guard failed with ${violations.size} violation(s):`);
  for (const violation of violations) console.error(`- ${violation}`);
  process.exit(1);
}

for (const packageRoot of skippedPackageRoots) console.log(`Skipped optional package root: ${packageRoot}`);
console.log(`Architecture guard passed: ${sourceFiles.length} source files and ${desktopSourceFiles.length} desktop client files checked; ${observedLegacyFiles.size} legacy files, ${observedLegacyImports.size} imports and ${observedLegacyPatterns.size} patterns quarantined.`);
