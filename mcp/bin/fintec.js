#!/usr/bin/env node
'use strict';

// Entry point for the `fintec` CLI. The TypeScript sources are built to
// `dist/` by `npm run build`; see mcp/README.md.
require('../dist/cli.js')
  .main()
  .catch((error) => {
    process.stderr.write(
      `fintec: ${error instanceof Error ? error.message : String(error)}\n`
    );
    process.exitCode = 1;
  });
