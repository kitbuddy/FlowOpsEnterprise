import { Admin, Kafka } from "kafkajs";
import { kafkaConsumerLag, kafkaLagCollectionSuccess } from "./metrics";
import { logWithTrace } from "./tracing-context";

export class KafkaLagCollector {
  private readonly admin: Pick<Admin, "connect" | "disconnect" | "fetchTopicOffsets" | "fetchOffsets">;
  private timer: NodeJS.Timeout | undefined;
  private connected = false;
  private collecting = false;

  constructor(
    brokers: string[],
    private readonly groupId: string,
    private readonly topic: string,
    private readonly intervalMs = 15_000,
    admin?: Pick<Admin, "connect" | "disconnect" | "fetchTopicOffsets" | "fetchOffsets">
  ) {
    const kafka = new Kafka({
      clientId: "flowops-api-metrics",
      brokers,
      retry: { initialRetryTime: 250, retries: 2 }
    });
    this.admin = admin ?? kafka.admin();
  }

  async start(): Promise<void> {
    if (this.timer) {
      return;
    }
    this.timer = setInterval(() => {
      void this.collect();
    }, this.intervalMs);
    this.timer.unref();
    await this.collect();
  }

  async stop(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.connected) {
      await this.admin.disconnect();
      this.connected = false;
    }
  }

  async collect(): Promise<void> {
    if (this.collecting) {
      return;
    }
    this.collecting = true;
    try {
      if (!this.connected) {
        await this.admin.connect();
        this.connected = true;
      }

      const [endOffsets, committedOffsets] = await Promise.all([
        this.admin.fetchTopicOffsets(this.topic),
        this.admin.fetchOffsets({ groupId: this.groupId, topics: [this.topic] })
      ]);
      const committedByPartition = new Map(
        committedOffsets
          .find((entry) => entry.topic === this.topic)
          ?.partitions.map((partition) => [partition.partition, partition.offset]) ?? []
      );

      for (const endOffset of endOffsets) {
        const committed = committedByPartition.get(endOffset.partition);
        const lag = committed && committed !== "-1"
          ? Math.max(0, Number(endOffset.high) - Number(committed))
          : Math.max(0, Number(endOffset.high) - Number(endOffset.low));
        kafkaConsumerLag.labels(
          this.groupId,
          this.topic,
          String(endOffset.partition)
        ).set(lag);
      }
      kafkaLagCollectionSuccess.set(1);
    } catch (error) {
      kafkaLagCollectionSuccess.set(0);
      logWithTrace("error", "kafka_lag_collection_failed", {
        topic: this.topic,
        group: this.groupId,
        error: error instanceof Error ? error.message : String(error)
      });
      if (this.connected) {
        try {
          await this.admin.disconnect();
        } catch (disconnectError) {
          logWithTrace("error", "kafka_lag_admin_disconnect_failed", {
            error: disconnectError instanceof Error ? disconnectError.message : String(disconnectError)
          });
        }
        this.connected = false;
      }
    } finally {
      this.collecting = false;
    }
  }
}
