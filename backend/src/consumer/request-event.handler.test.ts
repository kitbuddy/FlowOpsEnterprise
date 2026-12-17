import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isTransientProcessingError,
  MAX_PROCESSING_RETRIES,
  processWithRetryAndCommit,
  TransientProcessingError
} from "./request-event.handler";
import {
  DeadLetterRecord,
  RequestEvent,
  RequestEventProcessor,
  StructuredLogger
} from "./request-event.types";

const event: RequestEvent = {
  eventId: "c7095074-435f-44ec-82c2-095f48d4ad63",
  eventType: "REQUEST_CREATED",
  occurredAt: "2026-01-02T03:04:05.000Z",
  requestId: "541c9b23-f1b5-48a8-919a-f705ff82b619",
  request: { title: "Access request", status: "PENDING" }
};

function message(offset = "41"): {
  topic: string;
  partition: number;
  offset: string;
  value: Buffer;
} {
  return {
    topic: "flowops.request-events",
    partition: 2,
    offset,
    value: Buffer.from(JSON.stringify(event))
  };
}

function testLogger(): {
  logger: StructuredLogger;
  records: Array<{ level: string; message: string; fields: Record<string, unknown> }>;
} {
  const records: Array<{ level: string; message: string; fields: Record<string, unknown> }> = [];
  return {
    records,
    logger: {
      log(level, message, fields): void {
        records.push({ level, message, fields });
      }
    }
  };
}

