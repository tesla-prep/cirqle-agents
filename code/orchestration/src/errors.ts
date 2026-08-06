import { isGrpcDeadlineError, isGrpcServiceError } from "@temporalio/client";
import { WorkflowNotFoundError } from "@temporalio/common";

export type TemporalClientErrorCode =
  | "auth"
  | "invalid_state"
  | "not_found"
  | "timeout"
  | "unavailable";

export class TemporalClientError extends Error {
  readonly code: TemporalClientErrorCode;

  constructor(code: TemporalClientErrorCode) {
    super(`Temporal client failed: ${code}.`);
    this.name = "TemporalClientError";
    this.code = code;
  }
}

const GRPC_STATUS = {
  invalidArgument: 3,
  permissionDenied: 7,
  failedPrecondition: 9,
  unauthenticated: 16,
} as const;

function grpcStatusCode(error: unknown): number | undefined {
  let current = error;
  while (current instanceof Error) {
    if (isGrpcServiceError(current)) {
      return current.code;
    }
    current = (current as Error & { cause?: unknown }).cause;
  }
  return undefined;
}

export function classifyTemporalClientFailure(error: unknown): never {
  if (error instanceof TemporalClientError) {
    throw error;
  }
  if (error instanceof WorkflowNotFoundError) {
    throw new TemporalClientError("not_found");
  }
  if (isGrpcDeadlineError(error)) {
    throw new TemporalClientError("timeout");
  }
  const status = grpcStatusCode(error);
  if (
    status === GRPC_STATUS.unauthenticated ||
    status === GRPC_STATUS.permissionDenied
  ) {
    throw new TemporalClientError("auth");
  }
  if (
    status === GRPC_STATUS.invalidArgument ||
    status === GRPC_STATUS.failedPrecondition
  ) {
    throw new TemporalClientError("invalid_state");
  }
  throw new TemporalClientError("unavailable");
}
