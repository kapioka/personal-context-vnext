export const MCP_PATH = '/mcp';
export const MUSE_MCP_PATH = '/muse/mcp';

export function isMcpPath(path) {
  return path === MCP_PATH || path === MUSE_MCP_PATH;
}
