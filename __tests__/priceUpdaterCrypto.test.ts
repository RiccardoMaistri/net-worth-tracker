import { beforeEach, describe, expect, it, vi } from 'vitest';

const DELETE = Symbol('delete');

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  update: vi.fn(),
  getMultipleQuotes: vi.fn(),
  getQuote: vi.fn(),
  shouldUpdatePrice: vi.fn(),
  getBondPriceByIsin: vi.fn(),
  convertToEur: vi.fn(),
  resolveCryptoPrices: vi.fn(),
}));

vi.mock('@/lib/firebase/admin', () => ({
  adminDb: {
    collection: () => ({
      where: () => ({ get: mocks.get }),
      doc: (id: string) => ({ update: (payload: Record<string, unknown>) => mocks.update(id, payload) }),
    }),
  },
}));

vi.mock('firebase-admin/firestore', () => ({
  FieldValue: { delete: () => DELETE },
}));

vi.mock('@/lib/services/yahooFinanceService', () => ({
  getMultipleQuotes: mocks.getMultipleQuotes,
  getQuote: mocks.getQuote,
  shouldUpdatePrice: mocks.shouldUpdatePrice,
}));

vi.mock('@/lib/services/borsaItalianaBondScraperService', () => ({
  getBondPriceByIsin: mocks.getBondPriceByIsin,
}));

vi.mock('@/lib/services/currencyConversionService', () => ({
  convertToEur: mocks.convertToEur,
}));

vi.mock('@/lib/server/cryptoPriceService', () => ({
  resolveCryptoPrices: mocks.resolveCryptoPrices,
}));

import { updateUserAssetPrices } from '@/lib/helpers/priceUpdater';

const BTC = {
  id: 'btc-asset',
  userId: 'u1',
  ticker: 'OKX-BTC',
  displayTicker: 'BTC',
  name: 'BTC',
  type: 'crypto',
  assetClass: 'crypto',
  currency: 'EUR',
  quantity: 0.5,
  currentPrice: 50000,
  autoUpdatePrice: true,
};

const AAPL = {
  id: 'aapl-asset',
  userId: 'u1',
  ticker: 'AAPL',
  name: 'Apple',
  type: 'stock',
  assetClass: 'equity',
  currency: 'USD',
  quantity: 10,
  currentPrice: 200,
  autoUpdatePrice: true,
};

const ETH_OFF = {
  id: 'eth-asset',
  userId: 'u1',
  ticker: 'OKX-ETH',
  displayTicker: 'ETH',
  name: 'ETH',
  type: 'crypto',
  assetClass: 'crypto',
  currency: 'EUR',
  quantity: 2,
  currentPrice: 2000,
  autoUpdatePrice: false,
};

function snapshotOf(assets: Array<Record<string, unknown>>) {
  return {
    empty: assets.length === 0,
    docs: assets.map((asset) => ({ id: asset.id as string, data: () => asset })),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.shouldUpdatePrice.mockImplementation((type: string) => type !== 'cash');
  mocks.getMultipleQuotes.mockResolvedValue(new Map());
  mocks.convertToEur.mockImplementation(async (amount: number) => amount * 0.9);
  mocks.update.mockResolvedValue(undefined);
});

describe('updateUserAssetPrices — crypto', () => {
  it('quotes crypto from the public spot tickers and never from Yahoo', async () => {
    mocks.get.mockResolvedValue(snapshotOf([BTC, AAPL]));
    mocks.resolveCryptoPrices.mockResolvedValue(
      new Map([['BTC', { coin: 'BTC', priceEur: 54208.1, pair: 'BTC-EUR' }]])
    );
    mocks.getMultipleQuotes.mockResolvedValue(
      new Map([['AAPL', { price: 210, currency: 'USD' }]])
    );

    const result = await updateUserAssetPrices('u1');

    expect(mocks.resolveCryptoPrices).toHaveBeenCalledWith(['BTC']);
    expect(mocks.getMultipleQuotes).toHaveBeenCalledWith(['AAPL']);
    expect(mocks.update).toHaveBeenCalledWith(
      'btc-asset',
      expect.objectContaining({
        currentPrice: 54208.1,
        currency: 'EUR',
        currentPriceEur: DELETE,
      })
    );
    expect(result.updated).toBe(2);
    expect(result.failed).toEqual([]);
  });

  it('reports an unpriced coin as failed and leaves its document alone', async () => {
    mocks.get.mockResolvedValue(snapshotOf([BTC]));
    mocks.resolveCryptoPrices.mockResolvedValue(new Map());

    const result = await updateUserAssetPrices('u1');

    expect(mocks.update).not.toHaveBeenCalled();
    expect(result.updated).toBe(0);
    expect(result.failed).toEqual(['OKX-BTC']);
  });

  it('respects autoUpdatePrice=false on a crypto asset', async () => {
    mocks.get.mockResolvedValue(snapshotOf([ETH_OFF]));

    const result = await updateUserAssetPrices('u1');

    expect(mocks.resolveCryptoPrices).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(result.message).toBe('No assets require price updates');
  });

  it('does not ask the source when there are no crypto assets', async () => {
    mocks.get.mockResolvedValue(snapshotOf([AAPL]));
    mocks.getMultipleQuotes.mockResolvedValue(
      new Map([['AAPL', { price: 210, currency: 'USD' }]])
    );

    await updateUserAssetPrices('u1');

    expect(mocks.resolveCryptoPrices).not.toHaveBeenCalled();
    expect(mocks.getMultipleQuotes).toHaveBeenCalledWith(['AAPL']);
  });
});
