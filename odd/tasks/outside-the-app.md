# Outside the app

Use FinTec without opening the app: ask for balances and movements, register and confirm expenses
and transfers from the terminal (Pi/MCP), from Gmail and from the phone, all against the same
ledger. Milestone "FinTec fuera de la app" (#146-#152); branch `feat/outside-the-app`.

## Specs

- S1 User: "quiero poder utilizarla fuera de la aplicación. Por ejemplo, aquí yo pasarte toda la data y que tú se la puedas convalidar dentro de la aplicación, y para eso necesitamos un sistema que esté adaptado para ello."
- S2 User: "Sistema que yo te pueda dar las capturas, yo te pueda ir diciendo por audio, como te estoy diciendo ahorita, esto es esto, que tú puedas ver la fecha, que tú puedas ver la transacción, las transferencias, o sea, que tú puedas irlo viendo todo y vayas adaptando todo el flujo de registrar los gastos, las convalidaciones, todo."
- S3 User: "no sé si es crear un MCP o crear un hook, o la terminología que se requiera para poder tener un sistema que yo pueda utilizar la aplicación fuera de la aplicación".
- S4 User: "que yo, por ejemplo, te pregunte, ¿cuál es mi saldo en tal? ¿O cuál es mi gasto? ¿O cuáles son mis cuentas? ¿Y cuánto dinero tienen? Ese tipo de cosas. Y me digas cuánto es."
- S5 User: "Solamente que no tan artesanal como meterte por Supabase directamente, sino que tenga las herramientas adecuadas para eso."
- S6 User: "yo lo tengo en mi teléfono también, o puedo también preguntarte a través del chat, o sea, a través de aquí como tengo en la terminal, o a través de Gmail".
- S7 User: "lo que más me genera fricción es acostumbrarme a tener que meterme en la aplicación."
- S1a Derived from S1/S7: a credential a non-browser client can hold and revoke, not a hand-refreshed Supabase session. Evidence of the gap: no API-key/token table exists; the only long-lived secret is the service role, banned in `app/api/**` by `scripts/guardrails/check-rls-boundary.js`.
- S1b Derived from S5: the surface is structured JSON, never display text and never raw Supabase tables.
- S2a Derived from S2: external writes land as pending items and are confirmed in the app; nothing writes money directly from outside.
- S2b Derived from S2/S3: a retried external request must never duplicate a movement. Today no table or DTO carries an idempotency key.
- S2c Derived from S2: screenshots, audio and text from outside share one inbox and the existing extraction pipeline.

## Tasks

| ID  | Issue | Specs            | Deliverable                                                                                              | Size | Commit  |
| --- | ----- | ---------------- | -------------------------------------------------------------------------------------------------------- | ---- | ------- |
| T1  | #146  | S1, S1a          | Personal access tokens: hashed `api_tokens`, scopes, issuance, revocation, bearer middleware, audit      | M    | 8381d20 |
| T2  | #147  | S2b              | Idempotency keys for external writes, enforced by a unique index and replayed responses                  | M    | 84ec849 |
| T3  | #148  | S1b, S4, S5      | `/api/v1` structured surface: accounts, balances, transaction queries, expense, transfer, rates, pending | L    | 7e014f7 |
| T4  | #149  | S1, S3, S4       | `fintec-mcp` server plus `fintec` CLI over the v1 surface, with approval above the autonomy threshold    | M    | 5de25e0 |
| T5  | #150  | S1, S2, S2a, S2c | Capture inbox: `captures` bucket, inbox table with source, upload to pending, confirmation screen        | L    | e0851df |
| T6  | #151  | S2, S6           | Gmail channel: OAuth, label watcher, cron route, summary reply                                           | M    | e457caa |
| T7  | #152  | S6, S7           | Phone share target into the inbox                                                                        | S    | 2f6f0e3 |

## Log

- L1 User (verbatim): "Y una cosa que me parecería interesante integrar es la opción de que todo yo lo pueda hacer a través de aquí como la terminal y, o sea, no tener que yo acostumbrarme, porque yo creo que lo que más me genera fricción es acostumbrarme a tener que meterme en la aplicación. Entonces quiero poder utilizarla fuera de la aplicación. Por ejemplo, aquí yo pasarte toda la data y que tú se la puedas convalidar dentro de la aplicación, y para eso necesitamos un sistema que esté adaptado para ello. Sistema que yo te pueda dar las capturas, yo te pueda ir diciendo por audio, como te estoy diciendo ahorita, esto es esto, que tú puedas ver la fecha, que tú puedas ver la transacción, las transferencias, o sea, que tú puedas irlo viendo todo y vayas adaptando todo el flujo de registrar los gastos, las convalidaciones, todo. Y en caso tal, yo lo tengo en mi teléfono también, o puedo también preguntarte a través del chat, o sea, a través de aquí como tengo en la terminal, o a través de Gmail, o sea, no sé si es crear un MCP o crear un hook, o la terminología que se requiera para poder tener un sistema que yo pueda utilizar la aplicación fuera de la aplicación y que yo, por ejemplo, te pregunte, ¿cuál es mi saldo en tal? ¿O cuál es mi gasto? ¿O cuáles son mis cuentas? ¿Y cuánto dinero tienen? Ese tipo de cosas. Y me digas cuánto es. O sea, que tengas esa capacidad también de consultar información. Solamente que no tan artesanal como meterte por Supabase directamente, sino que tenga las herramientas adecuadas para eso. Dime qué habría que hacer. Hazme más o menos la lista, el plan de lo que habría que hacer. Y vemos qué hacemos."
- L2 User (verbatim): "ok" — approval of the proposed milestone of seven deliverables, in the recommended order (tokens, idempotency, surface, MCP/CLI, inbox, Gmail, phone), starting with the first issue.
- L3 Analysis: bearer auth already reaches RLS (`lib/supabase/server.ts:4-34`; pattern in `tests/db/support/auth-client.ts:38-52`), the tool layer already runs outside Next (`evals/execution/run-eval-case.ts:11-29`), extraction is server-side and persists nothing (`scanner-service.ts:376`, `capture-service.ts:123`), and HITL exists (`lib/ai/hitl/approval.ts`). Missing: a credential product, structured output (resolvers return display strings), idempotency (no column anywhere), durable capture storage, and every channel adapter.
- L4 Decision: one milestone, seven issues, deliverable-sized; the surface and the inbox are L and split only if they exceed one work unit. No `status:approved` label applied.
- L5 Decision: external writes never bypass confirmation. `settle_pending_expense` requires `auth.uid()`, so settling stays a user action in the app even when the capture arrived from Gmail or the terminal.
- L6 T1 design (approved route A): the token resolves to a `user_id` plus scopes and the request then runs through the repository layer with an explicit `user_id`, never through a browser session. The token lookup uses the service client from `lib/api/tokens/**`, which the RLS guardrail allows because it only constrains `app/api/**`; every query keeps an explicit `user_id` filter and the financial RPCs keep their own `auth.uid()` guards. Tokens are `ftk_` + 32 random bytes, stored as SHA-256 hex, shown once, revoked by timestamp (no delete), with scopes `read|write|capture`. T1 also ships `GET /api/v1/accounts` so the acceptance test is a real external read.
- L11 Delivery: seven slices on `feat/outside-the-app` (T1 8381d20, T2 84ec849, T3 7e014f7 + reconciliation 8686a31, T4 5de25e0, T5 e0851df, T6 e457caa, T7 2f6f0e3). The manifest link added in `app/layout.tsx` is what makes the phone share target discoverable.
