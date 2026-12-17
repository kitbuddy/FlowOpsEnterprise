import { setCircuitBreakerState } from "../observability/metrics";
import { logWithTrace } from "../observability/tracing-context";

export type CircuitBreakerState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface CircuitBreakerOptions {
  name: string;
  failureThreshold: number;
  executionTimeoutMs: number;
  recoveryIntervalMs: number;
  now?: () => number;
}

export class CircuitUnavailableError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = "CircuitUnavailableError";
  }
}

export class CircuitOpenError extends CircuitUnavailableError {
  constructor(name: string, state: CircuitBreakerState, retryAfterMs: number) {
    super(`${name} circuit breaker is ${state}`, retryAfterMs);
    this.name = "CircuitOpenError";
  }
}

export class CircuitExecutionTimeoutError extends CircuitUnavailableError {
  constructor(name: string, timeoutMs: number) {
    super(`${name} operation exceeded ${timeoutMs}ms`, 1_000);
    this.name = "CircuitExecutionTimeoutError";
  }
}

function logTransition(
  name: string,
  from: CircuitBreakerState,
  to: CircuitBreakerState,
  failureCount: number,
  reason: string
): void {
  logWithTrace("warn", "circuit_breaker_state_transition", {
    circuit: name,
    from,
    to,
    failureCount,
    reason
  });
}

export class CircuitBreaker {
  private currentState: CircuitBreakerState = "CLOSED";
  private failures = 0;
  private openedAt = 0;
  private halfOpenProbeInFlight = false;
  private readonly now: () => number;

  constructor(private readonly options: CircuitBreakerOptions) {
    if (!options.name.trim()) {
      throw new Error("Circuit breaker name is required");
    }
    if (!Number.isSafeInteger(options.failureThreshold) || options.failureThreshold <= 0) {
      throw new Error("Circuit breaker failure threshold must be a positive integer");
    }
    if (!Number.isSafeInteger(options.executionTimeoutMs) || options.executionTimeoutMs <= 0) {
      throw new Error("Circuit breaker execution timeout must be a positive integer");
    }
    if (!Number.isSafeInteger(options.recoveryIntervalMs) || options.recoveryIntervalMs <= 0) {
      throw new Error("Circuit breaker recovery interval must be a positive integer");
    }
    this.now = options.now ?? Date.now;
  }

  get state(): CircuitBreakerState {
    return this.currentState;
  }

  get failureCount(): number {
    return this.failures;
  }

  async execute<T>(operation: () => Promise<T>): Promise<T> {
    const probe = this.acquirePermission();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOperation = Promise.resolve().then(operation);
      const timedOut = new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(
          () => reject(new CircuitExecutionTimeoutError(
            this.options.name,
            this.options.executionTimeoutMs
          )),
          this.options.executionTimeoutMs
        );
      });
      const result = await Promise.race([timedOperation, timedOut]);
      this.recordSuccess(probe);
      return result;
    } catch (error) {
      this.recordFailure(probe, error);
      throw error;
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }

  private acquirePermission(): boolean {
    if (this.currentState === "OPEN") {
      const remainingMs = this.options.recoveryIntervalMs - (this.now() - this.openedAt);
      if (remainingMs > 0) {
        throw new CircuitOpenError(this.options.name, "OPEN", remainingMs);
      }
      this.transition("HALF_OPEN", "recovery_interval_elapsed");
    }

    if (this.currentState === "HALF_OPEN") {
      if (this.halfOpenProbeInFlight) {
        throw new CircuitOpenError(this.options.name, "HALF_OPEN", 1_000);
      }
      this.halfOpenProbeInFlight = true;
      return true;
    }
    return false;
  }

  private recordSuccess(probe: boolean): void {
    if (probe && this.currentState === "HALF_OPEN") {
      this.halfOpenProbeInFlight = false;
      this.failures = 0;
      this.transition("CLOSED", "half_open_probe_succeeded");
      return;
    }
    if (this.currentState === "CLOSED") {
      this.failures = 0;
    }
  }

  private recordFailure(probe: boolean, error: unknown): void {
    if (probe && this.currentState === "HALF_OPEN") {
      this.halfOpenProbeInFlight = false;
      this.failures = this.options.failureThreshold;
      this.open(`half_open_probe_failed: ${errorMessage(error)}`);
      return;
    }
    if (this.currentState !== "CLOSED") {
      return;
    }

    this.failures++;
    if (this.failures >= this.options.failureThreshold) {
      this.open(`failure_threshold_reached: ${errorMessage(error)}`);
    }
  }

  private open(reason: string): void {
    this.openedAt = this.now();
    this.transition("OPEN", reason);
  }

  private transition(next: CircuitBreakerState, reason: string): void {
    const previous = this.currentState;
    if (previous === next) {
      return;
    }
    this.currentState = next;
    setCircuitBreakerState(this.options.name, next);
    logTransition(this.options.name, previous, next, this.failures, reason);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function positiveIntegerEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") {
    return defaultValue;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

export const requestReadCircuitBreaker = new CircuitBreaker({
  name: "yugabyte_read",
  failureThreshold: positiveIntegerEnv("DB_CIRCUIT_FAILURE_THRESHOLD", 5),
  executionTimeoutMs: positiveIntegerEnv("DB_CIRCUIT_EXECUTION_TIMEOUT_MS", 3_000),
  recoveryIntervalMs: positiveIntegerEnv("DB_CIRCUIT_RECOVERY_INTERVAL_MS", 30_000)
});
