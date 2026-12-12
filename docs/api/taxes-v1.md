# Tax section — API v1 and MCP surface (#164, S8)

The «Impuestos» section computes Venezuelan taxes (IGTF and ISLR) from the
movements the user recorded in FinTec. This document describes how an external
client — an agent, a script — reads those same estimates.

Three read endpoints, plus three read-only MCP tools and three `fintec` CLI
commands that call them.

## Authentication and ownership

Every endpoint is bearer-authenticated with a personal access token issued by
the app (`/api/tokens`) and requires the **`read`** scope:

```http
Authorization: Bearer ftk_...
```

- No token / malformed header / revoked token → `401` `AUTH_ERROR`.
- Valid token without `read` → `403` `INSUFFICIENT_SCOPE`.
- The answer always belongs to the **token owner**. The `user_id` comes from the
  token, server-side; the query string accepts no `userId` (an unknown parameter
  is a `400`).

Every response uses the standard envelope:

```json
{
  "data": {},
  "error": null,
  "meta": { "timestamp": "2026-12-11T20:00:00.000Z" }
}
```

Money is always **integer minor units** (`…Minor`) plus a major-unit mirror
(`…`) computed from the same integer. Nothing is rounded twice and no float
arithmetic is involved.

## Common parameters

| Parameter | Type    | Meaning                                                            |
| --------- | ------- | ------------------------------------------------------------------ |
| `year`    | integer | Fiscal year, January–December, four digits. Default: current year. |

`?year=abc`, `?year=26`, `?year=2026-01` → `400` `VALIDATION_ERROR`.
Any other query parameter → `400` `VALIDATION_ERROR`.

All three answers carry:

- `notice` — the estimate notice (an estimate is not a declaration);
- a `rules` block — the base, the rate/tariff and its source;
- `hasData` — `false` when the year has nothing to report. A reader must show an
  empty state, never an invented `0,00`.

---

## `GET /api/v1/taxes/summary`

What the bank and the state already charged this fiscal year, in the user
categories «Impuestos» and «Comisiones bancarias», grouped by charge type (the
transaction description without its trailing parenthesised detail).

```json
{
  "year": 2026,
  "baseCurrencyCode": "USD",
  "notice": "Estimación: FinTec solo conoce los movimientos que registraste…",
  "hasData": true,
  "rules": {
    "categories": ["Impuestos", "Comisiones bancarias"],
    "chargeType": "El tipo de cargo es la descripción del movimiento sin el detalle entre paréntesis…",
    "baseCurrency": "La moneda base del usuario: cada cargo se suma con su amount_base_minor guardado.",
    "vesAmount": "El total en bolívares suma solo los cargos cobrados en bolívares…"
  },
  "categories": [
    {
      "category": "Impuestos",
      "categoryId": "c0000000-0000-4000-8000-0000000000c2",
      "rows": [
        {
          "chargeType": "IGTF",
          "vesMinor": 0,
          "ves": 0,
          "baseMinor": 2000,
          "base": 20,
          "transactionCount": 1,
          "vesTransactionCount": 0
        }
      ],
      "totals": {
        "vesMinor": 0,
        "ves": 0,
        "baseMinor": 2000,
        "base": 20,
        "transactionCount": 1,
        "vesTransactionCount": 0
      }
    }
  ],
  "totals": {
    "vesMinor": 0,
    "ves": 0,
    "baseMinor": 2000,
    "base": 20,
    "transactionCount": 1,
    "vesTransactionCount": 0
  }
}
```

- `vesMinor` sums only the charges **stored in bolívares**: a charge in another
  currency has no bolívar amount on the row and is not converted to invent one.
- `baseMinor` sums every counted charge with its stored `amount_base_minor`, so a
  yearly total is exactly the sum of its transactions.
- Categories are matched **by name per user**; a user without them simply gets
  `categories: []` and `hasData: false`.

## `GET /api/v1/taxes/igtf`

3% of the year's payments made from the non-VES accounts that count.

```json
{
  "year": 2026,
  "baseCurrencyCode": "USD",
  "notice": "Estimación: …",
  "hasData": true,
  "estimate": {
    "year": 2026,
    "rateBasisPoints": 300,
    "baseMinor": 3000,
    "base": 30,
    "igtfMinor": 90,
    "igtf": 0.9,
    "paymentCount": 2
  },
  "selection": { "accountIds": ["…usd", "…usdt"], "isDefault": true },
  "rules": {
    "rateBasisPoints": 300,
    "ratePercent": 3,
    "source": "Ley de IGTF, artículo 24 (Gaceta Oficial Extraordinaria N° 6.687 del 25/02/2022)…",
    "countedPayments": "Se cuentan los gastos pagados desde las cuentas no en bolívares…"
  }
}
```

- The rate lives in one place (`lib/taxes/igtf.ts`): the 3% of article 24 of the
  IGTF law, still in force for individuals after Decreto N° 4.972 (which set 0%
  only for _sujetos pasivos especiales_, the subjects of numerals 1–4).
- Counted payments: expenses from the selected non-VES accounts (foreign
  currency or crypto), **excluding** transfers and debt records.
- `selection` is the user's saved choice (`tax_settings.igtf_account_ids`). With
  no saved choice every non-VES account counts and `isDefault` is `true`; an
  explicit empty choice stays empty (`isDefault: false`, `hasData: false`).
