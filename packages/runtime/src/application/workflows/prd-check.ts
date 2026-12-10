import {
  evaluatePrdEntryContract,
  type PrdE2eDeclaration,
  type PrdEntryCheckReport,
} from '../../domain/backlog/prd-entry-contract.js';
import { parseWorkItemId } from '../../domain/work-item/identity.js';
import { collectGlobalWorkItemInventory } from '../../infrastructure/provider/inventory.js';
import { createGlobalWorkItemCatalogs } from '../../infrastructure/provider/tracker-provider-factory.js';
import { scheduledDescendants, type ScheduleInventory } from '../runners/scheduler.js';

export interface PrdCheckOptions {
  prdId: string;
  e2eConfig?: PrdE2eDeclaration;
}

export interface PrdCheckDependencies {
  inventory?: () => Promise<ScheduleInventory>;
}

/**
 * Load a PRD and its descendant slices from the global work item inventory
 * and evaluate the PRD entry contract and slice Definition of Ready (ADR-0041).
 */
export async function checkPrdEntryContract(
  options: PrdCheckOptions,
  deps: PrdCheckDependencies = {},
): Promise<PrdEntryCheckReport> {
  const parsed = parseWorkItemId(options.prdId);
  const canonicalId = parsed.id;
  const readInventory =
    deps.inventory ??
    (async (): Promise<ScheduleInventory> => {
      const result = await collectGlobalWorkItemInventory(createGlobalWorkItemCatalogs(parsed.platform));
      return { items: result.items, diagnostics: result.diagnostics };
    });

  const inventory = await readInventory();
  const prdItem = inventory.items.find(item => item.id === canonicalId);
  if (!prdItem) {
    const relevantDiagnostics = inventory.diagnostics
      .filter(diagnostic => diagnostic.projectKey === parsed.projectKey || diagnostic.code === 'project_list_failed')
      .map(diagnostic => diagnostic.message);
    const detail = relevantDiagnostics.length > 0 ? ` (${relevantDiagnostics.join('; ')})` : '';
    throw new Error(`PRD work item is absent from inventory: ${canonicalId}${detail}`);
  }

  const descendants = scheduledDescendants(inventory.items, canonicalId);
  const slices = descendants.filter(item => item.kind !== 'prd');

  return evaluatePrdEntryContract({
    prd: prdItem,
    slices,
    e2eConfig: options.e2eConfig,
    knownIds: inventory.items.map(item => item.id),
    knownItems: inventory.items,
  });
}
