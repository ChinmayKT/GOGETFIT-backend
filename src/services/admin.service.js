import mongoose from 'mongoose';

import User from '../models/user.model.js';
import { ROLES } from '../constants/roles.js';
import { calculateAge } from '../utils/age.js';
import { conflict, ERROR_CODES, notFound } from '../utils/errors.js';
import { deriveFitnessFigures } from '../utils/fitness-calculations.js';
import { validateFitnessProfile } from '../validators/profile.validator.js';
import { matchAndAttachPlan } from './free-diet-plan-match.service.js';
import { phoneDetailsOf } from './user.service.js';
import { userTimezoneOf } from '../utils/user-timezone.js';
import { traced } from '../logging/index.js';
import { pageMeta, pageParams } from '../utils/pagination.js';

/**
 * Allow-listed projection for the Admin Portal.
 *
 * Built as an explicit allow-list, not by deleting fields from the document: a
 * field added to the schema later is invisible here until someone deliberately
 * exposes it. That is what keeps `auth.passwordHash`, OTP material and every
 * future secret out of the response by construction rather than by vigilance.
 *
 * OTPs are not in this collection at all - they live in `otps` and are hashed -
 * so there is nothing to strip for them here.
 */
export const toAdminUser = (user, age) => ({
  id: String(user._id),
  phone: {
    raw: user.phone?.raw ?? null,
    normalized: user.phone?.normalized ?? null,
    ...phoneDetailsOf(user.phone),
  },
  profile: {
    name: user.profile?.name ?? null,
    email: user.profile?.email ?? null,
    isEmailVerified: user.profile?.isEmailVerified ?? false,
    dateOfBirth: user.profile?.dateOfBirth
      ? user.profile.dateOfBirth.toISOString().slice(0, 10)
      : null,
    age: age === undefined ? (user.profile?.age ?? null) : age,
    gender: user.profile?.gender ?? null,
    city: user.profile?.city ?? null,
    profilePicture: user.profile?.profilePicture ?? null,
    // The member's current Free Diet Plan template, as an id only - the
    // template itself is fetched separately and never copied onto the user.
    freeDietPlanId: user.profile?.freeDietPlanId
      ? String(user.profile.freeDietPlanId)
      : null,
    fitnessProfile: {
      height: user.profile?.fitnessProfile?.height ?? null,
      weight: user.profile?.fitnessProfile?.weight ?? null,
      bodyFatPercentage: user.profile?.fitnessProfile?.bodyFatPercentage ?? null,
      activityLevel: user.profile?.fitnessProfile?.activityLevel ?? null,
      foodType: user.profile?.fitnessProfile?.foodType ?? null,
      goal: user.profile?.fitnessProfile?.goal ?? null,
      bmr: user.profile?.fitnessProfile?.bmr ?? null,
      tdee: user.profile?.fitnessProfile?.tdee ?? null,
    },
  },
  profileCompleted: Boolean(user.profileCompleted),
  roles: Array.isArray(user.roles) ? user.roles : [],
  status: user.status ?? null,
  // The IANA zone the member's day is judged in (Asia/Kolkata until the app
  // reports one) and whether the device reported it ('device') or the
  // default applies (null). Additive; shown as "Member Timezone" in the portal.
  timezone: userTimezoneOf(user),
  timezoneSource: user.timezoneSource ?? null,
  // Migration/debug aid: which legacy MariaDB row this account came from, if any.
  legacy: user.legacy?.userId != null
    ? { source: user.legacy.source ?? null, userId: user.legacy.userId }
    : null,
  createdAt: user.createdAt ? user.createdAt.toISOString() : null,
  updatedAt: user.updatedAt ? user.updatedAt.toISOString() : null,
});

const escapeRegex = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Sort keys the portal may request. An arbitrary client string is never passed
 * to Mongo as a sort field.
 */
const SORTABLE = {
  createdAt: 'createdAt',
  updatedAt: 'updatedAt',
  name: 'profile.name',
  email: 'profile.email',
  status: 'status',
};

export const buildUserFilter = ({ search, role, status } = {}) => {
  const filter = {};

  if (status) filter.status = status;
  // Unknown role values are ignored rather than returning everything.
  if (role && ROLES.includes(role)) filter.roles = role;

  const term = String(search ?? '').trim();
  if (term !== '') {
    const rx = new RegExp(escapeRegex(term), 'i');
    // A number typed the way the portal shows it ("+61 412 345") also finds
    // the stored digits.
    const digits = term.replace(/\D/g, '');
    filter.$or = [
      { 'profile.name': rx },
      { 'profile.email': rx },
      { 'phone.normalized': rx },
      { 'phone.raw': rx },
      { 'phone.formatted': rx },
      ...(digits.length >= 4 && digits !== term ? [{ 'phone.normalized': new RegExp(digits) }] : []),
      { 'profile.city': rx },
    ];
  }

  return filter;
};

/**
 * One page of users. Always paginated and always capped - the portal can never
 * ask the server to stream the whole collection into a browser.
 */
export const listUsers = async (params = {}) => {
  const { page, pageSize, skip } = pageParams(params);

  const sortField = SORTABLE[params.sortKey] ?? SORTABLE.createdAt;
  const sortDir = params.sortDir === 'asc' ? 1 : -1;

  const filter = buildUserFilter(params);

  const [docs, total] = await Promise.all([
    User.find(filter)
      // _id breaks ties (equal createdAt/name/status) so no row repeats or
      // vanishes between pages.
      .sort({ [sortField]: sortDir, _id: sortDir })
      .skip(skip)
      .limit(pageSize)
      .lean({ getters: false }),
    User.countDocuments(filter),
  ]);

  return {
    rows: docs.map((doc) =>
      // lean() gives plain objects, so age is recomputed in memory here rather
      // than written back: a list read must not mutate 435 documents.
      toAdminUser(doc, calculateAge(doc.profile?.dateOfBirth)),
    ),
    ...pageMeta(page, pageSize, total),
  };
};

