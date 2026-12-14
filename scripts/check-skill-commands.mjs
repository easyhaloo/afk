import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const SHELL_FENCE_LANGS = new Set([
  '', 'bash', 'sh', 'shell', 'shellscript', 'zsh', 'console', 'terminal',
  'fish', 'pwsh', 'powershell', 'cmd', 'cli', 'text', 'txt',
]);

const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=.*/;
const SIMPLE_WRAPPERS = new Set(['sudo', 'command', 'time', 'pnpx', 'bunx']);
const PLACEHOLDER_RE = /^(?:<[^>]*>|\[[^\]]*\]|\{[^}]*\}|\.\.\.)$/;
const COMMAND_TOKEN_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

const INVALID_COMMAND_COMBINATIONS = [
  {
    commandPath: ['run', 'loop'],
    flag: '--max-concurrent',
    reason: '`afk run loop` does not accept `--max-concurrent` (use `afk run schedule --max-concurrent` for multi-item concurrency)',
  },
  {
    commandPath: ['run', 'loop'],
    flag: '--agent',
    reason: '`afk run loop` no longer accepts `--agent` (use `afk run --agent` or manifest-bound execution)',
  },
  {
    commandPath: ['run', 'loop'],
    flag: '--ext',
    reason: '`afk run loop` no longer accepts removed `--ext`',
  },
  {
    commandPath: ['run', 'loop'],
    flag: '--agent-transport',
    reason: '`afk run loop` does not accept `--agent-transport` (use `afk run` or `afk run qa`)',
  },
];

function unwrapExpression(node) {
  let current = node;
  while (current && (
    ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isParenthesizedExpression(current)
    || ts.isNonNullExpression(current)
  )) {
    current = current.expression;
  }
  return current;
}

function propertyNameText(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function createCommandNode(name, parent = null) {
  return {
    name,
    parent,
    subcommands: new Map(),
    takesArgs: false,
    isDefault: false,
    resolved: false,
  };
}

function ensureChildCommand(parent, name) {
  let child = parent.subcommands.get(name);
  if (!child) {
    child = createCommandNode(name, parent);
    parent.subcommands.set(name, child);
  }
  return child;
}

function parseCommandSpec(spec) {
  const parts = spec.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  const [name, ...rest] = parts;
  const takesArgs = rest.some(part => part.startsWith('<') || part.startsWith('['));
  return { name, takesArgs };
}

function resolveTsModule(fromFile, specifier) {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return null;
  const base = resolve(dirname(fromFile), specifier).replace(/\.(?:[cm]?js|tsx?)$/, '');
  for (const candidate of [`${base}.ts`, join(base, 'index.ts')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

function parseModuleInfo(filePath, cache) {
  const cached = cache.modules.get(filePath);
  if (cached) return cached;

  const source = readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  const imports = new Map();
  const reexports = new Map();
  const starReexports = [];
  const functions = new Map();

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
      const target = resolveTsModule(filePath, stmt.moduleSpecifier.text);
      if (!target || !stmt.importClause?.namedBindings) continue;
      if (ts.isNamedImports(stmt.importClause.namedBindings)) {
        for (const el of stmt.importClause.namedBindings.elements) {
          const importedName = el.propertyName ? el.propertyName.text : el.name.text;
          imports.set(el.name.text, { filePath: target, importedName });
        }
      }
      continue;
    }

    if (ts.isExportDeclaration(stmt) && stmt.moduleSpecifier && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
      const target = resolveTsModule(filePath, stmt.moduleSpecifier.text);
      if (!target) continue;
      if (!stmt.exportClause) {
        starReexports.push(target);
      } else if (ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          const importedName = el.propertyName ? el.propertyName.text : el.name.text;
          reexports.set(el.name.text, { filePath: target, importedName });
        }
      }
      continue;
    }

    if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      functions.set(stmt.name.text, stmt);
      continue;
    }

    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const init = unwrapExpression(decl.initializer);
        if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
          functions.set(decl.name.text, init);
        }
      }
    }
  }

  const info = { filePath, sourceFile, imports, reexports, starReexports, functions };
  cache.modules.set(filePath, info);
  return info;
}

