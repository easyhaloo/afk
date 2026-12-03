export class BudgetManager {
  /** @internal — public for test injection; do not mutate directly in production. */
  used: number = 0;
  /** @internal — public for test injection; do not mutate directly in production. */
  tokens: number = 0;
  private readonly sessions = new Map<string, number>();

  constructor(private readonly maxHandoffs: number) {}

  canHandoff(): boolean {
    return this.used < this.maxHandoffs;
  }

  recordHandoff(): boolean {
    if (!this.canHandoff()) return false;
    this.used++;
    return true;
  }

  recordSession(sessionId: string, tokens: number): boolean {
    if (!sessionId || !Number.isSafeInteger(tokens) || tokens < 0) throw new Error('invalid session token usage');
    const previous = this.sessions.get(sessionId) ?? 0;
    if (this.sessions.has(sessionId) && tokens <= previous) return false;
    this.sessions.set(sessionId, tokens);
    this.tokens += tokens - previous;
    return true;
  }

  snapshot(): { used: number; tokens: number; sessions: Record<string, number> } {
    return { used: this.used, tokens: this.tokens, sessions: Object.fromEntries(this.sessions) };
  }

  static fromSnapshot(
    snapshot: { used: number; tokens: number; sessions: Record<string, number> },
    maxHandoffs: number,
  ): BudgetManager {
    const manager = new BudgetManager(maxHandoffs);
    manager.used = snapshot.used;
    manager.tokens = snapshot.tokens;
    for (const [sessionId, tokens] of Object.entries(snapshot.sessions)) manager.sessions.set(sessionId, tokens);
    return manager;
  }
}
