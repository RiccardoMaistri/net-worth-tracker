import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Timestamp } from 'firebase-admin/firestore';

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  fetchOkxSpotTickers: vi.fn(),
  getExchangeRateToEur: vi.fn(),
}));

vi.mock('server-only', () => ({}));

vi.mock('@/lib/firebase/admin', () => ({
  adminDb: {
    collection: () => ({
      doc: () => ({ get: mocks.get, set: mocks.set }),
    }),
  },
}));

vi.mock('@/lib/server/cryptoMarketClient', () => ({
  fetchOkxSpotTickers: mocks.fetchOkxSpotTickers,
}));

vi.mock('@/lib/services/currencyConversionService', () => ({
  getExchangeRateToEur: mocks.getExchangeRateToEur,
}));

import {
  readCryptoSpotTickers,
  resolveCryptoPrices,
} from '@/lib/server/cryptoPriceService';

const NOW = new Date('2026-11-30T12:00:00Z');

function cachedDoc(tickers: Record<string, number>, fetchedAt: Date) {
  return {
    exists: true,
    data: () => ({ source: 'okx', tickers, fetchedAt: Timestamp.fromDate(fetchedAt) }),
  };
}

const MISSING = { exists: false, data: () => undefined };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.set.mockResolvedValue(undefined);
  mocks.getExchangeRateToEur.mockResolvedValue(0.92);
});

describe('readCryptoSpotTickers', () => {
  it('serves a cache younger than the TTL without asking the source', async () => {
    mocks.get.mockResolvedValue(cachedDoc({ 'BTC-EUR': 54208.1 }, new Date('2026-11-30T11:58:00Z')));

    const result = await readCryptoSpotTickers({ now: NOW });

    expect(result.source).toBe('cache');
    expect(result.tickers).toEqual({ 'BTC-EUR': 54208.1 });
    expect(mocks.fetchOkxSpotTickers).not.toHaveBeenCalled();
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it('fetches and rewrites the cache when it is stale', async () => {
    mocks.get.mockResolvedValue(cachedDoc({ 'BTC-EUR': 50000 }, new Date('2026-11-30T11:00:00Z')));
    mocks.fetchOkxSpotTickers.mockResolvedValue({ 'BTC-EUR': 54208.1, 'BTC-USDT': 58953.3 });

    const result = await readCryptoSpotTickers({ now: NOW });

    expect(result.source).toBe('okx');
    expect(result.tickers).toEqual({ 'BTC-EUR': 54208.1, 'BTC-USDT': 58953.3 });
    expect(mocks.set).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'okx', tickers: { 'BTC-EUR': 54208.1, 'BTC-USDT': 58953.3 } })
    );
  });

  it('serves the last good map when the source fails', async () => {
    mocks.get.mockResolvedValue(cachedDoc({ 'BTC-EUR': 50000 }, new Date('2026-11-30T11:00:00Z')));
    mocks.fetchOkxSpotTickers.mockRejectedValue(new Error('OKX down'));

    const result = await readCryptoSpotTickers({ now: NOW });

    expect(result.source).toBe('stale');
    expect(result.tickers).toEqual({ 'BTC-EUR': 50000 });
  });

  it('rethrows when the source fails and there is no cache', async () => {
    mocks.get.mockResolvedValue(MISSING);
    mocks.fetchOkxSpotTickers.mockRejectedValue(new Error('OKX down'));

    await expect(readCryptoSpotTickers({ now: NOW })).rejects.toThrow('OKX down');
  });

  it('ignores a cache document whose tickers are not numbers', async () => {
    mocks.get.mockResolvedValue({
      exists: true,
      data: () => ({ tickers: { 'BTC-EUR': 'nope' }, fetchedAt: Timestamp.fromDate(NOW) }),
    });
    mocks.fetchOkxSpotTickers.mockResolvedValue({ 'BTC-EUR': 54208.1 });

    const result = await readCryptoSpotTickers({ now: NOW });

    expect(result.source).toBe('okx');
    expect(result.tickers).toEqual({ 'BTC-EUR': 54208.1 });
  });
});

describe('resolveCryptoPrices', () => {
  beforeEach(() => {
    mocks.get.mockResolvedValue(cachedDoc({ 'BTC-EUR': 54208.1, 'ETH-USDT': 1000 }, NOW));
  });

  it('prices an EUR pair directly and a USDT pair through the rate', async () => {
    const prices = await resolveCryptoPrices(['BTC', 'ETH'], { now: NOW });

    expect(prices.get('BTC')).toEqual({ coin: 'BTC', priceEur: 54208.1, pair: 'BTC-EUR' });
    expect(prices.get('ETH')?.priceEur).toBeCloseTo(920, 6);
    expect(prices.get('ETH')?.pair).toBe('ETH-USDT');
  });

  it('normalizes and deduplicates the coin list', async () => {
    const prices = await resolveCryptoPrices(['btc', ' BTC ', 'BTC'], { now: NOW });

    expect([...prices.keys()]).toEqual(['BTC']);
  });

  it('omits a coin no pair reaches', async () => {
    const prices = await resolveCryptoPrices(['BTC', 'DOGE'], { now: NOW });

    expect(prices.has('BTC')).toBe(true);
    expect(prices.has('DOGE')).toBe(false);
  });

  it('prices nothing when the ticker map is unavailable', async () => {
    mocks.get.mockResolvedValue(MISSING);
    mocks.fetchOkxSpotTickers.mockRejectedValue(new Error('OKX down'));

    const prices = await resolveCryptoPrices(['BTC'], { now: NOW });

    expect(prices.size).toBe(0);
  });

  it('prices only EUR pairs when the FX rate fails', async () => {
    mocks.getExchangeRateToEur.mockRejectedValue(new Error('Frankfurter down'));

    const prices = await resolveCryptoPrices(['BTC', 'ETH'], { now: NOW });

    expect(prices.has('BTC')).toBe(true);
    expect(prices.has('ETH')).toBe(false);
  });

  it('asks for no source at all when there are no coins', async () => {
    const prices = await resolveCryptoPrices([], { now: NOW });

    expect(prices.size).toBe(0);
    expect(mocks.get).not.toHaveBeenCalled();
  });
});