function resolveExportedFunction(filePath, exportName, cache, visited = new Set()) {
  const key = `${filePath}:${exportName}`;
  if (visited.has(key)) return null;
  visited.add(key);

  const info = parseModuleInfo(filePath, cache);
  const direct = info.functions.get(exportName);
  if (direct) return { filePath, fn: direct };

  const reexported = info.reexports.get(exportName);
  if (reexported) {
    return resolveExportedFunction(reexported.filePath, reexported.importedName, cache, visited);
  }

  for (const starFile of info.starReexports) {
    const found = resolveExportedFunction(starFile, exportName, cache, visited);
    if (found) return found;
  }

  return null;
}

function isCommandNode(value) {
  return Boolean(value && typeof value === 'object' && value.subcommands instanceof Map);
}

function evalScalarValue(expr, env) {
  const node = unwrapExpression(expr);
  if (!node) return undefined;
  if (ts.isStringLiteralLike(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isIdentifier(node)) {
    return env.values.get(node.text);
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      const inner = evalScalarValue(span.expression, env);
      if (inner === undefined) return undefined;
      text += String(inner) + span.literal.text;
    }
    return text;
  }
  if (ts.isBinaryExpression(node) && (
    node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
    || node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken
  )) {
    const left = evalScalarValue(node.left, env);
    const right = evalScalarValue(node.right, env);
    if (left !== undefined && right !== undefined) return left === right;
  }
  if (ts.isConditionalExpression(node)) {
    const cond = evalScalarValue(node.condition, env);
    if (typeof cond === 'boolean') {
      return evalScalarValue(cond ? node.whenTrue : node.whenFalse, env);
    }
  }
  return undefined;
}

function evalStringValues(expr, env) {
  const scalar = evalScalarValue(expr, env);
  if (typeof scalar === 'string') return [scalar];

  const node = unwrapExpression(expr);
  if (node && ts.isConditionalExpression(node)) {
    return [
      ...evalStringValues(node.whenTrue, env),
      ...evalStringValues(node.whenFalse, env),
    ];
  }
  return [];
}

function hasBooleanProperty(expr, propName) {
  const node = unwrapExpression(expr);
  if (!node || !ts.isObjectLiteralExpression(node)) return false;
  for (const prop of node.properties) {
    if (!ts.isPropertyAssignment(prop) || propertyNameText(prop.name) !== propName) continue;
    if (unwrapExpression(prop.initializer)?.kind === ts.SyntaxKind.TrueKeyword) return true;
  }
  return false;
}

