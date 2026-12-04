import { describe, expect, it } from 'vitest';
import {
  cryptoCoinOf,
  cryptoPairCandidates,
  isCryptoPriceCacheFresh,
  resolveCryptoEurPrice,
} from '@/lib/utils/cryptoPrice';

describe('cryptoCoinOf', () => {
  it('reads the structured OKX fields before the display alias', () => {
    expect(
      cryptoCoinOf({
        type: 'crypto',
        ticker: 'OKX-BTC',
        displayTicker: 'BTC',
        okxInstrumentId: 'BTC-USDT',
      })
    ).toBe('BTC');
  });

  it('accepts the shapes the importers and the dialog produce', () => {
    expect(cryptoCoinOf({ type: 'crypto', ticker: 'OKX-BTC' })).toBe('BTC');
    expect(cryptoCoinOf({ type: 'crypto', ticker: 'BINANCE-BTC' })).toBe('BTC');
    expect(cryptoCoinOf({ type: 'crypto', ticker: 'BTC-EUR' })).toBe('BTC');
    expect(cryptoCoinOf({ type: 'crypto', ticker: 'BTCEUR' })).toBe('BTC');
    expect(cryptoCoinOf({ type: 'crypto', ticker: 'btc' })).toBe('BTC');
  });

  it('never strips a stablecoin down to a shorter symbol', () => {
    expect(cryptoCoinOf({ type: 'crypto', ticker: 'USDT' })).toBe('USDT');
    expect(cryptoCoinOf({ type: 'crypto', ticker: 'USDT-EUR' })).toBe('USDT');
    expect(cryptoCoinOf({ type: 'crypto', ticker: 'USDC' })).toBe('USDC');
  });

  it('returns null for a non-crypto asset and for a free-text ticker', () => {
    expect(cryptoCoinOf({ type: 'etf', ticker: 'SWDA.MI' })).toBeNull();
    expect(cryptoCoinOf({ type: 'crypto', ticker: 'Fondo XYZ' })).toBeNull();
    expect(cryptoCoinOf({ type: 'crypto' })).toBeNull();
    expect(cryptoCoinOf({ type: 'crypto', ticker: '' })).toBeNull();
  });
});

describe('cryptoPairCandidates', () => {
  it('tries the EUR pair first and then the USD-pegged ones', () => {
    expect(cryptoPairCandidates('btc')).toEqual([
      'BTC-EUR',
      'BTC-USDT',
      'BTC-USDC',
      'BTC-USD',
    ]);
  });
});

describe('resolveCryptoEurPrice', () => {
  it('takes the EUR pair as-is, without converting it', () => {
    const quote = resolveCryptoEurPrice(
      'BTC',
      { 'BTC-EUR': 54208.1, 'BTC-USDT': 58953.3 },
      0.92
    );
    expect(quote).toEqual({ coin: 'BTC', priceEur: 54208.1, pair: 'BTC-EUR' });
  });

  it('converts a USDT quote through the USD→EUR rate', () => {
    const quote = resolveCryptoEurPrice('BTC', { 'BTC-USDT': 58953.3 }, 0.92);
    expect(quote?.priceEur).toBeCloseTo(58953.3 * 0.92, 6);
    expect(quote?.pair).toBe('BTC-USDT');
  });

  it('falls through USDT → USDC → USD', () => {
    expect(resolveCryptoEurPrice('BTC', { 'BTC-USDC': 100 }, 0.5)?.pair).toBe('BTC-USDC');
    expect(resolveCryptoEurPrice('BTC', { 'BTC-USD': 100 }, 0.5)?.pair).toBe('BTC-USD');
  });

  it('skips a USD-pegged pair when the FX rate is missing', () => {
    expect(resolveCryptoEurPrice('BTC', { 'BTC-USDT': 58953.3 }, null)).toBeNull();
  });

  it('prices a stablecoin at its peg only when the rate is known', () => {
    expect(resolveCryptoEurPrice('USDT', {}, 0.92)).toEqual({
      coin: 'USDT',
      priceEur: 0.92,
      pair: 'USD',
    });
    expect(resolveCryptoEurPrice('USDT', {}, null)).toBeNull();
  });

  it('treats EUR itself as 1', () => {
    expect(resolveCryptoEurPrice('EUR', {}, null)).toEqual({
      coin: 'EUR',
      priceEur: 1,
      pair: 'EUR',
    });
  });

  it('ignores a non-positive or non-numeric quote', () => {
    expect(
      resolveCryptoEurPrice(
        'BTC',
        { 'BTC-EUR': 0, 'BTC-USDT': Number.NaN, 'BTC-USD': 100 } as Record<string, number>,
        0.5
      )?.pair
    ).toBe('BTC-USD');
  });

  it('returns null for a coin no pair reaches', () => {
    expect(resolveCryptoEurPrice('DOGE', { 'BTC-EUR': 1 }, 0.92)).toBeNull();
  });
});

describe('isCryptoPriceCacheFresh', () => {
  const now = new Date('2026-11-30T12:00:00Z');

  it('is fresh inside the TTL and stale outside it', () => {
    expect(isCryptoPriceCacheFresh(new Date('2026-11-30T11:56:00Z'), now, 5 * 60 * 1000)).toBe(true);
    expect(isCryptoPriceCacheFresh(new Date('2026-11-30T11:54:00Z'), now, 5 * 60 * 1000)).toBe(false);
  });

  it('does not trust a fetchedAt in the future', () => {
    expect(isCryptoPriceCacheFresh(new Date('2026-11-30T12:01:00Z'), now, 5 * 60 * 1000)).toBe(false);
  });

  it('is stale when there is no timestamp', () => {
    expect(isCryptoPriceCacheFresh(null, now)).toBe(false);
  });
});
