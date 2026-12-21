import postgres from 'postgres';
import type { Db } from '../db/pool.js';
import { getOrderDetail, toIso } from '../modules/orders/service.js';

export interface SseWriter {
  write(chunk: string): void;
  close(): void;
}

type LogFn = (message: string, error?: unknown) => void;

export function formatSse(event: string, data: unknown, id?: string): string {
  let frame = '';
  if (id !== undefined) frame += `id: ${id}\n`;
  frame += `event: ${event}\n`;
  frame += `data: ${JSON.stringify(data)}\n\n`;
  return frame;
}

interface OrderEventRow {
  id: string;
  type: string;
  payload: Record<string, unknown>;
  created_at: Date | string;
}

export class OrderSubscriber {
  lastEventId = 0;
  private active = false;
  private closed = false;
  private pendingSync = false;
  private syncing = false;
  private locationFingerprint: string | null = null;
  private pollTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: Db,
    private readonly hub: OrderHub,
    readonly orderId: string,
    private readonly writer: SseWriter,
    private readonly log: LogFn,
  ) {}

  send(event: string, data: unknown, id?: string): void {
    if (this.closed) return;
    try {
      this.writer.write(formatSse(event, data, id));
    } catch (error) {
      this.log('SSE write failed', error);
      this.close();
    }
  }

  sendLocation(data: Record<string, unknown>): void {
    const fingerprint = this.fingerprintFromLocation(data);
    if (fingerprint !== null && fingerprint === this.locationFingerprint) return;
    if (fingerprint !== null) this.locationFingerprint = fingerprint;
    this.send('location', data);
  }

  private fingerprintFromLocation(data: Record<string, unknown>): string | null {
    if (data.rider_id === null || data.rider_id === undefined) return null;
    return [data.status, data.rider_id, data.lat, data.lng, data.eta_seconds].join('|');
  }

  setInitialLocation(location: Record<string, unknown> | null): void {
    if (!location) return;
    this.locationFingerprint = this.fingerprintFromLocation(location);
  }

  activate(): void {
    if (this.closed) return;
    this.active = true;
    this.pollTimer = setInterval(() => void this.sync(true), 1_500);
    this.pollTimer.unref?.();
    if (this.pendingSync) {
      this.pendingSync = false;
      void this.sync(false);
    }
  }

  notifyOrderChanged(): void {
    if (this.closed) return;
    if (!this.active) {
      this.pendingSync = true;
      return;
    }
    void this.sync(false);
  }

  notifyLocation(data: Record<string, unknown>): void {
    if (this.closed || !this.active) return;
    this.sendLocation(data);
  }

  async sync(includeLocationFallback: boolean): Promise<void> {
    if (this.closed || !this.active || this.syncing) return;
    this.syncing = true;
    try {
      for (;;) {
        const events = await this.db<OrderEventRow[]>`
          SELECT id::text AS id, type, payload, created_at
          FROM order_events
          WHERE order_id = ${this.orderId} AND id > ${this.lastEventId}
          ORDER BY id ASC
          LIMIT 100
        `;
        for (const event of events) {
          this.lastEventId = Number(event.id);
          this.send(
            'status',
            {
              ...event.payload,
              event_id: event.id,
              order_id: this.orderId,
              event_type: event.type,
              created_at: toIso(event.created_at),
            },
            event.id,
          );
        }
        if (events.length < 100) break;
      }

      if (includeLocationFallback) {
        const detail = await getOrderDetail(this.db, this.orderId);
        if (!detail) return;
        if (detail.rider && detail.rider.location) {
          const data: Record<string, unknown> = {
            event: 'location',
            order_id: detail.id,
            rider_id: detail.rider.id,
            status: detail.status,
            lat: detail.rider.location.lat,
            lng: detail.rider.location.lng,
            eta_seconds: detail.eta.eta_seconds,
            eta_at: detail.eta.eta_at,
            distance_meters: detail.eta.distance_meters,
            computed_at: detail.eta.computed_at,
            reason: detail.eta.reason,
            rider_online: detail.rider.online,
            stale: detail.eta.stale,
          };
          this.sendLocation(data);
        }
      }
    } catch (error) {
      this.log('SSE sync failed', error);
    } finally {
      this.syncing = false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.hub.remove(this);
    try {
      this.writer.close();
    } catch {
      // The client may already have disconnected.
    }
  }

  isClosed(): boolean {
    return this.closed;
  }
}

const MAX_SUBSCRIBERS = 10_000;

export class OrderHub {
  private readonly subscribers = new Map<string, Set<OrderSubscriber>>();
  private subscriberCount = 0;
  private listener: ReturnType<typeof postgres> | null = null;
  private dispatchWake: (() => void) | null = null;

  constructor(
    private readonly databaseUrl: string,
    private readonly db: Db,
    private readonly log: LogFn = () => {},
  ) {}

  setDispatchWake(handler: () => void): void {
    this.dispatchWake = handler;
  }

  async start(): Promise<void> {
    try {
      this.listener = postgres(this.databaseUrl, { max: 1, onnotice: () => {} });
      await this.listener.listen('order_track', (payload) => this.onOrderTrack(payload));
      await this.listener.listen('dispatch_jobs', () => this.dispatchWake?.());
    } catch (error) {
      this.log('Postgres listener failed to start; realtime will rely on polling', error);
    }
  }

  async stop(): Promise<void> {
    for (const set of [...this.subscribers.values()]) {
      for (const subscriber of [...set]) subscriber.close();
    }
    this.subscribers.clear();
    this.subscriberCount = 0;
    if (this.listener) {
      await this.listener.end({ timeout: 5 }).catch(() => {});
      this.listener = null;
    }
  }

  canAcceptSubscriber(): boolean {
    return this.subscriberCount < MAX_SUBSCRIBERS;
  }

  addSubscriber(subscriber: OrderSubscriber): void {
    let set = this.subscribers.get(subscriber.orderId);
    if (!set) {
      set = new Set();
      this.subscribers.set(subscriber.orderId, set);
    }
    if (!set.has(subscriber)) {
      set.add(subscriber);
      this.subscriberCount += 1;
    }
  }

  remove(subscriber: OrderSubscriber): void {
    const set = this.subscribers.get(subscriber.orderId);
    if (!set) return;
    if (set.delete(subscriber)) this.subscriberCount = Math.max(0, this.subscriberCount - 1);
    if (set.size === 0) this.subscribers.delete(subscriber.orderId);
  }

  private onOrderTrack(raw: string): void {
    let message: { order_id?: string; kind?: string; data?: Record<string, unknown> };
    try {
      message = JSON.parse(raw) as typeof message;
    } catch {
      return;
    }
    if (!message.order_id) return;
    const set = this.subscribers.get(message.order_id);
    if (!set) return;
    for (const subscriber of set) {
      if (message.kind === 'location' && message.data) subscriber.notifyLocation(message.data);
      else subscriber.notifyOrderChanged();
    }
  }
}
