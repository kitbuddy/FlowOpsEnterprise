import { pool } from "../database/pool";
import {
  CreateRequestInput,
  ListRequestsQuery,
  PaginatedRequests,
  RequestDecision,
  RequestRecord,
  RequestRepository,
  TransitionRequestResult
} from "./request.types";
import { OutboxEvent, OutboxRepository, RequestEventType } from "../outbox/outbox.types";
import { CircuitBreaker, requestReadCircuitBreaker } from "../database/circuit-breaker";
import { captureTraceMetadata } from "../observability/tracing-context";

export class PgRequestRepository implements RequestRepository, OutboxRepository {
  constructor(
    private readonly readCircuitBreaker: CircuitBreaker = requestReadCircuitBreaker
  ) {}

  async create(input: CreateRequestInput): Promise<RequestRecord> {
    return this.withTransaction(async (client) => {
      const result = await client.query<RequestRecord>(
        `INSERT INTO requests (title, description, created_by)
         VALUES ($1, $2, $3)
         RETURNING id, title, description, status, created_by, created_at, updated_at`,
        [input.title, input.description, input.created_by]
      );
      const request = result.rows[0];
      if (!request) {
        throw new Error("Request insert did not return a row");
      }

      await this.insertOutboxEvent(client, "REQUEST_CREATED", request);
      return request;
    });
  }

  async list(query: ListRequestsQuery): Promise<PaginatedRequests> {
    return this.readCircuitBreaker.execute(async () => {
      const conditions: string[] = [];
      const values: unknown[] = [];

      if (query.status) {
        values.push(query.status);
        conditions.push(`status = $${values.length}`);
      }

      if (query.search) {
        values.push(`%${query.search}%`);
        conditions.push(`title ILIKE $${values.length}`);
      }

      if (query.ownerId) {
        values.push(query.ownerId);
        conditions.push(`created_by = $${values.length}`);
      }

      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      const countResult = await pool.query<{ total_records: string }>(
        `SELECT COUNT(*) AS total_records FROM requests ${whereClause}`,
        values
      );
      const totalRecords = Number(countResult.rows[0]?.total_records ?? 0);

      const listValues = [...values, query.pageSize, (query.page - 1) * query.pageSize];
      const recordsResult = await pool.query<RequestRecord>(
        `SELECT id, title, description, status, created_by, created_at, updated_at
         FROM requests
         ${whereClause}
         ORDER BY created_at ${query.sortOrder.toUpperCase()}, id ASC
         LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        listValues
      );

      return {
        records: recordsResult.rows,
        pagination: {
          totalRecords,
          totalPages: Math.ceil(totalRecords / query.pageSize),
          page: query.page,
          pageSize: query.pageSize
        }
      };
    });
  }

  async transitionStatus(id: string, status: RequestDecision): Promise<TransitionRequestResult> {
    return this.withTransaction(async (client) => {
      const updated = await client.query<RequestRecord>(
        `UPDATE requests
         SET status = $2, updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND status = 'PENDING'
         RETURNING id, title, description, status, created_by, created_at, updated_at`,
        [id, status]
      );

      const request = updated.rows[0];
      if (request) {
        await this.insertOutboxEvent(client, `REQUEST_${status}`, request);
        return { outcome: "updated", request };
      }

      const existing = await this.readCircuitBreaker.execute(() =>
        client.query<{ status: RequestRecord["status"] }>(
          "SELECT status FROM requests WHERE id = $1",
          [id]
        )
      );
      const row = existing.rows[0];
      return row
        ? { outcome: "conflict", currentStatus: row.status }
        : { outcome: "not_found" };
    });
  }

  async claimPending(limit: number, leaseMs: number): Promise<OutboxEvent[]> {
    return this.withTransaction(async (client) => {
      const candidates = await client.query<{ id: string }>(
        `SELECT id
         FROM outbox_events
         WHERE published_at IS NULL
           AND next_attempt_at <= CURRENT_TIMESTAMP
           AND (locked_until IS NULL OR locked_until <= CURRENT_TIMESTAMP)
         ORDER BY created_at, id
         FOR UPDATE SKIP LOCKED
         LIMIT $1`,
        [limit]
      );
      const ids = candidates.rows.map((row) => row.id);
      if (ids.length === 0) {
        return [];
      }

      const claimed = await client.query<OutboxEvent>(
        `UPDATE outbox_events
         SET locked_until = CURRENT_TIMESTAMP + ($2 * INTERVAL '1 millisecond'),
             attempts = attempts + 1
         WHERE id = ANY($1::uuid[])
         RETURNING id, event_type, request_id, payload, created_at, attempts,
                   correlation_id, traceparent, tracestate`,
        [ids, leaseMs]
      );
      return claimed.rows.sort((left, right) =>
        left.created_at.getTime() - right.created_at.getTime()
      );
    });
  }

  async markPublished(id: string): Promise<void> {
    const result = await pool.query<{ id: string }>(
      `UPDATE outbox_events
       SET published_at = CURRENT_TIMESTAMP, locked_until = NULL, last_error = NULL
       WHERE id = $1 AND published_at IS NULL
       RETURNING id`,
      [id]
    );
    if (result.rows.length !== 1) {
      throw new Error(`Could not mark outbox event ${id} as published`);
    }
  }

  async markFailed(id: string, error: string, retryDelayMs: number): Promise<void> {
    const result = await pool.query<{ id: string }>(
      `UPDATE outbox_events
       SET locked_until = NULL,
           next_attempt_at = CURRENT_TIMESTAMP + ($3 * INTERVAL '1 millisecond'),
           last_error = $2
       WHERE id = $1 AND published_at IS NULL
       RETURNING id`,
      [id, error.slice(0, 2000), retryDelayMs]
    );
    if (result.rows.length !== 1) {
      throw new Error(`Could not reschedule outbox event ${id}`);
    }
  }

  private async insertOutboxEvent(
    client: import("pg").PoolClient,
    eventType: RequestEventType,
    request: RequestRecord
  ): Promise<void> {
    const traceMetadata = captureTraceMetadata();
    await client.query(
      `INSERT INTO outbox_events
         (event_type, request_id, payload, correlation_id, traceparent, tracestate)
       VALUES ($1, $2, $3::jsonb, $4, $5, $6)`,
      [
        eventType,
        request.id,
        JSON.stringify(request),
        traceMetadata.correlationId,
        traceMetadata.traceparent,
        traceMetadata.tracestate
      ]
    );
  }

  private async withTransaction<T>(
    work: (client: import("pg").PoolClient) => Promise<T>
  ): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          console.error("Failed to roll back database transaction", rollbackError);
        }

        if (isSerializationFailure(error) && attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)));
          continue;
        }
        throw error;
      } finally {
        client.release();
      }
    }
  }
}

function isSerializationFailure(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "40001";
}
