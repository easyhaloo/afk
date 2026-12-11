import { createHash } from 'node:crypto';
import {
  canonicalProjectKey,
  gitLabProjectHost,
  parseCanonicalProject,
  parseWorkItemId,
} from '../work-item/identity.js';
import type { GlobalWorkItem } from '../work-item/types.js';
import { parseThreeFieldAC } from '../tracker/ac.js';
import { prdBaselineForParent } from './prd-baseline.js';

export interface PrdE2eDeclaration {
  mode: 'local' | 'staging';
  localConfigured?: boolean;
  stagingConfigured?: boolean;
}

export type PrdEntryCheckName =
  | 'identity_baseline'
  | 'authorization'
  | 'requirement_ids'
  | 'decomposition_coverage'
  | 'slice_dor'
  | 'e2e_declaration';

export type PrdEntryCheckStatus = 'passed' | 'failed' | 'deferred';

export interface PrdEntryCheckItem {
  check: PrdEntryCheckName;
  status: PrdEntryCheckStatus;
  message: string;
  details?: string[];
}

export interface PrdSliceDorViolation {
  workItemId: string;
  reasons: string[];
}

export interface PrdEntryCheckReport {
  prdId: string;
  passed: boolean;
  canExecuteSlices: boolean;
  baselineBranch?: string;
  prdFrIds: string[];
  prdAcIds: string[];
  uncoveredFrIds: string[];
  danglingTraceIds: string[];
  sliceDorViolations: PrdSliceDorViolation[];
  e2eDeclarationStatus: 'valid' | 'deferred' | 'invalid';
  checks: PrdEntryCheckItem[];
}

export interface EvaluatePrdEntryContractInput {
  prd: GlobalWorkItem;
  slices: GlobalWorkItem[];
  e2eConfig?: PrdE2eDeclaration;
  now?: Date;
  knownIds?: readonly string[];
  knownItems?: readonly GlobalWorkItem[];
}

const FR_ID_PATTERN = /\bFR-\d{3}\b/g;
const AC_ID_PATTERN = /\bAC-\d{3}\b/g;
const PLACEHOLDER_WORD_PATTERN = /\b(?:TBD|TODO|Unknown|Proposed)\b|待确认|未确认|待定/gi;
const ANGLE_PLACEHOLDER_PATTERN = /<\S(?:[^>\n]*\S)?>/g;
const AUTHORIZATION_COMMENT_PATTERN = /<!--\s*afk:prd-authorization\b([\s\S]*?)-->/gi;
const LIFECYCLE_COMMENT_PATTERN = /<!--\s*afk:prd-lifecycle\s+[\s\S]*?-->/gi;
const ALLOWED_SLICE_EVIDENCE_TYPES = new Set(['test', 'curl', 'log', 'manual', 'none']);
const COMMAND_EVIDENCE_TYPES = new Set(['test', 'curl', 'log']);

interface ParsedAuthorizationMarker {
  status?: unknown;
  prdBodyDigest?: unknown;
  requirementIds?: unknown;
}

interface FenceState {
  marker: '`' | '~';
  length: number;
}

function nextFenceState(line: string, current: FenceState | null): { state: FenceState | null; toggled: boolean } {
  const match = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) return { state: current, toggled: false };
  const fence = match[1];
  const rest = match[2];
  const marker = fence[0] as '`' | '~';
  if (!current) {
    if (marker === '`' && rest.includes('`')) return { state: null, toggled: false };
    return { state: { marker, length: fence.length }, toggled: true };
  }
  if (marker === current.marker && fence.length >= current.length && /^\s*$/.test(rest)) {
    return { state: null, toggled: true };
  }
  return { state: current, toggled: false };
}

export function stripFencedCodeBlocks(text: string): string {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const kept: string[] = [];
  let fence: FenceState | null = null;
  for (const line of lines) {
    const transition = nextFenceState(line, fence);
    fence = transition.state;
    if (transition.toggled || fence !== null) continue;
    kept.push(line);
  }
  return kept.join('\n');
}

function stripAuthorizationSectionLines(lines: string[]): string[] {
  const kept: string[] = [];
  let fence: FenceState | null = null;
  let inAuthSectionLevel: number | null = null;

  for (const line of lines) {
    const transition = nextFenceState(line, fence);
    fence = transition.state;
    if (fence !== null || transition.toggled) {
      if (inAuthSectionLevel === null) kept.push(line);
      continue;
    }

    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2].trim().toLowerCase();
      if (title === 'authorization') {
        inAuthSectionLevel = level;
        continue;
      }
      if (inAuthSectionLevel !== null && level <= inAuthSectionLevel) {
        inAuthSectionLevel = null;
      }
    }

    if (inAuthSectionLevel !== null) continue;
    kept.push(line);
  }

  return kept;
}

