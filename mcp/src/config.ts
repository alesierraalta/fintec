import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Configuration for `fintec-mcp` and the `fintec` CLI (spec T4).
 *
 * Two values only, both from the environment so an MCP host or a shell can
 * point the same binary at a local or deployed API:
 *  - `FINTEC_API_URL` (default `http://localhost:3000`)
 *  - `FINTEC_TOKEN`, falling back to `~/.config/fintec/token` so the token is
 *    not typed into a shell history or duplicated in an MCP host config.
 *
 * The token is never logged and never included in an error message.
 */

export const DEFAULT_API_URL = 'http://localhost:3000';
export const TOKEN_DIRECTORY = join('.config', 'fintec');
export const TOKEN_FILE_NAME = 'token';

export class FintecConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FintecConfigError';
  }
}

export interface FintecConfig {
  apiUrl: string;
  token: string;
}

export interface LoadConfigOptions {
  /** Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Defaults to `os.homedir()`. */
  homeDir?: string;
  /** Injected in tests; defaults to reading the file from disk. */
  readTextFile?: (path: string) => string;
}

/** `~/.config/fintec/token` — the fallback location for the personal token. */
export function tokenFilePath(homeDir: string): string {
  return join(homeDir, TOKEN_DIRECTORY, TOKEN_FILE_NAME);
}

function readTextFileFromDisk(path: string): string {
  return readFileSync(path, 'utf8');
}

function normalizeApiUrl(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_API_URL;
  return trimmed.replace(/\/+$/, '');
}

function resolveToken(
  env: Record<string, string | undefined>,
  options: LoadConfigOptions
): string {
  const fromEnv = env.FINTEC_TOKEN?.trim();
  if (fromEnv) return fromEnv;

  const path = tokenFilePath(options.homeDir ?? homedir());
  const read = options.readTextFile ?? readTextFileFromDisk;

  let contents: string;
  try {
    contents = read(path);
  } catch {
    throw new FintecConfigError(
      `No FinTec API token found. Set FINTEC_TOKEN or save your token in ${path}.`
    );
  }

  const token = contents.trim();
  if (!token) {
    throw new FintecConfigError(`The FinTec token file is empty: ${path}`);
  }

  return token;
}

/** Reads and validates the configuration, failing before any request. */
export function loadConfig(options: LoadConfigOptions = {}): FintecConfig {
  const env = options.env ?? process.env;

  return {
    apiUrl: normalizeApiUrl(env.FINTEC_API_URL),
    token: resolveToken(env, options),
  };
}
