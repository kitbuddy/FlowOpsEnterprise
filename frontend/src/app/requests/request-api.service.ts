import { HttpClient, HttpParams } from "@angular/common/http";
import { Injectable, inject } from "@angular/core";
import { Observable } from "rxjs";
import {
  CreateRequestInput,
  ListRequestsParams,
  PaginatedRequests,
  RequestDecision,
  RequestRecord
} from "./request.models";

@Injectable({ providedIn: "root" })
export class RequestApiService {
  private readonly http = inject(HttpClient);
  private readonly requestsUrl = "http://localhost:3000/api/requests";

  list(params: ListRequestsParams): Observable<PaginatedRequests> {
    let httpParams = new HttpParams()
      .set("page", params.page)
      .set("pageSize", params.pageSize)
      .set("sortOrder", "desc");

    if (params.status) {
      httpParams = httpParams.set("status", params.status);
    }
    if (params.search) {
      httpParams = httpParams.set("search", params.search);
    }

    return this.http.get<PaginatedRequests>(this.requestsUrl, { params: httpParams });
  }

  create(input: CreateRequestInput): Observable<RequestRecord> {
    return this.http.post<RequestRecord>(this.requestsUrl, input);
  }

  updateStatus(id: string, status: RequestDecision): Observable<RequestRecord> {
    return this.http.patch<RequestRecord>(
      `${this.requestsUrl}/${encodeURIComponent(id)}/status`,
      { status }
    );
  }
}
