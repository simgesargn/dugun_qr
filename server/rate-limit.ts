import { createHmac, randomBytes } from 'node:crypto'

export interface RateLimitPolicy {
  readonly limit: number
  readonly windowMs: number
}

export interface RateLimitDecision {
  readonly allowed: boolean
  readonly retryAfterSeconds: number
}

export interface RateLimiter {
  consume(
    clientKey: string,
    policy: RateLimitPolicy,
  ): Promise<RateLimitDecision>
}

interface RateLimitEntry {
  count: number
  readonly resetAtMs: number
  readonly limit: number
  readonly windowMs: number
}

export interface InMemoryRateLimiterOptions {
  readonly now?: () => number
  readonly maximumEntries?: number
}

const DEFAULT_MAXIMUM_ENTRIES = 10_000
const PRUNE_INTERVAL = 100
const PROCESS_LOCAL_IDENTIFIER_SALT = randomBytes(32)

export function createPrivacyPreservingClientKey(
  clientIdentifier: string,
): string {
  return createHmac('sha256', PROCESS_LOCAL_IDENTIFIER_SALT)
    .update(clientIdentifier)
    .digest('base64url')
}

export function createInMemoryRateLimiter(
  options: InMemoryRateLimiterOptions = {},
): RateLimiter {
  const now = options.now ?? Date.now
  const maximumEntries =
    options.maximumEntries ?? DEFAULT_MAXIMUM_ENTRIES
  const entries = new Map<string, RateLimitEntry>()
  let operationCount = 0

  function pruneExpiredEntries(currentTimeMs: number): void {
    for (const [key, entry] of entries) {
      if (currentTimeMs >= entry.resetAtMs) {
        entries.delete(key)
      }
    }
  }

  function enforceEntryLimit(): void {
    while (entries.size >= maximumEntries) {
      const oldestKey = entries.keys().next().value

      if (typeof oldestKey !== 'string') {
        return
      }

      entries.delete(oldestKey)
    }
  }

  return {
    async consume(
      clientKey: string,
      policy: RateLimitPolicy,
    ): Promise<RateLimitDecision> {
      const currentTimeMs = now()
      operationCount += 1

      if (
        operationCount % PRUNE_INTERVAL === 0 ||
        entries.size >= maximumEntries
      ) {
        pruneExpiredEntries(currentTimeMs)
      }

      const existingEntry = entries.get(clientKey)

      if (
        existingEntry === undefined ||
        currentTimeMs >= existingEntry.resetAtMs ||
        existingEntry.limit !== policy.limit ||
        existingEntry.windowMs !== policy.windowMs
      ) {
        enforceEntryLimit()
        entries.set(clientKey, {
          count: 1,
          resetAtMs: currentTimeMs + policy.windowMs,
          limit: policy.limit,
          windowMs: policy.windowMs,
        })

        return {
          allowed: true,
          retryAfterSeconds: 0,
        }
      }

      if (existingEntry.count >= policy.limit) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(
            1,
            Math.ceil(
              (existingEntry.resetAtMs - currentTimeMs) / 1_000,
            ),
          ),
        }
      }

      existingEntry.count += 1

      return {
        allowed: true,
        retryAfterSeconds: 0,
      }
    },
  }
}
