import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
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
    command: 'loop',
    flag: '--max-concurrent',
    reason: '`afk loop` does not accept `--max-concurrent` (use `afk schedule --max-concurrent` for multi-item concurrency)',
  },
  {
    command: 'loop',
    flag: '--agent',
    reason: '`afk loop` no longer accepts `--agent` (use `afk run --agent` or manifest-bound execution)',
  },
  {
    command: 'loop',
    flag: '--ext',
    reason: '`afk loop` no longer accepts removed `--ext`',
  },
  {
    command: 'loop',
    flag: '--agent-transport',
    reason: '`afk loop` does not accept `--agent-transport` (use `afk run` or `afk qa`)',
  },
];

function unwrapExpression(node) {
  let current = node;
  while (current && (
    ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current)
    || ts.isParenthesizedExpression(current)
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

/**
 * Extract all registered top-level command names and aliases from the `COMMANDS`
 * registry source in `apps/cli/src/command-registry.ts`, including internal
 * protocol commands registered through `INTERNAL_PROTOCOL_COMMANDS`.
 */
export function extractRegisteredCommands(registrySource) {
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

  const registered = new Set();
  if (internalProtocolMap && ts.isNewExpression(internalProtocolMap)
      && internalProtocolMap.arguments?.length > 0) {
    const entries = unwrapExpression(internalProtocolMap.arguments[0]);
    if (entries && ts.isArrayLiteralExpression(entries)) {
      for (const element of entries.elements) {
        const pair = unwrapExpression(element);
        if (!pair || !ts.isArrayLiteralExpression(pair) || pair.elements.length === 0) continue;
        const key = unwrapExpression(pair.elements[0]);
        if (key && ts.isStringLiteralLike(key) && key.text.length > 0) registered.add(key.text);
      }
    }
  }
  for (const element of commandsArray.elements) {
    const entry = unwrapExpression(element);
    if (!entry || !ts.isObjectLiteralExpression(entry)) continue;
    for (const property of entry.properties) {
      if (!ts.isPropertyAssignment(property) || propertyNameText(property.name) !== 'names') continue;
      const namesArray = unwrapExpression(property.initializer);
      if (!namesArray || !ts.isArrayLiteralExpression(namesArray)) continue;
      for (const item of namesArray.elements) {
        const literal = unwrapExpression(item);
        if (literal && ts.isStringLiteralLike(literal) && literal.text.length > 0) {
          registered.add(literal.text);
        }
      }
    }
  }
  return registered;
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

/**
 * Validate extracted `afk` command invocations against the registered command
 * set and known-removed/invalid legacy flag combinations.
 */
export function validateCommandInvocations(invocations, registeredCommands) {
  const allowed = registeredCommands instanceof Set ? registeredCommands : new Set(registeredCommands);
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

    for (const rule of INVALID_COMMAND_COMBINATIONS) {
      if (invocation.command !== rule.command) continue;
      if (hasFlag(invocation.args, rule.flag)) {
        violations.push({
          filePath: invocation.filePath,
          line: invocation.line,
          command: invocation.command,
          raw: invocation.raw,
          message: rule.reason,
        });
      }
    }
  }

  return violations;
}

/**
 * Collect the skill and guide Markdown files checked for CLI command drift.
 */
export function collectSkillDocFiles(root) {
  const skillsDir = join(root, 'skills');
  if (!existsSync(skillsDir)) {
    throw new Error(`Missing skills directory under ${root}`);
  }
  const skillFiles = readdirSync(skillsDir)
    .sort()
    .filter(name => {
      const skillDir = join(skillsDir, name);
      return statSync(skillDir).isDirectory() && existsSync(join(skillDir, 'SKILL.md'));
    })
    .map(name => `skills/${name}/SKILL.md`);

  if (skillFiles.length === 0) {
    throw new Error(`Found 0 skills/*/SKILL.md files under ${root} — discovery is broken, refusing to pass.`);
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
  const registeredCommands = extractRegisteredCommands(readFileSync(registryPath, 'utf8'));
  if (registeredCommands.size === 0) {
    throw new Error(`Extracted 0 commands from ${registryPath} — parser is broken, refusing to pass.`);
  }

  const files = collectSkillDocFiles(root);
  const invocations = files.flatMap(filePath => (
    extractAfkCommandInvocations(readFileSync(join(root, filePath), 'utf8'), filePath)
  ));
  const violations = validateCommandInvocations(invocations, registeredCommands);

  return { files, registeredCommands, invocations, violations };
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