- `baseMinor` is in the user's **base currency**, exactly like the page.

## `GET /api/v1/taxes/islr`

The annual ISLR of a resident individual, from the year's incomes converted to
bolívares, minus the desgravamen, Tarifa N° 1 and the rebajas.

```json
{
  "year": 2026,
  "baseCurrencyCode": "USD",
  "notice": "Estimación: … ISLR: el cálculo aplica la Tarifa N° 1 de un individuo residente…",
  "hasData": true,
  "income": {
    "totalVesMinor": 8750000,
    "totalVes": 87500,
    "incomeCount": 3,
    "excludedIncomeCount": 0,
    "missingRateCount": 0,
    "missingRateBaseMinor": 0,
    "rateDataAvailable": true
  },
  "settings": {
    "utValueMinor": 4300,
    "deductionMode": "unico",
    "detailedDeductions": {},
    "familyLoads": 0,
    "excludedIncomeIds": [],
    "excludedIncomeCategoryIds": []
  },
  "estimate": {
    "hasIncome": true,
    "utValueMinor": 4300,
    "incomeVesMinor": 8750000,
    "deductionMode": "unico",
    "deductionVesMinor": 3328200,
    "rentaGravableVesMinor": 5421800,
    "rentaGravableUtText": "1.260,8837",
    "bracket": { "upToUt": 1500, "ratePercent": 9, "sustraendoUt": 30 },
    "impuestoCausadoVesMinor": 358962,
    "rebajasUt": 10,
    "rebajasVesMinor": 43000,
    "impuestoAPagarVesMinor": 315962,
    "filingVerdict": "must_file",
    "filingThresholdUt": {
      "enriquecimientoNeto": 1000,
      "ingresosBrutos": 1500
    },
    "steps": []
  },
  "rules": {
    "utValueMinor": 4300,
    "utValue": 43,
    "source": "Ley de ISLR, artículo 50 Tarifa N° 1, artículos 60, 61, 62 y 80…",
    "utSource": "… Providencia SNAT/2025/000048, Gaceta Oficial N° 43.140 del 02/06/2025…",
    "tariff": [{ "upToUt": 1000, "ratePercent": 6, "sustraendoUt": 0 }],
    "desgravamenUnicoUt": 774,
    "rebajaPersonalUt": 10,
    "rebajaCargaFamiliarUt": 10,
    "filingThresholdUt": { "enriquecimientoNeto": 1000, "ingresosBrutos": 1500 }
  }
}
```

- `estimate.steps` is the full step-by-step breakdown with the exact UT text of
  every line.
- `estimate.filingVerdict` is the Art. 80 outcome: `must_file` above 1.500 UT of
  gross income, `may_need_to_file` above 1.000 UT and up to 1.500 UT (the
  threshold is net enrichment and FinTec only knows gross income), and
  `not_required` up to 1.000 UT.
- Incomes are converted per transaction: a VES row uses its stored amount; with
  a VES base currency a foreign row uses its stored base amount; otherwise the
  app's own rate for that currency and date is used (the last one published on
  or before the date, including the ones published before January, so a January
  income converts with the previous year's last rate).
- An income whose rate is unknown is **disclosed and excluded**
  (`missingRateCount`, `missingRateBaseMinor`), never counted as zero.
  `rateDataAvailable: false` says the year's rates could not be read at all.
- `settings` is the owner's `tax_settings` row as applied (UT value, desgravamen
  mode, detailed desgravámenes, family loads, excluded incomes).

## MCP tools (`fintec-mcp`)

Three additional read-only tools, same argument shape, thin calls over the
endpoints above:

| Tool                | HTTP                        | Argument |
| ------------------- | --------------------------- | -------- |
| `get_tax_summary`   | `GET /api/v1/taxes/summary` | `year?`  |
| `get_igtf_estimate` | `GET /api/v1/taxes/igtf`    | `year?`  |
| `get_islr_estimate` | `GET /api/v1/taxes/islr`    | `year?`  |

`year` is omitted from the request when the agent does not supply it, so the API
applies its documented default (the current year). Nothing is written by these
tools.

## CLI (`fintec`)

```bash
fintec taxes --year 2026     # paid-by-year summary
fintec igtf  --year 2026     # IGTF estimate
fintec islr  --year 2026     # ISLR estimate
```

`--year` is optional (current year). Add `--json` to print the API payload
untouched.

## Errors

| Status | Code                 | When                                                                      |
| ------ | -------------------- | ------------------------------------------------------------------------- |
| `400`  | `VALIDATION_ERROR`   | `year` is not four digits, unknown parameter                              |
| `401`  | `AUTH_ERROR`         | missing, malformed or revoked token                                       |
| `403`  | `INSUFFICIENT_SCOPE` | token without the `read` scope                                            |
| `500`  | `INTERNAL_ERROR`     | unexpected failure, including an unreadable `tax_settings` or `users` row |

A failing `tax_settings` read is an error rather than a silent default: answering
with defaults would report a UT value and an account selection the user never
chose. The same holds for `users.base_currency`: USD is the default only when the
profile was read and stores no usable code, never when the read itself failed,
because that would label a VES or EUR user's amounts as dollars.
