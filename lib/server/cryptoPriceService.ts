/**
 * Crypto price service — the ONE reader of the public spot ticker map.
 *
 * The map is global and cached in `crypto-price-cache/okx-spot` (Admin SDK only, no `userId`):
 * one document, one source request per TTL, shared by every account — the `instrument-profile-cache`
 * pattern (AGENTS.md § Caching). A cache that cannot be written never costs the answer, and an
 * expired map is still better than no price at all: it is served and the caller's figure keeps
 * its age.
 *
 * The FX rate is read once per run, not once per coin (`currencyConversionService`, 24 h cache).
 * Nothing here throws to the caller: an unreachable source returns an empty map, and the price
 * updater leaves those assets where they were.
 */

import 'server-only';

import { Timestamp } from 'firebase-admin/firestore';
import { adminDb } from '@/lib/firebase/admin';
import { getExchangeRateToEur } from '@/lib/services/currencyConversionService';
import {
  CRYPTO_PRICE_CACHE_COLLECTION,
  CRYPTO_PRICE_CACHE_DOC,
  CRYPTO_PRICE_CACHE_TTL_MS,
} from '@/lib/constants/cryptoPricing';
import { fetchOkxSpotTickers } from '@/lib/server/cryptoMarketClient';
import {
  isCryptoPriceCacheFresh,
  resolveCryptoEurPrice,
  type CryptoPriceQuote,
} from '@/lib/utils/cryptoPrice';

/** The cache read this module needs, structurally (so a test can stand in for Firestore). */
interface CacheSnapshotLike {
  exists: boolean;
  data(): Record<string, unknown> | undefined;
}

export interface CryptoSpotSnapshot {
  tickers: Record<string, number>;
  fetchedAt: Date;
  /** `stale` = the source failed and the last good map is being served. */
  source: 'cache' | 'okx' | 'stale';
}

function readCachedTickers(
  snapshot: CacheSnapshotLike
): { tickers: Record<string, number>; fetchedAt: Date } | null {
  if (!snapshot.exists) return null;
  const data = snapshot.data();
  if (!data) return null;

  const rawFetchedAt = data['fetchedAt'];
  const fetchedAt =
    rawFetchedAt instanceof Timestamp
      ? rawFetchedAt.toDate()
      : rawFetchedAt instanceof Date
        ? rawFetchedAt
        : null;
  if (!fetchedAt) return null;

  const rawTickers = data['tickers'];
  if (typeof rawTickers !== 'object' || rawTickers === null || Array.isArray(rawTickers)) return null;

  const tickers: Record<string, number> = {};
  for (const [pair, value] of Object.entries(rawTickers as Record<string, unknown>)) {
    const price = Number(value);
    if (Number.isFinite(price) && price > 0) tickers[pair] = price;
  }
  return Object.keys(tickers).length > 0 ? { tickers, fetchedAt } : null;
}

/**
 * The spot ticker map, from the cache when it is younger than the TTL, otherwise from OKX.
 *
 * @param now - injected so the TTL is testable (AGENTS.md § Dynamic Imports).
 */
export async function readCryptoSpotTickers({
  now = new Date(),
}: { now?: Date } = {}): Promise<CryptoSpotSnapshot> {
  const cacheRef = adminDb.collection(CRYPTO_PRICE_CACHE_COLLECTION).doc(CRYPTO_PRICE_CACHE_DOC);
  const cached = readCachedTickers(await cacheRef.get());

  if (cached && isCryptoPriceCacheFresh(cached.fetchedAt, now, CRYPTO_PRICE_CACHE_TTL_MS)) {
    return { ...cached, source: 'cache' };
  }

  try {
    const tickers = await fetchOkxSpotTickers();
    try {
      await cacheRef.set({
        source: 'okx',
        tickers,
        fetchedAt: Timestamp.fromDate(now),
      });
    } catch (error) {
      // A cache that cannot be written must never cost the answer: the next run asks again.
      console.error('[crypto-price] Failed to write the ticker cache:', error);
    }
    return { tickers, fetchedAt: now, source: 'okx' };
  } catch (error) {
    if (cached) {
      console.warn('[crypto-price] OKX failed, serving the cached ticker map:', error);
      return { ...cached, source: 'stale' };
    }
    throw error;
  }
}

/**
 * The EUR unit price of each coin, for the coins that could be priced.
 *
 * A coin missing from the returned map is UNPRICED (no pair, no FX rate, or no ticker map at
 * all): the caller must leave its last price untouched and never write 0.
 */
export async function resolveCryptoPrices(
  coins: readonly string[],
  { now = new Date() }: { now?: Date } = {}
): Promise<Map<string, CryptoPriceQuote>> {
  const prices = new Map<string, CryptoPriceQuote>();
  const unique = [...new Set(coins.map((coin) => coin.trim().toUpperCase()).filter(Boolean))];
  if (unique.length === 0) return prices;

  let tickers: Record<string, number>;
  try {
    ({ tickers } = await readCryptoSpotTickers({ now }));
  } catch (error) {
    console.error('[crypto-price] No ticker map available, crypto prices left unchanged:', error);
    return prices;
  }

  // One FX read per run (24 h in-memory cache in the service), never one per coin. Only the
  // USD-pegged pairs use it; an EUR pair is already in the target currency.
  let usdEur: number | null = null;
  try {
    usdEur = await getExchangeRateToEur('USD');
  } catch (error) {
    console.warn('[crypto-price] USD→EUR rate unavailable: only EUR pairs can be priced.', error);
  }

  for (const coin of unique) {
    const quote = resolveCryptoEurPrice(coin, tickers, usdEur);
    if (quote) prices.set(coin, quote);
  }
  return prices;
}
