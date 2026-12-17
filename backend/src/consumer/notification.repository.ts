import { pool } from "../database/pool";
import { RequestEvent } from "./request-event.types";

export class NotificationRepository {
  async process(event: RequestEvent): Promise<"processed" | "duplicate"> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query<{ event_id: string }>(
        `INSERT INTO processed_events (event_id, event_type)
         VALUES ($1, $2)
         ON CONFLICT (event_id) DO NOTHING
         RETURNING event_id`,
        [event.eventId, event.eventType]
      );

      if (inserted.rows.length === 0) {
        await client.query("COMMIT");
        return "duplicate";
      }

      await client.query(
        `INSERT INTO notifications (event_id, request_id, event_type, payload)
         VALUES ($1, $2, $3, $4::jsonb)`,
        [event.eventId, event.requestId, event.eventType, JSON.stringify(event)]
      );
      await client.query("COMMIT");
      return "processed";
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        console.error("Failed to roll back notification transaction", rollbackError);
      }
      throw error;
    } finally {
      client.release();
    }
  }
}
