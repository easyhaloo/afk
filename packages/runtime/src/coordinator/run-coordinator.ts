import type { ObservationContext, RunEventData } from '@afk/core';
import type { Decision, Effect, RunAggregate, RunCommand, RunnerEffectCommand, RunnerEffectName } from '@afk/core';
import { decide, decideRunnerEffect } from '@afk/core';
import type { EventStorePort, IdPort } from '@afk/core';
import { randomUUID } from 'node:crypto';

export interface EffectObservation {
  context: ObservationContext;
  record(data: RunEventData, options?: { idempotencyKey?: string }): Promise<unknown>;
}

export type RunEffect = <T>(name: RunnerEffectName, action: () => T | Promise<T>) => Promise<T>;

export class EffectAuditError extends Error {
  constructor(cause: unknown) {
    super(`Effect audit persistence failed: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

export function isEffectAuditError(error: unknown): boolean {
  return error instanceof EffectAuditError || (error instanceof AggregateError && error.errors.some(isEffectAuditError));
}

export interface EffectExecution {
  execute(effect: Effect, context: ObservationContext): Promise<{ summary?: string }>;
}

export interface CoordinatorDependencies {
  events: EventStorePort;
  effects: EffectExecution;
  ids: IdPort;
  now?: () => Date;
}

/**
 * Interprets pure domain effects without owning tracker, workspace, or agent
 * implementations. The existing runners remain effect adapters during dual-write.
 */
export class RunCoordinator {
  private readonly now: () => Date;

  constructor(private readonly deps: CoordinatorDependencies) {
    this.now = deps.now ?? (() => new Date());
  }

  static bind(observation: EffectObservation): RunEffect {
    return (type, action) => this.dispatchEffect(observation, { type, runId: observation.context.runId }, action);
  }

  static async dispatchEffect<T>(observation: EffectObservation, command: RunnerEffectCommand, action: () => T | Promise<T>): Promise<T> {
    const record = async (data: RunEventData, key?: string) => {
      try {
        if (key === undefined) await observation.record(data);
        else await observation.record(data, { idempotencyKey: key });
      }
      catch (cause) {
        if (isEffectAuditError(cause)) throw cause;
        throw new EffectAuditError(cause);
      }
    };
    const decision = decideRunnerEffect(observation.context.runId, command);
    const key = `${command.runId}:${command.type}:${randomUUID()}`;
    await record({ kind: 'decision.made', command: command.type, accepted: decision.accepted,
      ...(!decision.accepted ? { reason: decision.reason } : {}) }, key);
    if (!decision.accepted) throw new Error(decision.reason);
    return executeAudited(record, decision.effect.type, key, action, undefined, () => 'runner_effect_failed');
  }

  async dispatch(state: RunAggregate, context: ObservationContext, command: RunCommand): Promise<Decision> {
    const decision = decide(state, command);
    await this.append(context, {
      kind: 'decision.made',
      command: command.type,
      accepted: decision.accepted,
      reason: decision.reason,
    });
    if (!decision.accepted) return decision;

    for (const effect of decision.effects) await this.execute(effect, context);
    return decision;
  }

  private async execute(effect: Effect, context: ObservationContext): Promise<void> {
    await executeAudited((data, key) => this.append(context, data, key), effect.kind,
      `${context.runId}:${effect.kind}:${effectKey(effect)}`, () => this.deps.effects.execute(effect, context), result => result.summary);
  }

  private async append(context: ObservationContext, data: RunEventData, idempotencyKey?: string): Promise<void> {
    await this.deps.events.append([{
      id: this.deps.ids.next(),
      schemaVersion: 1,
      type: data.kind,
      occurredAt: this.now().toISOString(),
      context,
      correlationId: context.runId,
      idempotencyKey,
      data,
    }]);
  }
}

async function executeAudited<T>(record: (data: RunEventData, key: string) => Promise<unknown>, effectKind: string,
  idempotencyKey: string, action: () => T | Promise<T>, summarize?: (result: T) => string | undefined,
  summarizeError = (error: unknown) => error instanceof Error ? error.message : String(error)): Promise<T> {
  const effect = { effectKind, idempotencyKey };
  await record({ kind: 'effect.started', ...effect }, idempotencyKey);
  let result: T;
  try {
    result = await action();
  } catch (error) {
    try { await record({ kind: 'effect.completed', ...effect, outcome: 'failed', summary: summarizeError(error) }, idempotencyKey); }
    catch (auditError) { throw new AggregateError([error, auditError], 'Effect failed and its result could not be audited', { cause: error }); }
    throw error;
  }
  await record({ kind: 'effect.completed', ...effect, outcome: 'succeeded', summary: summarize?.(result) }, idempotencyKey);
  return result;
}

function effectKey(effect: Effect): string {
  switch (effect.kind) {
    case 'start_run': return effect.runId;
    case 'start_step': return effect.stepId;
    case 'open_human_gate': return effect.gateId;
    case 'finish_run': return effect.outcome;
  }
}
