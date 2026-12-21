import { config } from '../config.js';
import type { Db } from '../db/pool.js';
import { processDueJobs, sweepOfflineRiders } from '../modules/dispatch/service.js';

type LogFn = (message: string, error?: unknown) => void;

export class WorkerRunner {
  private running = false;
  private busy = false;
  private sweeping = false;
  private pendingKick = false;
  private pollTimer: NodeJS.Timeout | null = null;
  private offlineTimer: NodeJS.Timeout | null = null;
  private current: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Db,
    private readonly log: LogFn = () => {},
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    this.pollTimer = setInterval(() => this.kick(), config.workerPollMs);
    this.pollTimer.unref?.();
    this.offlineTimer = setInterval(() => this.sweep(), 2_000);
    this.offlineTimer.unref?.();
    this.kick();
  }

  wake(): void {
    this.kick();
  }

  kick(): void {
    if (!this.running) return;
    if (this.busy) {
      this.pendingKick = true;
      return;
    }
    this.busy = true;
    this.current = (async () => {
      try {
        const processed = await processDueJobs(this.db, config.workerBatchSize);
        if (processed >= config.workerBatchSize) this.pendingKick = true;
      } catch (error) {
        this.log('dispatch worker tick failed', error);
      } finally {
        this.busy = false;
        if (this.pendingKick && this.running) {
          this.pendingKick = false;
          setImmediate(() => this.kick());
        }
      }
    })();
  }

  private sweep(): void {
    if (!this.running || this.sweeping) return;
    this.sweeping = true;
    sweepOfflineRiders(this.db)
      .catch((error) => this.log('offline sweep failed', error))
      .finally(() => {
        this.sweeping = false;
      });
  }

  async processOnce(): Promise<number> {
    return processDueJobs(this.db, config.workerBatchSize);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) clearInterval(this.pollTimer);
    if (this.offlineTimer) clearInterval(this.offlineTimer);
    this.pollTimer = null;
    this.offlineTimer = null;
    await this.current.catch(() => {});
  }
}
