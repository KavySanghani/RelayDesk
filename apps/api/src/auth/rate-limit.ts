type LimitResult = number | null;

interface AttemptLimit {
  key: string;
  limit: number;
}

export interface IdentityRateLimiter {
  retryAfter(ip: string, accountHash: string): LimitResult | Promise<LimitResult>;
}

export interface ApiRateLimiter extends IdentityRateLimiter {
  ownerRetryAfter(ownerId: string): LimitResult | Promise<LimitResult>;
}

interface Window {
  attempts: number;
  resetAt: number;
}

export const signInWindowMs = 15 * 60 * 1000;
export const ownerWindowMs = 60 * 1000;
const maxKeys = 4_096;

export function signInLimits(ip: string, accountHash: string): AttemptLimit[] {
  return [
    { key: `login:${ip}:${accountHash}`, limit: 10 },
    { key: `login-ip:${ip}`, limit: 40 },
    { key: `login-account:${accountHash}`, limit: 10 },
  ];
}

export function ownerLimits(ownerId: string): AttemptLimit[] {
  return [{ key: `owner:${ownerId}`, limit: 120 }];
}

export function createLocalWindow(windowMs: number) {
  const windows = new Map<string, Window>();
  const secondsUntil = (deadline: number, now: number) => Math.max(1, Math.ceil((deadline - now) / 1000));

  return (limits: AttemptLimit[]): LimitResult => {
    const now = performance.now();
    // All windows in this store have the same duration and expire in insertion order.
    for (const [key, window] of windows) {
      if (window.resetAt > now) break;
      windows.delete(key);
    }

    let retryAfter = 0;
    let missing = 0;
    for (const { key, limit } of limits) {
      const window = windows.get(key);
      if (window === undefined) {
        missing += 1;
      } else if (window.attempts >= limit) {
        retryAfter = Math.max(retryAfter, secondsUntil(window.resetAt, now));
      }
    }
    if (retryAfter > 0) return retryAfter;
    if (windows.size + missing > maxKeys) {
      const firstWindow = windows.values().next().value;
      return firstWindow ? secondsUntil(firstWindow.resetAt, now) : 1;
    }
    for (const { key } of limits) {
      const window = windows.get(key);
      if (window) window.attempts += 1;
      else windows.set(key, { attempts: 1, resetAt: now + windowMs });
    }
    return null;
  };
}

export function createLocalIdentityRateLimiter(): IdentityRateLimiter {
  const check = createLocalWindow(signInWindowMs);
  return { retryAfter: (ip, accountHash) => check(signInLimits(ip, accountHash)) };
}

export function createLocalApiRateLimiter(): ApiRateLimiter {
  const signIn = createLocalIdentityRateLimiter();
  const checkOwner = createLocalWindow(ownerWindowMs);
  return {
    retryAfter: signIn.retryAfter,
    ownerRetryAfter: (ownerId) => checkOwner(ownerLimits(ownerId)),
  };
}
