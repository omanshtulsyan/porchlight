export const PROTOCOL_VERSION = 1;

export const USERNAME_RE = /^[a-z0-9_]{3,20}$/;
export const DISPLAY_NAME_MAX = 32;
export const DEVICE_NAME_MAX = 64;
export const PASSWORD_HASH_BYTES = 32;

export const LOGIN_USER_LIMIT = 10;
export const LOGIN_IP_LIMIT = 30;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const SIGNUP_LIMIT = 5;
export const SIGNUP_WINDOW_MS = 60 * 60 * 1000;

export const FRIEND_CAP = 200;
export const FRIEND_REQUEST_LIMIT = 50;
export const FRIEND_REQUEST_WINDOW_MS = 24 * 60 * 60 * 1000;

export const GRACE_MS = 60_000;
export const STALE_MS = 200_000;
export const SWEEP_MS = 60_000;

/** Most live sockets one user may hold; the oldest is closed beyond it. */
export const MAX_SOCKETS_PER_USER = 5;
/** A socket that has not said hello by the next sweep after this is closed. */
export const HELLO_TIMEOUT_MS = 30_000;
/** At most this many hello/update messages per socket per window; the rest are dropped. */
export const MSG_RATE_MAX = 20;
export const MSG_RATE_WINDOW_MS = 10_000;
