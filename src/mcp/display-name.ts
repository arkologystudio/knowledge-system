/**
 * Operator-set display name for this brain's MCP server.
 *
 * MCP clients suggest a connector name from what the server says about itself:
 * the OAuth protected-resource `resource_name` and the `initialize`
 * `serverInfo`. Unset, both keep the engine defaults ("GBrain MCP Server" /
 * "gbrain"). Set `GBRAIN_MCP_DISPLAY_NAME` (e.g. "Arkology Knowledge System")
 * to brand a deployment.
 */
const MAX_LEN = 80;

export function mcpDisplayName(env: Record<string, string | undefined> = process.env): string | undefined {
  const raw = env.GBRAIN_MCP_DISPLAY_NAME;
  if (!raw) return undefined;
  // eslint-disable-next-line no-control-regex
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_LEN).trim();
  return clean || undefined;
}

/** `resource_name` for /.well-known/oauth-protected-resource. */
export function mcpResourceName(env: Record<string, string | undefined> = process.env): string {
  return mcpDisplayName(env) ?? 'GBrain MCP Server';
}

/** `serverInfo` for the MCP initialize result. */
export function mcpServerInfo(version: string, env: Record<string, string | undefined> = process.env): { name: string; version: string; title?: string } {
  const display = mcpDisplayName(env);
  return display ? { name: display, title: display, version } : { name: 'gbrain', version };
}
