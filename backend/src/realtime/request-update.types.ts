import { RequestRecord } from "../requests/request.types";

export interface RequestUpdatedEvent {
  eventId: string;
  request: RequestRecord;
}

export interface RequestUpdateNotifier {
  publishRequestUpdate(event: RequestUpdatedEvent): void;
}
