import {
  CreateRequestInput,
  ListRequestsQuery,
  PaginatedRequests,
  RequestDecision,
  RequestRecord,
  RequestRepository,
  TransitionRequestResult
} from "./request.types";
import { RequestListCache } from "./request-list.cache";
import { randomUUID } from "node:crypto";
import { RequestUpdateNotifier } from "../realtime/request-update.types";

export class RequestService {
  constructor(
    private readonly repository: RequestRepository,
    private readonly listCache?: RequestListCache,
    private readonly updateNotifier?: RequestUpdateNotifier
  ) {}

  async create(input: CreateRequestInput): Promise<RequestRecord> {
    const request = await this.repository.create(input);
    await this.listCache?.invalidate();
    this.updateNotifier?.publishRequestUpdate({ eventId: randomUUID(), request });
    return request;
  }

  list(query: ListRequestsQuery): Promise<PaginatedRequests> {
    return this.listCache
      ? this.listCache.getOrLoad(query, () => this.repository.list(query))
      : this.repository.list(query);
  }

  async transitionStatus(id: string, status: RequestDecision): Promise<TransitionRequestResult> {
    const result = await this.repository.transitionStatus(id, status);
    if (result.outcome === "updated") {
      await this.listCache?.invalidate();
      this.updateNotifier?.publishRequestUpdate({
        eventId: randomUUID(),
        request: result.request
      });
    }
    return result;
  }
}
