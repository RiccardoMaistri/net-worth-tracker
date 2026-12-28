/**
 * One-shot purge of the data written by the removed Binance bridge — a MANUAL migration, never a
 * cron and never a page effect.
 *
 *   npm run binance:cleanup:dry -- [--uid=<ownerId>]
 *   npm run binance:cleanup:apply -- [--uid=<ownerId>]
 *
 * WHY: the Binance integration was removed end-to-end (2026-12-10). Its code is gone, but the
 * documents it wrote are not: the sync created crypto assets labelled «Binance» (exchange
 * `Binance`, ticker `<COIN>-EUR` or `BINANCE-<COIN>`) and imported their trades under
 * `source: 'binance'`. Portafoglio has no way to tell those apart from a hand-made asset once the
 * tile is gone, so this script removes them deliberately.
 *
 * WHAT IT DELETES, per owner:
 *   1. every `assetTransactions` row of a Binance asset (the whole ledger of that position) and
 *      every orphan row still carrying `source: 'binance'`;
 *   2. every `dividends` row of those assets;
 *   3. the assets themselves;
 *   4. `brokerConnections/{ownerId}/brokers/binance`;
 *   5. the assignments in `goalBasedInvesting/{ownerId}` that point at the removed assets;
 *   6. `dashboardOverviewSummaries/{ownerId}` and `performance-cache/{ownerId}`, so the app
 *      recomputes instead of serving a summary that still counts them.
 *
 * WHAT IT DOES NOT TOUCH: `monthly-snapshots` (the past net worth is history, not a live
 * reference), the other brokers, the global crypto price cache, and the cashflow rows a dividend
 * may have produced (the app's own asset deletion preserves them for the same reason).
 *
 * SAFETY: the dry-run names every owner and every asset; `--apply` writes a dated JSON backup of
 * everything it is about to delete BEFORE the first delete. It refuses to run without Firebase
 * Admin credentials or an emulator, and it skips the shared demo account.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDemoUid } from '@/lib/utils/demoAccount';

type Mode = 'dry-run' | 'apply';

const args = process.argv.slice(2);
const mode: Mode | null = args.includes('--apply')
  ? 'apply'
  : args.includes('--dry-run')
    ? 'dry-run'
    : null;
if (!mode) {
  console.error('Choose one: --dry-run or --apply');
  process.exit(2);
}
if (args.includes('--apply') && args.includes('--dry-run')) {
  console.error('--apply and --dry-run are mutually exclusive');
  process.exit(2);
}

const ownerArg = args.find((arg) => arg.startsWith('--uid='));
const ownerId = ownerArg?.slice('--uid='.length);

const hasCloudCredentials = !!(
  process.env.FIREBASE_SERVICE_ACCOUNT_KEY ||
  (process.env.FIREBASE_ADMIN_PROJECT_ID &&
    process.env.FIREBASE_ADMIN_CLIENT_EMAIL &&
    process.env.FIREBASE_ADMIN_PRIVATE_KEY)
);
if (!process.env.FIRESTORE_EMULATOR_HOST && !hasCloudCredentials) {
  console.error('Refusing to run: no Firebase Admin credentials and no emulator configured.');
  process.exit(2);
}
if (mode === 'apply' && process.env.FIRESTORE_EMULATOR_HOST) {
  console.warn('[binance-cleanup] APPLY against the LOCAL EMULATORS — not production.');
}

// Dynamic imports keep the Admin SDK from initialising a placeholder app before the guard above.
const { adminDb } = await import('@/lib/firebase/admin');

const ASSETS = 'assets';
const TRANSACTIONS = 'assetTransactions';
const DIVIDENDS = 'dividends';
const BROKER_CONNECTIONS = 'brokerConnections';
const GOALS = 'goalBasedInvesting';
const DASHBOARD_SUMMARIES = 'dashboardOverviewSummaries';
const PERFORMANCE_CACHE = 'performance-cache';
const WRITE_CHUNK = 400;

interface DocRow {
  id: string;
  data: Record<string, unknown>;
}

interface OwnerPlan {
  ownerId: string;
  assets: DocRow[];
  transactions: DocRow[];
  dividends: DocRow[];
  brokerConnection: DocRow | null;
  goalAssignments: number;
  /** The removed assignments verbatim, so the backup can restore them by hand. */
  goalAssignmentRows: { goalId?: string; assetId?: string; percentage?: number }[];
  goalDocExists: boolean;
}

/** A Firestore document flattened for JSON: Timestamps become ISO strings, arrays recurse. */
function toJson(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    const candidate = value as { toDate?: () => Date };
    if (typeof candidate.toDate === 'function') {
      return candidate.toDate().toISOString();
    }
    if (Array.isArray(value)) return value.map(toJson);
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, toJson(item)]));
  }
  return value;
}

/** The two identities the removed sync stamped on an asset. */
function isBinanceAsset(data: Record<string, unknown>): boolean {
  const exchange = typeof data.exchange === 'string' ? data.exchange.trim().toLowerCase() : '';
  const ticker = typeof data.ticker === 'string' ? data.ticker.trim().toUpperCase() : '';
  return exchange === 'binance' || ticker.startsWith('BINANCE-');
}

