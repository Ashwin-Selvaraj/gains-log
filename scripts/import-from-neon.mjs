/**
 * Merges the old Neon database into the one this app now runs on.
 *
 *   NEON_URL='postgresql://…'  node scripts/import-from-neon.mjs          # dry run
 *   NEON_URL='postgresql://…'  node scripts/import-from-neon.mjs --apply  # do it
 *
 * Reads the target from DATABASE_URL (.env), the source from NEON_URL. Use
 * Neon's *direct* host (no "-pooler") for NEON_URL.
 *
 * Why not just pg_dump | psql: the target is not empty. People have signed in
 * and logged since the move, and the account there has a different id from the
 * one in Neon (the fresh database was bootstrapped by email), so a restore would
 * either collide or attach years of history to a user that no longer exists.
 *
 * What it does instead:
 *  - Maps each Neon user to the target user with the same email, and rewrites
 *    userId on everything they own. Users with no match are copied as-is.
 *  - Keeps ids everywhere else, so relations survive and re-running does
 *    nothing (every insert is ON CONFLICT DO NOTHING).
 *  - Days that already exist in the target are NOT merged: the target's day
 *    wins, and the old day's meals/sets/photos are skipped, so an overlap
 *    around the migration date can never double a day's meals.
 *  - Shared seed rows (Food/Exercise with no owner) are not copied; Food ids
 *    are mapped by name so combos and meal links still point at the right row.
 *  - Skips things that don't carry over: sessions and Google links (sign in
 *    again), push subscriptions (devices re-subscribe), notification log,
 *    AI quota counters.
 *  - Everything is written in ONE transaction: all of it lands or none does.
 *  - Reads with SELECT * and writes only columns the target has, so it works
 *    across the schema changes made since the move.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const apply = process.argv.includes('--apply');
const replaceSettings = process.argv.includes('--replace-settings');
const NEON_URL = process.env.NEON_URL;

if (!NEON_URL) {
  console.error("Set NEON_URL to the Neon connection string (direct host, not '-pooler').");
  process.exit(1);
}
if (!process.env.DATABASE_URL || /neon\.tech/.test(process.env.DATABASE_URL)) {
  console.error('DATABASE_URL must be the new (target) database — it points at Neon or is unset.');
  process.exit(1);
}
if (NEON_URL === process.env.DATABASE_URL) {
  console.error('NEON_URL and DATABASE_URL are the same database.');
  process.exit(1);
}

const src = new PrismaClient({ datasources: { db: { url: NEON_URL } } });
const dst = new PrismaClient();

const q = (name) => `"${name.replace(/"/g, '""')}"`;
const report = [];
const note = (line) => report.push(line);

/** Tables in dependency order, with how each is treated. */
const COPY = [
  'AllowedEmail',
  'Settings',
  'Food',
  'Exercise',
  'ExerciseImage',
  'MealPreset',
  'MealPresetItem',
  'PlanDay',
  'PlanExercise',
  'Reminder',
  'Habit',
  'DailyEntry',
  'HabitLog',
  'Meeting',
  'MealEntry',
  'WorkoutSet',
  'CarriedExercise',
  'Photo',
];
const SKIPPED = ['Account', 'Session', 'VerificationToken', 'PushSubscription', 'NotificationLog', 'AiUsage'];

async function rows(client, table) {
  try {
    return await client.$queryRawUnsafe(`SELECT * FROM ${q(table)}`);
  } catch (e) {
    if (/does not exist/i.test(String(e.message))) return null;
    throw e;
  }
}