describe("request event handling", () => {
  it("commits the next offset only after processing has completed", async () => {
    const calls: string[] = [];
    const processor: RequestEventProcessor = {
      async process(received) {
        assert.deepEqual(received, event);
        calls.push("processed");
        return "processed";
      }
    };

    const result = await processWithRetryAndCommit(
      message(),
      processor,
      { async publish(): Promise<void> { calls.push("dead-lettered"); } },
      {
        async commit(topic: string, partition: number, offset: string): Promise<void> {
          assert.deepEqual([topic, partition, offset], ["flowops.request-events", 2, "42"]);
          calls.push("committed");
        }
      },
      { retryBaseMs: 10 }
    );

    assert.equal(result, "processed");
    assert.deepEqual(calls, ["processed", "committed"]);
  });

  it("commits a duplicate after idempotent processing without retrying", async () => {
    let processCalls = 0;
    let committedOffset = "";
    const result = await processWithRetryAndCommit(
      message("42"),
      {
        async process(): Promise<"duplicate"> {
          processCalls++;
          return "duplicate";
        }
      },
      { async publish(): Promise<void> { assert.fail("duplicate must not be dead-lettered"); } },
      {
        async commit(_topic, _partition, offset): Promise<void> {
          committedOffset = offset;
        }
      },
      { retryBaseMs: 10 }
    );

    assert.equal(result, "duplicate");
    assert.equal(processCalls, 1);
    assert.equal(committedOffset, "43");
  });

  it("retries transient failures with exponential backoff and then commits on success", async () => {
    let processCalls = 0;
    const delays: number[] = [];
    let committedOffset = "";
    const { logger, records } = testLogger();
    const result = await processWithRetryAndCommit(
      message(),
      {
        async process(): Promise<"processed"> {
          processCalls++;
          if (processCalls <= 3) {
            throw new TransientProcessingError("database temporarily unavailable");
          }
          return "processed";
        }
      },
      { async publish(): Promise<void> { assert.fail("successful retry must not be dead-lettered"); } },
      {
        async commit(_topic, _partition, offset): Promise<void> {
          committedOffset = offset;
        }
      },
      {
        retryBaseMs: 25,
        sleep: async (delay) => { delays.push(delay); },
        logger
      }
    );

    assert.equal(result, "processed");
    assert.equal(processCalls, 4);
    assert.deepEqual(delays, [25, 50, 100]);
    assert.equal(committedOffset, "42");
    assert.deepEqual(records.map(({ message }) => message), [
      "request_event_processing_retry",
      "request_event_processing_retry",
      "request_event_processing_retry",
      "request_event_processed"
    ]);
  });

  it("dead-letters after exactly three retries and commits only after publication", async () => {
    let processCalls = 0;
    let committedOffset = "";
    const calls: string[] = [];
    let deadLetter: DeadLetterRecord | undefined;
    const { logger, records } = testLogger();
    const result = await processWithRetryAndCommit(
      message(),
      {
        async process(): Promise<"processed"> {
          processCalls++;
          throw new TransientProcessingError("database unavailable");
        }
      },
      {
        async publish(record): Promise<void> {
          calls.push("published");
          deadLetter = record;
        }
      },
      {
        async commit(_topic, _partition, offset): Promise<void> {
          calls.push("committed");
          committedOffset = offset;
        }
      },
      {
        retryBaseMs: 1,
        sleep: async () => undefined,
        now: () => new Date("2026-04-05T06:07:08.000Z"),
        logger
      }
    );

    assert.equal(result, "dead-lettered");
    assert.equal(processCalls, MAX_PROCESSING_RETRIES + 1);
    assert.deepEqual(calls, ["published", "committed"]);
    assert.equal(committedOffset, "42");
    assert.deepEqual(deadLetter, {
      originalEvent: event,
      eventId: event.eventId,
      failureReason: "database unavailable",
      retryCount: 3,
      failedAt: "2026-04-05T06:07:08.000Z",
      source: { topic: "flowops.request-events", partition: 2, offset: "41" }
    });
    assert.equal(records.at(-1)?.message, "request_event_dead_lettered");
    assert.equal(records.at(-1)?.fields["retryCount"], 3);
  });

  it("sends permanent processing failures to the DLQ without retrying", async () => {
    let processCalls = 0;
    let sleepCalls = 0;
    let deadLetter: DeadLetterRecord | undefined;
    const result = await processWithRetryAndCommit(
      message(),
      {
        async process(): Promise<"processed"> {
          processCalls++;
          throw new Error("invalid notification state");
        }
      },
      {
        async publish(record): Promise<void> {
          deadLetter = record;
        }
      },
      { async commit(): Promise<void> {} },
      {
        retryBaseMs: 5,
        sleep: async () => { sleepCalls++; }
      }
    );

    assert.equal(result, "dead-lettered");
    assert.equal(processCalls, 1);
    assert.equal(sleepCalls, 0);
    assert.equal(deadLetter?.failureReason, "invalid notification state");
    assert.equal(deadLetter?.retryCount, 0);
  });

  it("dead-letters malformed messages with their original payload", async () => {
    const raw = "{\"eventId\":\"invalid-id\",\"eventType\":\"UNKNOWN\"}";
    let processCalls = 0;
    let deadLetter: DeadLetterRecord | undefined;
    let committedOffset = "";
    const result = await processWithRetryAndCommit(
      { ...message(), value: Buffer.from(raw) },
      {
        async process(): Promise<"processed"> {
          processCalls++;
          return "processed";
        }
      },
      {
        async publish(record): Promise<void> {
          deadLetter = record;
        }
      },
      {
        async commit(_topic, _partition, offset): Promise<void> {
          committedOffset = offset;
        }
      },
      { retryBaseMs: 10 }
    );

    assert.equal(result, "dead-lettered");
    assert.equal(processCalls, 0);
    assert.deepEqual(deadLetter?.originalEvent, JSON.parse(raw));
    assert.equal(deadLetter?.eventId, "invalid-id");
    assert.match(deadLetter?.failureReason ?? "", /invalid shape/);
    assert.equal(deadLetter?.retryCount, 0);
    assert.equal(committedOffset, "42");
  });

  it("does not commit when DLQ publication fails", async () => {
    let commitCalls = 0;
    await assert.rejects(
      processWithRetryAndCommit(
        message(),
        {
          async process(): Promise<"processed"> {
            throw new Error("permanent failure");
          }
        },
        {
          async publish(): Promise<void> {
            throw new Error("DLQ broker unavailable");
          }
        },
        {
          async commit(): Promise<void> {
            commitCalls++;
          }
        },
        { retryBaseMs: 10 }
      ),
      /DLQ broker unavailable/
    );
    assert.equal(commitCalls, 0);
  });

  it("does not dead-letter or reprocess when the successful message offset commit fails", async () => {
    let processCalls = 0;
    let publishCalls = 0;
    await assert.rejects(
      processWithRetryAndCommit(
        message(),
        {
          async process(): Promise<"processed"> {
            processCalls++;
            return "processed";
          }
        },
        {
          async publish(): Promise<void> {
            publishCalls++;
          }
        },
        {
          async commit(): Promise<void> {
            throw new Error("Kafka unavailable");
          }
        },
        { retryBaseMs: 10 }
      ),
      /Kafka unavailable/
    );
    assert.equal(processCalls, 1);
    assert.equal(publishCalls, 0);
  });

  it("recognizes transient database and network error codes", () => {
    assert.equal(isTransientProcessingError(new TransientProcessingError("temporary")), true);
    assert.equal(isTransientProcessingError({ code: "08006" }), true);
    assert.equal(isTransientProcessingError({ errno: "ECONNRESET" }), true);
    assert.equal(isTransientProcessingError({ code: "23505" }), false);
  });
});