function assetLabel(row: DocRow): string {
  const name = typeof row.data.name === 'string' ? row.data.name : '(senza nome)';
  const ticker = typeof row.data.ticker === 'string' ? row.data.ticker : '';
  return ticker ? `${name} (${ticker})` : name;
}

/** Read every document of a collection the owner owns, or the whole collection when no owner. */
async function ownerDocuments(collection: string, owner: string | undefined): Promise<DocRow[]> {
  const query = owner
    ? adminDb.collection(collection).where('userId', '==', owner)
    : adminDb.collection(collection);
  const snapshot = await query.get();
  return snapshot.docs.map((document) => ({ id: document.id, data: document.data() as Record<string, unknown> }));
}

/** Delete documents in the batches Firestore accepts, naming the collection only for the log. */
async function deleteDocuments(collection: string, rows: readonly DocRow[]): Promise<void> {
  for (let index = 0; index < rows.length; index += WRITE_CHUNK) {
    const batch = adminDb.batch();
    for (const row of rows.slice(index, index + WRITE_CHUNK)) {
      batch.delete(adminDb.collection(collection).doc(row.id));
    }
    await batch.commit();
  }
}

const allAssets = await ownerDocuments(ASSETS, ownerId);
const binanceAssets = allAssets.filter((row) => isBinanceAsset(row.data));

const plans = new Map<string, OwnerPlan>();
const unowned: DocRow[] = [];
for (const asset of binanceAssets) {
  const owner = typeof asset.data.userId === 'string' ? asset.data.userId : '';
  if (!owner) {
    // Never silently skipped: without an owner the script cannot tell whose data it is.
    unowned.push(asset);
    continue;
  }
  const plan = plans.get(owner) ?? {
    ownerId: owner,
    assets: [],
    transactions: [],
    dividends: [],
    brokerConnection: null,
    goalAssignments: 0,
    goalAssignmentRows: [],
    goalDocExists: false,
  };
  plan.assets.push(asset);
  plans.set(owner, plan);
}

// A Binance-sourced row whose asset was already deleted would survive the per-asset scan: it is
// still provenance this bridge wrote, so it is part of the cleanup.
const sourceRows = await ownerDocuments(TRANSACTIONS, ownerId);
for (const row of sourceRows) {
  if (row.data.source !== 'binance') continue;
  const owner = typeof row.data.userId === 'string' ? row.data.userId : '';
  if (!owner) continue;
  const plan = plans.get(owner) ?? {
    ownerId: owner,
    assets: [],
    transactions: [],
    dividends: [],
    brokerConnection: null,
    goalAssignments: 0,
    goalAssignmentRows: [],
    goalDocExists: false,
  };
  plan.transactions.push(row);
  plans.set(owner, plan);
}

for (const plan of plans.values()) {
  const assetIds = new Set(plan.assets.map((asset) => asset.id));

  const transactions = await ownerDocuments(TRANSACTIONS, plan.ownerId);
  for (const row of transactions) {
    const assetId = typeof row.data.assetId === 'string' ? row.data.assetId : '';
    const already = plan.transactions.some((known) => known.id === row.id);
    if (!already && (assetIds.has(assetId) || row.data.source === 'binance')) plan.transactions.push(row);
  }

  const dividends = await ownerDocuments(DIVIDENDS, plan.ownerId);
  plan.dividends = dividends.filter((row) => assetIds.has(String(row.data.assetId ?? '')));

  const brokerSnap = await adminDb
    .collection(BROKER_CONNECTIONS)
    .doc(plan.ownerId)
    .collection('brokers')
    .doc('binance')
    .get();
  plan.brokerConnection = brokerSnap.exists
    ? { id: 'binance', data: brokerSnap.data() as Record<string, unknown> }
    : null;

  const goalSnap = await adminDb.collection(GOALS).doc(plan.ownerId).get();
  plan.goalDocExists = goalSnap.exists;
  const assignments = goalSnap.exists ? (goalSnap.data()?.assignments as { assetId?: string }[] | undefined) : undefined;
  const removed = Array.isArray(assignments)
    ? assignments.filter((assignment) => assetIds.has(String(assignment.assetId ?? '')))
    : [];
  plan.goalAssignments = removed.length;
  plan.goalAssignmentRows = removed as { goalId?: string; assetId?: string; percentage?: number }[];
}

const plansByOwner = [...plans.values()]
  .filter((plan) => !isDemoUid(plan.ownerId))
  .sort((a, b) => a.ownerId.localeCompare(b.ownerId));

if (unowned.length > 0) {
  console.warn(`\n[binance-cleanup] ${unowned.length} asset Binance senza owner: NON toccati.`);
  for (const asset of unowned) console.warn(`      · ${asset.id} — ${assetLabel(asset)}`);
}

if (plansByOwner.length === 0) {
  console.log(
    `\n[binance-cleanup] mode=${mode}: nessun dato Binance eliminabile${ownerId ? ` per ${ownerId}` : ''}.`
  );
  process.exit(unowned.length > 0 ? 1 : 0);
}

