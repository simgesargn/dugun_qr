import type { VercelRequest, VercelResponse } from '@vercel/node'
import {
  isGoogleOAuthConfigured,
  loadServerConfig,
  ServerConfigurationError,
  type ServerConfig,
} from '../server/config'

type ServerConfigLoader = () => ServerConfig

function getSanitizedDiagnostic(error: unknown): string {
  if (error instanceof ServerConfigurationError) {
    return error.message
  }

  return 'Unexpected server configuration failure.'
}

export function createHealthHandler(
  loadConfig: ServerConfigLoader = loadServerConfig,
) {
  return function healthHandler(
    request: VercelRequest,
    response: VercelResponse,
  ): void {
    response.setHeader('Cache-Control', 'no-store')

    if (request.method !== 'GET') {
      response.setHeader('Allow', 'GET')
      response.status(405).json({ error: 'Method not allowed.' })
      return
    }

    try {
      const config = loadConfig()

      response.status(200).json({
        status: 'ok',
        uploadsEnabled: config.uploadsEnabled,
        oauthConfigured: isGoogleOAuthConfigured(config),
      })
    } catch (error: unknown) {
      console.error(
        'Health check configuration failure:',
        getSanitizedDiagnostic(error),
      )
      response.status(500).json({ status: 'error' })
    }
  }
}

export default createHealthHandler()
