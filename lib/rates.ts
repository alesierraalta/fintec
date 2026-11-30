import { useAppStore } from '@/lib/store';
import { useBCVRates } from '@/hooks/use-bcv-rates';
import { useBinanceRates } from '@/hooks/use-binance-rates';

export interface ResolveActiveUsdVesRateInput {
  source?: string | null;
  bcvUsd?: number | null;
  binanceUsdVes?: number | null;
  binanceSellAvg?: number | null;
}

function isUsableRate(value?: number | null): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Active USD/VES rate for the selected source, or undefined when that source
 * has no usable rate. A missing rate must never be presented or applied as if
 * it were a real 0 — callers either show it as unknown or skip it.
 *
 * Note: when 'bcv_eur' is selected, we still convert VES→USD using BCV USD
 * to keep totals in USD consistent across the app per decision A/A.
 */
export function resolveActiveUsdVesRate({
  source,
  bcvUsd,
  binanceUsdVes,
  binanceSellAvg,
}: ResolveActiveUsdVesRateInput): number | undefined {
  if (source === 'binance') {
    if (isUsableRate(binanceUsdVes)) return binanceUsdVes;
    return isUsableRate(binanceSellAvg) ? binanceSellAvg : undefined;
  }
  if (source === 'bcv_usd' || source === 'bcv_eur') {
    return isUsableRate(bcvUsd) ? bcvUsd : undefined;
  }
  return undefined;
}

// Numeric variant kept for consumers that only need "rate or 0".
export function useActiveUsdVesRate(): number {
  const source = useAppStore((s) => s.selectedRateSource);
  const shouldUseBcv = source === 'bcv_usd' || source === 'bcv_eur';
  const bcv = useBCVRates({ enabled: shouldUseBcv });
  const { rates: binance } = useBinanceRates({ enabled: source === 'binance' });

  return (
    resolveActiveUsdVesRate({
      source,
      bcvUsd: bcv.usd,
      binanceUsdVes: binance?.usd_ves,
      binanceSellAvg: binance?.sell_rate?.avg,
    }) ?? 0
  );
}
