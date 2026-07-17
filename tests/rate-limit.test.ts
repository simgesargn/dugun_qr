import { describe, expect, it } from 'vitest'
import {
  createInMemoryRateLimiter,
  createPrivacyPreservingClientKey,
} from '../server/rate-limit'

describe('upload-session rate limiter', () => {
  it('applies the configured limit and allows requests after reset', async () => {
    let currentTimeMs = 1_000
    const limiter = createInMemoryRateLimiter({
      now: () => currentTimeMs,
    })
    const policy = { limit: 2, windowMs: 10_000 }

    await expect(limiter.consume('client-key', policy)).resolves.toEqual({
      allowed: true,
      retryAfterSeconds: 0,
    })
    await expect(limiter.consume('client-key', policy)).resolves.toEqual({
      allowed: true,
      retryAfterSeconds: 0,
    })
    await expect(limiter.consume('client-key', policy)).resolves.toEqual({
      allowed: false,
      retryAfterSeconds: 10,
    })

    currentTimeMs = 11_000

    await expect(limiter.consume('client-key', policy)).resolves.toEqual({
      allowed: true,
      retryAfterSeconds: 0,
    })
  })

  it('keeps independent client buckets', async () => {
    const limiter = createInMemoryRateLimiter({ now: () => 1_000 })
    const policy = { limit: 1, windowMs: 10_000 }

    await expect(limiter.consume('first-client', policy)).resolves.toMatchObject(
      { allowed: true },
    )
    await expect(limiter.consume('second-client', policy)).resolves.toMatchObject(
      { allowed: true },
    )
  })

  it('derives a stable process-local key without retaining the raw identifier', () => {
    const rawIdentifier = '203.0.113.42'
    const firstKey = createPrivacyPreservingClientKey(rawIdentifier)
    const secondKey = createPrivacyPreservingClientKey(rawIdentifier)

    expect(firstKey).toBe(secondKey)
    expect(firstKey).not.toBe(rawIdentifier)
    expect(firstKey).not.toContain(rawIdentifier)
  })
})