function evalCommandExpr(expr, filePath, env, cache) {
  const node = unwrapExpression(expr);
  if (!node) return undefined;

  if (ts.isIdentifier(node)) {
    return env.vars.get(node.text);
  }

  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.map(el => evalCommandExpr(el, filePath, env, cache));
  }

  if (!ts.isCallExpression(node)) return undefined;

  if (ts.isPropertyAccessExpression(node.expression)) {
    const method = node.expression.name.text;
    const recv = evalCommandExpr(node.expression.expression, filePath, env, cache);
    if (!isCommandNode(recv)) {
      for (const arg of node.arguments) {
        evalCommandExpr(arg, filePath, env, cache);
      }
      return undefined;
    }

    if (method === 'command' && node.arguments.length > 0) {
      recv.resolved = true;
      const isDefault = hasBooleanProperty(node.arguments[1], 'isDefault');
      let lastChild;
      for (const spec of evalStringValues(node.arguments[0], env)) {
        const parsed = parseCommandSpec(spec);
        if (!parsed) continue;
        const child = ensureChildCommand(recv, parsed.name);
        child.resolved = true;
        if (isDefault) child.isDefault = true;
        if (parsed.takesArgs) {
          child.takesArgs = true;
          if (child.isDefault) recv.takesArgs = true;
        }
        lastChild = child;
      }
      return lastChild;
    }

    if (method === 'argument' || method === 'addArgument') {
      recv.takesArgs = true;
      if (recv.isDefault && recv.parent) recv.parent.takesArgs = true;
      return recv;
    }

    if (method === 'alias' && node.arguments.length > 0 && recv.parent) {
      for (const aliasName of evalStringValues(node.arguments[0], env)) {
        if (aliasName) recv.parent.subcommands.set(aliasName, recv);
      }
      return recv;
    }

    return recv;
  }

  if (ts.isIdentifier(node.expression)) {
    const fnName = node.expression.text;
    const argResults = node.arguments.map(arg => evalCommandExpr(arg, filePath, env, cache));
    const targetNode = argResults.find(isCommandNode);
    if (targetNode) {
      const info = parseModuleInfo(filePath, cache);
      const localFn = info.functions.get(fnName);
      if (localFn) {
        analyzeFunction(filePath, localFn, targetNode, cache);
      } else {
        const imported = info.imports.get(fnName);
        if (imported) {
          const resolved = resolveExportedFunction(imported.filePath, imported.importedName, cache);
          if (resolved) analyzeFunction(resolved.filePath, resolved.fn, targetNode, cache);
        }
      }
    }
    return targetNode;
  }

  return undefined;
}

function evalIterableItems(expr, filePath, env, cache) {
  const node = unwrapExpression(expr);
  if (!node || !ts.isArrayLiteralExpression(node)) return [];
  return node.elements.map(el => {
    const scalar = evalScalarValue(el, env);
    if (scalar !== undefined) return scalar;
    const cmd = evalCommandExpr(el, filePath, env, cache);
    if (cmd !== undefined) return cmd;
    const unwrapped = unwrapExpression(el);
    if (unwrapped && ts.isArrayLiteralExpression(unwrapped)) {
      return evalIterableItems(unwrapped, filePath, env, cache);
    }
    return undefined;
  });
}

function bindForLoopVariable(initializer, item, childEnv) {
  if (ts.isVariableDeclarationList(initializer)) {
    const decl = initializer.declarations[0];
    if (!decl) return;
    if (ts.isIdentifier(decl.name)) {
      if (isCommandNode(item)) childEnv.vars.set(decl.name.text, item);
      else childEnv.values.set(decl.name.text, item);
    } else if (ts.isArrayBindingPattern(decl.name) && Array.isArray(item)) {
      decl.name.elements.forEach((el, idx) => {
        if (ts.isBindingElement(el) && ts.isIdentifier(el.name)) {
          childEnv.values.set(el.name.text, item[idx]);
        }
      });
    }
  }
}

function analyzeStatements(statements, filePath, env, cache) {
  for (const stmt of statements) {
    if (ts.isBlock(stmt)) {
      analyzeStatements(stmt.statements, filePath, env, cache);
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const cmd = evalCommandExpr(decl.initializer, filePath, env, cache);
        if (isCommandNode(cmd)) {
          env.vars.set(decl.name.text, cmd);
        } else {
          const scalar = evalScalarValue(decl.initializer, env);
          if (scalar !== undefined) env.values.set(decl.name.text, scalar);
        }
      }
      continue;
    }
    if (ts.isExpressionStatement(stmt)) {
      evalCommandExpr(stmt.expression, filePath, env, cache);
      continue;
    }
    if (ts.isForOfStatement(stmt)) {
      const items = evalIterableItems(stmt.expression, filePath, env, cache);
      for (const item of items) {
        const childEnv = {
          vars: new Map(env.vars),
          values: new Map(env.values),
        };
        bindForLoopVariable(stmt.initializer, item, childEnv);
        analyzeStatements([stmt.statement], filePath, childEnv, cache);
      }
      continue;
    }
    if (ts.isIfStatement(stmt)) {
      analyzeStatements([stmt.thenStatement], filePath, env, cache);
      if (stmt.elseStatement) analyzeStatements([stmt.elseStatement], filePath, env, cache);
      continue;
    }
    if (ts.isTryStatement(stmt)) {
      analyzeStatements(stmt.tryBlock.statements, filePath, env, cache);
      if (stmt.catchClause) analyzeStatements(stmt.catchClause.block.statements, filePath, env, cache);
      if (stmt.finallyBlock) analyzeStatements(stmt.finallyBlock.statements, filePath, env, cache);
    }
  }
}

