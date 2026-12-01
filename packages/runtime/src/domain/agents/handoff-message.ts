export const HANDOFF_REQUEST = 'AFK session token threshold reached. Stop taking on new work and save current progress now. If the task is already done, report normal completion. Otherwise reply with <handoff_ready>what is done, what remains, and the next command or action</handoff_ready>. AFK will continue the same work in a fresh session if the budget allows.';

export function extractHandoffSummary(text: string): string | undefined {
  return text.match(/<handoff_ready>([\s\S]*?)<\/handoff_ready>/i)?.[1]?.trim() || undefined;
}
