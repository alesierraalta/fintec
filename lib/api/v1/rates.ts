import type {
  BCVRateHistoryEntry,
  BinanceRateHistoryEntry,
} from '@/repositories/contracts';

/**
 * `GET /api/v1/rates` contract (spec T3, S1b/S4).
 *
 * The surface reports the two USD/VES quotes the app already tracks — BCV and
 * Binance — as structured JSON with the timestamp of the stored row. When a
 * quote was never recorded (or is unusable) the answer is an explicit
 * `unavailable` state with `rate: null`: a client must never read 0 as a rate,
 * because 0 would silently become a 1:1-ish conversion downstream.
 */

export const RATE_PROVIDERS = ['bcv', 'binance'] as const;

export type RateProvider = (typeof RATE_PROVIDERS)[number];

export const RATE_BASE_CURRENCY = 'USD';
export const RATE_QUOTE_CURRENCY = 'VES';
export const RATE_PAIR = `${RATE_BASE_CURRENCY}/${RATE_QUOTE_CURRENCY}`;

export type RateUnavailableReason = 'no_rate_recorded' | 'invalid_rate';

export interface RateQuote {
  provider: RateProvider;
  pair: string;
  status: 'available' | 'unavailable';
  /** USD -> VES rate, or null when unavailable. Never 0 as a placeholder. */
  rate: number | null;
  /** Timestamp of the stored quote (ISO 8601), or null when unavailable. */
  quotedAt: string | null;
  date: string | null;
  source: string | null;
  reason: RateUnavailableReason | null;
}

type StoredRateEntry =
  | BCVRateHistoryEntry
  | BinanceRateHistoryEntry
  | null
  | undefined;

function isUsableRate(rate: unknown): rate is number {
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0;
}

/** Projects one stored rate row into the external quote contract. */
export function toRateQuote(
  provider: RateProvider,
  entry: StoredRateEntry
): RateQuote {
  if (!entry) {
    return {
      provider,
      pair: RATE_PAIR,
      status: 'unavailable',
      rate: null,
      quotedAt: null,
      date: null,
      source: null,
      reason: 'no_rate_recorded',
    };
  }

  if (!isUsableRate(entry.usd)) {
    return {
      provider,
      pair: RATE_PAIR,
      status: 'unavailable',
      rate: null,
      quotedAt: null,
      date: entry.date ?? null,
      source: entry.source ?? null,
      reason: 'invalid_rate',
    };
  }

  return {
    provider,
    pair: RATE_PAIR,
    status: 'available',
    rate: entry.usd,
    quotedAt: entry.timestamp ?? null,
    date: entry.date ?? null,
    source: entry.source ?? null,
    reason: null,
  };
}

export interface RatesContract {
  baseCurrency: string;
  quoteCurrency: string;
  pair: string;
  rates: Record<RateProvider, RateQuote>;
  unavailableProviders: RateProvider[];
  availableCount: number;
}

export interface StoredRatesInput {
  bcv: BCVRateHistoryEntry | null;
  binance: BinanceRateHistoryEntry | null;
}

/** Builds the whole `GET /api/v1/rates` payload. */
export function toRatesContract(stored: StoredRatesInput): RatesContract {
  const rates: Record<RateProvider, RateQuote> = {
    bcv: toRateQuote('bcv', stored.bcv),
    binance: toRateQuote('binance', stored.binance),
  };

  const unavailableProviders = RATE_PROVIDERS.filter(
    (provider) => rates[provider].status === 'unavailable'
  );

  return {
    baseCurrency: RATE_BASE_CURRENCY,
    quoteCurrency: RATE_QUOTE_CURRENCY,
    pair: RATE_PAIR,
    rates,
    unavailableProviders,
    availableCount: RATE_PROVIDERS.length - unavailableProviders.length,
  };
}