function analyzeFunction(filePath, fn, programNode, cache) {
  if (!fn.body || !ts.isBlock(fn.body)) return;
  const env = { vars: new Map(), values: new Map() };
  const firstParam = fn.parameters[0]?.name;
  if (firstParam && ts.isIdentifier(firstParam)) {
    env.vars.set(firstParam.text, programNode);
  }
  analyzeStatements(fn.body.statements, filePath, env, cache);
}

function extractLoaderTarget(expr) {
  let importSpecifier;
  let exportName;
  const visit = node => {
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 0) {
        const arg = unwrapExpression(node.arguments[0]);
        if (arg && ts.isStringLiteralLike(arg)) importSpecifier = arg.text;
      }
      if (ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'then' && node.arguments.length > 0) {
        const fn = unwrapExpression(node.arguments[0]);
        if (fn && (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) {
          const body = unwrapExpression(fn.body);
          if (body && ts.isPropertyAccessExpression(body)) {
            exportName = body.name.text;
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(expr);
  return importSpecifier && exportName ? { importSpecifier, exportName } : null;
}

function parseRegistryEntries(registrySource) {
  const sourceFile = ts.createSourceFile('command-registry.ts', registrySource, ts.ScriptTarget.Latest, true);
  let commandsArray = null;
  let internalProtocolMap = null;

  const visit = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      if (node.name.text === 'COMMANDS') commandsArray = unwrapExpression(node.initializer);
      if (node.name.text === 'INTERNAL_PROTOCOL_COMMANDS') internalProtocolMap = unwrapExpression(node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);

  if (!commandsArray || !ts.isArrayLiteralExpression(commandsArray)) {
    throw new Error('Could not find COMMANDS array in command registry source');
  }

  const entries = [];
  if (internalProtocolMap && ts.isNewExpression(internalProtocolMap)
      && internalProtocolMap.arguments?.length > 0) {
    const mapEntries = unwrapExpression(internalProtocolMap.arguments[0]);
    if (mapEntries && ts.isArrayLiteralExpression(mapEntries)) {
      for (const element of mapEntries.elements) {
        const pair = unwrapExpression(element);
        if (!pair || !ts.isArrayLiteralExpression(pair) || pair.elements.length === 0) continue;
        const key = unwrapExpression(pair.elements[0]);
        if (key && ts.isStringLiteralLike(key) && key.text.length > 0) {
          const loader = pair.elements[1] ? extractLoaderTarget(pair.elements[1]) : null;
          entries.push({ names: [key.text], loader });
        }
      }
    }
  }

  for (const element of commandsArray.elements) {
    const entry = unwrapExpression(element);
    if (!entry || !ts.isObjectLiteralExpression(entry)) continue;
    const names = [];
    let loader = null;
    for (const property of entry.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const propName = propertyNameText(property.name);
      if (propName === 'names') {
        const namesArray = unwrapExpression(property.initializer);
        if (!namesArray || !ts.isArrayLiteralExpression(namesArray)) continue;
        for (const item of namesArray.elements) {
          const literal = unwrapExpression(item);
          if (literal && ts.isStringLiteralLike(literal) && literal.text.length > 0) {
            names.push(literal.text);
          }
        }
      } else if (propName === 'loader') {
        loader = extractLoaderTarget(property.initializer);
      }
    }
    if (names.length > 0) entries.push({ names, loader });
  }

  return entries;
}

/**
 * Extract all registered top-level command names and aliases from the `COMMANDS`
 * registry source in `apps/cli/src/command-registry.ts`, including internal
 * protocol commands registered through `INTERNAL_PROTOCOL_COMMANDS`.
 */
export function extractRegisteredCommands(registrySource) {
  const registered = new Set();
  for (const entry of parseRegistryEntries(registrySource)) {
    for (const name of entry.names) registered.add(name);
  }
  return registered;
}

/**
 * Extract the full registered CLI command tree (top-level commands and nested
 * subcommands) starting from `apps/cli/src/command-registry.ts` under `root`.
 */
export function extractCommandTree(root) {
  const registryPath = join(root, 'apps/cli/src/command-registry.ts');
  const registrySource = readFileSync(registryPath, 'utf8');
  const entries = parseRegistryEntries(registrySource);
  const rootProgram = createCommandNode('afk');
  const cache = { modules: new Map() };

  for (const entry of entries) {
    for (const name of entry.names) {
      ensureChildCommand(rootProgram, name);
    }
    if (!entry.loader) continue;
    const modulePath = resolveTsModule(registryPath, entry.loader.importSpecifier);
    if (!modulePath) continue;
    const resolved = resolveExportedFunction(modulePath, entry.loader.exportName, cache);
    if (resolved) {
      analyzeFunction(resolved.filePath, resolved.fn, rootProgram, cache);
    }
  }

  return rootProgram.subcommands;
}

function countNewlines(text) {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') count++;
  }
  return count;
}

function hasOddTrailingBackslashes(line) {
  let count = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === '\\'; i--) {
    count++;
  }
  return count % 2 === 1;
}

function stripFrontmatter(lines) {
  if (lines.length === 0 || lines[0].trim() !== '---') return 0;
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed === '---' || trimmed === '...') return i + 1;
  }
  return 0;
}

