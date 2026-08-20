const REQUIRED_STRIPE_MCP_TOOLS = [
  "stripe_api_search",
  "stripe_api_details",
  "stripe_api_read",
  "stripe_api_write",
  "search_stripe_documentation",
] as const;

export function hasRequiredStripeMcpTools(
  tools: readonly { name: string }[],
): boolean {
  const available = new Set(tools.map(tool => tool.name));
  return REQUIRED_STRIPE_MCP_TOOLS.every(name => available.has(name));
}
