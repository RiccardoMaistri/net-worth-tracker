/**
 * One-shot crypto auto-update backfill — a MANUAL migration, never a cron and never a page effect.
 *
 *   npm run crypto:auto-update:dry -- [--uid=<ownerId>]
 *   npm run crypto:auto-update:apply -- [--uid=<ownerId>]
 *
 * WHY: until this change a crypto asset imported from a broker was born with
 * `autoUpdatePrice: false` — the price came from the broker sync, and the daily updater never
 * asked anyone. Since the public spot tickers price every coin
 * (`lib/server/cryptoPriceService.ts`), the flag is now `true` on new imports; this script turns
 * it on for the documents that predate the change, so «tutti gli asset crypto» really means all
 * of them.
 *
 * READ THE DRY RUN. Firestore cannot tell WHY a document says `false`: it is what the importers
 * wrote, but it is also what the switch in `AssetDialog` writes when the user turns auto-update
 * off — a hand-inserted coin is born `true`, so a `false` on one is a deliberate opt-out. The
 * rehearsal therefore lists every candidate by ticker; if one of them is a coin you disabled on
 * purpose, run with `--uid` for the other accounts, or simply flip its switch back in
 * `AssetDialog` after the run — that switch is the authoritative gate, and this script never
 * runs again.
 *
 * `--apply` writes only `autoUpdatePrice` and `updatedAt`.
 */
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
  console.warn('[crypto-auto-update] APPLY against the LOCAL EMULATORS — not production.');
}

// Dynamic imports keep the Admin SDK from initialising a placeholder app before the guard above.
const { adminDb } = await import('@/lib/firebase/admin');

const ASSETS = 'assets';

interface OwnerReport {
  ownerId: string;
  candidates: number;
  written: number;
  verified: number;
  skippedDemo: number;
  failures: string[];
  /** Named so the rehearsal can be READ: a deliberate opt-out looks like an import default here. */
  tickers: string[];
}

const query = ownerId
  ? adminDb.collection(ASSETS).where('userId', '==', ownerId)
  : adminDb.collection(ASSETS);
const snapshot = await query.get();

const reports = new Map<string, OwnerReport>();
const candidates: Array<{ id: string; userId: string; ticker: string }> = [];

for (const document of snapshot.docs) {
  const data = document.data() as Record<string, unknown>;
  const userId = typeof data.userId === 'string' ? data.userId : '';
  if (!userId) continue;
  if (ownerId && userId !== ownerId) continue;

  const report = reports.get(userId) ?? {
    ownerId: userId,
    candidates: 0,
    written: 0,
    verified: 0,
    skippedDemo: 0,
    failures: [],
    tickers: [],
  };
  reports.set(userId, report);

  if (data.type !== 'crypto') continue;
  if (data.autoUpdatePrice === true) continue;

  if (isDemoUid(userId)) {
    report.skippedDemo += 1;
    continue;
  }

  const ticker = typeof data.ticker === 'string' ? data.ticker : document.id;
  candidates.push({ id: document.id, userId, ticker });
  report.candidates += 1;
  report.tickers.push(ticker);
}

for (const asset of candidates) {
  const report = reports.get(asset.userId)!;
  if (mode === 'dry-run') {
    report.written += 1; // the write that WOULD happen, so the rehearsal is comparable
    continue;
  }

  try {
    // Re-read at write time: a previous run (or the user) may have changed the document.
    const fresh = await adminDb.collection(ASSETS).doc(asset.id).get();
    const freshData = fresh.data() as Record<string, unknown> | undefined;
    if (!freshData || freshData.type !== 'crypto' || freshData.autoUpdatePrice === true) continue;

    await adminDb.collection(ASSETS).doc(asset.id).update({
      autoUpdatePrice: true,
      updatedAt: new Date(),
    });
    report.written += 1;
  } catch (error) {
    report.failures.push(`${asset.ticker}: ${error instanceof Error ? error.message : 'errore sconosciuto'}`);
  }
}

if (mode === 'apply') {
  // Two independent paths: the write's own answer is not proof it landed.
  for (const asset of candidates) {
    const report = reports.get(asset.userId)!;
    const fresh = await adminDb.collection(ASSETS).doc(asset.id).get();
    if (fresh.data()?.autoUpdatePrice === true) report.verified += 1;
  }
}

const rows = [...reports.values()].sort((a, b) => a.ownerId.localeCompare(b.ownerId));
const totals = rows.reduce(
  (sum, row) => ({
    candidates: sum.candidates + row.candidates,
    written: sum.written + row.written,
    verified: sum.verified + row.verified,
    skippedDemo: sum.skippedDemo + row.skippedDemo,
    failures: sum.failures + row.failures.length,
  }),
  { candidates: 0, written: 0, verified: 0, skippedDemo: 0, failures: 0 }
);

console.log(`\n[crypto-auto-update] mode=${mode}`);
for (const row of rows) {
  if (row.candidates === 0 && row.skippedDemo === 0 && row.failures.length === 0) continue;
  console.log(
    `  ${row.ownerId}: candidate=${row.candidates} ${mode === 'apply' ? 'scritte' : 'da scrivere'}=${row.written}` +
      `${mode === 'apply' ? ` verificate=${row.verified}` : ''}` +
      `${row.skippedDemo ? ` demo-saltate=${row.skippedDemo}` : ''}` +
      `${row.failures.length ? ` errori=${row.failures.length}` : ''}`
  );
  // The rehearsal names each coin: `false` is what the importers wrote AND what the user writes
  // when they turn auto-update off, and only a human can tell the two apart.
  if (mode === 'dry-run') {
    for (const ticker of row.tickers) console.log(`      · ${ticker}`);
  }
  for (const failure of row.failures) console.log(`    ! ${failure}`);
}
console.log(
  `\nTotale: ${totals.candidates} crypto da abilitare, ${totals.written} ${mode === 'apply' ? 'scritte' : 'da scrivere'}` +
    `${mode === 'apply' ? `, ${totals.verified} verificate` : ''}` +
    `${totals.skippedDemo ? `, ${totals.skippedDemo} demo saltate` : ''}` +
    `${totals.failures ? `, ${totals.failures} errori` : ''}.`
);

if (totals.failures > 0) process.exitCode = 1;
