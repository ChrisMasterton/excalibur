import { AssistantError, type ProviderSession, type ProviderSessionConfig } from '../types'

/**
 * The adapter, and the SDK with it, is a separate chunk loaded the first time
 * the assistant is used, so the SDK does not weigh on app start-up.
 */
export async function createProviderSession(config: ProviderSessionConfig): Promise<ProviderSession> {
  // The SDK throws its own error from the constructor on a missing key.
  if (!config.apiKey.trim()) {
    throw new AssistantError('auth', 'Add an OpenRouter API key in Settings.')
  }
  const { createOpenRouterSession } = await import('./openrouter')
  return createOpenRouterSession(config)
}
