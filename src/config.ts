import type { FeatureAvailability } from './types'

/**
 * Browser-safe configuration only.
 *
 * Server environment values must stay in server/config.ts and must never be
 * imported into the Vite application graph.
 */
interface AppConfig {
  readonly name: string
  readonly upload: FeatureAvailability
}

export const appConfig = {
  name: 'Düğün Fotoğraf',
  upload: {
    enabled: true,
  },
} as const satisfies AppConfig
