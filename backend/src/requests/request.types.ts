import { QueryResultRow } from "pg";

export interface CreateRequestInput {
  title: string;
  description: string | null;
  created_by: string;
}

export interface RequestRecord extends QueryResultRow {
  id: string;
  title: string;
  description: string | null;
  status: "PENDING" | "APPROVED" | "REJECTED";
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

export type RequestStatus = RequestRecord["status"];
export type SortOrder = "asc" | "desc";

export interface ListRequestsQuery {
  page: number;
  pageSize: number;
  status?: RequestStatus;
  search?: string;
  sortOrder: SortOrder;
  ownerId?: string;
}

export interface PaginatedRequests {
  records: RequestRecord[];
  pagination: {
    totalRecords: number;
    totalPages: number;
    page: number;
    pageSize: number;
  };
}

export type RequestDecision = "APPROVED" | "REJECTED";

export type TransitionRequestResult =
  | { outcome: "updated"; request: RequestRecord }
  | { outcome: "not_found" }
  | { outcome: "conflict"; currentStatus: RequestStatus };

export interface RequestRepository {
  create(input: CreateRequestInput): Promise<RequestRecord>;
  list(query: ListRequestsQuery): Promise<PaginatedRequests>;
  transitionStatus(id: string, status: RequestDecision): Promise<TransitionRequestResult>;
}
