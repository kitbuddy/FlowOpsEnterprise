import { createHash } from "node:crypto";
import { ListRequestsQuery, PaginatedRequests, RequestRecord } from "./request.types";
import { redisCacheStore } from "../redis/redis-client";
import { recordCacheOutcome } from "../observability/metrics";
import { logWithTrace } from "../observability/tracing-context";

export interface RequestListCacheStore {
  getGeneration(): Promise<string | null>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  invalidate(): Promise<void>;
}

function log(
  level: "info" | "warn" | "error",
  message: string,
  fields: Record<string, unknown> = {}
): void {
  logWithTrace(level, message, fields);
}

function queryFingerprint(query: ListRequestsQuery): string {
  const normalized = {
    page: query.page,
    pageSize: query.pageSize,
    status: query.status ?? null,
    search: query.search ?? null,
    sortOrder: query.sortOrder,
    ownerId: query.ownerId ?? null
  };
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createRequestListCacheKey(
  query: ListRequestsQuery,
  generation: string
): string {
  return `flowops:requests:list:${generation}:${queryFingerprint(query)}`;
}

function parsePaginatedRequests(value: unknown): PaginatedRequests | null {
  if (!isRecord(value) || !("records" in value) || !("pagination" in value)) {
    return null;
  }
  const pagination = value.pagination;
  if (!isRecord(pagination)) {
    return null;
  }
  const { totalRecords, totalPages, page, pageSize } = pagination;
  if (
    !Array.isArray(value.records) ||
    typeof totalRecords !== "number" ||
    typeof totalPages !== "number" ||
    typeof page !== "number" ||
    typeof pageSize !== "number"
  ) {
    return null;
  }

  const records = value.records.map((record) => {
    if (
      !isRecord(record) ||
      !("id" in record) ||
      typeof record.id !== "string" ||
      !("title" in record) ||
      typeof record.title !== "string" ||
      !("description" in record) ||
      (record.description !== null && typeof record.description !== "string") ||
      !("status" in record) ||
      (record.status !== "PENDING" && record.status !== "APPROVED" && record.status !== "REJECTED") ||
      !("created_by" in record) ||
      typeof record.created_by !== "string" ||
      !("created_at" in record) ||
      !("updated_at" in record) ||
      typeof record.created_at !== "string" ||
      typeof record.updated_at !== "string"
    ) {
      return null;
    }
    const createdAt = new Date(record.created_at);
    const updatedAt = new Date(record.updated_at);
    if (Number.isNaN(createdAt.getTime()) || Number.isNaN(updatedAt.getTime())) {
      return null;
    }
    return {
      id: record.id,
      title: record.title,
      description: record.description,
      status: record.status,
      created_by: record.created_by,
      created_at: createdAt,
      updated_at: updatedAt
    } satisfies RequestRecord;
  });
  const validRecords = records.filter((record): record is RequestRecord => record !== null);
  if (validRecords.length !== records.length) {
    return null;
  }

  return {
    records: validRecords,
    pagination: {
      totalRecords,
      totalPages,
      page,
      pageSize
    }
  };
}

export class RequestListCache {
  private readonly inFlight = new Map<string, Promise<PaginatedRequests>>();

  constructor(
    private readonly store: RequestListCacheStore,
    private readonly ttlSeconds: number
  ) {
    if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) {
      throw new Error("Request list cache TTL must be a positive integer");
    }
  }

  async getOrLoad(
    query: ListRequestsQuery,
    load: () => Promise<PaginatedRequests>
  ): Promise<PaginatedRequests> {
    let generation: string | null;
    let key: string | null = null;
    try {
      generation = await this.store.getGeneration();
      if (generation === null) {
        recordCacheOutcome("miss");
        log("warn", "request_list_cache_bypassed", {
          reason: "redis_unavailable",
          page: query.page
        });
        return load();
      }

      key = createRequestListCacheKey(query, generation);
      const cached = await this.store.get(key);
      if (cached !== null) {
        const currentGeneration = await this.store.getGeneration();
        if (currentGeneration !== generation) {
          recordCacheOutcome("miss");
          log("info", "request_list_cache_hit_discarded", {
            key,
            generation,
            currentGeneration
          });
          return load();
        }
        try {
          const parsed: unknown = JSON.parse(cached);
          const cachedResult = parsePaginatedRequests(parsed);
          if (cachedResult) {
            recordCacheOutcome("hit");
            log("info", "request_list_cache_hit", { key });
            return cachedResult;
          }
          log("warn", "request_list_cache_invalid_payload", { key });
        } catch (error) {
          log("warn", "request_list_cache_invalid_json", {
            key,
            error: error instanceof Error ? error.message : String(error)
          });
        }
      }
    } catch (error) {
      recordCacheOutcome("miss");
      log("error", "request_list_cache_read_failed", {
        error: error instanceof Error ? error.message : String(error),
        page: query.page
      });
      return load();
    }

    if (!key || generation === null) {
      return load();
    }

    recordCacheOutcome("miss");
    const pending = this.inFlight.get(key);
    if (pending) {
      log("info", "request_list_cache_population_joined", { key });
      return pending;
    }

    const population = load().then(async (result) => {
      try {
        const currentGeneration = await this.store.getGeneration();
        if (currentGeneration === generation) {
          await this.store.set(key, JSON.stringify(result), this.ttlSeconds);
          log("info", "request_list_cache_populated", {
            key,
            ttlSeconds: this.ttlSeconds
          });
        } else {
          log("info", "request_list_cache_population_discarded", {
            key,
            generation,
            currentGeneration
          });
        }
      } catch (error) {
        log("error", "request_list_cache_write_failed", {
          key,
          error: error instanceof Error ? error.message : String(error)
        });
      }
      return result;
    });
    this.inFlight.set(key, population);
    try {
      return await population;
    } finally {
      if (this.inFlight.get(key) === population) {
        this.inFlight.delete(key);
      }
    }
  }

  async invalidate(): Promise<void> {
    try {
      await this.store.invalidate();
      log("info", "request_list_cache_invalidated");
    } catch (error) {
      log("error", "request_list_cache_invalidation_failed", {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
}

export function createRedisRequestListCache(ttlSeconds: number): RequestListCache {
  return new RequestListCache(redisCacheStore, ttlSeconds);
}
