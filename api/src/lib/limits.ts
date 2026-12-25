// All limits in one place. These are starting values: when the log shows "[limits]" for ordinary users, raise them here.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const GB = 1024 ** 3;

export type Rule = { max: number; windowMs: number };

/** Per IP address (IPv6: per /64 network) and minute. Cloudflare counts them; cloudflare.config.ts reads these values. */
export const PER_ADDRESS = {
  api:           600,   // everything under /api together (without signed file links)
  signedMedia:   3000,  // /api/media/private: the moderator panel loads hundreds of thumbnails at once
  publicMedia:   3000,  // /media: each request reads R2; many phones can share one address of a mobile network
  catalogue:     300,   // lists, search and phone pages; don't lower it: the iOS filter sheet downloads the whole catalogue in pages of 50
  cameraFilters: 60,    // search with camera filters (the most expensive queries)
  counters:      60,    // counting views and visits
} as const;
export type AddressLimit = keyof typeof PER_ADDRESS;

/** Sign-ups from one address, counter in D1. */
export const SIGN_UPS_PER_ADDRESS: Rule = { max: 20, windowMs: HOUR };

/** Bug reports from one address without an account, counter in D1. */
export const GUEST_BUG_REPORTS_PER_ADDRESS: Rule = { max: 5, windowMs: HOUR };

/** Per user and minute. Counted by Cloudflare as above. */
export const PER_USER = {
  comments: 5,
  writes:   60, // likes, reports and edits together
  // separate and higher: the Android app removes selected favourites, and undoes it, with one request per phone
  favorites: 300,
} as const;
export type UserLimit = keyof typeof PER_USER;

/** A phone view and a visit count once per this much time for one address. */
export const COUNTED_ONCE: Rule = { max: 1, windowMs: 30 * MINUTE };

/** Per user and day (UTC), counter in the database (daily_usage), so a deployment doesn't reset it. */
export const PER_DAY = {
  upload:      { max: 100, maxBytes: 2 * GB },
  review:      { max: 10 },
  comment:     { max: 100 },
  camera:      { max: 30 },
  build_model: { max: 5 },                         // new model codes added to existing phones
  brand:       { max: 2 },
  bug_report:  { max: 20 },
} as const satisfies Record<string, { max: number; maxBytes?: number }>;

/** New brands per day from all ordinary users together (a shared pool). */
export const NEW_BRANDS_PER_DAY_ALL = 20;

/** New phones per 24 h for accounts below moderator. */
export const NEW_PHONES_PER_DAY = 10;

/** Moderators and administrators have per-user limits this many times higher. */
export const STAFF_MULTIPLIER = 10;

/** Wrong passwords for one e-mail address after which signing in is paused until the window ends. */
export const SIGN_IN_FAILURES: Rule = { max: 10, windowMs: 15 * MINUTE };

/** Password reset and (separately) confirmation e-mails to one address. */
export const MAILS_PER_ADDRESS: Rule = { max: 3, windowMs: HOUR };

/** Request body outside /api/upload. */
export const MAX_BODY_BYTES = 1024 * 1024;

