/**
 * Crypto pricing rules — PURE: no Firebase, no network, no clock.
 *
 * Three questions, one module:
 *
 * 1. WHICH COIN is this asset? `cryptoCoinOf` reads the structured fields first
 *    (`okxInstrumentId`, then `ticker`) and the free-text `displayTicker` only as a last resort,
 *    because an alias the user typed is not a market symbol. It accepts the shapes the importers
 *    and the dialog produce: `OKX-BTC`, `BINANCE-BTC`, `BTC-EUR`, `BTCEUR`, `BTC-USDT`.
 * 2. WHICH PAIR quotes it? `cryptoPairCandidates` — the EUR pair first (no FX), then the
 *    USD-pegged ones.
 * 3. HOW MANY EURO is it? `resolveCryptoEurPrice` turns the ticker map into one EUR unit price,
 *    and says WHICH pair it used (the age of the figure is the map's, never invented here).
 *
 * The ticker map itself is parsed by `parseOkxTickers` (`okxPortfolio.ts`): one parser for OKX's
 * wire, not two that can drift.
 */

import {
  CRYPTO_PRICE_CACHE_TTL_MS,
  CRYPTO_QUOTE_CURRENCIES,
  USD_PEGGED_COINS,
} from '@/lib/constants/cryptoPricing';

/** The fields of an `Asset` this module reads. `type` is optional so a test can omit it. */
export interface CryptoPricedAssetFields {
  type?: string;
  ticker?: string;
  displayTicker?: string | null;
  okxInstrumentId?: string;
}

/** One resolved EUR unit price and the pair it came from. */
export interface CryptoPriceQuote {
  coin: string;
  priceEur: number;
  /** `BTC-EUR`, `BTC-USDT`, or `USD` for a stablecoin priced at its peg. */
  pair: string;
}

/** Broker prefixes a synced asset carries in its `ticker` (`OKX-BTC`, `BINANCE-BTC`). */
const BROKER_PREFIXES = ['OKX-', 'BINANCE-', 'COINBASE-', 'KRAKEN-'];

/** A bare coin symbol: letters and digits only, never a sentence. */
const COIN_PATTERN = /^[A-Z0-9]{2,15}$/;

/** Suffixes a broker or Yahoo appends to a bare coin (`BTCEUR`, `BTC-USD`). */
const COIN_SUFFIXES = ['USDT', 'USDC', 'EUR', 'USD'];

/**
 * `BTC-USDT` → `BTC`, `BINANCE-BTC` → `BTC`, `BTCEUR` → `BTC`, `btc` → `BTC`.
 * Returns null for anything that is not a coin symbol (a fund name, an empty ticker).
 */
function normalizeCoin(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim().toUpperCase();
  if (!value) return null;

  for (const prefix of BROKER_PREFIXES) {
    if (value.startsWith(prefix)) {
      value = value.slice(prefix.length);
      break;
    }
  }

  if (value.includes('-')) {
    // `BTC-USDT` / `BTC-EUR`: the base asset is the first segment.
    value = value.split('-')[0];
  } else {
    // `BTCEUR` / `BTCUSDT`: strip the quote currency, but never the whole symbol
    // (`USDT` alone is a coin, not `US` + `DT`).
    const suffix = COIN_SUFFIXES.find(
      (candidate) => value.endsWith(candidate) && value.length > candidate.length
    );
    if (suffix) value = value.slice(0, -suffix.length);
  }

  return COIN_PATTERN.test(value) ? value : null;
}

/**
 * The coin an asset holds, or null when the document carries no coin symbol.
 *
 * Order matters: `okxInstrumentId` (`BTC-USDT`) and `ticker` (`OKX-BTC`) are structured, while
 * `displayTicker` is whatever the user renamed the row to.
 */
export function cryptoCoinOf(asset: CryptoPricedAssetFields): string | null {
  if (asset.type !== undefined && asset.type !== 'crypto') return null;
  return (
    normalizeCoin(asset.okxInstrumentId) ??
    normalizeCoin(asset.ticker) ??
    normalizeCoin(asset.displayTicker)
  );
}

/** The pairs to look for, in the order they are preferred. */
export function cryptoPairCandidates(coin: string): string[] {
  const upper = coin.trim().toUpperCase();
  return CRYPTO_QUOTE_CURRENCIES.map((quote) => `${upper}-${quote}`);
}

/**
 * The EUR unit price of a coin from OKX's spot ticker map.
 *
 * `BTC-EUR` is taken as-is. A USD-pegged quote (`BTC-USDT`, `BTC-USDC`, `BTC-USD`) is multiplied
 * by `usdEur` (EUR per USD); without that rate the pair is skipped, never assumed to be 1.
 * A stablecoin with no pair at all is its peg (`usdEur`), and EUR itself is 1.
 *
 * @param tickers - `instId → last`, as `parseOkxTickers` returns it.
 * @param usdEur  - EUR per USD, or null when the FX source failed.
 */
export function resolveCryptoEurPrice(
  coin: string,
  tickers: Readonly<Record<string, number>>,
  usdEur: number | null
): CryptoPriceQuote | null {
  const upper = coin.trim().toUpperCase();
  if (!upper) return null;
  if (upper === 'EUR') return { coin: upper, priceEur: 1, pair: 'EUR' };

  const fx = usdEur !== null && Number.isFinite(usdEur) && usdEur > 0 ? usdEur : null;

  for (const pair of cryptoPairCandidates(upper)) {
    const price = tickers[pair];
    if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) continue;

    const quote = pair.slice(upper.length + 1);
    if (quote === 'EUR') return { coin: upper, priceEur: price, pair };
    if (fx === null) continue;
    return { coin: upper, priceEur: price * fx, pair };
  }

  // A stablecoin no pair reaches is still worth its peg; without the rate there is no EUR figure.
  if (USD_PEGGED_COINS.has(upper) && fx !== null) {
    return { coin: upper, priceEur: fx, pair: 'USD' };
  }
  return null;
}

/**
 * Whether a cached ticker map may be used without asking the source again. A future `fetchedAt`
 * (a clock that moved backwards) is not fresh: it would freeze the map forever.
 */
export function isCryptoPriceCacheFresh(
  fetchedAt: Date | null,
  now: Date,
  ttlMs: number = CRYPTO_PRICE_CACHE_TTL_MS
): boolean {
  if (!fetchedAt) return false;
  const age = now.getTime() - fetchedAt.getTime();
  return age >= 0 && age < ttlMs;
}
