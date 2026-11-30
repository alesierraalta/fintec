#!/usr/bin/env node
'use strict';

// Entry point for the MCP stdio server. An MCP host (Pi, Claude Desktop, …)
// spawns this and talks the protocol over stdin/stdout; anything printed to
// stdout that is not a protocol frame would corrupt the session, so every
// diagnostic goes to stderr.
require('../dist/server.js')
  .main()
  .catch((error) => {
    process.stderr.write(
      `fintec-mcp: ${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  });
