# Transfer rate integrity

A transfer between different currencies must never be recorded or previewed as if one unit of the
source equalled one unit of the destination, and the amount summary must never disappear just
because the rate is still missing. First slice shipped in `2532f05`; this document tracks the
remaining guard rails and the parallel execution plan.

## Specs

- S1 User: "Y de paso me maneja mal los montos. Entonces, le paso la captura y me dice que estás cambiando 9.99 dólares por 9.99 Bolívar, o algo así, no hace la conversión bien, hace lo que le da la gana."
- S2 User: "Cuando le digo, o sea, cuando le hago una transferencia, y, por lo menos, estoy haciendo un P 2 P para cambiar de Binance a mercantil, Me sale lo del tema de la tasa y sale que es personalizada y está bien, pero no me sale como el el resumen de la transacción, entonces tengo que seleccionar otra tasa, volver a seleccionar personalizada y ahí sí es que me deja."
- S3 User: "paraleliza los arreglos, arma un plan, el todo y el odd, para que despues de hacer un analisis tengas un plan".
- S1a Derived from S1: no writer may persist a cross-currency transfer without a positive rate. Evidence of the old hole: `repositories/supabase/transfers-repository-impl.ts:196` (`effectiveRate = 1`), `repositories/supabase/transactions-repository-impl.ts:1527` (`fromTransaction.exchangeRate ?? 1`), `supabase/migrations/20260828120000_add_transfer_commission_and_identity.sql:114` (`COALESCE(p_exchange_rate, 1.0)`).
- S1b Derived from S1: no surface may display a 1:1 received amount for different currencies. Evidence: old `getPreviewTargetAmount()` fallback in `components/transfers/mobile-transfer.tsx` and `desktop-transfer.tsx`.
- S2a Derived from S2: the summary must not be gated on the rate. Evidence: old `{isFormValid() && (` gate around "Resumen de Transferencia", where `isFormValid()` required `transferData.exchangeRate`.
- S2b Derived from S2: selecting `Personalizada` without a rate must not latch the form; the active rate applies until the user types one.

## Tasks

| ID                                                                                                                    | Specs                      | Route         | Commit  |
| --------------------------------------------------------------------------------------------------------------------- | -------------------------- | ------------- | ------- |
| T1 Rate resolution refuses 1:1 across writers; scan no longer pins `Custom`; summary survives a missing rate          | S1, S1a, S1b, S2, S2a, S2b | writer (done) | 2532f05 |
| T2 `create_transfer` refuses a cross-currency transfer without a positive rate (DB last line of defense)              | S1a                        | writer-server | bc651c7 |
| T3 `POST /api/transfers` answers 400 with the rate message instead of a 500                                           | S1a                        | writer-server | bc651c7 |
| T4 Active rate never silently becomes 0; a missing rate is visible, not a `0.00` pill or a silent no-op               | S1, S2b                    | writer-client | bc651c7 |
| T5 Custom rate input keeps `rateSource` consistent when cleared; dead `handleRateSelected`/`handleManualRate` removed | S2b                        | writer-client | bc651c7 |
| T6 Received amount honours the decimal scale of both currencies (finding f-21)                                        | S1b                        | writer-client | bc651c7 |
| T7 Feature document, Engram mirror and visible plan for the parallel run                                              | S3                         | parent        | 13c5b25 |
| T8 TSP verification then RDD review of the delivered candidate                                                        | S1, S2                     | parent        | —       |

## Log

- L1 User, WhatsApp voice notes 2026-11-10 20:46/20:47 (verbatim):
  - "Y de paso me maneja mal los montos. Entonces, le paso la captura y me dice que estás cambiando 9.99 dólares por 9.99 Bolívar, o algo así, no hace la conversión bien, hace lo que le da la gana. Es que yo no entiendo qué has estado haciendo, si te he dicho que hicieras benchmark, o sea, no sé qué tanto has estado haciendo y sin resultados."
  - "Cuando le digo, o sea, cuando le hago una transferencia, y, por lo menos, estoy haciendo un P 2 P para cambiar de Binance a mercantil, Me sale lo del tema de la tasa y sale que es personalizada y está bien, pero no me sale como el el resumen de la transacción, entonces tengo que seleccionar otra tasa, volver a seleccionar personalizada y ahí sí es que me deja."
- L2 User (verbatim): "paraleliza los arreglos, arma un plan, el todo y el odd, para que despues de hacer un analisis tengas un plan".
- L3 Analysis (this session): both symptoms share one state — `rateSource: 'Custom'` with no rate. The scan handler set `rateSource: 'Custom'` unconditionally (`mobile-transfer.tsx:166`, `desktop-transfer.tsx:167`), the rate effect bailed out on that label, `isFormValid()` then hid the summary, and `getPreviewTargetAmount()` fell back to the source amount, which is the reported "9.99 dólares por 9.99 Bolívar". Both server writers and the RPC defaulted a missing rate to 1.
- L4 Decision: fix the invariant in one place (`resolveTransferExchangeRate` in `lib/transfers/transfer-policy.ts`) and stop the client from pinning a rate source it does not own. Shipped in `2532f05` with 16 tests; full suite shows 337 suites green and only the 8 `tests/db/**` suites failing, verified identical on `origin/main` (no live Supabase).
- L5 Decision: the remaining defects are independent per surface, so they run as two parallel writers with disjoint surfaces — server/DB (`supabase/migrations`, `repositories/supabase`, `app/api`) and client (`components/transfers`, `hooks`, `lib/transfers`) — sequenced after TSP closes on `2532f05` so the verification is not made stale by concurrent edits.
- L7 Delivery shape: three commits — `2532f05` (resolver, both writers, scan and summary), `13c5b25` (TSP artifacts and the writer pin) and `bc651c7` (DB guard, API 400, rate honesty and decimal scales). `bc651c7` exceeds the ~400-line review slice because the migration carries a byte-compatible copy of the applied function; it stays its own commit so the guard reads as a diff.
- L6 Open evidence: `activeUsdVes` uses `??` and `|| 0` (`mobile-transfer.tsx:99-104`), and `selectedRateSource` from the store speaks `binance|bcv_usd|bcv_eur` while the rate pills speak `Global|BCV|Euro|Binance|Custom`; a zero rate can therefore present as a real 0.00 option. `POST /api/transfers` validates `exchangeRate` only when it is not null (`app/api/transfers/route.ts:100`), so a missing rate reaches the repository as a 500-class error rather than a 400.
- L8 Native review (`review-e5f029848d4fa3b5`, lenses risk/resilience/reliability): the reviewers rejected the first guard because both `create_transfer` signatures kept `p_exchange_rate numeric DEFAULT 1.0`, so an omitted rate arrived as 1.0 and passed. Corrected in `18194e6` (defaults to NULL) and the targeted validator approved the corrected candidate; authority burned. Advisory, not corrected: R1-002 raw database text can reach an error response; R3-002 switching to a rate-less source can leave a stale rate on desktop.
- L9 Independent verifier: money math matches `(amount_major * rate * 10^dest_decimals)::BIGINT` for USD/JPY/VES; residual display-only gap — binary-float rounding drifts by 1 minor unit against the RPC's exact half-up in roughly 3-6% of USD->VES amounts (e.g. 0.09 USD @36.5 shows 3.28 while the RPC stores 3.29). Not corrected in this candidate; follow-up.
- L10 TSP loop: the flow finished and `tsp findings check` reports every current witness fixed; `tsp findings next` cannot converge because the first record registered scratch probes under gitignored `testLocales/` and name-only duplicates that no suite run can match. No `wontfix` or waiver was recorded.