async function columnsOf(client, table) {
  const r = await client.$queryRawUnsafe(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1`,
    table,
  );
  return new Set(r.map((c) => c.column_name));
}

async function main() {
  // Fail early and clearly if either side can't be reached.
  await src.$queryRawUnsafe('SELECT 1');
  await dst.$queryRawUnsafe('SELECT 1');

  const userIdMap = new Map(); // neon user id -> target user id
  const entryIdMap = new Map(); // neon entry id -> target entry id
  const foodIdMap = new Map(); // neon food id -> target food id
  const skippedEntries = new Set(); // neon entry ids whose day already exists
  const plan = []; // [table, rows[]] to insert, in order

  // ── Users ────────────────────────────────────────────────────────────────
  const neonUsers = (await rows(src, 'User')) ?? [];
  if (neonUsers.length === 0) throw new Error('No users found in Neon — wrong database?');
  const targetUsers = await dst.$queryRawUnsafe('SELECT id, email FROM "User"');
  const byEmail = new Map(targetUsers.map((u) => [u.email.toLowerCase(), u.id]));
  const newUsers = [];
  for (const u of neonUsers) {
    const hit = byEmail.get(u.email.toLowerCase());
    if (hit) userIdMap.set(u.id, hit);
    else {
      userIdMap.set(u.id, u.id);
      newUsers.push(u);
    }
  }
  note(`Users: ${neonUsers.length} in Neon → ${neonUsers.length - newUsers.length} matched by email, ${newUsers.length} will be created`);
  for (const u of neonUsers) {
    const t = userIdMap.get(u.id);
    note(`  ${u.email}: ${u.id === t ? 'new' : `${u.id.slice(0, 8)}… → ${t.slice(0, 8)}…`}`);
  }
  if (newUsers.length) plan.push(['User', newUsers]);

  const remapUser = (r) => (r.userId != null && userIdMap.has(r.userId) ? { ...r, userId: userIdMap.get(r.userId) } : r);

  // ── Per-table ──────────────────────────────────────────────────────────
  for (const table of COPY) {
    let data = await rows(src, table);
    if (data === null) {
      note(`${table}: not in Neon, skipped`);
      continue;
    }
    const before = data.length;

    if (table === 'Food' || table === 'Exercise') {
      // Shared seed rows exist in the target already; map Food ids by name.
      if (table === 'Food') {
        const seeds = await dst.$queryRawUnsafe('SELECT id, "nameKey" FROM "Food" WHERE "userId" IS NULL');
        const seedByKey = new Map(seeds.map((s) => [s.nameKey, s.id]));
        for (const r of data) if (r.userId == null && seedByKey.has(r.nameKey)) foodIdMap.set(r.id, seedByKey.get(r.nameKey));
      }
      data = data.filter((r) => r.userId != null);
    }

    data = data.map(remapUser).filter((r) => r.userId === undefined || r.userId === null || [...userIdMap.values()].includes(r.userId));

    if (table === 'Food') {
      // A user's own food may already exist under the same name in the target.
      const existing = await dst.$queryRawUnsafe('SELECT id, "userId", "nameKey" FROM "Food" WHERE "userId" IS NOT NULL');
      const key = (r) => `${r.userId}|${r.nameKey}`;
      const have = new Map(existing.map((e) => [key(e), e.id]));
      data = data.filter((r) => {
        const hit = have.get(key(r));
        if (hit && hit !== r.id) foodIdMap.set(r.id, hit);
        return !hit;
      });
    }

    if (table === 'Settings' && !replaceSettings) {
      const have = new Set((await dst.$queryRawUnsafe('SELECT "userId" FROM "Settings"')).map((s) => s.userId));
      const clash = data.filter((r) => have.has(r.userId)).length;
      if (clash) note(`Settings: ${clash} user(s) already have settings in the target and keep them (use --replace-settings to take Neon's instead)`);
      data = data.filter((r) => !have.has(r.userId));
    }

    if (table === 'DailyEntry') {
      const existing = await dst.$queryRawUnsafe('SELECT id, "userId", date FROM "DailyEntry"');
      const have = new Map(existing.map((e) => [`${e.userId}|${e.date}`, e.id]));
      data = data.filter((r) => {
        const hit = have.get(`${r.userId}|${r.date}`);
        if (hit && hit !== r.id) {
          entryIdMap.set(r.id, hit);
          skippedEntries.add(r.id);
          return false;
        }
        return !hit;
      });
    }

    // Rows that hang off a day that already exists in the target are dropped.
    let droppedWithDay = 0;
    if (data.length && 'entryId' in data[0]) {
      const kept = data.filter((r) => r.entryId == null || !skippedEntries.has(r.entryId));
      droppedWithDay = data.length - kept.length;
      data = kept;
    }
    data = data.map((r) => {
      const out = { ...r };
      if (out.entryId && entryIdMap.has(out.entryId)) out.entryId = entryIdMap.get(out.entryId);
      if (out.foodId && foodIdMap.has(out.foodId)) out.foodId = foodIdMap.get(out.foodId);
      return out;
    });

    note(`${table}: ${before} in Neon → ${data.length} to insert${droppedWithDay ? ` (${droppedWithDay} skipped: their day already exists)` : ''}`);
    plan.push([table, data]);
  }
  note(`Not copied by design: ${SKIPPED.join(', ')}`);
  if (skippedEntries.size) note(`${skippedEntries.size} day(s) exist on both sides; the target's version was kept`);

  console.log(report.join('\n'));

  if (!apply) {
    console.log('\nDry run — nothing written. Re-run with --apply to import.');
    return;
  }

  // ── Write: one transaction ─────────────────────────────────────────────
  const result = await dst.$transaction(
    async (tx) => {
      const inserted = {};
      for (const [table, data] of plan) {
        if (!data.length) continue;
        const targetCols = await columnsOf(tx, table);
        if (table === 'Settings' && replaceSettings) {
          // Neon's targets win: clear the target's (default) row first.
          await tx.$executeRawUnsafe('DELETE FROM "Settings" WHERE "userId" = ANY($1::text[])', data.map((r) => r.userId));
        }
        let count = 0;
        for (const r of data) {
          const cols = Object.keys(r).filter((c) => targetCols.has(c));
          const sql = `INSERT INTO ${q(table)} (${cols.map(q).join(', ')}) VALUES (${cols
            .map((_, i) => `$${i + 1}`)
            .join(', ')}) ON CONFLICT DO NOTHING`;
          count += await tx.$executeRawUnsafe(sql, ...cols.map((c) => r[c]));
        }
        inserted[table] = count;
      }
      return inserted;
    },
    { timeout: 10 * 60 * 1000, maxWait: 30_000 },
  );

  console.log('\nInserted:');
  for (const [t, n] of Object.entries(result)) console.log(`  ${t.padEnd(18)} ${n}`);
  console.log('\nDone. Sign out and back in on your devices.');
}

main()
  .catch((e) => {
    console.error('\nFAILED — nothing was written.\n', e.message ?? e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await src.$disconnect();
    await dst.$disconnect();
  });
