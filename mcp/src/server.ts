import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from '@modelcontextprotocol/sdk/types.js';

import type { FetchLike } from './client';
import { FintecClient } from './client';
import { FintecConfigError, loadConfig, type FintecConfig } from './config';
import type { OpenCaptureFile } from './capture';
import { createFintecTools } from './tools';

/**
 * The `fintec-mcp` stdio server (spec T4 / S1, S3, S4).
 *
 * It speaks MCP over stdio and reaches the ledger ONLY through `/api/v1`: no
 * Supabase client, no SQL, no service role (spec S5). Every failure is returned
 * as an MCP tool error (`isError: true`) whose text is the API's own message,
 * so an agent can read it and act instead of receiving a silent empty result.
 */

export const SERVER_NAME = 'fintec-mcp';
export const SERVER_VERSION = '0.1.0';

export interface CreateFintecServerOptions {
  config: FintecConfig;
  /** Injected in tests; defaults to the global `fetch`. */
  fetchImpl?: FetchLike;
  /** Injected in tests; defaults to `openAsBlob` on the real path. */
  openFile?: OpenCaptureFile;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

/** Builds the MCP server with the seven tools registered. */
export function createFintecServer(options: CreateFintecServerOptions): Server {
  const token = options.config?.token?.trim();
  if (!token) {
    // Fails here, before a single request could be attempted unauthenticated.
    throw new FintecConfigError(
      'No FinTec API token found. Set FINTEC_TOKEN or save your token in ~/.config/fintec/token.'
    );
  }

  const client = new FintecClient({
    apiUrl: options.config.apiUrl,
    token,
    fetchImpl: options.fetchImpl,
  });

  const tools = createFintecTools({ client, openFile: options.openFile });

  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const tool = tools.find(
      (candidate) => candidate.name === request.params.name
    );

    if (!tool) {
      throw new McpError(
        ErrorCode.MethodNotFound,
        `Unknown tool: ${request.params.name}`
      );
    }

    try {
      const data = await tool.run(request.params.arguments ?? {});
      return {
        content: [
          { type: 'text' as const, text: JSON.stringify(data, null, 2) },
        ],
      };
    } catch (error) {
      return {
        content: [{ type: 'text' as const, text: errorMessage(error) }],
        isError: true,
      };
    }
  });

  return server;
}

export interface StartStdioServerOptions {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  readTextFile?: (path: string) => string;
  fetchImpl?: FetchLike;
  openFile?: OpenCaptureFile;
}

/** Reads the configuration and serves MCP over stdio until the host closes it. */
export async function startStdioServer(
  options: StartStdioServerOptions = {}
): Promise<void> {
  const config = loadConfig({
    env: options.env,
    homeDir: options.homeDir,
    readTextFile: options.readTextFile,
  });

  const server = createFintecServer({
    config,
    fetchImpl: options.fetchImpl,
    openFile: options.openFile,
  });

  await server.connect(new StdioServerTransport());
}

/** Entry point for `bin/fintec-mcp.js`. */
export async function main(): Promise<void> {
  try {
    await startStdioServer();
  } catch (error) {
    process.stderr.write(`fintec-mcp: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  }
}
