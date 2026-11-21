import mermaid from 'mermaid'
import { initializeMermaid, renderableMermaidSource } from '../../mermaidSymbols'

/** Long enough for Mermaid's message and the caret under the offending line; anything past it is noise. */
const MAX_ERROR_LENGTH = 1500

/**
 * Why the preview could not draw `source`, in Mermaid's own words (which name
 * the line at fault); null when it parses. Uses the preview's Mermaid instance
 * and configuration, and checks the same text the preview renders.
 */
export async function mermaidParseError(source: string): Promise<string | null> {
  initializeMermaid()
  try {
    await mermaid.parse(renderableMermaidSource(source))
    return null
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const text = message.trim() || 'Mermaid could not parse the diagram.'
    return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH)}…` : text
  }
}
