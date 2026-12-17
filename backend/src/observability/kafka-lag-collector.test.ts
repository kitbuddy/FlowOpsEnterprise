import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { kafkaConsumerLag, kafkaLagCollectionSuccess } from "./metrics";
import { KafkaLagCollector } from "./kafka-lag-collector";

describe("KafkaLagCollector", () => {
  it("calculates lag per partition from committed and high-water offsets", async () => {
    const collector = new KafkaLagCollector(
      ["unused:9092"],
      "notifications",
      "request-events",
      60_000,
      {
        async connect(): Promise<void> {},
        async disconnect(): Promise<void> {},
        async fetchTopicOffsets(): Promise<Array<{ partition: number; offset: string; high: string; low: string }>> {
          return [
            { partition: 0, offset: "0", high: "25", low: "0" },
            { partition: 1, offset: "0", high: "15", low: "0" }
          ];
        },
        async fetchOffsets(): Promise<Array<{ topic: string; partitions: Array<{ partition: number; offset: string; metadata: string; leader: number }> }>> {
          return [{
            topic: "request-events",
            partitions: [
              { partition: 0, offset: "20", metadata: "", leader: 1 },
              { partition: 1, offset: "15", metadata: "", leader: 1 }
            ]
          }];
        }
      }
    );

    await collector.collect();
    const metric = await kafkaConsumerLag.get();
    const success = await kafkaLagCollectionSuccess.get();
    assert.deepEqual(metric.values.map(({ labels, value }) => [labels["partition"], value]), [
      ["0", 5],
      ["1", 0]
    ]);
    assert.equal(success.values[0].value, 1);
    await collector.stop();
  });

  it("exposes collection failure and logs it without throwing", async () => {
    const originalError = console.error;
    console.error = () => undefined;
    const collector = new KafkaLagCollector(
      ["unused:9092"],
      "notifications",
      "request-events",
      60_000,
      {
        async connect(): Promise<void> {},
        async disconnect(): Promise<void> {},
        async fetchTopicOffsets(): Promise<never> {
          throw new Error("Kafka unavailable");
        },
        async fetchOffsets(): Promise<never> {
          throw new Error("Kafka unavailable");
        }
      }
    );
    try {
      await collector.collect();
      const success = await kafkaLagCollectionSuccess.get();
      assert.equal(success.values[0].value, 0);
    } finally {
      console.error = originalError;
      await collector.stop();
    }
  });
});
