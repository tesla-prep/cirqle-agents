type CustomerFacingLogEvent =
  | "service_started"
  | "service_stopped"
  | "service_failed"
  | "webhook_accepted"
  | "webhook_ignored"
  | "webhook_rejected"
  | "webhook_unavailable";

export type SanitizedErrorClass =
  | "configuration"
  | "authentication"
  | "contract"
  | "timeout"
  | "unavailable"
  | "unexpected";

export type CustomerFacingLogEntry = {
  event: CustomerFacingLogEvent;
  eventId?: string;
  contactId?: number;
  errorClass?: SanitizedErrorClass;
};

export class CustomerFacingLogger {
  write(entry: CustomerFacingLogEntry): void {
    console.log(JSON.stringify(entry));
  }
}

export function sanitizedErrorClass(error: Error): SanitizedErrorClass {
  const name = error.name.toLocaleLowerCase();
  if (name.includes("configuration")) return "configuration";
  if (name.includes("validation")) return "authentication";
  if (name.includes("capability")) return "contract";
  if (name.includes("temporal")) return "unavailable";
  return "unexpected";
}
