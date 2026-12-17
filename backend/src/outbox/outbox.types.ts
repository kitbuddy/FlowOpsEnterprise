export type RequestEventType =
  | "REQUEST_CREATED"
  | "REQUEST_APPROVED"
  | "REQUEST_REJECTED";

export interface OutboxEvent {
  id: string;
  event_type: RequestEventType;
  request_id: string;
  payload: Record<string, unknown>;
  created_at: Date;
  attempts: number;
  correlation_id: string | null;
  traceparent: string | null;
  tracestate: string | null;
}

export interface OutboxRepository {
  claimPending(limit: number, leaseMs: number): Promise<OutboxEvent[]>;
  markPublished(id: string): Promise<void>;
  markFailed(id: string, error: string, retryDelayMs: number): Promise<void>;
}

export interface EventProducer {
  connect(): Promise<void>;
  publish(event: OutboxEvent): Promise<void>;
  disconnect(): Promise<void>;
}
