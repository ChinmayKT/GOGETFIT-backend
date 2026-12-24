/**
 * Recomputes every App Announcement's running totals (stats.seen,
 * stats.impressions, stats.clicks - the numbers on the portal's list) from
 * the stored events and member state rows, the source of truth the analytics
 * page already reads. Repairs totals that drifted before event writes became
 * transactional (a crash between the event insert and the counter update).
 *
 * Writes only those three fields, only where they differ. Nothing is deleted;
 * events and member states are never changed. Safe to run again.
 *
 *   node scripts/recount-announcement-stats.js           # dry run: what would change
 *   node scripts/recount-announcement-stats.js --apply   # write it
 */
import 'dotenv/config';
import mongoose from 'mongoose';

import Announcement from '../src/models/announcement.model.js';
import { recountAnnouncementStats } from '../src/services/announcement.service.js';

const apply = process.argv.includes('--apply');

await mongoose.connect(process.env.MONGODB_URI);
console.log(`Database: ${mongoose.connection.db.databaseName}${apply ? '' : ' (dry run)'}`);

let drifted = 0;
const ids = await Announcement.find({}, { _id: 1 }).lean();
for (const { _id } of ids) {
  const r = await recountAnnouncementStats(_id, { apply });
  if (!r.changed) continue;
  drifted += 1;
  console.log(`${r.id}  ${JSON.stringify(r.before)} -> ${JSON.stringify(r.after)}`);
}
console.log(`${ids.length} announcements checked, ${drifted} ${apply ? 'repaired' : 'would change'}.`);
await mongoose.disconnect();