const totals = plansByOwner.reduce(
  (sum, plan) => ({
    assets: sum.assets + plan.assets.length,
    transactions: sum.transactions + plan.transactions.length,
    dividends: sum.dividends + plan.dividends.length,
    brokerConnections: sum.brokerConnections + (plan.brokerConnection ? 1 : 0),
    goalAssignments: sum.goalAssignments + plan.goalAssignments,
  }),
  { assets: 0, transactions: 0, dividends: 0, brokerConnections: 0, goalAssignments: 0 }
);

console.log(`\n[binance-cleanup] mode=${mode}`);
for (const plan of plansByOwner) {
  console.log(
    `  ${plan.ownerId}: asset=${plan.assets.length} operazioni=${plan.transactions.length}` +
      ` dividendi=${plan.dividends.length} collegamento=${plan.brokerConnection ? 'sì' : 'no'}` +
      ` assegnazioni-obiettivo=${plan.goalAssignments}`
  );
  for (const asset of plan.assets) console.log(`      · ${assetLabel(asset)}`);
  for (const dividend of plan.dividends) {
    const name = typeof dividend.data.assetName === 'string' ? dividend.data.assetName : dividend.id;
    console.log(`      · dividendo ${name}`);
  }
  for (const assignment of plan.goalAssignmentRows) {
    console.log(
      `      · assegnazione obiettivo ${assignment.goalId ?? '(senza id)'} → ${assignment.percentage ?? '?'}%`
    );
  }
}
console.log(
  `\nTotale: ${totals.assets} asset, ${totals.transactions} operazioni, ${totals.dividends} dividendi, ` +
    `${totals.brokerConnections} collegamenti, ${totals.goalAssignments} assegnazioni.`
);

if (mode === 'dry-run') {
  console.log('\nNessuna scrittura: riesegui con --apply dopo aver letto questo elenco.');
  process.exit(0);
}

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupPath = path.resolve('backups', `binance-cleanup-${stamp}.json`);
await mkdir(path.dirname(backupPath), { recursive: true });
await writeFile(
  backupPath,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      mode,
      owners: plansByOwner.map((plan) => ({
        ownerId: plan.ownerId,
        assets: plan.assets.map((asset) => ({ id: asset.id, data: toJson(asset.data) })),
        transactions: plan.transactions.map((row) => ({ id: row.id, data: toJson(row.data) })),
        dividends: plan.dividends.map((row) => ({ id: row.id, data: toJson(row.data) })),
        brokerConnection: plan.brokerConnection
          ? { id: plan.brokerConnection.id, data: toJson(plan.brokerConnection.data) }
          : null,
        goalAssignmentsRemoved: toJson(plan.goalAssignmentRows),
      })),
    },
    null,
    2
  ),
  'utf8'
);
console.log(`\nBackup scritto in ${backupPath}`);

for (const plan of plansByOwner) {
  const assetIds = new Set(plan.assets.map((asset) => asset.id));

  await deleteDocuments(TRANSACTIONS, plan.transactions);
  await deleteDocuments(DIVIDENDS, plan.dividends);
  await deleteDocuments(ASSETS, plan.assets);

  if (plan.brokerConnection) {
    await adminDb
      .collection(BROKER_CONNECTIONS)
      .doc(plan.ownerId)
      .collection('brokers')
      .doc('binance')
      .delete();
  }

  if (plan.goalDocExists) {
    const goalRef = adminDb.collection(GOALS).doc(plan.ownerId);
    const goalSnap = await goalRef.get();
    const assignments = goalSnap.exists ? goalSnap.data()?.assignments : undefined;
    if (Array.isArray(assignments)) {
      const kept = assignments.filter((assignment: { assetId?: string }) => !assetIds.has(String(assignment.assetId ?? '')));
      if (kept.length !== assignments.length) {
        await goalRef.update({ assignments: kept, updatedAt: new Date() });
      }
    }
  }

  await adminDb.collection(DASHBOARD_SUMMARIES).doc(plan.ownerId).delete();
  await adminDb.collection(PERFORMANCE_CACHE).doc(plan.ownerId).delete();
}

// Verify against a fresh read, not against the deletes having resolved.
let remainingAssets = unowned.length;
let remainingTransactions = 0;
for (const plan of plansByOwner) {
  const assetIds = new Set(plan.assets.map((asset) => asset.id));
  const assets = await ownerDocuments(ASSETS, plan.ownerId);
  remainingAssets += assets.filter((row) => isBinanceAsset(row.data)).length;
  const transactions = await ownerDocuments(TRANSACTIONS, plan.ownerId);
  remainingTransactions += transactions.filter(
    (row) => row.data.source === 'binance' || assetIds.has(String(row.data.assetId ?? ''))
  ).length;
}

console.log(
  `\n[binance-cleanup] apply completato: restano ${remainingAssets} asset Binance e ${remainingTransactions} operazioni.`
);
if (remainingAssets > 0 || remainingTransactions > 0) process.exitCode = 1;
