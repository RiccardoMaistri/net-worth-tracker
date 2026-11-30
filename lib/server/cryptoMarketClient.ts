/**
 * The public market read behind crypto prices: OKX's spot tickers, no key, no signature.
 *
 * Deliberately NOT `okxClient.ts`. That module is the BROKER's signed account reader — gated on
 * `OKX_API_KEY`, bound to the EEA host and to the account's own key. A market price is public
 * data, identical for every account, and must survive the removal of the broker integration:
 * deleting `okxClient.ts` tomorrow would leave this module untouched (AGENTS.md § Server Layer).
 *
 * One GET answers the whole market, so the caller never loops per coin.
 */

import 'server-only';

import {
  CRYPTO_MARKET_BASE_URL,
  CRYPTO_MARKET_TICKERS_PATH,
  CRYPTO_MARKET_TIMEOUT_MS,
} from '@/lib/constants/cryptoPricing';
import { parseOkxTickers } from '@/lib/utils/okxPortfolio';

export class CryptoMarketError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CryptoMarketError';
  }
}

/** The host the public read goes to: EEA by default, `CRYPTO_MARKET_BASE_URL` overrides it. */
export function cryptoMarketBaseUrl(): string {
  return (process.env.CRYPTO_MARKET_BASE_URL?.trim() || CRYPTO_MARKET_BASE_URL).replace(/\/+$/, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Every spot pair OKX quotes, as `instId → last` (`BTC-EUR → 54208.1`).
 *
 * Throws `CryptoMarketError` on a network failure, a non-2xx answer or an empty map: the caller
 * falls back to the cached map, and only a total failure leaves the prices where they were.
 */
export async function fetchOkxSpotTickers(): Promise<Record<string, number>> {
  const url = `${cryptoMarketBaseUrl()}${CRYPTO_MARKET_TICKERS_PATH}`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(CRYPTO_MARKET_TIMEOUT_MS),
      cache: 'no-store',
    });
  } catch (error) {
    throw new CryptoMarketError(
      `OKX non raggiungibile: ${error instanceof Error ? error.message : 'errore di rete'}`
    );
  }

  if (!response.ok) {
    throw new CryptoMarketError(`OKX ha risposto ${response.status} alle quotazioni spot.`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new CryptoMarketError('OKX ha risposto senza un corpo JSON.');
  }

  // OKX's envelope carries its own verdict: a rate limit or a maintenance window answers 200 with
  // `code !== '0'`. Naming it beats «no quotes» on a body that was never asked to quote.
  if (isRecord(payload) && typeof payload['code'] === 'string' && payload['code'] !== '0') {
    const message = typeof payload['msg'] === 'string' ? payload['msg'] : '';
    throw new CryptoMarketError(
      `OKX ha risposto ${payload['code']}${message ? `: ${message}` : ''} alle quotazioni spot.`
    );
  }

  const tickers = parseOkxTickers(payload);
  if (Object.keys(tickers).length === 0) {
    throw new CryptoMarketError('OKX non ha restituito nessuna quotazione spot.');
  }
  return tickers;
}
