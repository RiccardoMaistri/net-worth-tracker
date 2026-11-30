import { adminDb } from '@/lib/firebase/admin';
import { FieldValue } from 'firebase-admin/firestore';
import {
  getMultipleQuotes,
  getQuote,
  shouldUpdatePrice,
} from '@/lib/services/yahooFinanceService';
import { getBondPriceByIsin } from '@/lib/services/borsaItalianaBondScraperService';
import { convertToEur } from '@/lib/services/currencyConversionService';
import { resolveBondPrice } from '@/lib/utils/bondPricing';
import { latestIndexationCoefficient, resolveInflationIndexation } from '@/lib/utils/couponUtils';
import { cryptoCoinOf } from '@/lib/utils/cryptoPrice';
import { resolveCryptoPrices } from '@/lib/server/cryptoPriceService';
import { Asset } from '@/types/assets';

/**
 * A Borsa Italiana quote (% of par) as euro per unit for this bond: the ONE pricing rule of
 * `lib/utils/bondPricing.ts`, with the nominal per unit (1 € when unset — the quantity is then the
 * nominal in euro) and, for a BTP€i, the latest indexation coefficient the user has entered.
 * Example: 104.2 % × 1.000 € nominal = 1.042 € per lot; 93 % with no nominal = 0,93 € per unit.
 */
function bondQuoteToEurPerUnit(bond: Asset, quote: number, now: Date): number {
  const bondDetails = bond.bondDetails;
  const indexationCoefficient =
    bondDetails && resolveInflationIndexation(bondDetails) === 'euro'
      ? (latestIndexationCoefficient(bondDetails.indexationCoefficients, now) ?? undefined)
      : undefined;
  return resolveBondPrice(quote, { nominalValue: bondDetails?.nominalValue, indexationCoefficient }, true);
}

export interface PriceUpdateResult {
  updated: number;
  failed: string[];
  message: string;
}

/**
 * Update prices for all assets of a user
 *
 * This is called before creating snapshots to ensure fresh market data.
 * Uses two-level filtering:
 * 1. Asset type capability (e.g., stocks/ETFs support updates; cash/real estate don't)
 * 2. User preference (autoUpdatePrice flag allows per-asset control)
 *
 * Three pricing paths, one per instrument family:
 * - bonds with an ISIN: Borsa Italiana, with Yahoo as the fallback;
 * - crypto: OKX's PUBLIC spot tickers (`cryptoPriceService`), never Yahoo — a broker ticker such
 *   as `OKX-BTC` is not a Yahoo symbol, and the exchange's own quote is the right one anyway;
 * - everything else: Yahoo Finance.
 *
 * @param userId - User ID to update assets for
 * @returns Update result with count of successful and failed updates
 */
