const CLAIM_TTL_MS = 5 * 60 * 1000;
const MAX_BATCHES = 1000;

/**
 * Each window runs its own daemon clients, and main sends every local change to every
 * window. The first window to claim a batch for a daemon pushes it; the others skip it, so
 * the daemon gets each change once per machine.
 */
export class LocalChangeClaims {
  private readonly batches = new Map<string, { at: number; servers: Set<string> }>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Registers a batch main is about to send to the windows. */
  record(batchId: string): void {
    this.prune();
    this.batches.set(batchId, { at: this.now(), servers: new Set() });
  }

  /** True for the first claim of `batchId` for `serverId`; false after, or for an unknown batch. */
  claim(batchId: string, serverId: string): boolean {
    const batch = this.batches.get(batchId);
    if (!batch || batch.servers.has(serverId)) return false;
    batch.servers.add(serverId);
    return true;
  }

  private prune(): void {
    const cutoff = this.now() - CLAIM_TTL_MS;
    for (const [batchId, batch] of this.batches) {
      // Insertion order is age order.
      if (batch.at >= cutoff && this.batches.size < MAX_BATCHES) break;
      this.batches.delete(batchId);
    }
  }
}
