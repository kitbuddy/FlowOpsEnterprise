import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RequestListCache, createRequestListCacheKey, RequestListCacheStore } from "./request-list.cache";
import {
  CreateRequestInput,
  ListRequestsQuery,
  PaginatedRequests,
  RequestDecision,
  RequestRecord,
  RequestRepository,
  TransitionRequestResult
} from "./request.types";
import { RequestService } from "./request.service";
import { CircuitBreaker } from "../database/circuit-breaker";

const query: ListRequestsQuery = {
  page: 1,
  pageSize: 20,
  status: "PENDING",
  search: "network",
  sortOrder: "desc"
};

const result: PaginatedRequests = {
  records: [{
    id: "541c9b23-f1b5-48a8-919a-f705ff82b619",
    title: "Network access",
    description: null,
    status: "PENDING",
    created_by: "c7095074-435f-44ec-82c2-095f48d4ad63",
    created_at: new Date("2026-01-02T03:04:05.000Z"),
    updated_at: new Date("2026-01-02T03:04:05.000Z")
  }],
  pagination: { totalRecords: 1, totalPages: 1, page: 1, pageSize: 20 }
};

class MemoryCacheStore implements RequestListCacheStore {
  generation = 1;
  readonly entries = new Map<string, { value: string; ttlSeconds: number }>();
  failReads = false;
  unavailable = false;
  afterGet?: () => void;

  async getGeneration(): Promise<string | null> {
    return this.unavailable ? null : String(this.generation);
  }

  async get(key: string): Promise<string | null> {
    if (this.failReads) {
      throw new Error("Redis read failed");
    }
    const value = this.entries.get(key)?.value ?? null;
    this.afterGet?.();
    return value;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (this.unavailable) {
      throw new Error("Redis unavailable");
    }
    this.entries.set(key, { value, ttlSeconds });
  }

  async invalidate(): Promise<void> {
    if (this.unavailable) {
      throw new Error("Redis unavailable");
    }
    this.generation++;
  }
}

