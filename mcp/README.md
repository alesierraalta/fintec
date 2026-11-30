# fintec-mcp

FinTec from outside the app: an MCP server and a `fintec` CLI over the same
`/api/v1` surface. Ask for balances and movements, and register expenses,
transfers and captures, without opening the app (spec T4, issues #149; specs
S1, S3, S4).

Both front ends are the **same seven operations** (`mcp/src/tools.ts`): the
server registers them as MCP tools, the CLI maps a subcommand to the same
argument object and calls the same `run`. They only ever talk HTTP — no
Supabase client, no SQL, no service role — so the ledger cannot be reached
"artesanalmente" from here (spec S5).

## Configuration

| Variable         | Meaning                                              | Default                  |
| ---------------- | ---------------------------------------------------- | ------------------------ |
| `FINTEC_TOKEN`   | personal access token (`ftk_...`, issued by the app) | `~/.config/fintec/token` |
| `FINTEC_API_URL` | base url of the FinTec API                           | `http://localhost:3000`  |

The token is read once at startup. A missing or empty token fails **before any
request**, and the token is never printed — not in output, not in an error.

```bash
mkdir -p ~/.config/fintec && printf '%s\n' 'ftk_...' > ~/.config/fintec/token
chmod 600 ~/.config/fintec/token
```

## Tools

| Tool                 | HTTP                                 | Notes                                                                  |
| -------------------- | ------------------------------------ | ---------------------------------------------------------------------- |
| `list_accounts`      | `GET /api/v1/accounts`               | balances in minor and major units                                      |
| `get_balance`        | `GET /api/v1/accounts` + local match | account by name (case-insensitive) or id                               |
| `query_transactions` | `GET /api/v1/transactions`           | date range, type, account, category, `q`, page/limit                   |
| `create_expense`     | `POST /api/v1/expenses`              | needs `Idempotency-Key`                                                |
| `create_transfer`    | `POST /api/v1/transfers`             | needs `Idempotency-Key` and, cross-currency, a positive `exchangeRate` |
| `capture_upload`     | `POST /api/v1/captures`              | multipart for a path, JSON for base64 or text                          |
| `list_pending`       | `GET /api/v1/pending`                | read only; settling stays a user action in the app                     |

Every tool advertises a plain JSON Schema input object and rejects an unknown
argument instead of silently ignoring it (a typo like `ammount` must not look
like it worked).

### Idempotency

Each write mints a fresh UUID v4 `Idempotency-Key`. All writes also accept an
optional `idempotencyKey`, so a retried agent call can **replay** the original
response instead of creating a second movement (spec S2b). A reused key with a
different body is a `409`, surfaced as a tool error.

### Approval above the autonomy threshold

The in-app agent refuses to move money at or above its autonomy threshold
without a human decision (`lib/ai/hitl/autonomy-policy.ts`: 100 major units for
`createTransaction`/`createTransfer`). An MCP server cannot poll that approval
table — it must not touch the database — so the same threshold is enforced
in-band: a write at or above it is refused with an `Approval required` tool
error until the caller passes `approved: true`, which is an agent saying "the
user said yes" after asking. The parity test in
`tests/node/mcp/tools.test.ts` fails if the two thresholds ever drift.

### Errors

`400` / `403` / `409` (and anything else the API returns) become an MCP tool
error (`isError: true`) whose text **is the API's message**. Nothing is
swallowed and nothing is retried behind the caller's back.

## CLI

```bash
npm run build   # tsc -> dist/

fintec accounts
fintec balance Wallet
fintec tx --from 2024-12-01 --to 2024-12-31 --type expense -q coffee
fintec expense --account <id> --category <id> --amount 12.5 \
               --description Coffee --date 2024-12-01
fintec transfer --from <id> --to <id> --amount 40 --rate 36.5   # --from-account/--to-account also accepted
fintec pending --kind receipt --currency USD
fintec capture ./recibo.png --note "mercado del sábado"
```

Add `--json` anywhere to print the API payload untouched (pipe-friendly). Every
command exits `0` on success, `1` on a runtime failure (missing token, API
error) and `2` on a usage error. `--approve` confirms a write above the
autonomy threshold, and `--idempotency-key <key>` replays a previous attempt.

## Running it

```bash
# stdio server (what an MCP host spawns)
FINTEC_TOKEN=ftk_... node mcp/bin/fintec-mcp.js

# CLI
FINTEC_TOKEN=ftk_... node mcp/bin/fintec.js accounts --json
```

Registering it in an MCP host config is the usual stdio entry:

```json
{
  "mcpServers": {
    "fintec": {
      "command": "node",
      "args": ["/absolute/path/to/mcp/bin/fintec-mcp.js"],
      "env": { "FINTEC_API_URL": "https://fintec.example.com" }
    }
  }
}
```

Prefer `~/.config/fintec/token` over an inline `FINTEC_TOKEN` so the secret does
not end up duplicated in host config files.

## Why `@modelcontextprotocol/sdk` is the only dependency

The stdio transport is not just "JSON on a pipe": it needs the framing, the
`initialize` handshake, capability negotiation, tool-result shapes and protocol
error codes. Hand-rolling that would mean reimplementing the spec — and getting
it subtly wrong for every MCP host. The SDK is the official implementation,
ships both ESM and CJS builds, and is the one dependency this package adds.
Everything else (HTTP, argv parsing, file streaming, UUIDs) comes from Node
built-ins.

## Tests

Lives in `tests/node/mcp/` and runs with the repo's `node` Jest project:

```bash
npx jest --selectProjects node --testPathPattern "tests/node/mcp"
```

The tool tests speak the real MCP protocol over the SDK's in-memory transport
with `fetch` recorded, so they assert the exact method, path, query, body and
`Idempotency-Key` each operation sends.
