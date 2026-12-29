export const ERROR_CODES = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  INVALID_PHONE: 'INVALID_PHONE',
  USER_NOT_FOUND: 'USER_NOT_FOUND',
  REGISTRATION_DISABLED: 'REGISTRATION_DISABLED',
  OTP_NOT_FOUND: 'OTP_NOT_FOUND',
  OTP_EXPIRED: 'OTP_EXPIRED',
  OTP_INVALID: 'OTP_INVALID',
  OTP_ALREADY_USED: 'OTP_ALREADY_USED',
  OTP_ATTEMPTS_EXCEEDED: 'OTP_ATTEMPTS_EXCEEDED',
  OTP_DAILY_LIMIT_REACHED: 'OTP_DAILY_LIMIT_REACHED',
  OTP_RESEND_COOLDOWN: 'OTP_RESEND_COOLDOWN',
  OTP_DELIVERY_FAILED: 'OTP_DELIVERY_FAILED',
  UNAUTHORIZED: 'UNAUTHORIZED',
  TOKEN_INVALID: 'TOKEN_INVALID',
  // A token whose device session has been logged out.
  SESSION_REVOKED: 'SESSION_REVOKED',
  FORBIDDEN: 'FORBIDDEN',
  INVALID_CREDENTIALS: 'INVALID_CREDENTIALS',
  ACCOUNT_LOCKED: 'ACCOUNT_LOCKED',
  TOO_MANY_REQUESTS: 'TOO_MANY_REQUESTS',
  PHONE_ALREADY_REGISTERED: 'PHONE_ALREADY_REGISTERED',
  // A free diet plan already covers this diet type and calorie band. Mirrors the
  // legacy IsPlanExist refusal ("Same Plan parameters already exists").
  PLAN_ALREADY_EXISTS: 'PLAN_ALREADY_EXISTS',
  PLAN_NOT_FOUND: 'PLAN_NOT_FOUND',
  // No pre-authored template covers this member's target calories for their diet
  // preference. The legacy data has real gaps, so this is a normal outcome.
  FREE_DIET_PLAN_NOT_FOUND: 'FREE_DIET_PLAN_NOT_FOUND',
  // The stored profile is missing an input the plan lookup needs.
  PROFILE_INCOMPLETE: 'PROFILE_INCOMPLETE',
  // One user can hold exactly one coach profile.
  COACH_ALREADY_EXISTS: 'COACH_ALREADY_EXISTS',
  COACH_NOT_FOUND: 'COACH_NOT_FOUND',
  FAQ_NOT_FOUND: 'FAQ_NOT_FOUND',
  BANNER_NOT_FOUND: 'BANNER_NOT_FOUND',
  // App Announcements: an unknown (or, for members, not live) announcement;
  // deleting one that is scheduled or showing; pausing a draft and the like.
  ANNOUNCEMENT_NOT_FOUND: 'ANNOUNCEMENT_NOT_FOUND',
  ANNOUNCEMENT_LIVE: 'ANNOUNCEMENT_LIVE',
  ANNOUNCEMENT_INVALID_STATE: 'ANNOUNCEMENT_INVALID_STATE',
  QUOTE_NOT_FOUND: 'QUOTE_NOT_FOUND',
  QUOTE_DUPLICATE: 'QUOTE_DUPLICATE',
  INTRO_VIDEO_NOT_FOUND: 'INTRO_VIDEO_NOT_FOUND',
  COACH_CERTIFICATION_NOT_FOUND: 'COACH_CERTIFICATION_NOT_FOUND',
  UNSUPPORTED_FILE_TYPE: 'UNSUPPORTED_FILE_TYPE',
  GOGETFIT_PLAN_NOT_FOUND: 'GOGETFIT_PLAN_NOT_FOUND',
  ENROLLED_CLIENT_NOT_FOUND: 'ENROLLED_CLIENT_NOT_FOUND',
  // Group plans: adding members to a purchase that already paid for them.
  GROUP_PURCHASE_NOT_FOUND: 'GROUP_PURCHASE_NOT_FOUND',
  GROUP_PURCHASE_NOT_ELIGIBLE: 'GROUP_PURCHASE_NOT_ELIGIBLE',
  GROUP_SEATS_EXCEEDED: 'GROUP_SEATS_EXCEEDED',
  GROUP_MEMBER_NOT_ELIGIBLE: 'GROUP_MEMBER_NOT_ELIGIBLE',
  GROUP_REQUEST_REUSED: 'GROUP_REQUEST_REUSED',
  DIET_PLAN_NOT_FOUND: 'DIET_PLAN_NOT_FOUND',
  WORKOUT_PLAN_NOT_FOUND: 'WORKOUT_PLAN_NOT_FOUND',
  // A food log submitted for a day that is no longer today.
  FOOD_LOG_DAY_CHANGED: 'FOOD_LOG_DAY_CHANGED',
  // Intake: the member has used all of today's food log submissions.
  INTAKE_DAILY_LIMIT_REACHED: 'INTAKE_DAILY_LIMIT_REACHED',
  // Intake: food logs and meal photos only during an active coaching plan.
  INTAKE_PLAN_NOT_ACTIVE: 'INTAKE_PLAN_NOT_ACTIVE',
  // Daily Update: today's Food Intake (with calories and macros) comes first.
  DAILY_UPDATE_INTAKE_REQUIRED: 'DAILY_UPDATE_INTAKE_REQUIRED',
  // Coach Start: the plan was started before, is not ready, has no duration,
  // or would overlap the member's running plan.
  PLAN_ALREADY_STARTED: 'PLAN_ALREADY_STARTED',
  PLAN_NOT_READY: 'PLAN_NOT_READY',
  PLAN_DURATION_MISSING: 'PLAN_DURATION_MISSING',
  // Coach Start while another plan of the client has not expired yet.
  PLAN_QUEUED: 'PLAN_QUEUED',
  // Coach Stop: the enrollment was stopped - for good (no restart, no second stop).
  PLAN_STOPPED: 'PLAN_STOPPED',
  // Coach Stop of an enrollment that is not the client's running plan
  // (bought and not started, dated ahead without a Start, or expired).
  PLAN_NOT_ACTIVE: 'PLAN_NOT_ACTIVE',
  // Daily Update: the member has used all of today's submissions.
  DAILY_UPDATE_DAILY_LIMIT_REACHED: 'DAILY_UPDATE_DAILY_LIMIT_REACHED',
  // A Daily Update can only be submitted for today; past days are read-only.
  DAILY_UPDATE_DAY_CLOSED: 'DAILY_UPDATE_DAY_CLOSED',
  COUPON_NOT_FOUND: 'COUPON_NOT_FOUND',
  // Cart: Coins chosen with no coin balance to spend.
  NO_COINS: 'NO_COINS',
  // Cart: one active entry per member, coach and plan.
  CART_ITEM_EXISTS: 'CART_ITEM_EXISTS',
  CART_ITEM_NOT_FOUND: 'CART_ITEM_NOT_FOUND',
  CART_ITEM_NOT_ACTIVE: 'CART_ITEM_NOT_ACTIVE',
  WORKOUT_NOT_FOUND: 'WORKOUT_NOT_FOUND',
  // No questionnaire has been started for this enrollment yet.
  QUESTIONNAIRE_NOT_FOUND: 'QUESTIONNAIRE_NOT_FOUND',
  // No Body Metrics have been started for this enrollment yet.
  BODY_METRICS_NOT_FOUND: 'BODY_METRICS_NOT_FOUND',
  // Body Metrics are submitted once per enrollment; a submitted record is final.
  BODY_METRICS_ALREADY_SUBMITTED: 'BODY_METRICS_ALREADY_SUBMITTED',
  // A submission is missing a measurement or a required photo.
  BODY_METRICS_INCOMPLETE: 'BODY_METRICS_INCOMPLETE',
  // No Weekly Update has been made for that date.
  WEEKLY_UPDATE_NOT_FOUND: 'WEEKLY_UPDATE_NOT_FOUND',
  // A Weekly Update is submitted once per member, enrollment and date; it is final.
  WEEKLY_UPDATE_ALREADY_SUBMITTED: 'WEEKLY_UPDATE_ALREADY_SUBMITTED',
  // A submission is missing a required progress photo.
  WEEKLY_UPDATE_INCOMPLETE: 'WEEKLY_UPDATE_INCOMPLETE',
  // A Weekly Update is made for today; another day's is read-only.
  WEEKLY_UPDATE_DAY_CLOSED: 'WEEKLY_UPDATE_DAY_CLOSED',
  FOOD_NOT_FOUND: 'FOOD_NOT_FOUND',
  // Another ACTIVE coupon already uses this code.
  COUPON_CODE_EXISTS: 'COUPON_CODE_EXISTS',
  // Admin manual enrollment: a referenced record exists but cannot be used.
  USER_INACTIVE: 'USER_INACTIVE',
  GOGETFIT_PLAN_INACTIVE: 'GOGETFIT_PLAN_INACTIVE',
  COACH_INACTIVE: 'COACH_INACTIVE',
  COACH_FULLY_BOOKED: 'COACH_FULLY_BOOKED',
  // The plan is not one the chosen coach offers (plan level != coach level).
  PLAN_NOT_OFFERED_BY_COACH: 'PLAN_NOT_OFFERED_BY_COACH',
  // Not within its validity dates today (expired or not yet started).
  COUPON_INACTIVE: 'COUPON_INACTIVE',
  // Brand Ambassador programme.
  AMBASSADOR_NOT_FOUND: 'AMBASSADOR_NOT_FOUND',
  AMBASSADOR_SELF_REFERRAL: 'AMBASSADOR_SELF_REFERRAL',
  AMBASSADOR_STATUS_UNCHANGED: 'AMBASSADOR_STATUS_UNCHANGED',
  AMBASSADOR_REFERRAL_NOT_FOUND: 'AMBASSADOR_REFERRAL_NOT_FOUND',
  AMBASSADOR_REFERRAL_FINAL: 'AMBASSADOR_REFERRAL_FINAL',
  EMAIL_ALREADY_VERIFIED: 'EMAIL_ALREADY_VERIFIED',
  UNSUPPORTED_IMAGE_TYPE: 'UNSUPPORTED_IMAGE_TYPE',
  UNSUPPORTED_VIDEO_TYPE: 'UNSUPPORTED_VIDEO_TYPE',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  NOT_FOUND: 'NOT_FOUND',
  // Feed: an unknown, hidden or someone else's post; a published post's media;
  // a draft missing media; an account that may not publish (yet).
  POST_NOT_FOUND: 'POST_NOT_FOUND',
  POST_NOT_EDITABLE: 'POST_NOT_EDITABLE',
  POST_INCOMPLETE: 'POST_INCOMPLETE',
  POST_PUBLISHING_DISABLED: 'POST_PUBLISHING_DISABLED',
  // Talks: an unknown (or, for members, unpublished) talk; a link that is not
  // a YouTube video; a video already in Talks; publishing without a title (or
  // from archive); deleting a published talk.
  TALK_NOT_FOUND: 'TALK_NOT_FOUND',
  TALK_INVALID_YOUTUBE_URL: 'TALK_INVALID_YOUTUBE_URL',
  TALK_DUPLICATE: 'TALK_DUPLICATE',
  TALK_FEATURED_LIMIT: 'TALK_FEATURED_LIMIT',
  TALK_NOT_READY: 'TALK_NOT_READY',
  TALK_PUBLISHED: 'TALK_PUBLISHED',
  // Callback Requests: nothing in the cart to ask about; an unknown request;
  // completing a call already done; reopening one that is not done.
  CART_EMPTY: 'CART_EMPTY',
  CALL_REQUEST_NOT_FOUND: 'CALL_REQUEST_NOT_FOUND',
  CALL_ALREADY_DONE: 'CALL_ALREADY_DONE',
  CALL_NOT_DONE: 'CALL_NOT_DONE',
  // A member may have only one NOT_DONE callback request at a time.
  CALL_REQUEST_PENDING: 'CALL_REQUEST_PENDING',
  // Account deletion: a coach with active or upcoming clients; the only admin;
  // a deletion that has started but not finished yet (the server keeps retrying).
  COACH_HAS_ACTIVE_CLIENTS: 'COACH_HAS_ACTIVE_CLIENTS',
  LAST_ADMIN_ACCOUNT: 'LAST_ADMIN_ACCOUNT',
  ACCOUNT_DELETION_PENDING: 'ACCOUNT_DELETION_PENDING',
  ACCOUNT_DELETION_NOT_FOUND: 'ACCOUNT_DELETION_NOT_FOUND',
  COACH_ACCOUNT_DELETED: 'COACH_ACCOUNT_DELETED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
};

export class AppError extends Error {
  constructor(statusCode, code, message, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = true;
    Error.captureStackTrace(this, AppError);
  }
}

export const badRequest = (code, message, details) => new AppError(400, code, message, details);
export const unauthorized = (code, message) => new AppError(401, code, message);
/** Authenticated, but not allowed to perform this action. */
export const forbidden = (code, message) => new AppError(403, code, message);
/**
 * `details` is optional and exists for the cases where "not found" needs to say
 * what was looked for - a member whose calorie target falls in a gap between
 * free diet plans has to be told the diet type and the target, not just "404".
 */
export const notFound = (code, message, details) => new AppError(404, code, message, details);
export const conflict = (code, message, details) => new AppError(409, code, message, details);
export const tooManyRequests = (code, message, details) =>
  new AppError(429, code, message, details);
