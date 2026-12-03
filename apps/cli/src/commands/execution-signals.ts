export async function withExecutionSignals(action: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const controller = new AbortController();
  const abort = (signal: NodeJS.Signals) => controller.abort(new Error(`Workflow cancelled by ${signal}`));
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    await action(controller.signal);
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}