describe("RequestListCache", () => {
  it("uses a cache entry for identical query parameters and applies the configured TTL", async () => {
    const store = new MemoryCacheStore();
    const cache = new RequestListCache(store, 60);
    let loads = 0;
    const load = async (): Promise<PaginatedRequests> => {
      loads++;
      return result;
    };

    assert.deepEqual(await cache.getOrLoad(query, load), result);
    assert.deepEqual(await cache.getOrLoad(query, load), result);
    assert.equal(loads, 1);
    assert.equal(store.entries.size, 1);
    assert.equal([...store.entries.values()][0].ttlSeconds, 60);
  });

  it("generates different keys for pagination, filters, sort order, and owner scope", () => {
    const base = createRequestListCacheKey(query, "7");
    assert.notEqual(createRequestListCacheKey({ ...query, page: 2 }, "7"), base);
    assert.notEqual(createRequestListCacheKey({ ...query, pageSize: 10 }, "7"), base);
    assert.notEqual(createRequestListCacheKey({ ...query, status: "APPROVED" }, "7"), base);
    assert.notEqual(createRequestListCacheKey({ ...query, search: "database" }, "7"), base);
    assert.notEqual(createRequestListCacheKey({ ...query, sortOrder: "asc" }, "7"), base);
    assert.notEqual(createRequestListCacheKey({ ...query, ownerId: "employee-one" }, "7"), base);
    assert.notEqual(
      createRequestListCacheKey({ ...query, ownerId: "employee-two" }, "7"),
      createRequestListCacheKey({ ...query, ownerId: "employee-one" }, "7")
    );
    assert.notEqual(createRequestListCacheKey(query, "8"), base);
  });

  it("shares concurrent cache population for the same query", async () => {
    const store = new MemoryCacheStore();
    const cache = new RequestListCache(store, 60);
    let loads = 0;
    let releaseLoad!: (value: PaginatedRequests) => void;
    const load = (): Promise<PaginatedRequests> => {
      loads++;
      return new Promise((resolve) => { releaseLoad = resolve; });
    };

    const first = cache.getOrLoad(query, load);
    const second = cache.getOrLoad(query, load);
    while (loads === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    releaseLoad(result);
    assert.deepEqual(await Promise.all([first, second]), [result, result]);
    assert.equal(loads, 1);
  });

  it("does not repopulate the active cache namespace when invalidation races a database read", async () => {
    const store = new MemoryCacheStore();
    const cache = new RequestListCache(store, 60);
    let signalLoadStarted!: () => void;
    let resolveLoad!: (value: PaginatedRequests) => void;
    const loadStarted = new Promise<void>((resolve) => { signalLoadStarted = resolve; });
    const pendingLoad = new Promise<PaginatedRequests>((resolve) => { resolveLoad = resolve; });

    const firstRead = cache.getOrLoad(query, () => {
      signalLoadStarted();
      return pendingLoad;
    });
    await loadStarted;
    await cache.invalidate();
    resolveLoad(result);
    await firstRead;

    assert.equal(store.entries.size, 0);
    let loadsAfterInvalidation = 0;
    await cache.getOrLoad(query, async () => {
      loadsAfterInvalidation++;
      return result;
    });
    assert.equal(loadsAfterInvalidation, 1);
    assert.equal(store.entries.size, 1);
  });

  it("discards a cache hit if invalidation happens while Redis is reading it", async () => {
    const store = new MemoryCacheStore();
    const cache = new RequestListCache(store, 60);
    await cache.getOrLoad(query, async () => result);
    store.afterGet = () => {
      store.generation++;
      store.afterGet = undefined;
    };
    const refreshed = {
      ...result,
      records: [{ ...result.records[0], status: "APPROVED" as const }]
    };
    let loads = 0;

    const returned = await cache.getOrLoad(query, async () => {
      loads++;
      return refreshed;
    });

    assert.equal(loads, 1);
    assert.equal(returned.records[0].status, "APPROVED");
  });

  it("falls back to the database when Redis is unavailable or a cache read fails", async () => {
    const store = new MemoryCacheStore();
    const cache = new RequestListCache(store, 60);
    let loads = 0;
    const load = async (): Promise<PaginatedRequests> => {
      loads++;
      return result;
    };

    store.unavailable = true;
    assert.deepEqual(await cache.getOrLoad(query, load), result);
    store.unavailable = false;
    store.failReads = true;
    assert.deepEqual(await cache.getOrLoad(query, load), result);
    assert.equal(loads, 2);
  });

  it("serves a valid Redis cache hit while the database circuit is open", async () => {
    const store = new MemoryCacheStore();
    const cache = new RequestListCache(store, 60);
    await cache.getOrLoad(query, async () => result);
    const breaker = new CircuitBreaker({
      name: "cached_read_test",
      failureThreshold: 1,
      executionTimeoutMs: 100,
      recoveryIntervalMs: 1_000
    });
    await assert.rejects(breaker.execute(async () => { throw new Error("database unavailable"); }));

    const cached = await cache.getOrLoad(query, () =>
      breaker.execute(async () => result)
    );

    assert.deepEqual(cached, result);
    assert.equal(breaker.state, "OPEN");
  });

  it("advances the cache generation after successful create and status transitions only", async () => {
    const store = new MemoryCacheStore();
    const cache = new RequestListCache(store, 60);
    const created: RequestRecord = result.records[0];
    let returnConflict = false;
    const repository: RequestRepository = {
      async create(_input: CreateRequestInput): Promise<RequestRecord> {
        return created;
      },
      async list(): Promise<PaginatedRequests> {
        return result;
      },
      async transitionStatus(_id: string, status: RequestDecision): Promise<TransitionRequestResult> {
        if (returnConflict) {
          return { outcome: "conflict", currentStatus: "APPROVED" };
        }
        return { outcome: "updated", request: { ...created, status } };
      }
    };
    const service = new RequestService(repository, cache);

    await service.create({ title: "Request", description: null, created_by: created.created_by });
    assert.equal(store.generation, 2);

    const updated = await service.transitionStatus(created.id, "APPROVED");
    assert.equal(updated.outcome, "updated");
    assert.equal(store.generation, 3);

    const rejected = await service.transitionStatus(created.id, "REJECTED");
    assert.equal(rejected.outcome, "updated");
    assert.equal(store.generation, 4);

    returnConflict = true;
    const conflict = await service.transitionStatus(created.id, "APPROVED");
    assert.equal(conflict.outcome, "conflict");
    assert.equal(store.generation, 4);
  });
});
