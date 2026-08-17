const READ_ONLY_TOOL_PREFIX =
  /^(get|list|search|find|fetch|read|retrieve|lookup|query|describe|count|inspect)[_-]/i;

export function isReadOnlyOfficialHubSpotTool(name: string): boolean {
  return READ_ONLY_TOOL_PREFIX.test(name);
}
