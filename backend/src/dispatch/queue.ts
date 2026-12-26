export interface DispatchJob {
  orderId: string;
  enqueuedAt: number;
  priority: number;
  readyAt: number;
}

/**
 * In-memory async priority queue for dispatch jobs.
 * Never executes inside HTTP requests; triggers worker drainage asynchronously via setImmediate.
 */
export class DispatchQueue {
  private readonly jobs: DispatchJob[] = [];
  private readonly queuedOrderIds = new Set<string>();
  private readonly delayedTimers = new Map<string, NodeJS.Timeout>();
  private drainScheduled = false;
  private isDraining = false;

  constructor(private readonly processJob: (job: DispatchJob) => Promise<void> | void) {}

  public enqueue(orderId: string, priority = 0, readyAt = Date.now()): boolean {
    const existingTimer = this.delayedTimers.get(orderId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.delayedTimers.delete(orderId);
    }

    if (this.queuedOrderIds.has(orderId)) {
      return false;
    }

    this.queuedOrderIds.add(orderId);
    this.jobs.push({
      orderId,
      enqueuedAt: Date.now(),
      priority,
      readyAt
    });

    // Higher priority first, then oldest readyAt first to prevent starvation
    this.jobs.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.readyAt - b.readyAt;
    });

    this.scheduleDrain();
    return true;
  }

  public enqueueDelayed(orderId: string, delayMs: number, priority = 0, readyAt = Date.now()): void {
    if (this.queuedOrderIds.has(orderId) || this.delayedTimers.has(orderId)) {
      return;
    }
    const timer = setTimeout(() => {
      this.delayedTimers.delete(orderId);
      this.enqueue(orderId, priority, readyAt);
    }, delayMs);
    timer.unref();
    this.delayedTimers.set(orderId, timer);
  }

  public scheduleDrain(): void {
    if (this.drainScheduled || this.isDraining) return;
    this.drainScheduled = true;
    setImmediate(() => {
      this.drainScheduled = false;
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.isDraining) return;
    this.isDraining = true;
    try {
      while (this.jobs.length > 0) {
        const job = this.jobs.shift()!;
        this.queuedOrderIds.delete(job.orderId);
        try {
          await this.processJob(job);
        } catch (err) {
          console.error(`[DispatchQueue] Failed processing job for order ${job.orderId}:`, err);
        }
      }
    } finally {
      this.isDraining = false;
      if (this.jobs.length > 0) {
        this.scheduleDrain();
      }
    }
  }

  public clearAll(): void {
    this.jobs.length = 0;
    this.queuedOrderIds.clear();
    for (const timer of this.delayedTimers.values()) {
      clearTimeout(timer);
    }
    this.delayedTimers.clear();
  }

  public size(): number {
    return this.jobs.length + this.delayedTimers.size;
  }
}
