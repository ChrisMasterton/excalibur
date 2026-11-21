import type { AssistantToolDefinition } from './types'

/**
 * A tool's input schema in the strict-mode shape every engine uses: each
 * property is required and nothing else is allowed.
 */
export function strictSchema(properties: Record<string, unknown>): AssistantToolDefinition['inputSchema'] {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
}

/** Why a call's input is not a JSON object, in words the model can act on. */
export function unreadableInputError(name: string, tool: AssistantToolDefinition) {
  const keys = Object.keys(tool.inputSchema.properties)
  return `The input to ${name} could not be read. Send a JSON object with ${keys.map((key) => `"${key}"`).join(', ')}.`
}

export function isInputObject(input: unknown): input is Record<string, unknown> {
  return Boolean(input) && typeof input === 'object' && !Array.isArray(input)
}
