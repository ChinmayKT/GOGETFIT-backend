import { RetainedTransactionParty } from '../models/account-deletion.model.js';

/**
 * Admin views of transaction records (orders, coaches of a sale, ambassadors)
 * still need the name and phone of a person who deleted their account. Those
 * live only in the restricted RetainedTransactionParty, never on the User.
 * These helpers put that retained identity where the deleted User used to be,
 * marked accountDeleted, for admin reads only.
 */

/**
 * Aggregation stages: after a users $lookup into [as], fill an empty join
 * from the retained record of [localField].
 */
export const retainedUserFallback = (localField, as) => [
  {
    $lookup: {
      from: 'retained_transaction_parties',
      localField,
      foreignField: 'formerUserId',
      as: '__retained',
      pipeline: [{ $project: { _id: 0, formerUserId: 1, name: 1, email: 1, 'phone.normalized': 1 } }],
    },
  },
  {
    $set: {
      [as]: {
        $cond: [
          { $gt: [{ $size: `$${as}` }, 0] },
          `$${as}`,
          {
            $map: {
              input: '$__retained',
              as: 'r',
              in: { _id: '$$r.formerUserId', profile: { name: '$$r.name', email: '$$r.email' }, phone: { normalized: '$$r.phone.normalized' }, accountDeleted: true },
            },
          },
        ],
      },
    },
  },
  { $unset: '__retained' },
];

const DELETED_NAME = 'Deleted account';

/**
 * In-memory version for code that loads Users with find(): returns [users]
 * plus a stand-in for every id in [ids] with no User - the retained identity
 * when there is one, otherwise just "Deleted account".
 */
export const withRetainedUsers = async (ids, users) => {
  const have = new Set(users.map((u) => String(u._id)));
  const missing = [...new Set(ids.filter(Boolean).map(String))].filter((id) => !have.has(id));
  if (missing.length === 0) return users;
  const retained = await RetainedTransactionParty.find({ formerUserId: { $in: missing } }, { formerUserId: 1, name: 1, email: 1, 'phone.normalized': 1 }).lean();
  const byId = new Map(retained.map((r) => [String(r.formerUserId), r]));
  return [
    ...users,
    ...missing.map((id) => {
      const r = byId.get(id);
      return {
        _id: id,
        profile: { name: r?.name ?? DELETED_NAME, email: r?.email ?? null },
        phone: { normalized: r?.phone?.normalized ?? null },
        roles: [],
        status: 'deleted',
        accountDeleted: true,
      };
    }),
  ];
};