function extractInlineCodeSpans(text, baseLine) {
  const spans = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`') {
      i++;
      continue;
    }
    let tickCount = 0;
    const openStart = i;
    while (i < text.length && text[i] === '`') {
      tickCount++;
      i++;
    }
    const openEnd = i;

    let closeStart = -1;
    let cursor = openEnd;
    while (cursor < text.length) {
      if (text[cursor] !== '`') {
        cursor++;
        continue;
      }
      const matchStart = cursor;
      let matchCount = 0;
      while (cursor < text.length && text[cursor] === '`') {
        matchCount++;
        cursor++;
      }
      if (matchCount === tickCount) {
        closeStart = matchStart;
        break;
      }
    }

    if (closeStart < 0) continue;

    let content = text.slice(openEnd, closeStart);
    if (content.length >= 2 && content.startsWith(' ') && content.endsWith(' ') && /\S/.test(content)) {
      content = content.slice(1, -1);
    }
    const line = baseLine + countNewlines(text.slice(0, openStart));
    spans.push({ content, line });
    i = closeStart + tickCount;
  }
  return spans;
}

function splitShellSegments(text) {
  const segments = [];
  let current = '';
  let quote = null;
  let inComment = false;

  const pushCurrent = () => {
    const trimmed = current.trim();
    if (trimmed) segments.push(trimmed);
    current = '';
  };

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inComment) {
      if (ch === '\n') {
        inComment = false;
        pushCurrent();
      }
      continue;
    }
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === '\\' && i + 1 < text.length) {
        current += text[++i];
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < text.length) {
      current += ch + text[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '#') {
      const atStart = current.trim() === '';
      const afterSpace = i > 0 && /\s/.test(text[i - 1]);
      const commentBody = i + 1 >= text.length || /\s/.test(text[i + 1]);
      if (atStart || (afterSpace && commentBody)) {
        inComment = true;
        continue;
      }
    }
    if (ch === '\n' || ch === ';' || ch === '(' || ch === ')') {
      pushCurrent();
      continue;
    }
    if (ch === '$' && text[i + 1] === '(') {
      pushCurrent();
      i++;
      continue;
    }
    if ((ch === '&' || ch === '|') && text[i + 1] === ch) {
      pushCurrent();
      i++;
      continue;
    }
    if (ch === '|' || ch === '&') {
      pushCurrent();
      continue;
    }
    current += ch;
  }
  pushCurrent();
  return segments;
}

