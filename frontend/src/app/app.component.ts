import { HttpErrorResponse } from "@angular/common/http";
import { ChangeDetectorRef, Component, DestroyRef, OnInit, inject } from "@angular/core";
import { FormsModule } from "@angular/forms";
import { takeUntilDestroyed } from "@angular/core/rxjs-interop";
import { Subject, debounceTime, distinctUntilChanged } from "rxjs";
import { firstValueFrom } from "rxjs";
import { OidcSecurityService } from "angular-auth-oidc-client";
import { AuthSessionService, FlowOpsRole } from "./auth/auth-session.service";
import { RequestApiService } from "./requests/request-api.service";
import { RequestRealtimeService, RequestUpdatedEvent } from "./requests/request-realtime.service";
import {
  CreateRequestInput,
  PaginatedRequests,
  RequestDecision,
  RequestRecord,
  RequestStatus
} from "./requests/request.models";

@Component({
  selector: "app-root",
  standalone: true,
  imports: [FormsModule],
  template: `
    <main class="shell">
      <header class="topbar">
        <a class="brand" href="/" aria-label="FlowOps Enterprise home">
          <span class="brand-mark">F</span>
          <span>FlowOps <strong>Enterprise</strong></span>
        </a>
        <span class="environment">
          <span class="environment-dot" [class.connected]="realtimeConnected"></span>
          {{ realtimeConnected ? 'LIVE UPDATES CONNECTED' : 'LIVE UPDATES RECONNECTING' }}
        </span>
      </header>

      <section class="hero">
        <div>
          <p class="eyebrow">WORKFLOW MANAGEMENT</p>
          <h1>Request management</h1>
          <p class="intro">Create requests, track decisions, and keep work moving.</p>
        </div>
        <div class="hero-mark" aria-hidden="true">R</div>
      </section>

      @if (canCreate) {
      <section class="create-panel" aria-labelledby="create-heading">
        <div class="panel-heading">
          <div class="heading-icon" aria-hidden="true">+</div>
          <div>
            <p class="eyebrow">NEW SUBMISSION</p>
            <h2 id="create-heading">Create a request</h2>
          </div>
        </div>

        @if (createError) {
          <div class="alert error-alert" role="alert">{{ createError }}</div>
        }
        @if (createSuccess) {
          <div class="alert success-alert" role="status">{{ createSuccess }}</div>
        }

        <form class="request-form" #requestForm="ngForm" (ngSubmit)="createRequest(requestForm)">
          <label class="field title-field">
            <span>Title <span class="required">*</span></span>
            <input
              name="title"
              type="text"
              [(ngModel)]="form.title"
              #titleInput="ngModel"
              maxlength="200"
              required
              placeholder="A short summary of your request"
              autocomplete="off">
            @if (titleInput.invalid && (titleInput.touched || requestForm.submitted)) {
              <span class="field-error">Enter a title to continue.</span>
            }
          </label>

          <label class="field description-field">
            <span>Description <span class="optional">OPTIONAL</span></span>
            <textarea
              name="description"
              [(ngModel)]="form.description"
              maxlength="5000"
              rows="3"
              placeholder="Add context or details to help reviewers"></textarea>
          </label>

          <div class="form-actions">
            <span class="form-note">New requests start with <strong>PENDING</strong> status.</span>
            <button class="primary-button" type="submit" [disabled]="creating">
              @if (creating) {
                <span class="spinner light"></span> Submitting…
              } @else {
                Submit request <span aria-hidden="true">→</span>
              }
            </button>
          </div>
        </form>
      </section>
      }

      <section class="requests-section" aria-labelledby="requests-heading">
        <div class="section-heading">
          <div>
            <p class="eyebrow">INBOX</p>
            <h2 id="requests-heading">{{ isEmployee ? 'My requests' : 'All requests' }}</h2>
          </div>
          <span class="record-count">{{ totalRecords }} {{ totalRecords === 1 ? 'request' : 'requests' }}</span>
        </div>

        <div class="toolbar">
          <label class="search-box">
            <span class="search-icon" aria-hidden="true">⌕</span>
            <input
              type="search"
              aria-label="Search request titles"
              placeholder="Search request titles"
              [value]="searchInput"
              (input)="onSearchInput($event)">
            @if (searchInput) {
              <button type="button" class="clear-search" aria-label="Clear search" (click)="clearSearch()">×</button>
            }
          </label>
          <label class="status-filter">
            <span class="filter-label">STATUS</span>
            <select aria-label="Filter by status" [(ngModel)]="selectedStatus" (ngModelChange)="onStatusChange()">
              <option value="">All statuses</option>
              <option value="PENDING">Pending</option>
              <option value="APPROVED">Approved</option>
              <option value="REJECTED">Rejected</option>
            </select>
          </label>
          <button type="button" class="refresh-button" (click)="loadRequests()" [disabled]="loading">
            <span aria-hidden="true">↻</span> Refresh
          </button>
        </div>

        @if (listError) {
          <div class="alert error-alert list-error" role="alert">
            <span>{{ listError }}</span>
            <button type="button" class="alert-action" (click)="loadRequests()">Try again</button>
          </div>
        }

        <div class="request-list" [attr.aria-busy]="loading">
          @if (loading) {
            <div class="loading-state" role="status">
              <span class="spinner"></span><span>Loading requests…</span>
            </div>
          } @else if (requests.length === 0 && !listError) {
            <div class="empty-state">
              <span class="empty-icon" aria-hidden="true">○</span>
              <h3>{{ searchInput || selectedStatus ? 'No matching requests' : 'Nothing here yet' }}</h3>
              <p>{{ searchInput || selectedStatus ? 'Try adjusting your search or filters.' : 'Create the first request to get things moving.' }}</p>
            </div>
          } @else {
            @for (request of requests; track request.id) {
              <article class="request-card">
                <div class="request-main">
                  <div class="request-icon" aria-hidden="true">{{ request.title.charAt(0).toUpperCase() }}</div>
                  <div class="request-content">
                    <div class="request-title-row">
                      <h3>{{ request.title }}</h3>
                      <span class="status-badge" [class]="statusClass(request.status)">
                        <span class="badge-dot"></span>{{ request.status }}
                      </span>
                    </div>
                    @if (request.description) {
                      <p class="request-description">{{ request.description }}</p>
                    }
                    <div class="request-meta">
                      <span>Created {{ formatDate(request.created_at) }}</span>
                      <span class="meta-separator">·</span>
                      <span class="creator-id" [title]="request.created_by">By {{ shortId(request.created_by) }}</span>
                    </div>
                    @if (actionErrors[request.id]) {
                      <div class="inline-error" role="alert">{{ actionErrors[request.id] }}</div>
                    }
                  </div>
                </div>
                @if (canDecide && request.status === 'PENDING') {
                  <div class="decision-actions">
                    <button
                      type="button"
                      class="decision-button reject-button"
                      [disabled]="actionInProgress === request.id"
                      (click)="decide(request, 'REJECTED')">
                      @if (actionInProgress === request.id && pendingDecision === 'REJECTED') {
                        <span class="spinner small"></span>
                      } @else { Reject }
                    </button>
                    <button
                      type="button"
                      class="decision-button approve-button"
                      [disabled]="actionInProgress === request.id"
                      (click)="decide(request, 'APPROVED')">
                      @if (actionInProgress === request.id && pendingDecision === 'APPROVED') {
                        <span class="spinner small light"></span>
                      } @else { Approve }
                    </button>
                  </div>
                }
              </article>
            }
          }
        </div>

        <div class="pagination">
          <span class="page-summary">
            @if (totalRecords > 0) {
              Showing {{ firstRecord }}–{{ lastRecord }} of {{ totalRecords }}
            } @else { No results }
          </span>
          <div class="page-controls">
            <label class="page-size-control">
              <span>Rows</span>
              <select aria-label="Rows per page" [(ngModel)]="pageSize" (ngModelChange)="onPageSizeChange()">
                <option [ngValue]="10">10</option>
                <option [ngValue]="20">20</option>
                <option [ngValue]="50">50</option>
                <option [ngValue]="100">100</option>
              </select>
            </label>
            <button type="button" class="page-button" aria-label="Previous page" [disabled]="page <= 1 || loading" (click)="changePage(page - 1)">‹</button>
            <span class="page-number">{{ page }} <span class="page-of">/ {{ totalPages || 1 }}</span></span>
            <button type="button" class="page-button" aria-label="Next page" [disabled]="page >= totalPages || loading" (click)="changePage(page + 1)">›</button>
          </div>
        </div>
      </section>

      <footer>
        <span>FLOWOPS ENTERPRISE</span>
        <span>Request workflow workspace</span>
      </footer>
    </main>
  `,
  styleUrl: "./app.component.css"
})
export class AppComponent implements OnInit {
  private readonly api = inject(RequestApiService);
  private readonly oidc = inject(OidcSecurityService);
  private readonly authSession = inject(AuthSessionService);
  private readonly realtime = inject(RequestRealtimeService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly changeDetector = inject(ChangeDetectorRef);
  private readonly searchChanges = new Subject<string>();
  private loadSequence = 0;
  private realtimeRevision = 0;

  requests: RequestRecord[] = [];
  page = 1;
  pageSize = 20;
  totalRecords = 0;
  totalPages = 0;
  selectedStatus: RequestStatus | "" = "";
  searchInput = "";
  creating = false;
  loading = false;
  createError = "";
  createSuccess = "";
  listError = "";
  actionInProgress = "";
  pendingDecision: RequestDecision | "" = "";
  actionErrors: Record<string, string> = {};
  realtimeConnected = false;
  userRoles: FlowOpsRole[] = [];
  form = { title: "", description: "" };

  get canCreate(): boolean {
    return this.userRoles.includes("EMPLOYEE") || this.userRoles.includes("ADMIN");
  }

  get canDecide(): boolean {
    return this.userRoles.includes("APPROVER") || this.userRoles.includes("ADMIN");
  }

  get isEmployee(): boolean {
    return this.userRoles.includes("EMPLOYEE") &&
      !this.userRoles.includes("APPROVER") &&
      !this.userRoles.includes("ADMIN");
  }

  get firstRecord(): number {
    return this.totalRecords === 0 ? 0 : (this.page - 1) * this.pageSize + 1;
  }

  get lastRecord(): number {
    return Math.min(this.page * this.pageSize, this.totalRecords);
  }

  ngOnInit(): void {
    this.searchChanges
      .pipe(debounceTime(300), distinctUntilChanged(), takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.page = 1;
        this.loadRequests();
      });
    this.realtime.connected$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((connected) => {
        this.realtimeConnected = connected;
        this.changeDetector.markForCheck();
      });
    this.realtime.reconnected$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.loadRequests());
    this.realtime.updates$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((event) => this.applyRealtimeUpdate(event));
    this.authSession.initialize()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (session) => {
          this.userRoles = session.roles;
          if (session.authenticated && session.roles.length > 0) {
            this.realtime.connect(() => firstValueFrom(this.oidc.getAccessToken()));
            this.loadRequests();
          } else {
            if (!session.authenticated) this.oidc.authorize();
          }
          this.changeDetector.markForCheck();
        },
        error: () => this.oidc.authorize()
      });
  }

  onSearchInput(event: Event): void {
    this.searchInput = (event.target as HTMLInputElement).value;
    this.searchChanges.next(this.searchInput.trim());
  }

  clearSearch(): void {
    this.searchInput = "";
    this.searchChanges.next("");
  }

  onStatusChange(): void {
    this.page = 1;
    this.loadRequests();
  }

  onPageSizeChange(): void {
    this.page = 1;
    this.loadRequests();
  }

  changePage(page: number): void {
    this.page = page;
    this.loadRequests();
  }

  loadRequests(): void {
    const sequence = ++this.loadSequence;
    const realtimeRevision = this.realtimeRevision;
    this.loading = true;
    this.listError = "";
    this.api.list({
      page: this.page,
      pageSize: this.pageSize,
      status: this.selectedStatus,
      search: this.searchInput.trim()
    }).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (result: PaginatedRequests) => {
        if (sequence !== this.loadSequence) {
          return;
        }
        if (realtimeRevision !== this.realtimeRevision) {
          this.loadRequests();
          return;
        }
        this.requests = result.records;
        this.totalRecords = result.pagination.totalRecords;
        this.totalPages = result.pagination.totalPages;
        this.page = result.pagination.page;
        this.pageSize = result.pagination.pageSize;
        this.loading = false;
        this.changeDetector.markForCheck();
      },
      error: (error: unknown) => {
        if (sequence !== this.loadSequence) {
          return;
        }
        this.listError = this.errorMessage(error, "Unable to load requests. Please try again.");
        this.loading = false;
        this.changeDetector.markForCheck();
      }
    });
  }

  createRequest(form: { valid: boolean | null; resetForm: () => void }): void {
    this.createError = "";
    this.createSuccess = "";
    if (form.valid !== true || this.creating) {
      return;
    }
    if (!this.form.title.trim()) {
      this.createError = "Enter a title to continue.";
      return;
    }
    const input: CreateRequestInput = {
      title: this.form.title.trim(),
      description: this.form.description.trim() || undefined
    };
    this.creating = true;
    this.api.create(input).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (created) => {
        this.creating = false;
        this.createSuccess = `“${created.title}” was created and is pending review.`;
        this.form = { title: "", description: "" };
        form.resetForm();
        this.changeDetector.markForCheck();
        this.page = 1;
        this.selectedStatus = "";
        this.searchInput = "";
        this.loadRequests();
      },
      error: (error: unknown) => {
        this.creating = false;
        this.createError = this.errorMessage(error, "Unable to create the request. Please try again.");
        this.changeDetector.markForCheck();
      }
    });
  }

  decide(request: RequestRecord, status: RequestDecision): void {
    if (request.status !== "PENDING" || this.actionInProgress) {
      return;
    }

    this.actionInProgress = request.id;
    this.pendingDecision = status;
    delete this.actionErrors[request.id];
    this.api.updateStatus(request.id, status).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (updated) => {
        this.requests = this.requests.map((item) => item.id === updated.id ? updated : item);
        this.actionInProgress = "";
        this.pendingDecision = "";
        this.changeDetector.markForCheck();
      },
      error: (error: unknown) => {
        this.actionInProgress = "";
        this.pendingDecision = "";
        if (error instanceof HttpErrorResponse && error.status === 409) {
          this.actionErrors[request.id] = "This request was already reviewed elsewhere. The list has been refreshed.";
          this.changeDetector.markForCheck();
          this.loadRequests();
          return;
        }
        if (error instanceof HttpErrorResponse && error.status === 404) {
          this.actionErrors[request.id] = "This request no longer exists. The list has been refreshed.";
          this.changeDetector.markForCheck();
          this.loadRequests();
          return;
        }
        this.actionErrors[request.id] = this.errorMessage(error, "Unable to update this request. Please try again.");
        this.changeDetector.markForCheck();
      }
    });
  }

  statusClass(status: RequestStatus): string {
    return `badge-${status.toLowerCase()}`;
  }

  formatDate(value: string): string {
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? "Unknown date"
      : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
  }

  shortId(value: string): string {
    return value.length > 18 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
  }

  private errorMessage(error: unknown, fallback: string): string {
    if (error instanceof HttpErrorResponse) {
      const message = error.error?.error;
      if (typeof message === "string") {
        return message;
      }
      if (error.status === 0) {
        return "Cannot connect to the API. Check that the backend is running.";
      }
    }
    return fallback;
  }

  private readonly seenRealtimeEventIds = new Set<string>();

  private applyRealtimeUpdate(event: RequestUpdatedEvent): void {
    if (!event.eventId || this.seenRealtimeEventIds.has(event.eventId)) {
      return;
    }
    this.seenRealtimeEventIds.add(event.eventId);
    if (this.seenRealtimeEventIds.size > 500) {
      const oldest = this.seenRealtimeEventIds.values().next().value;
      if (oldest) this.seenRealtimeEventIds.delete(oldest);
    }

    const index = this.requests.findIndex((request) => request.id === event.request.id);
    if (index < 0) {
      this.realtimeRevision++;
      this.loadRequests();
      return;
    }

    const current = this.requests[index];
    if (!current || new Date(current.updated_at).getTime() >=
      new Date(event.request.updated_at).getTime()) {
      return;
    }

    if (this.selectedStatus && event.request.status !== this.selectedStatus) {
      this.realtimeRevision++;
      this.loadRequests();
      return;
    }
    this.realtimeRevision++;
    this.requests = this.requests.map((request) =>
      request.id === event.request.id ? event.request : request
    );
    this.changeDetector.markForCheck();
  }
}