export const getUserById = async (id) => {
  // A malformed id is "no such user", not a server error: findById would
  // otherwise raise a CastError and surface as a 500.
  if (!mongoose.isValidObjectId(id)) return null;

  const doc = await User.findById(id).lean({ getters: false });
  if (!doc) return null;
  return toAdminUser(doc, calculateAge(doc.profile?.dateOfBirth));
};

/**
 * An admin onboards a NORMAL user - the same account the app's phone sign-up
 * creates, with the profile the app's onboarding + Edit Profile would save:
 *
 *   - roles ['user'] only: no client/coach/admin, no enrollment, no Coach.
 *   - email (optional) is stored unverified, and profileCompleted stays false:
 *     both are the user's to finish in the app.
 *   - age from DOB (calculateAge), as the profile save does.
 *   - body fat %, BMR and TDEE calculated HERE with the app's own formulas
 *     (utils/fitness-calculations.js), never taken from the browser, then
 *     passed through the same validateFitnessProfile ranges/rounding the app's
 *     PATCH /users/me/profile goes through.
 *   - the Free Diet Plan matched by the same matchAndAttachPlan the app's save
 *     triggers.
 */
const createUserByAdminImpl = async (input, now = new Date()) => {
  if (await User.exists({ 'phone.normalized': input.phone.normalized })) {
    throw conflict(ERROR_CODES.PHONE_ALREADY_REGISTERED, 'A user with this phone number already exists');
  }

  const age = calculateAge(input.dateOfBirth, now);
  const figures = deriveFitnessFigures({
    gender: input.gender,
    age,
    heightCm: input.fitnessProfile.height,
    weightKg: input.fitnessProfile.weight,
    activityLevel: input.fitnessProfile.activityLevel,
  });
  // The app's save path: its ranges, and body fat stored to two decimals.
  const fitnessProfile = validateFitnessProfile({ ...input.fitnessProfile, ...figures });

  const user = new User({
    phone: input.phone,
    profile: {
      name: input.name,
      dateOfBirth: input.dateOfBirth,
      age,
      gender: input.gender,
      city: input.city,
      // Only filled in here. The user verifies it themselves, in the app.
      email: input.email ?? null,
      isEmailVerified: false,
      profilePicture: null,
      freeDietPlanId: null,
      fitnessProfile,
    },
    roles: ['user'],
    status: 'active',
    // Deliberately NOT completed: the user finishes their own profile in the app
    // (and verifies their email there). The app's next profile save recomputes it.
    profileCompleted: false,
  });
  await user.save(); // the unique phone index still guards a race: 409 via the error middleware

  const freeDietPlan = await matchAndAttachPlan(user);
  return { user: toAdminUser(user.toObject(), age), freeDietPlan };
};

/**
 * An admin edits a user's profile with the same form. The same derivations as
 * create: age from DOB, body fat / BMR / TDEE from the app's formulas, the
 * Free Diet Plan re-matched, and profileCompleted recalculated with the same
 * rule as every other profile write. Phone, roles and status are not touched. A verified email cannot be changed - the same rule the app's own
 * profile save enforces.
 */
const updateUserByAdminImpl = async (id, input, now = new Date()) => {
  if (!mongoose.isValidObjectId(id)) throw notFound(ERROR_CODES.USER_NOT_FOUND, 'User not found');
  const user = await User.findById(id);
  if (!user) throw notFound(ERROR_CODES.USER_NOT_FOUND, 'User not found');

  if (user.profile?.isEmailVerified && (input.email ?? null) !== (user.profile.email ?? null)) {
    throw conflict(ERROR_CODES.EMAIL_ALREADY_VERIFIED, 'This email is verified and cannot be changed');
  }

  const age = calculateAge(input.dateOfBirth, now);
  const figures = deriveFitnessFigures({
    gender: input.gender,
    age,
    heightCm: input.fitnessProfile.height,
    weightKg: input.fitnessProfile.weight,
    activityLevel: input.fitnessProfile.activityLevel,
  });
  const fitnessProfile = validateFitnessProfile({ ...input.fitnessProfile, ...figures });

  user.profile.name = input.name;
  user.profile.email = input.email ?? null;
  user.profile.dateOfBirth = input.dateOfBirth;
  user.profile.age = age;
  user.profile.gender = input.gender;
  user.profile.city = input.city;
  user.profile.fitnessProfile ??= {};
  for (const [field, value] of Object.entries(fitnessProfile)) user.profile.fitnessProfile[field] = value;
  user.recomputeProfileCompletion();
  await user.save();

  const freeDietPlan = await matchAndAttachPlan(user);
  return { user: toAdminUser(user.toObject(), age), freeDietPlan };
};

// Execution logging: start / completion / failure of these operations, tied to the request.
export const createUserByAdmin = traced('admin.createUserByAdmin', createUserByAdminImpl, { event: 'MEMBER_CREATE_BY_ADMIN', describe: (input) => ({ fields: Object.keys(input ?? {}) }) });
export const updateUserByAdmin = traced('admin.updateUserByAdmin', updateUserByAdminImpl, { event: 'MEMBER_UPDATE_BY_ADMIN', describe: (id, input) => ({ userId: String(id), fields: Object.keys(input ?? {}) }) });
