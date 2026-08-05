const SAFE_ERROR_NAME = /^(?:Error|[A-Za-z][A-Za-z0-9]{0,57}Error)$/;

export function getSafeErrorName(error: unknown): string {
  if (!(error instanceof Error)) {
    return "NonErrorThrown";
  }

  return SAFE_ERROR_NAME.test(error.name) ? error.name : "Error";
}
