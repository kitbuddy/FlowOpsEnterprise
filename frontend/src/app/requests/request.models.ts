export type RequestStatus = "PENDING" | "APPROVED" | "REJECTED";
export type RequestDecision = "APPROVED" | "REJECTED";

export interface RequestRecord {
  id: string;
  title: string;
  description: string | null;
  status: RequestStatus;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface CreateRequestInput {
  title: string;
  description?: string;
}

export interface ListRequestsParams {
  page: number;
  pageSize: number;
  status?: RequestStatus | "";
  search?: string;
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
