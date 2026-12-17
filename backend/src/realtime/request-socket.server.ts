import { createAdapter } from "@socket.io/redis-adapter";
import { createClient, RedisClientType } from "redis";
import { Server as HttpServer } from "node:http";
import { Server, Socket } from "socket.io";
import {
  RequestUpdatedEvent,
  RequestUpdateNotifier
} from "./request-update.types";
import {
  createSocketTokenVerifier,
  SocketAuthOptions,
  SocketPrincipal
} from "./socket-auth";
import { logWithTrace } from "../observability/tracing-context";
import { flowOpsRoles } from "../auth/auth.types";

interface ClientToServerEvents {}

interface ServerToClientEvents {
  "request.updated": (event: RequestUpdatedEvent) => void;
}

interface InterServerEvents {}

interface SocketData {
  principal: SocketPrincipal;
}

export interface RequestSocketServerOptions extends SocketAuthOptions {
  redisUrl: string;
  allowedOrigin: string;
}

type RequestSocket = Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;

export class RequestSocketServer implements RequestUpdateNotifier {
  private readonly io: Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
  private readonly publisher: RedisClientType;
  private readonly subscriber: RedisClientType;
  private readonly allowedOrigins: string[];
  private readonly verifyToken: (token: string) => Promise<SocketPrincipal>;
  private started = false;

  constructor(httpServer: HttpServer, private readonly options: RequestSocketServerOptions) {
    this.verifyToken = createSocketTokenVerifier(options);
    this.publisher = createClient({ url: options.redisUrl });
    this.subscriber = this.publisher.duplicate();
    this.allowedOrigins = options.allowedOrigin.split(",").map((origin) => origin.trim()).filter(Boolean);
    this.publisher.on("error", (error) => logWithTrace("error", "socket_redis_publisher_error", {
      error: error.message
    }));
    this.subscriber.on("error", (error) => logWithTrace("error", "socket_redis_subscriber_error", {
      error: error.message
    }));
    this.io = new Server(httpServer, {
      cors: {
        origin: this.allowedOrigins,
        methods: ["GET", "POST"]
      },
      allowRequest: (request, callback) => {
        const origin = request.headers.origin;
        callback(null, !origin || this.allowedOrigins.includes(origin));
      },
      transports: ["websocket", "polling"]
    });
    this.io.use((socket, next) => {
      void this.authenticate(socket).then(() => next()).catch(() => {
        next(new Error("unauthorized"));
      });
    });
    this.io.on("connection", (socket) => this.onConnection(socket));
  }

  async start(): Promise<void> {
    if (this.started) return;
    await Promise.all([this.publisher.connect(), this.subscriber.connect()]);
    this.io.adapter(createAdapter(this.publisher, this.subscriber));
    this.started = true;
    logWithTrace("info", "request_socket_server_started");
  }

  publishRequestUpdate(event: RequestUpdatedEvent): void {
    if (!this.started) {
      throw new Error("Request Socket.IO server is not ready");
    }
    const rooms = [
      `user:${event.request.created_by}`,
      ...(event.request.created_by ? ["role:APPROVER", "role:ADMIN"] : [])
    ];
    this.io.to(rooms).emit("request.updated", event);
  }

  async close(): Promise<void> {
    if (this.io) {
      await new Promise<void>((resolve) => this.io.close(() => resolve()));
    }
    const clients = [this.publisher, this.subscriber];
    await Promise.all(clients.map(async (client) => {
      if (client.isOpen) await client.quit();
    }));
    this.started = false;
  }

  private async authenticate(socket: RequestSocket): Promise<void> {
    const token = socket.handshake.auth["token"];
    if (typeof token !== "string" || token.length === 0) {
      throw new Error("Socket access token is required");
    }
    const principal = await this.verifyToken(token);
    if (!principal.roles.some((role) => flowOpsRoles.includes(role))) {
      throw new Error("Socket principal has no FlowOps role");
    }
    socket.data.principal = principal;
  }

  private onConnection(socket: RequestSocket): void {
    const principal = socket.data.principal;
    const rooms = [
      `user:${principal.subject}`,
      ...principal.roles.map((role) => `role:${role}`)
    ];
    void socket.join(rooms);
    const expiresInMs = socket.data.principal.expiresAt * 1_000 - Date.now();
    const expiryTimer = setTimeout(() => socket.disconnect(true), Math.max(0, expiresInMs));
    expiryTimer.unref();
    socket.once("disconnect", () => clearTimeout(expiryTimer));
    logWithTrace("info", "request_socket_connected", {
      userId: principal.subject,
      socketId: socket.id
    });
  }
}
