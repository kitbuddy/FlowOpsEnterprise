import { Injectable } from "@angular/core";
import { io, Socket } from "socket.io-client";
import { BehaviorSubject, Observable, Subject } from "rxjs";
import { RequestRecord } from "./request.models";

export interface RequestUpdatedEvent {
  eventId: string;
  request: RequestRecord;
}

@Injectable({ providedIn: "root" })
export class RequestRealtimeService {
  private socket: Socket | undefined;
  private readonly updatesSubject = new Subject<RequestUpdatedEvent>();
  private readonly connectedSubject = new BehaviorSubject(false);
  private readonly reconnectedSubject = new Subject<void>();

  readonly updates$: Observable<RequestUpdatedEvent> = this.updatesSubject.asObservable();
  readonly connected$: Observable<boolean> = this.connectedSubject.asObservable();
  readonly reconnected$: Observable<void> = this.reconnectedSubject.asObservable();

  connect(getAccessToken: () => Promise<string>): void {
    this.disconnect();
    const socket = io("http://localhost:3000", {
      autoConnect: false,
      transports: ["websocket", "polling"],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 500,
      reconnectionDelayMax: 10_000,
      auth: (callback) => {
        void getAccessToken().then(
          (token) => callback({ token }),
          () => callback({})
        );
      }
    });

    socket.on("connect", () => {
      this.connectedSubject.next(true);
      this.reconnectedSubject.next();
    });
    socket.on("disconnect", () => this.connectedSubject.next(false));
    socket.on("connect_error", () => this.connectedSubject.next(false));
    socket.on("request.updated", (event: RequestUpdatedEvent) => {
      this.updatesSubject.next(event);
    });

    this.socket = socket;
    socket.connect();
  }

  disconnect(): void {
    this.socket?.removeAllListeners();
    this.socket?.disconnect();
    this.socket = undefined;
    this.connectedSubject.next(false);
  }
}
