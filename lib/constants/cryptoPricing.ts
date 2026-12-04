/**
 * Crypto pricing — the constants of the ONE public market source behind the daily price update.
 *
 * The source is OKX's PUBLIC spot tickers: one unauthenticated GET answers the whole market
 * (1256 pairs on 2026-11-30), so a deployment pays one request per TTL whatever the number of
 * coins it tracks. It is deliberately INDEPENDENT of the broker clients (`okxClient.ts` /
 * `binanceClient.ts`): removing a broker integration must never remove the ability to price a
 * crypto position (doc/guide/patrimonio.md § Crypto prices).
 */

/** Admin-SDK-only collection holding the last full ticker map (AGENTS.md § Caching). */
export const CRYPTO_PRICE_CACHE_COLLECTION = 'crypto-price-cache';

/**
 * ONE document for the whole market: the ticker map is global — no `userId`, no per-coin doc.
 * Reading 1256 tiny documents per run would cost more than the price itself.
 */
export const CRYPTO_PRICE_CACHE_DOC = 'okx-spot';

/**
 * How long a ticker map is «live». Five minutes is fresh enough for a net-worth figure and caps
 * the source at ~12 requests/hour for the whole deployment.
 */
export const CRYPTO_PRICE_CACHE_TTL_MS = 5 * 60 * 1000;

/** The public host. EEA by default, like the broker client; `CRYPTO_MARKET_BASE_URL` overrides it. */
export const CRYPTO_MARKET_BASE_URL = 'https://eea.okx.com';

/** Public spot tickers: no key, no signature, no account. */
export const CRYPTO_MARKET_TICKERS_PATH = '/api/v5/market/tickers?instType=SPOT';

export const CRYPTO_MARKET_TIMEOUT_MS = 15_000;

/**
 * Quote currencies tried, in order. The EUR pair first — it needs no FX conversion — then the
 * USD-pegged ones, converted through the day's USD→EUR rate.
 */
export const CRYPTO_QUOTE_CURRENCIES = ['EUR', 'USDT', 'USDC', 'USD'] as const;

/**
 * Coins worth 1 USD when no pair reaches them. The same set `okxPortfolio.ts` uses: a stablecoin
 * with no quote is still a dollar, and pricing it at 0 would understate the portfolio.
 */
export const USD_PEGGED_COINS: ReadonlySet<string> = new Set([
  'USD',
  'USDT',
  'USDC',
  'DAI',
  'FDUSD',
]);
