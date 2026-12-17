import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RequestUpdateNotifier, RequestUpdatedEvent } from "../realtime/request-update.types";
import { RequestRepository, RequestRecord } from "./request.types";
import { RequestService } from "./request.service";

const request: RequestRecord = {
  id: "541c9b23-f1b5-48a8-919a-f705ff82b619",
  title: "Access request",
  description: null,
  status: "PENDING",
  created_by: "08f2e451-73de-4ac6-9b2d-42bc71c3a799",
  created_at: new Date("2026-01-02T03:04:05.000Z"),
  updated_at: new Date("2026-01-02T03:04:05.000Z")
};

class FakeRequestRepository implements RequestRepository {
  failure: Error | undefined;
  outcome: "updated" | "not_found" | "conflict" = "updated";

  async create(): Promise<RequestRecord> {
    if (this.failure) throw this.failure;
    return request;
  }

  async list() {
    return {
      records: [request],
      pagination: { totalRecords: 1, totalPages: 1, page: 1, pageSize: 20 }
    };
  }

  async transitionStatus() {
    if (this.failure) throw this.failure;
    if (this.outcome === "updated") {
      return { outcome: "updated" as const, request: { ...request, status: "APPROVED" as const } };
    }
    return this.outcome === "conflict"
      ? { outcome: "conflict" as const, currentStatus: "APPROVED" as const }
      : { outcome: "not_found" as const };
  }
}

class FakeNotifier implements RequestUpdateNotifier {
  readonly events: RequestUpdatedEvent[] = [];

  publishRequestUpdate(event: RequestUpdatedEvent): void {
    this.events.push(event);
  }
}

describe("RequestService real-time notifications", () => {
  it("publishes only after request creation succeeds", async () => {
    const repository = new FakeRequestRepository();
    const notifier = new FakeNotifier();
    const service = new RequestService(repository, undefined, notifier);

    await service.create({
      title: request.title,
      description: null,
      created_by: request.created_by
    });

    assert.equal(notifier.events.length, 1);
    assert.equal(notifier.events[0]?.request.id, request.id);
    assert.ok(notifier.events[0]?.eventId);

    repository.failure = new Error("transaction failed");
    await assert.rejects(service.create({
      title: request.title,
      description: null,
      created_by: request.created_by
    }), /transaction failed/);
    assert.equal(notifier.events.length, 1);
  });

  it("publishes only successful status transitions", async () => {
    const repository = new FakeRequestRepository();
    const notifier = new FakeNotifier();
    const service = new RequestService(repository, undefined, notifier);

    await service.transitionStatus(request.id, "APPROVED");
    assert.equal(notifier.events.length, 1);
    assert.equal(notifier.events[0]?.request.status, "APPROVED");

    repository.outcome = "conflict";
    await service.transitionStatus(request.id, "REJECTED");
    repository.outcome = "not_found";
    await service.transitionStatus(request.id, "REJECTED");
    assert.equal(notifier.events.length, 1);

    repository.failure = new Error("transaction failed");
    await assert.rejects(service.transitionStatus(request.id, "REJECTED"), /transaction failed/);
    assert.equal(notifier.events.length, 1);
  });
});
