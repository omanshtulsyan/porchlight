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