export async function updateUserAssetPrices(
  userId: string
): Promise<PriceUpdateResult> {
  try {
    // Get all assets using Firebase Admin SDK
    const assetsRef = adminDb.collection('assets');
    const snapshot = await assetsRef.where('userId', '==', userId).get();

    if (snapshot.empty) {
      return {
        updated: 0,
        failed: [],
        message: 'No assets found',
      };
    }

    const allAssets = snapshot.docs.map(
      (doc) => ({ id: doc.id, ...doc.data() }) as Asset
    );

    // Filter assets that need price updates
    // Two-level filtering ensures both capability and user intent:
    // 1. Type capability: Can this asset type be updated? (stocks: yes, cash: no)
    // 2. User preference: Does the user want auto-updates for this specific asset?
    const updatableAssets = allAssets.filter((asset) => {
      // First check if the asset type supports price updates (e.g., not cash, realestate)
      // This is type-level filtering: certain asset classes don't have market prices
      const typeSupportsUpdate = shouldUpdatePrice(asset.type, asset.subCategory);

      // Then check if the user wants automatic updates for this specific asset
      // Default to true if undefined for backwards compatibility (assets created before this flag existed)
      // This allows users to disable auto-updates for specific assets even if type supports it
      const wantsAutoUpdate = asset.autoUpdatePrice !== false;

      return typeSupportsUpdate && wantsAutoUpdate;
    });

    if (updatableAssets.length === 0) {
      return {
        updated: 0,
        failed: [],
        message: 'No assets require price updates',
      };
    }

    // Crypto is quoted by the exchange, not by Yahoo: `OKX-BTC` is not a Yahoo symbol and a
    // `BINANCE-BTC` row has no ISIN to resolve. It leaves the Yahoo batch here.
    const cryptoAssets = updatableAssets.filter((asset) => asset.type === 'crypto');
    const marketAssets = updatableAssets.filter((asset) => asset.type !== 'crypto');

    // Separate bonds with ISIN for Borsa Italiana scraping
    const bondsWithIsin = marketAssets.filter(
      (asset): asset is Asset & { isin: string } =>
        asset.type === 'bond' &&
        asset.assetClass === 'bonds' &&
        typeof asset.isin === 'string' &&
        asset.isin.trim().length > 0
    );

    const otherAssets = marketAssets.filter((asset) =>
      !(asset.type === 'bond' && asset.assetClass === 'bonds' && asset.isin)
    );

    console.log(`[Price Update] Bonds with ISIN: ${bondsWithIsin.length}`);
    console.log(`[Price Update] Crypto assets: ${cryptoAssets.length}`);
    console.log(`[Price Update] Other assets: ${otherAssets.length}`);

    // Track results
    const updated: string[] = [];
    const failed: string[] = [];

    // Process bonds via Borsa Italiana scraper (with Yahoo Finance fallback)
    for (const bond of bondsWithIsin) {
      try {
        console.log(`[Bond Update] Processing ${bond.ticker} (ISIN: ${bond.isin})`);

        // Try Borsa Italiana scraper first
        const bondPrice = await getBondPriceByIsin(bond.isin);

        if (bondPrice && bondPrice.price && bondPrice.price > 0) {
          // Bond prices from Borsa Italiana are quoted as % of par (e.g. 104.2 = 104.2%): convert
          // to EUR per unit so that totalValue = currentPrice × quantity is correct.
          const adjustedPrice = bondQuoteToEurPerUnit(bond, bondPrice.price, new Date());

          const assetRef = adminDb.collection('assets').doc(bond.id);
          await assetRef.update({
            currentPrice: adjustedPrice,
            lastPriceUpdate: new Date(),
            updatedAt: new Date(),
          });
          updated.push(`${bond.ticker} (BI-${bondPrice.priceType})`);
          console.log(`[Bond Update] ${bond.ticker}: Updated from Borsa Italiana (${bondPrice.priceType}): ${bondPrice.price}% → €${adjustedPrice}`);
        } else {
          // Fallback to Yahoo Finance
          console.log(`[Bond Update] ${bond.ticker}: Borsa Italiana returned null, falling back to Yahoo Finance`);
          const quote = await getQuote(bond.ticker);

          if (quote && quote.price !== null && quote.price > 0) {
            // Same % → EUR conversion for Yahoo Finance fallback
            const adjustedPrice = bondQuoteToEurPerUnit(bond, quote.price, new Date());

            const assetRef = adminDb.collection('assets').doc(bond.id);
            await assetRef.update({
              currentPrice: adjustedPrice,
              lastPriceUpdate: new Date(),
              updatedAt: new Date(),
            });
            updated.push(`${bond.ticker} (YF-fallback)`);
            console.log(`[Bond Update] ${bond.ticker}: Updated from Yahoo Finance fallback: ${quote.price}% → €${adjustedPrice}`);
          } else {
            failed.push(bond.ticker);
            console.warn(`[Bond Update] ${bond.ticker}: Both Borsa Italiana and Yahoo Finance failed`);
          }
        }
      } catch (error) {
        console.error(`[Bond Update] Error updating ${bond.ticker}:`, error);
        failed.push(bond.ticker);
      }
    }

    // Extract unique tickers for other assets
    const tickers = [
      ...new Set(otherAssets.map((asset) => asset.ticker)),
    ];

    // Fetch quotes from Yahoo Finance
    const quotes = await getMultipleQuotes(tickers);

    // Update asset prices using Admin SDK (for non-bond assets)
    for (const asset of otherAssets) {
      const quote = quotes.get(asset.ticker);

      if (quote && quote.price !== null && quote.price > 0) {
        try {
          const assetRef = adminDb.collection('assets').doc(asset.id);

          // Build the update payload. Always write price and currency from Yahoo.
          // For non-EUR assets, also convert to EUR so that calculateAssetValue()
          // can return a correct EUR total without async FX calls at read time.

          // Yahoo Finance returns LSE prices in GBp (pence), not GBP (pounds).
          // Normalize to GBP by dividing by 100 so the FX conversion and stored
          // price are in the correct unit (e.g. SWDA.L: 4874 GBp → 48.74 GBP).
          const isGBp = quote.currency === 'GBp';
          const normalizedPrice = isGBp ? quote.price / 100 : quote.price;
          const normalizedCurrency = isGBp ? 'GBP' : quote.currency;

          const updatePayload: Record<string, unknown> = {
            currentPrice: normalizedPrice,
            currency: normalizedCurrency,
            lastPriceUpdate: new Date(),
            updatedAt: new Date(),
          };

          if (normalizedCurrency && normalizedCurrency.toUpperCase() !== 'EUR') {
            try {
              updatePayload.currentPriceEur = await convertToEur(normalizedPrice, normalizedCurrency);
            } catch (fxError) {
              // FX conversion failure must not abort the price update.
              // The stale or missing currentPriceEur means the portfolio total
              // will fall back to the native price, which is wrong but recoverable
              // on the next successful price update.
              console.warn(`[Price Update] FX conversion failed for ${asset.ticker} (${normalizedCurrency}→EUR):`, fxError);
            }
          }

          await assetRef.update(updatePayload);
          updated.push(asset.ticker);
        } catch (error) {
          console.error(`Failed to update ${asset.ticker}:`, error);
          failed.push(asset.ticker);
        }
      } else {
        failed.push(asset.ticker);
      }
    }

    // Crypto: one public request answers the whole market, so the run asks once for every coin
    // it needs, whatever the number of assets (lib/server/cryptoPriceService.ts).
    if (cryptoAssets.length > 0) {
      const cryptoRows = cryptoAssets.map((asset) => ({ asset, coin: cryptoCoinOf(asset) }));
      const cryptoPrices = await resolveCryptoPrices(
        cryptoRows.map((row) => row.coin).filter((coin): coin is string => coin !== null)
      );

      for (const { asset, coin } of cryptoRows) {
        const quote = coin ? cryptoPrices.get(coin) : undefined;

        if (!quote) {
          // No pair, no FX rate, or no ticker map: the last good price stays, never a 0.
          failed.push(asset.ticker);
          continue;
        }

        try {
          await adminDb.collection('assets').doc(asset.id).update({
            currentPrice: quote.priceEur,
            currency: 'EUR',
            // A stale conversion from a previous non-EUR price would beat `currentPrice` in
            // `unitPriceEur`'s foreign branch and in the trade FX ratio: clear it.
            currentPriceEur: FieldValue.delete(),
            lastPriceUpdate: new Date(),
            updatedAt: new Date(),
          });
          updated.push(asset.ticker);
        } catch (error) {
          console.error(`Failed to update crypto price for ${asset.ticker}:`, error);
          failed.push(asset.ticker);
        }
      }
    }

    return {
      updated: updated.length,
      failed,
      message: `Updated ${updated.length} assets, ${failed.length} failed`,
    };
  } catch (error) {
    console.error('Error updating prices:', error);
    throw new Error('Failed to update asset prices');
  }
}
