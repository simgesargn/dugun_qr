import { describe, expect, it } from 'vitest'
import { appConfig } from './config'

describe('appConfig', () => {
  it('enables the one-file browser upload prototype', () => {
    expect(appConfig.upload.enabled).toBe(true)
  })
})
