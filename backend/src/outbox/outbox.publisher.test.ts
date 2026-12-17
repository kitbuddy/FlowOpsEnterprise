import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { OutboxPublisher } from "./outbox.publisher";
import { EventProducer, OutboxEvent, OutboxRepository } from "./outbox.types";

const event: OutboxEvent = {
  id: "c7095074-435f-44ec-82c2-095f48d4ad63",
  event_type: "REQUEST_CREATED",
  request_id: "541c9b23-f1b5-48a8-919a-f705ff82b619",
  payload: { title: "Access request", status: "PENDING" },
  created_at: new Date("2026-01-02T03:04:05.000Z"),
  attempts: 1,
  correlation_id: null,
  traceparent: null,
  tracestate: null
};

class FakeOutboxRepository implements OutboxRepository {
  claimed: OutboxEvent[] = [event];
  published: string[] = [];
  failures: Array<{ id: string; error: string; retryDelayMs: number }> = [];
  claimCalls: Array<{ limit: number; leaseMs: number }> = [];

  async claimPending(limit: number, leaseMs: number): Promise<OutboxEvent[]> {
    this.claimCalls.push({ limit, leaseMs });
    const claimed = this.claimed;
    this.claimed = [];
    return claimed;
  }

  async markPublished(id: string): Promise<void> {
    this.published.push(id);
  }

  async markFailed(id: string, error: string, retryDelayMs: number): Promise<void> {
    this.failures.push({ id, error, retryDelayMs });
  }
}

class FakeProducer implements EventProducer {
  connectCalls = 0;
  disconnectCalls = 0;
  events: OutboxEvent[] = [];
  failure: Error | undefined;
  connectFailure: Error | undefined;

  async connect(): Promise<void> {
    this.connectCalls++;
    if (this.connectFailure) {
      throw this.connectFailure;
    }
  }

  async publish(publishedEvent: OutboxEvent): Promise<void> {
    if (this.failure) {
      throw this.failure;
    }
    this.events.push(publishedEvent);
  }

  async disconnect(): Promise<void> {
    this.disconnectCalls++;
  }
}

describe("OutboxPublisher", () => {
  it("publishes claimed events and marks them delivered", async () => {
    const repository = new FakeOutboxRepository();
    const producer = new FakeProducer();
    const publisher = new OutboxPublisher(repository, producer, {
      batchSize: 12,
      leaseMs: 8_000
    });

    await publisher.runOnce();

    assert.equal(producer.connectCalls, 1);
    assert.deepEqual(producer.events.map((item) => item.id), [event.id]);
    assert.deepEqual(repository.published, [event.id]);
    assert.deepEqual(repository.claimCalls, [{ limit: 12, leaseMs: 8_000 }]);
    await publisher.stop();
    assert.equal(producer.disconnectCalls, 1);
  });

  it("reschedules failed publishes with exponential backoff", async () => {
    const repository = new FakeOutboxRepository();
    const producer = new FakeProducer();
    producer.failure = new Error("broker unavailable");
    const retryEvent = { ...event, attempts: 3 };
    repository.claimed = [retryEvent];
    const publisher = new OutboxPublisher(repository, producer, {
      retryBaseMs: 500,
      retryMaxMs: 5_000
    });

    await publisher.runOnce();

    assert.deepEqual(repository.failures, [{
      id: event.id,
      error: "broker unavailable",
      retryDelayMs: 2_000
    }]);
    assert.deepEqual(repository.published, []);
    await publisher.stop();
  });

  it("caps exponential backoff and continues processing later events", async () => {
    const repository = new FakeOutboxRepository();
    repository.claimed = [
      { ...event, attempts: 10 },
      { ...event, id: "2a3cefc1-03cb-4d3a-8859-133c27345931", attempts: 1 }
    ];
    const producer = new FakeProducer();
    producer.failure = new Error("broker unavailable");
    const publisher = new OutboxPublisher(repository, producer, {
      retryBaseMs: 1_000,
      retryMaxMs: 4_000
    });

    await publisher.runOnce();

    assert.deepEqual(repository.failures.map((failure) => failure.retryDelayMs), [4_000, 1_000]);
    assert.equal(repository.failures.length, 2);
    await publisher.stop();
  });

  it("retries broker connection on later publisher cycles", async () => {
    const repository = new FakeOutboxRepository();
    const producer = new FakeProducer();
    producer.connectFailure = new Error("broker unavailable");
    const publisher = new OutboxPublisher(repository, producer);

    await publisher.runOnce();
    assert.equal(repository.claimCalls.length, 0);

    producer.connectFailure = undefined;
    await publisher.runOnce();

    assert.equal(producer.connectCalls, 2);
    assert.deepEqual(repository.published, [event.id]);
    await publisher.stop();
  });
});
