import { Command, InvalidArgumentError } from 'commander';

export function addWorkItemBudgetOptions(command: Command): Command {
  return command
    .option('--context-high <tokens>', 'Reported token threshold for handoff in one agent execution', value => {
      const tokens = Number(value);
      if (!Number.isSafeInteger(tokens) || tokens <= 0) throw new InvalidArgumentError('expected a positive integer');
      return tokens;
    })
    .option('--max-handoffs <n>', 'Maximum handoffs per work item (0 disables continuation)', value => {
      const count = Number(value);
      if (!value.trim() || !Number.isSafeInteger(count) || count < 0) throw new InvalidArgumentError('expected a non-negative integer');
      return count;
    });
}
