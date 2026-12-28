/**
 * Optional check / clean-up of the user timezone fields (docs/timezone.md).
 *
 * No backfill is REQUIRED: a null users.timezone already means Asia/Kolkata at
 * runtime, and the app fills in each member's zone from its X-Timezone header.
 * This script therefore never invents a zone. It
 *  - reports how many users hold each timezone / timezoneSource, and how many
 *    hold an unusable value (not a valid IANA name, e.g. "+05:30");
 *  - with --apply, resets ONLY those unusable values: an invalid `timezone`
 *    becomes null (with timezoneSource null), an invalid `timezonePending` is
 *    removed. Valid values are never touched. Safe to run again (idempotent).
 *
 * It refuses to run unless the target database is named explicitly: either
 * --uri=<mongodb-uri> or --use-env-uri (MONGODB_URI from the loaded .env),
 * and --apply additionally needs --yes. The URI itself is never printed.
 *
 *   node scripts/backfill-user-timezone.mjs --uri=mongodb://... --db=gogetfit_test       # dry run
 *   node scripts/backfill-user-timezone.mjs --use-env-uri --db=gogetfit_test --apply --yes
 *
 * Rollback: the timezone fields are additive. To undo the feature entirely,
 * ignore them, or `db.users.updateMany({}, { $unset: { timezone: '', timezoneSource: '',
 * timezonePending: '', timezoneUpdatedAt: '' } })` - every member then falls back to
 * Asia/Kolkata, the behaviour before timezones existed. This script's own
 * --apply only nulls values the runtime already ignores, so it needs no rollback.
 */
import mongoose from 'mongoose';

import { isValidTimezone } from '../src/utils/user-timezone.js';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) || null;

const apply = flag('apply');
const uri = option('uri') ?? (flag('use-env-uri') ? process.env.MONGODB_URI : null);
const dbName = option('db');

if (!uri) {
  console.error('Refusing to run: name the database explicitly with --uri=<mongodb-uri> or --use-env-uri.');
  process.exit(2);
}
if (apply && !flag('yes')) {
  console.error('Refusing to write: --apply needs --yes as well.');
  process.exit(2);
}

await mongoose.connect(uri, dbName ? { dbName } : {});
const users = mongoose.connection.db.collection('users');
console.log(`Database: ${mongoose.connection.name} on ${mongoose.connection.host}${apply ? '' : ' (dry run)'}`);

const byZone = await users
  .aggregate([{ $group: { _id: { timezone: { $ifNull: ['$timezone', null] }, source: { $ifNull: ['$timezoneSource', null] } }, n: { $sum: 1 } } }, { $sort: { n: -1 } }])
  .toArray();
console.log('Users by timezone / source (null = Asia/Kolkata default):');
for (const { _id, n } of byZone) console.log(`  ${String(_id.timezone).padEnd(32)} ${String(_id.source).padEnd(8)} ${n}`);

// Invalid values are judged by the runtime's own validator, so this script
// and the API can never disagree about what "unusable" means.
const storedZones = byZone.map((r) => r._id.timezone).filter((tz) => tz !== null);
const invalidZones = [...new Set(storedZones.filter((tz) => !isValidTimezone(tz)))];
const pendingZones = await users.distinct('timezonePending.timezone', { timezonePending: { $exists: true, $ne: null } });
const invalidPending = pendingZones.filter((tz) => !isValidTimezone(tz));
// A pending block without a usable zone (e.g. missing timezone) is invalid too.
const pendingFilter = {
  timezonePending: { $exists: true, $ne: null },
  $or: [{ 'timezonePending.timezone': { $in: invalidPending } }, { 'timezonePending.timezone': { $not: { $type: 'string' } } }],
};

const invalidZoneCount = invalidZones.length ? await users.countDocuments({ timezone: { $in: invalidZones } }) : 0;
const invalidPendingCount = await users.countDocuments(pendingFilter);
console.log(`Invalid stored timezone: ${invalidZoneCount} user(s)${invalidZones.length ? ` ${JSON.stringify(invalidZones)}` : ''}`);
console.log(`Invalid pending timezone: ${invalidPendingCount} user(s)${invalidPending.length ? ` ${JSON.stringify(invalidPending)}` : ''}`);

if (apply) {
  const a = invalidZones.length
    ? await users.updateMany({ timezone: { $in: invalidZones } }, { $set: { timezone: null, timezoneSource: null } })
    : { modifiedCount: 0 };
  const b = await users.updateMany(pendingFilter, { $unset: { timezonePending: '' } });
  console.log(`Reset ${a.modifiedCount} invalid timezone(s), removed ${b.modifiedCount} invalid pending change(s).`);
} else if (invalidZoneCount || invalidPendingCount) {
  console.log('Dry run: nothing written. Re-run with --apply --yes to reset the invalid values.');
}

await mongoose.disconnect();