function tokenizeShell(segment) {
  const tokens = [];
  let current = '';
  let hasToken = false;
  let quote = null;

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < segment.length) {
        current += segment[++i];
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < segment.length) {
      current += segment[++i];
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

function findAfkInvocationTokens(tokens) {
  let i = 0;
  if (tokens[i] === '$') i++;

  while (i < tokens.length) {
    const token = tokens[i];
    if (ENV_ASSIGNMENT_RE.test(token)) {
      i++;
      continue;
    }
    if (token === 'env') {
      i++;
      while (i < tokens.length && (tokens[i].startsWith('-') || ENV_ASSIGNMENT_RE.test(tokens[i]))) {
        i++;
      }
      continue;
    }
    if (SIMPLE_WRAPPERS.has(token)) {
      i++;
      continue;
    }
    if (token === 'npx') {
      i++;
      while (i < tokens.length && tokens[i].startsWith('-')) i++;
      continue;
    }
    if (token === 'pnpm') {
      if (tokens[i + 1] === 'exec' || tokens[i + 1] === 'dlx') {
        i += 2;
        if (tokens[i] === '--') i++;
        continue;
      }
      if (tokens[i + 1] === 'afk') {
        i++;
        continue;
      }
    }
    if (token === 'npm' && tokens[i + 1] === 'exec') {
      i += 2;
      while (i < tokens.length && tokens[i].startsWith('-')) i++;
      continue;
    }
    if (token === 'yarn') {
      if (tokens[i + 1] === 'exec') {
        i += 2;
        if (tokens[i] === '--') i++;
        continue;
      }
      if (tokens[i + 1] === 'afk') {
        i++;
        continue;
      }
    }
    break;
  }

  if (tokens[i] !== 'afk') return null;
  return tokens.slice(i + 1);
}

function extractFromSnippet(snippet, filePath, line, source, invocations) {
  for (const segment of splitShellSegments(snippet)) {
    const tokens = tokenizeShell(segment);
    if (tokens.length === 0) continue;
    const rest = findAfkInvocationTokens(tokens);
    if (!rest || rest.length === 0) continue;

    const command = rest[0];
    if (command.startsWith('-') || PLACEHOLDER_RE.test(command) || !COMMAND_TOKEN_RE.test(command)) {
      continue;
    }

    invocations.push({
      filePath,
      line,
      command,
      args: rest.slice(1),
      raw: segment,
      source,
    });
  }
}

function flushLogicalFenceLines(fenceLines, filePath, invocations) {
  let pending = null;

  const flushPending = () => {
    if (!pending) return;
    extractFromSnippet(pending.text, filePath, pending.startLine, 'fenced', invocations);
    pending = null;
  };

  for (const entry of fenceLines) {
    if (!pending && entry.text.trimStart().startsWith('#')) {
      continue;
    }
    const continued = hasOddTrailingBackslashes(entry.text);
    const body = continued ? entry.text.slice(0, -1) : entry.text;
    if (!pending) {
      pending = { text: body, startLine: entry.line };
    } else {
      pending.text += ` ${body}`;
    }
    if (!continued) {
      flushPending();
    }
  }
  flushPending();
}

/**
 * Extract `afk <command> ...` invocations from inline code spans and shell/plain
 * fenced code blocks in Markdown.
 */
export function extractAfkCommandInvocations(markdown, filePath = '<input>') {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const startIndex = stripFrontmatter(lines);
  const invocations = [];

  let fence = null; // { markerChar, markerLen, lang, lines }
  let proseBuffer = [];
  let proseStartLine = startIndex + 1;

  const flushProse = () => {
    if (proseBuffer.length === 0) return;
    const paragraph = proseBuffer.join('\n');
    for (const span of extractInlineCodeSpans(paragraph, proseStartLine)) {
      extractFromSnippet(span.content.replace(/\n+/g, ' '), filePath, span.line, 'inline', invocations);
    }
    proseBuffer = [];
  };

  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i];
    const lineNum = i + 1;

    if (!fence) {
      const openMatch = line.match(/^ {0,7}(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        flushProse();
        const marker = openMatch[1];
        const lang = openMatch[2].trim().split(/\s+/)[0]?.toLowerCase() ?? '';
        fence = {
          markerChar: marker[0],
          markerLen: marker.length,
          lang,
          lines: [],
        };
        continue;
      }

      if (line.trim() === '') {
        flushProse();
      } else {
        if (proseBuffer.length === 0) proseStartLine = lineNum;
        proseBuffer.push(line);
      }
      continue;
    }

    const closeMatch = line.match(/^ {0,7}(`{3,}|~{3,})\s*$/);
    if (closeMatch && closeMatch[1][0] === fence.markerChar && closeMatch[1].length >= fence.markerLen) {
      if (SHELL_FENCE_LANGS.has(fence.lang)) {
        flushLogicalFenceLines(fence.lines, filePath, invocations);
      }
      fence = null;
      continue;
    }

    fence.lines.push({ text: line, line: lineNum });
  }

  flushProse();
  if (fence && SHELL_FENCE_LANGS.has(fence.lang)) {
    flushLogicalFenceLines(fence.lines, filePath, invocations);
  }

  return invocations;
}

function hasFlag(args, flag) {
  return args.some(arg => {
    const normalized = arg.replace(/^\[+|\]+$/g, '');
    return normalized === flag || normalized.startsWith(`${flag}=`);
  });
}

function matchesCommandPath(tokens, commandPath) {
  if (tokens.length < commandPath.length) return false;
  return commandPath.every((segment, index) => tokens[index] === segment);
}

/**
 * Validate extracted `afk` command invocations against the registered command
 * set or command tree and known-removed/invalid flag combinations.
 */
export function validateCommandInvocations(invocations, registeredCommandsOrTree) {
  const commandTree = registeredCommandsOrTree instanceof Map ? registeredCommandsOrTree : null;
  const allowed = commandTree
    ? new Set(commandTree.keys())
    : registeredCommandsOrTree instanceof Set
      ? registeredCommandsOrTree
      : new Set(registeredCommandsOrTree);
  const violations = [];

  for (const invocation of invocations) {
    if (!allowed.has(invocation.command)) {
      violations.push({
        filePath: invocation.filePath,
        line: invocation.line,
        command: invocation.command,
        raw: invocation.raw,
        message: `Unknown command 'afk ${invocation.command}' (not registered in apps/cli/src/command-registry.ts)`,
      });
      continue;
    }

    const matchedPath = [invocation.command];
    let remaining = invocation.args;
    if (commandTree) {
      let current = commandTree.get(invocation.command);
      let unknownSubcommand = null;
      while (current && current.resolved && current.subcommands.size > 0 && remaining.length > 0) {
        const nextToken = remaining[0];
        if (nextToken.startsWith('-') || PLACEHOLDER_RE.test(nextToken) || !COMMAND_TOKEN_RE.test(nextToken)) {
          break;
        }
        const nextNode = current.subcommands.get(nextToken);
        if (nextNode) {
          matchedPath.push(nextToken);
          current = nextNode;
          remaining = remaining.slice(1);
          continue;
        }
        if (current.takesArgs) {
          break;
        }
        unknownSubcommand = {
          parentPath: matchedPath.join(' '),
          token: nextToken,
        };
        break;
      }

      if (unknownSubcommand) {
        violations.push({
          filePath: invocation.filePath,
          line: invocation.line,
          command: `${unknownSubcommand.parentPath} ${unknownSubcommand.token}`,
          raw: invocation.raw,
          message: `Unknown subcommand 'afk ${unknownSubcommand.parentPath} ${unknownSubcommand.token}' (not registered under 'afk ${unknownSubcommand.parentPath}')`,
        });
        continue;
      }
    }

    const tokens = [invocation.command, ...invocation.args];
    for (const rule of INVALID_COMMAND_COMBINATIONS) {
      if (!matchesCommandPath(tokens, rule.commandPath)) continue;
      if (hasFlag(invocation.args.slice(rule.commandPath.length - 1), rule.flag)) {
        violations.push({
          filePath: invocation.filePath,
          line: invocation.line,
          command: rule.commandPath.join(' '),
          raw: invocation.raw,
          message: rule.reason,
        });
      }
    }
  }

  return violations;
}

function collectMarkdownFiles(dir, prefix, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = `${prefix}/${entry.name}`;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectMarkdownFiles(full, rel, out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(rel);
    }
  }
}

/**
 * Collect the skill, skill reference, and guide Markdown files checked for CLI command drift.
 */
export function collectSkillDocFiles(root) {
  const skillsDir = join(root, 'skills');
  if (!existsSync(skillsDir)) {
    throw new Error(`Missing skills directory under ${root}`);
  }
  const skillDirs = readdirSync(skillsDir)
    .sort()
    .filter(name => {
      const skillDir = join(skillsDir, name);
      return statSync(skillDir).isDirectory() && existsSync(join(skillDir, 'SKILL.md'));
    });

  if (skillDirs.length === 0) {
    throw new Error(`Found 0 skills/*/SKILL.md files under ${root} — discovery is broken, refusing to pass.`);
  }

  const skillFiles = [];
  for (const name of skillDirs) {
    skillFiles.push(`skills/${name}/SKILL.md`);
    collectMarkdownFiles(join(skillsDir, name, 'references'), `skills/${name}/references`, skillFiles);
  }
  if (existsSync(join(skillsDir, 'SKILL-GUIDE.md'))) {
    skillFiles.push('skills/SKILL-GUIDE.md');
  }

  const guideFiles = ['docs/guides/skills.md', 'docs/guides/skills.zh.md'];
  for (const guideFile of guideFiles) {
    if (!existsSync(join(root, guideFile))) {
      throw new Error(`Missing required guide file ${guideFile} under ${root}`);
    }
  }

  return [...skillFiles, ...guideFiles];
}

/**
 * Run the full command-reference validation across the repository rooted at `root`.
 */
export function checkSkillCommands(root) {
  const registryPath = join(root, 'apps/cli/src/command-registry.ts');
  if (!existsSync(registryPath)) {
    throw new Error(`Missing command registry at ${registryPath}`);
  }
  const commandTree = extractCommandTree(root);
  const registeredCommands = new Set(commandTree.keys());
  if (registeredCommands.size === 0) {
    throw new Error(`Extracted 0 commands from ${registryPath} — parser is broken, refusing to pass.`);
  }

  const files = collectSkillDocFiles(root);
  const invocations = files.flatMap(filePath => (
    extractAfkCommandInvocations(readFileSync(join(root, filePath), 'utf8'), filePath)
  ));
  const violations = validateCommandInvocations(invocations, commandTree);

  return { files, registeredCommands, commandTree, invocations, violations };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const repoRoot = process.argv[2]
      ? resolve(process.argv[2])
      : resolve(fileURLToPath(new URL('../', import.meta.url)));
    const { files, invocations, violations } = checkSkillCommands(repoRoot);
    if (violations.length > 0) {
      for (const violation of violations) {
        console.error(`${violation.filePath}:${violation.line}  ${violation.message} (${violation.raw})`);
      }
      console.error(`\nchecked ${files.length} files (${invocations.length} invocations), ${violations.length} invalid`);
      process.exitCode = 1;
    } else {
      console.log(`checked ${files.length} files (${invocations.length} invocations), 0 invalid`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
