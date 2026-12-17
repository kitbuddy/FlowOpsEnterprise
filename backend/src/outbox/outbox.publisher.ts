import { EventProducer, OutboxRepository } from "./outbox.types";
import { logWithTrace } from "../observability/tracing-context";

export interface OutboxPublisherOptions {
  pollIntervalMs: number;
  batchSize: number;
  leaseMs: number;
  retryBaseMs: number;
  retryMaxMs: number;
}

const defaultOptions: OutboxPublisherOptions = {
  pollIntervalMs: 1_000,
  batchSize: 50,
  leaseMs: 30_000,
  retryBaseMs: 1_000,
  retryMaxMs: 60_000
};

export class OutboxPublisher {
  private readonly options: OutboxPublisherOptions;
  private connected = false;
  private timer: NodeJS.Timeout | undefined;
  private activeRun: Promise<void> | undefined;

  constructor(
    private readonly repository: OutboxRepository,
    private readonly producer: EventProducer,
    options: Partial<OutboxPublisherOptions> = {}
  ) {
    this.options = { ...defaultOptions, ...options };
  }

  start(): void {
    if (this.timer) {
      return;
    }

    void this.runOnce();
    this.timer = setInterval(() => void this.runOnce(), this.options.pollIntervalMs);
  }

  async runOnce(): Promise<void> {
    if (this.activeRun) {
      return this.activeRun;
    }

    this.activeRun = this.publishPending();
    try {
      await this.activeRun;
    } finally {
      this.activeRun = undefined;
    }
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }

    await this.activeRun;
    if (this.connected) {
      await this.producer.disconnect();
      this.connected = false;
    }
  }

  private async publishPending(): Promise<void> {
    try {
      if (!this.connected) {
        await this.producer.connect();
        this.connected = true;
      }

      const events = await this.repository.claimPending(
        this.options.batchSize,
        this.options.leaseMs
      );
      for (const event of events) {
        try {
          await this.producer.publish(event);
          await this.repository.markPublished(event.id);
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          const exponent = Math.min(Math.max(event.attempts - 1, 0), 30);
          const retryDelayMs = Math.min(
            this.options.retryBaseMs * 2 ** exponent,
            this.options.retryMaxMs
          );
          try {
            await this.repository.markFailed(event.id, errorMessage, retryDelayMs);
          } catch (markFailedError) {
            logWithTrace("error", "outbox_event_reschedule_failed", {
              eventId: event.id,
              error: markFailedError instanceof Error ? markFailedError.message : String(markFailedError)
            });
          }
          logWithTrace("error", "outbox_event_publish_failed", {
            eventId: event.id,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      }
    } catch (error) {
      logWithTrace("error", "outbox_publisher_cycle_failed", {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
}
