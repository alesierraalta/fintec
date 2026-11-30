/**
 * `fintec-mcp` — the FinTec ledger from outside the app (spec T4).
 *
 * Exported surface, used by the two bins and by the test suite:
 *  - `createFintecServer` / `startStdioServer`: the MCP stdio server;
 *  - `runCli`: the `fintec` CLI;
 *  - `createFintecTools`: the seven operations both of them share.
 */
export {
  FintecApiError,
  FintecClient,
  type FetchLike,
  type QueryParams,
} from './client';
export {
  DEFAULT_API_URL,
  FintecConfigError,
  loadConfig,
  tokenFilePath,
  type FintecConfig,
} from './config';
export {
  DEFAULT_APPROVAL_THRESHOLD_MAJOR,
  ApprovalRequiredError,
  requiresApproval,
} from './approval';
export { newIdempotencyKey, resolveIdempotencyKey } from './idempotency';
export { InvalidArgumentError } from './args';
export {
  buildCaptureForm,
  detectCaptureTarget,
  toDataUrl,
  type OpenCaptureFile,
} from './capture';
export {
  createFintecTools,
  findFintecTool,
  type FintecTool,
  type FintecToolName,
} from './tools';
export {
  createFintecServer,
  errorMessage,
  startStdioServer,
  SERVER_NAME,
  SERVER_VERSION,
} from './server';
export { runCli, type CliDeps } from './cli';