export function transformOutsideCodeBlocks(text: string, transform: (chunk: string) => string): string {
  const normalized = text.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const result: string[] = [];
  let outsideBuffer: string[] = [];
  let fence: FenceState | null = null;

  const flushOutside = () => {
    if (!outsideBuffer.length) return;
    result.push(transform(outsideBuffer.join('\n')));
    outsideBuffer = [];
  };

  for (const line of lines) {
    const transition = nextFenceState(line, fence);
    if (transition.toggled && transition.state !== null) {
      flushOutside();
      fence = transition.state;
      result.push(line);
      continue;
    }
    if (transition.toggled && transition.state === null) {
      fence = null;
      result.push(line);
      continue;
    }
    fence = transition.state;
    if (fence !== null) {
      result.push(line);
    } else {
      outsideBuffer.push(line);
    }
  }
  flushOutside();

  return result.join('\n');
}

/**
 * Remove structured PRD authorization blocks (`<!-- afk:prd-authorization ... -->`
 * and `## Authorization` sections) and PRD lifecycle metadata comments
 * (`<!-- afk:prd-lifecycle ... -->`) outside fenced code blocks and normalize
 * CRLF and redundant blank lines.
 */
export function stripPrdAuthorizationBlock(description: string): string {
  const withoutComments = transformOutsideCodeBlocks(description, chunk =>
    chunk
      .replace(AUTHORIZATION_COMMENT_PATTERN, '')
      .replace(LIFECYCLE_COMMENT_PATTERN, ''),
  );
  const withoutSection = stripAuthorizationSectionLines(withoutComments.split('\n')).join('\n');
  return withoutSection.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Compute the canonical SHA-256 hex digest of a PRD body excluding its
 * authorization block, with CRLF, trailing line whitespace, and excess blank
 * lines normalized.
 */
export function computePrdBodyDigest(description: string): string {
  const stripped = stripPrdAuthorizationBlock(description);
  const canonical = stripped
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function unquoteScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('`') && trimmed.endsWith('`')) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function parseAuthorizationSectionFields(lines: string[]): ParsedAuthorizationMarker {
  const parsed: ParsedAuthorizationMarker = {};
  let collectingRequirementIds = false;
  const collectedIds: string[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (collectingRequirementIds) {
      const bulletItem = /^[-*]\s+(.+)$/.exec(trimmed);
      if (bulletItem && !bulletItem[1].includes(':')) {
        collectedIds.push(unquoteScalar(bulletItem[1]));
        continue;
      }
      collectingRequirementIds = false;
    }

    const kv = /^(?:[-*]\s+)?(?:\*\*|__|`)?([A-Za-z][A-Za-z0-9 _-]*)(?:\*\*|__|`)?\s*:\s*(.*)$/.exec(trimmed);
    if (!kv) continue;
    const rawKey = kv[1].trim().toLowerCase().replace(/[\s_-]+/g, '');
    const rawValue = kv[2].trim();

    if (rawKey === 'status') {
      parsed.status = unquoteScalar(rawValue).toLowerCase();
    } else if (rawKey === 'prdbodydigest' || rawKey === 'bodydigest') {
      parsed.prdBodyDigest = unquoteScalar(rawValue);
    } else if (rawKey === 'requirementids') {
      if (!rawValue) {
        collectingRequirementIds = true;
      } else if (rawValue.startsWith('[')) {
        try {
          parsed.requirementIds = JSON.parse(rawValue);
        } catch {
          parsed.requirementIds = rawValue
            .slice(1, rawValue.endsWith(']') ? -1 : undefined)
            .split(',')
            .map(entry => unquoteScalar(entry))
            .filter(Boolean);
        }
      } else {
        parsed.requirementIds = rawValue
          .split(/[,\s]+/)
          .map(entry => unquoteScalar(entry))
          .filter(Boolean);
      }
    }
  }

  if (collectingRequirementIds || (collectedIds.length > 0 && parsed.requirementIds === undefined)) {
    parsed.requirementIds = collectedIds;
  }

  return parsed;
}

function parseAuthorizationDeclarations(description: string): {
  declarations: ParsedAuthorizationMarker[];
  parseError?: string;
} {
  const outsideCode = stripFencedCodeBlocks(description);
  const declarations: ParsedAuthorizationMarker[] = [];

  for (const match of outsideCode.matchAll(AUTHORIZATION_COMMENT_PATTERN)) {
    const rawJson = match[1].trim();
    try {
      const value = JSON.parse(rawJson) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return { declarations, parseError: 'PRD authorization marker JSON must be an object' };
      }
      const record = value as ParsedAuthorizationMarker;
      declarations.push({
        status: typeof record.status === 'string' ? record.status.trim().toLowerCase() : record.status,
        prdBodyDigest: record.prdBodyDigest,
        requirementIds: record.requirementIds,
      });
    } catch (error) {
      return {
        declarations,
        parseError: `PRD authorization marker contains invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  const lines = outsideCode.split('\n');
  let activeLevel: number | null = null;
  let sectionLines: string[] = [];

  const flushSection = () => {
    if (activeLevel === null) return;
    declarations.push(parseAuthorizationSectionFields(sectionLines));
    activeLevel = null;
    sectionLines = [];
  };

  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2].trim().toLowerCase();
      if (title === 'authorization') {
        flushSection();
        activeLevel = level;
        continue;
      }
      if (activeLevel !== null && level <= activeLevel) {
        flushSection();
      }
    }
    if (activeLevel !== null) {
      sectionLines.push(line);
    }
  }
  flushSection();

  return { declarations };
}

function sortedUnique(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function stripHtmlCommentsAndMarkdownLinksForAngleCheck(text: string): string {
  return text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\]\(<[^>\n]+>\)/g, ']()')
    .replace(/<(?:https?|ftp|mailto):[^>\s]+>/gi, '')
    .replace(/<[^\s<>]+@[^\s<>]+\.[^\s<>]+>/g, '')
    .replace(/<br\s*\/?>/gi, '');
}

/**
 * Extract sorted, unique FR-### and AC-### identifiers declared in a PRD body,
 * excluding authorization/lifecycle markers and fenced code blocks.
 */
export function extractPrdRequirementIds(description: string): { frIds: string[]; acIds: string[] } {
  const withoutAuth = stripPrdAuthorizationBlock(description);
  const outsideCode = stripFencedCodeBlocks(withoutAuth);

  return {
    frIds: sortedUnique(outsideCode.match(FR_ID_PATTERN) ?? []),
    acIds: sortedUnique(outsideCode.match(AC_ID_PATTERN) ?? []),
  };
}

function analyzePrdRequirements(description: string): {
  prdFrIds: string[];
  prdAcIds: string[];
  duplicateDefinitions: string[];
  placeholders: string[];
} {
  const withoutAuth = stripPrdAuthorizationBlock(description);
  const outsideCode = stripFencedCodeBlocks(withoutAuth);
  const { frIds: prdFrIds, acIds: prdAcIds } = extractPrdRequirementIds(description);

  const definitionCounts = new Map<string, number>();
  const recordDefinition = (id: string) => {
    definitionCounts.set(id, (definitionCounts.get(id) ?? 0) + 1);
  };

  let inTraceabilityLevel: number | null = null;
  for (const line of outsideCode.split('\n')) {
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2].trim().toLowerCase();
      if (/traceability/.test(title)) {
        inTraceabilityLevel = level;
        continue;
      }
      if (inTraceabilityLevel !== null && level <= inTraceabilityLevel) {
        inTraceabilityLevel = null;
      }

      const headingDef = /^((?:FR|AC)-\d{3})(?:\s*[:\-–—.]|\s+|$)/.exec(heading[2].trim());
      if (headingDef && inTraceabilityLevel === null) {
        recordDefinition(headingDef[1]);
      }
      continue;
    }

    if (inTraceabilityLevel !== null) continue;

    const trimmed = line.trim();
    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      const cells = trimmed
        .slice(1, -1)
        .split('|')
        .map(cell => cell.trim());
      if (cells.length > 0 && cells.every(cell => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, '')))) {
        continue;
      }
      const firstCellMatch = /^(?:\*\*|__|`)?((?:FR|AC)-\d{3})(?:\*\*|__|`)?(?:\s*[:\-–—].*)?$/.exec(
        cells[0] ?? '',
      );
      if (firstCellMatch) {
        recordDefinition(firstCellMatch[1]);
      }
      const restCellsStart = firstCellMatch ? 1 : 0;
      for (const cell of cells.slice(restCellsStart)) {
        for (const match of cell.matchAll(/(?:^|[^A-Za-z0-9_-])(?:\*\*|__|`)?((?:FR|AC)-\d{3})(?:\*\*|__|`)?\s*:/g)) {
          recordDefinition(match[1]);
        }
      }
      continue;
    }

    for (const match of line.matchAll(/(?:^|[^A-Za-z0-9_-])(?:\*\*|__|`)?((?:FR|AC)-\d{3})(?:\*\*|__|`)?\s*:/g)) {
      recordDefinition(match[1]);
    }
  }

  const duplicateDefinitions = [...definitionCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id, count]) => `${id} (defined ${count} times)`)
    .sort();

  const placeholderMatches = new Set<string>();
  for (const match of outsideCode.matchAll(PLACEHOLDER_WORD_PATTERN)) {
    placeholderMatches.add(match[0]);
  }
  const angleText = stripHtmlCommentsAndMarkdownLinksForAngleCheck(outsideCode);
  for (const match of angleText.matchAll(ANGLE_PLACEHOLDER_PATTERN)) {
    placeholderMatches.add(match[0]);
  }

  return {
    prdFrIds,
    prdAcIds,
    duplicateDefinitions,
    placeholders: [...placeholderMatches].sort(),
  };
}

export function extractSliceTraceIds(description: string | undefined): { frIds: string[]; acIds: string[] } {
  const outsideCode = stripFencedCodeBlocks(description ?? '');
  const lines = outsideCode.split('\n');
  const traceChunks: string[] = [];
  let inTraceabilityLevel: number | null = null;

  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2].trim().toLowerCase();
      if (/traceability/.test(title)) {
        inTraceabilityLevel = level;
        continue;
      }
      if (inTraceabilityLevel !== null && level <= inTraceabilityLevel) {
        inTraceabilityLevel = null;
      }
    }

    if (inTraceabilityLevel !== null) {
      traceChunks.push(line);
      continue;
    }

    if (/^\s*(?:[-*]\s+)?(?:\*\*|__|`)?Traces(?:\*\*|__|`)?\s*:/i.test(line)) {
      traceChunks.push(line);
    }
  }

  const combined = traceChunks.join('\n');
  return {
    frIds: sortedUnique(combined.match(FR_ID_PATTERN) ?? []),
    acIds: sortedUnique(combined.match(AC_ID_PATTERN) ?? []),
  };
}

function extractSliceAcLines(description: string): string[] {
  const outsideCode = stripFencedCodeBlocks(description);
  const lines = outsideCode.split('\n');
  const sectionLines: string[] = [];
  let hasAcSection = false;
  let inAcSectionLevel: number | null = null;

  for (const line of lines) {
    const heading = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const title = heading[2].trim().toLowerCase();
      if (/^(?:ac|acceptance criteria)(?:\s*\([^)]+\))?$/i.test(title)) {
        hasAcSection = true;
        inAcSectionLevel = level;
        continue;
      }
      if (inAcSectionLevel !== null && level <= inAcSectionLevel) {
        inAcSectionLevel = null;
      }
    }
    if (inAcSectionLevel !== null) {
      sectionLines.push(line);
    }
  }

  const targetLines = hasAcSection ? sectionLines : lines;
  const acRawLines: string[] = [];
  for (const line of targetLines) {
    const checkbox = /^[-*]\s+\[\s\]\s+(.+)$/.exec(line.trim());
    if (checkbox) {
      acRawLines.push(checkbox[1].trim());
    }
  }
  return acRawLines;
}

function isPlaceholderCheckCommand(command: string): boolean {
  const trimmed = command.trim().replace(/^`([\s\S]*)`$/, '$1').trim();
  if (!trimmed) return true;
  if (PLACEHOLDER_WORD_PATTERN.test(trimmed)) {
    PLACEHOLDER_WORD_PATTERN.lastIndex = 0;
    return true;
  }
  PLACEHOLDER_WORD_PATTERN.lastIndex = 0;
  if (/^<\S(?:[^>\n]*\S)?>$/.test(trimmed)) return true;

  const unwrapped = trimmed
    .replace(/^\(\s*([\s\S]*?)\s*\)$/, '$1')
    .trim();

  if (/^(?:true|:|exit\s+0)$/i.test(unwrapped)) return true;
  if (/^(?:echo|printf)(?:\s+[^|;&<>]*)?$/i.test(unwrapped)) return true;
  if (/\|\|\s*(?:true|:|exit\s+0)\s*$/i.test(unwrapped)) return true;
  if (/^n\/?a$/i.test(unwrapped)) return true;

  return false;
}

// Synchronous mirror of `findDependencyCycle` from `./graph.js` so `evaluatePrdEntryContract`
// remains pure and synchronous over the in-memory item map.
function findSyncDependencyCycle(
  target: string,
  dependencies: readonly string[],
  read: (id: string) => readonly string[],
): string | undefined {
  const seen = new Set<string>();
  const pending = [...dependencies];
  while (pending.length) {
    const current = pending.pop();
    if (!current) break;
    if (current === target) return current;
    if (seen.has(current)) continue;
    seen.add(current);
    for (const next of read(current)) pending.push(next);
  }
  return undefined;
}

function validateSliceRepositoryBinding(slice: GlobalWorkItem): string[] {
  const reasons: string[] = [];
  let parsedId: ReturnType<typeof parseWorkItemId> | undefined;
  try {
    parsedId = parseWorkItemId(slice.id);
  } catch (error) {
    reasons.push(`invalid canonical work item ID '${slice.id}': ${error instanceof Error ? error.message : String(error)}`);
  }

  if (!slice.project || !slice.project.platform || !slice.project.projectKey) {
    reasons.push('target repository project binding is missing platform or projectKey');
    return reasons;
  }

  try {
    const canonical = parseCanonicalProject(`${slice.project.platform}:${slice.project.projectKey}`);
    const derivedKey = canonicalProjectKey(
      canonical.platform,
      canonical.projectKey,
      slice.project.providerHost ?? gitLabProjectHost(canonical.projectKey),
    );
    if (derivedKey !== slice.project.projectKey) {
      reasons.push(`target projectKey '${slice.project.projectKey}' is not canonical (expected '${derivedKey}')`);
    }
  } catch (error) {
    reasons.push(`invalid target repository project binding: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (
    parsedId &&
    (parsedId.platform !== slice.project.platform || parsedId.projectKey !== slice.project.projectKey)
  ) {
    reasons.push(
      `work item ID '${slice.id}' does not match bound project '${slice.project.platform}:${slice.project.projectKey}'`,
    );
  }

  return reasons;
}

function parseBodyE2eMode(description: string): { modes: string[] } {
  const outsideCode = stripFencedCodeBlocks(stripPrdAuthorizationBlock(description));
  const modes: string[] = [];

  for (const line of outsideCode.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('|') && trimmed.endsWith('|')) {
      const cells = trimmed
        .slice(1, -1)
        .split('|')
        .map(cell => cell.trim());
      if (cells.length >= 2) {
        const label = unquoteScalar(cells[0].replace(/\*\*|__/g, '')).toLowerCase();
        if (label === 'e2emode' || label === 'e2e mode' || label === 'e2e_mode') {
          modes.push(unquoteScalar(cells[1]).toLowerCase());
        }
      }
      continue;
    }

    const kv = /^(?:[-*]\s+)?(?:\*\*|__|`)?(?:e2eMode|e2e[_ ]mode)(?:\*\*|__|`)?\s*:\s*(.*)$/i.exec(trimmed);
    if (kv) {
      modes.push(unquoteScalar(kv[1]).toLowerCase());
    }
  }

  return { modes };
}

function evaluateIdentityBaseline(prd: GlobalWorkItem): {
  check: PrdEntryCheckItem;
  baselineBranch?: string;
} {
  const errors: string[] = [];
  if (prd.kind !== 'prd') {
    errors.push(`PRD work item must have kind 'prd' (got '${prd.kind ?? 'undefined'}')`);
  }
  try {
    parseWorkItemId(prd.id);
  } catch (error) {
    errors.push(`PRD ID is not canonical: ${error instanceof Error ? error.message : String(error)}`);
  }

  let baselineBranch: string | undefined;
  if (prd.kind === 'prd') {
    try {
      baselineBranch = prdBaselineForParent(prd);
      if (!baselineBranch) {
        errors.push('PRD baseline branch could not be resolved');
      }
    } catch (error) {
      errors.push(`PRD baseline branch declaration is invalid: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (errors.length > 0) {
    return {
      check: {
        check: 'identity_baseline',
        status: 'failed',
        message: errors[0],
        details: errors,
      },
    };
  }

  return {
    baselineBranch,
    check: {
      check: 'identity_baseline',
      status: 'passed',
      message: `PRD identity and baseline branch resolved (${baselineBranch})`,
    },
  };
}

function evaluateAuthorization(
  prd: GlobalWorkItem,
  prdFrIds: readonly string[],
  prdAcIds: readonly string[],
): PrdEntryCheckItem {
  const description = prd.description ?? '';
  const { declarations, parseError } = parseAuthorizationDeclarations(description);
  if (parseError) {
    return {
      check: 'authorization',
      status: 'failed',
      message: parseError,
    };
  }
  if (declarations.length === 0) {
    return {
      check: 'authorization',
      status: 'failed',
      message: 'PRD authorization marker is missing',
    };
  }
  if (declarations.length > 1) {
    return {
      check: 'authorization',
      status: 'failed',
      message: 'PRD contains multiple authorization markers',
    };
  }

  const declaration = declarations[0];
  if (declaration.status === 'revoked') {
    return {
      check: 'authorization',
      status: 'failed',
      message: 'PRD authorization has been revoked',
    };
  }
  if (declaration.status !== 'authorized') {
    return {
      check: 'authorization',
      status: 'failed',
      message: `PRD authorization status must be 'authorized' (got '${String(declaration.status ?? '')}')`,
    };
  }

  if (typeof declaration.prdBodyDigest !== 'string' || !/^[a-f0-9]{64}$/i.test(declaration.prdBodyDigest)) {
    return {
      check: 'authorization',
      status: 'failed',
      message: 'PRD authorization is missing a valid SHA-256 prdBodyDigest',
    };
  }

  const expectedDigest = computePrdBodyDigest(description);
  if (declaration.prdBodyDigest.toLowerCase() !== expectedDigest) {
    return {
      check: 'authorization',
      status: 'failed',
      message: 'PRD body digest mismatch: PRD changed after authorization',
      details: [`expected=${expectedDigest}`, `actual=${declaration.prdBodyDigest}`],
    };
  }

  if (declaration.requirementIds !== undefined) {
    if (
      !Array.isArray(declaration.requirementIds) ||
      declaration.requirementIds.some(id => typeof id !== 'string' || !id.trim())
    ) {
      return {
        check: 'authorization',
        status: 'failed',
        message: 'PRD authorization requirementIds must be an array of requirement IDs',
      };
    }
    const authorizedSet = new Set(declaration.requirementIds);
    const prdFrSet = new Set(prdFrIds);
    const prdAcSet = new Set(prdAcIds);
    const unapprovedFrs = prdFrIds.filter(id => !authorizedSet.has(id));
    const unknownAuthorizedIds = declaration.requirementIds.filter(id => !prdFrSet.has(id) && !prdAcSet.has(id));
    if (unapprovedFrs.length > 0 || unknownAuthorizedIds.length > 0) {
      const details: string[] = [];
      if (unapprovedFrs.length > 0) details.push(`unapproved FRs: ${unapprovedFrs.join(', ')}`);
      if (unknownAuthorizedIds.length > 0) details.push(`unknown authorized IDs: ${unknownAuthorizedIds.join(', ')}`);
      return {
        check: 'authorization',
        status: 'failed',
        message: 'PRD authorization requirementIds do not match PRD requirements',
        details,
      };
    }
  }

  return {
    check: 'authorization',
    status: 'passed',
    message: 'PRD authorization verified against canonical body digest',
  };
}

function evaluateRequirementIds(description: string): {
  check: PrdEntryCheckItem;
  prdFrIds: string[];
  prdAcIds: string[];
} {
  const analysis = analyzePrdRequirements(description);
  const errors: string[] = [];

  if (analysis.prdFrIds.length === 0) {
    errors.push('PRD must declare at least one FR-### functional requirement ID');
  }
  if (analysis.prdAcIds.length === 0) {
    errors.push('PRD must declare at least one AC-### acceptance criterion ID');
  }
  if (analysis.duplicateDefinitions.length > 0) {
    errors.push(`duplicate requirement/criterion definitions: ${analysis.duplicateDefinitions.join(', ')}`);
  }
  if (analysis.placeholders.length > 0) {
    errors.push(`unresolved placeholders remain in PRD: ${analysis.placeholders.join(', ')}`);
  }

  if (errors.length > 0) {
    return {
      prdFrIds: analysis.prdFrIds,
      prdAcIds: analysis.prdAcIds,
      check: {
        check: 'requirement_ids',
        status: 'failed',
        message: errors[0],
        details: errors,
      },
    };
  }

  return {
    prdFrIds: analysis.prdFrIds,
    prdAcIds: analysis.prdAcIds,
    check: {
      check: 'requirement_ids',
      status: 'passed',
      message: `Verified ${analysis.prdFrIds.length} FR ID(s) and ${analysis.prdAcIds.length} AC ID(s)`,
    },
  };
}

function evaluateDecompositionCoverage(
  slices: readonly GlobalWorkItem[],
  prdFrIds: readonly string[],
  prdAcIds: readonly string[],
): {
  check: PrdEntryCheckItem;
  uncoveredFrIds: string[];
  danglingTraceIds: string[];
} {
  const prdFrSet = new Set(prdFrIds);
  const prdAcSet = new Set(prdAcIds);
  const coveredFrs = new Set<string>();
  const dangling = new Set<string>();

  for (const slice of slices) {
    const traces = extractSliceTraceIds(slice.description);
    for (const frId of traces.frIds) {
      if (prdFrSet.has(frId)) coveredFrs.add(frId);
      else dangling.add(frId);
    }
    for (const acId of traces.acIds) {
      if (!prdAcSet.has(acId)) dangling.add(acId);
    }
  }

  const uncoveredFrIds = prdFrIds.filter(id => !coveredFrs.has(id));
  const danglingTraceIds = [...dangling].sort();
  const errors: string[] = [];

  if (slices.length === 0) {
    errors.push('PRD has no decomposed implementation slices');
  }
  if (uncoveredFrIds.length > 0) {
    errors.push(`uncovered PRD functional requirements: ${uncoveredFrIds.join(', ')}`);
  }
  if (danglingTraceIds.length > 0) {
    errors.push(`slices reference unknown PRD IDs: ${danglingTraceIds.join(', ')}`);
  }

  if (errors.length > 0) {
    return {
      uncoveredFrIds,
      danglingTraceIds,
      check: {
        check: 'decomposition_coverage',
        status: 'failed',
        message: errors[0],
        details: errors,
      },
    };
  }

  return {
    uncoveredFrIds,
    danglingTraceIds,
    check: {
      check: 'decomposition_coverage',
      status: 'passed',
      message: `All ${prdFrIds.length} FR ID(s) covered across ${slices.length} slice(s)`,
    },
  };
}

function evaluateSliceDor(
  prd: GlobalWorkItem,
  slices: readonly GlobalWorkItem[],
  knownIds: readonly string[] | undefined,
  knownItems: readonly GlobalWorkItem[] | undefined,
): {
  check: PrdEntryCheckItem;
  sliceDorViolations: PrdSliceDorViolation[];
} {
  const knownIdSet = new Set<string>([
    prd.id,
    ...slices.map(slice => slice.id),
    ...(knownIds ?? []),
    ...(knownItems ?? []).map(item => item.id),
  ]);
  const depsById = new Map<string, readonly string[]>();
  for (const item of knownItems ?? []) {
    depsById.set(item.id, item.dependsOn);
  }
  depsById.set(prd.id, prd.dependsOn);
  for (const slice of slices) {
    depsById.set(slice.id, slice.dependsOn);
  }

  const sliceDorViolations: PrdSliceDorViolation[] = [];

  for (const slice of slices) {
    const reasons: string[] = [];

    const acLines = extractSliceAcLines(slice.description ?? '');
    let validAcCount = 0;
    for (const raw of acLines) {
      const normalizedRaw = /\s+--$/.test(raw) ? `${raw} ` : raw;
      const parsed = parseThreeFieldAC(normalizedRaw);
      if (!parsed) {
        reasons.push(`AC line is missing valid '-- <evidence_type> -- <check_command>' format: '${raw}'`);
        continue;
      }
      if (!ALLOWED_SLICE_EVIDENCE_TYPES.has(parsed.evidenceType)) {
        reasons.push(
          `AC line uses unsupported evidence_type '${parsed.evidenceType}' (expected test, curl, log, manual, or none): '${raw}'`,
        );
        continue;
      }
      if (COMMAND_EVIDENCE_TYPES.has(parsed.evidenceType)) {
        if (!parsed.checkCommand.trim()) {
          reasons.push(`AC line with evidence_type '${parsed.evidenceType}' must provide a non-empty check_command: '${raw}'`);
          continue;
        }
        if (isPlaceholderCheckCommand(parsed.checkCommand)) {
          reasons.push(`AC line uses an always-pass placeholder check_command '${parsed.checkCommand}': '${raw}'`);
          continue;
        }
      }
      validAcCount += 1;
    }

    if (validAcCount === 0) {
      reasons.push(
        'missing at least one machine-checkable acceptance criterion (- [ ] <text> -- <evidence_type> -- <check_command>)',
      );
    }

    for (const dep of slice.dependsOn) {
      if (!knownIdSet.has(dep)) {
        reasons.push(`dependsOn references unknown work item '${dep}'`);
      }
    }

    const cycle = findSyncDependencyCycle(slice.id, slice.dependsOn, id => depsById.get(id) ?? []);
    if (cycle) {
      reasons.push(`dependency cycle involving '${slice.id}'`);
    }

    reasons.push(...validateSliceRepositoryBinding(slice));

    if (reasons.length > 0) {
      sliceDorViolations.push({ workItemId: slice.id, reasons });
    }
  }

  if (sliceDorViolations.length > 0) {
    const details = sliceDorViolations.map(
      violation => `${violation.workItemId}: ${violation.reasons.join('; ')}`,
    );
    return {
      sliceDorViolations,
      check: {
        check: 'slice_dor',
        status: 'failed',
        message: `${sliceDorViolations.length} slice(s) failed Definition of Ready`,
        details,
      },
    };
  }

  return {
    sliceDorViolations,
    check: {
      check: 'slice_dor',
      status: 'passed',
      message: `All ${slices.length} slice(s) satisfy Definition of Ready`,
    },
  };
}

export function evaluateE2eDeclaration(
  description: string,
  e2eConfig?: PrdE2eDeclaration,
): {
  check: PrdEntryCheckItem;
  e2eDeclarationStatus: 'valid' | 'deferred' | 'invalid';
  e2eMode?: 'local' | 'staging';
} {
  const { modes } = parseBodyE2eMode(description);
  const distinctBodyModes = [...new Set(modes)];

  if (distinctBodyModes.length > 1) {
    return {
      e2eDeclarationStatus: 'invalid',
      check: {
        check: 'e2e_declaration',
        status: 'failed',
        message: `conflicting E2E mode declarations in PRD body: ${distinctBodyModes.join(', ')}`,
      },
    };
  }

  const bodyMode = distinctBodyModes[0];
  if (bodyMode !== undefined && bodyMode !== 'local' && bodyMode !== 'staging') {
    return {
      e2eDeclarationStatus: 'invalid',
      check: {
        check: 'e2e_declaration',
        status: 'failed',
        message: `invalid E2E mode '${bodyMode}' in PRD body (expected 'local' or 'staging')`,
      },
    };
  }

  if (e2eConfig !== undefined && e2eConfig.mode !== 'local' && e2eConfig.mode !== 'staging') {
    return {
      e2eDeclarationStatus: 'invalid',
      check: {
        check: 'e2e_declaration',
        status: 'failed',
        message: `invalid e2eConfig mode '${String(e2eConfig.mode)}' (expected 'local' or 'staging')`,
      },
    };
  }

  const effectiveMode = bodyMode ?? e2eConfig?.mode;
  if (!effectiveMode) {
    return {
      e2eDeclarationStatus: 'deferred',
      check: {
        check: 'e2e_declaration',
        status: 'deferred',
        message: 'E2E mode declaration omitted; slice execution allowed, post-convergence E2E transition deferred',
      },
    };
  }

  if (effectiveMode === 'local' && e2eConfig?.localConfigured === false) {
    return {
      e2eDeclarationStatus: 'invalid',
      e2eMode: effectiveMode,
      check: {
        check: 'e2e_declaration',
        status: 'failed',
        message: "E2E mode 'local' declared, but local E2E environment is not configured",
      },
    };
  }

  if (effectiveMode === 'staging' && e2eConfig?.stagingConfigured === false) {
    return {
      e2eDeclarationStatus: 'invalid',
      e2eMode: effectiveMode,
      check: {
        check: 'e2e_declaration',
        status: 'failed',
        message: "E2E mode 'staging' declared, but staging E2E environment is not configured",
      },
    };
  }

  return {
    e2eDeclarationStatus: 'valid',
    e2eMode: effectiveMode,
    check: {
      check: 'e2e_declaration',
      status: 'passed',
      message: `E2E mode declared and valid (${effectiveMode})`,
    },
  };
}

/**
 * Evaluate the PRD entry contract and slice Definition of Ready (ADR-0041).
 */
export function evaluatePrdEntryContract(input: EvaluatePrdEntryContractInput): PrdEntryCheckReport {
  const { prd, slices, e2eConfig, knownIds, knownItems } = input;
  const executableSlices = slices.filter(item => item.kind !== 'prd' && item.id !== prd.id);

  const identityResult = evaluateIdentityBaseline(prd);
  const requirementResult = evaluateRequirementIds(prd.description ?? '');
  const authorizationCheck = evaluateAuthorization(prd, requirementResult.prdFrIds, requirementResult.prdAcIds);
  const coverageResult = evaluateDecompositionCoverage(
    executableSlices,
    requirementResult.prdFrIds,
    requirementResult.prdAcIds,
  );
  const sliceDorResult = evaluateSliceDor(prd, executableSlices, knownIds, knownItems);
  const e2eResult = evaluateE2eDeclaration(prd.description ?? '', e2eConfig);

  const checks: PrdEntryCheckItem[] = [
    identityResult.check,
    authorizationCheck,
    requirementResult.check,
    coverageResult.check,
    sliceDorResult.check,
    e2eResult.check,
  ];

  const allBlockingPassed = checks.every(item => item.status !== 'failed');

  return {
    prdId: prd.id,
    passed: allBlockingPassed,
    canExecuteSlices: allBlockingPassed,
    ...(identityResult.baselineBranch !== undefined ? { baselineBranch: identityResult.baselineBranch } : {}),
    prdFrIds: requirementResult.prdFrIds,
    prdAcIds: requirementResult.prdAcIds,
    uncoveredFrIds: coverageResult.uncoveredFrIds,
    danglingTraceIds: coverageResult.danglingTraceIds,
    sliceDorViolations: sliceDorResult.sliceDorViolations,
    e2eDeclarationStatus: e2eResult.e2eDeclarationStatus,
    checks,
  };
}

/** Format a failed `PrdEntryCheckReport` into a concise, actionable error message. */
export function formatPrdEntryContractFailure(report: PrdEntryCheckReport): string {
  const lines = [`PRD entry contract failed for ${report.prdId}:`];
  for (const item of report.checks) {
    if (item.status !== 'failed') continue;
    lines.push(`- [${item.check}] ${item.message}`);
    for (const detail of item.details ?? []) {
      if (detail !== item.message) lines.push(`  - ${detail}`);
    }
  }
  if (report.uncoveredFrIds.length > 0) {
    lines.push(`- Uncovered FR IDs: ${report.uncoveredFrIds.join(', ')}`);
  }
  if (report.danglingTraceIds.length > 0) {
    lines.push(`- Dangling trace IDs: ${report.danglingTraceIds.join(', ')}`);
  }
  if (report.sliceDorViolations.length > 0) {
    for (const violation of report.sliceDorViolations) {
      lines.push(`- Slice DoR violation (${violation.workItemId}): ${violation.reasons.join('; ')}`);
    }
  }
  return lines.join('\n');
}
