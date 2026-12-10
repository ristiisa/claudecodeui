import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { McpProvider } from '@/modules/providers/shared/mcp/mcp.provider.js';
import type { McpScope, ProviderMcpServer, UpsertProviderMcpServerInput } from '@/shared/types.js';
import {
  AppError,
  readObjectRecord,
  readStringArray,
  readStringRecord,
  writeJsonConfig,
} from '@/shared/utils.js';

// agy reads MCP servers only from its global file (plus plugins).
const MCP_CONFIG_PATH = path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');

/** Reads the config; agy creates it empty, which is not valid JSON. */
async function readMcpConfig(): Promise<Record<string, unknown>> {
  try {
    const content = await readFile(MCP_CONFIG_PATH, 'utf8');
    return content.trim() ? readObjectRecord(JSON.parse(content)) ?? {} : {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }
}

export class AgyMcpProvider extends McpProvider {
  constructor() {
    super('agy', ['user'], ['stdio', 'http']);
  }

  protected async readScopedServers(): Promise<Record<string, unknown>> {
    const config = await readMcpConfig();
    return readObjectRecord(config.mcpServers) ?? {};
  }

  protected async writeScopedServers(_scope: McpScope, _workspacePath: string, servers: Record<string, unknown>): Promise<void> {
    const config = await readMcpConfig();
    config.mcpServers = servers;
    await writeJsonConfig(MCP_CONFIG_PATH, config);
  }

  protected buildServerConfig(input: UpsertProviderMcpServerInput): Record<string, unknown> {
    if (input.transport === 'stdio') {
      if (!input.command?.trim()) {
        throw new AppError('command is required for stdio MCP servers.', { code: 'MCP_COMMAND_REQUIRED', statusCode: 400 });
      }
      return { command: input.command, args: input.args ?? [], env: input.env ?? {} };
    }
    if (!input.url?.trim()) {
      throw new AppError('url is required for http MCP servers.', { code: 'MCP_URL_REQUIRED', statusCode: 400 });
    }
    return { url: input.url, headers: input.headers ?? {} };
  }

  protected normalizeServerConfig(scope: McpScope, name: string, rawConfig: unknown): ProviderMcpServer | null {
    if (!rawConfig || typeof rawConfig !== 'object') {
      return null;
    }
    const config = rawConfig as Record<string, unknown>;
    if (typeof config.command === 'string') {
      return {
        provider: 'agy',
        name,
        scope,
        transport: 'stdio',
        command: config.command,
        args: readStringArray(config.args),
        env: readStringRecord(config.env),
      };
    }
    const url = typeof config.url === 'string' ? config.url : typeof config.serverUrl === 'string' ? config.serverUrl : null;
    if (url) {
      return { provider: 'agy', name, scope, transport: 'http', url, headers: readStringRecord(config.headers) };
    }
    return null;
  }
}
