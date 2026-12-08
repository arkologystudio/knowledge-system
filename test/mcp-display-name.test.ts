import { describe, expect, test } from 'bun:test';
import { mcpDisplayName, mcpResourceName, mcpServerInfo } from '../src/mcp/display-name.ts';

describe('mcp display name', () => {
  test('unset keeps the engine defaults', () => {
    expect(mcpDisplayName({})).toBeUndefined();
    expect(mcpResourceName({})).toBe('GBrain MCP Server');
    expect(mcpServerInfo('1.2.3', {})).toEqual({ name: 'gbrain', version: '1.2.3' });
  });
  test('set brands resource_name and serverInfo', () => {
    const env = { GBRAIN_MCP_DISPLAY_NAME: '  Arkology Knowledge System ' };
    expect(mcpResourceName(env)).toBe('Arkology Knowledge System');
    expect(mcpServerInfo('1.2.3', env)).toEqual({ name: 'Arkology Knowledge System', title: 'Arkology Knowledge System', version: '1.2.3' });
  });
  test('control characters stripped, length capped, blank ignored', () => {
    expect(mcpDisplayName({ GBRAIN_MCP_DISPLAY_NAME: 'A\nB\tC' })).toBe('A B C');
    expect(mcpDisplayName({ GBRAIN_MCP_DISPLAY_NAME: 'x'.repeat(200) })!.length).toBe(80);
    expect(mcpDisplayName({ GBRAIN_MCP_DISPLAY_NAME: ' \n ' })).toBeUndefined();
  });
});
