import { isInputObject, strictSchema, unreadableInputError } from '../toolSchema'
import type { AssistantToolDefinition } from '../types'

/**
 * The two tools the model changes Mermaid source with, and the checks every
 * call's input goes through. Nothing upstream enforces the schemas, so each
 * input is validated again here.
 */

export type MermaidToolCall =
  | { name: 'replace_diagram'; input: { source: string } }
  | { name: 'edit_diagram'; input: { find: string; replace: string } }

export const MERMAID_TOOLS: AssistantToolDefinition[] = [
  {
    name: 'replace_diagram',
    description:
      'Replace the whole diagram with new Mermaid source. Use it for a new diagram, a change to another diagram type, or a rewrite that touches most of the lines. For a smaller change to an existing diagram use edit_diagram instead, so the lines you leave alone stay exactly as the user wrote them. The source is parsed first and not applied if it does not parse.',
    inputSchema: strictSchema({
      source: {
        type: 'string',
        description: 'The complete Mermaid source, frontmatter included, exactly as it should appear in the editor.',
      },
    }),
  },
  {
    name: 'edit_diagram',
    description:
      'Replace one exact piece of the current Mermaid source with new text and leave everything else untouched. Use it for small changes to an existing diagram: renaming something, adding a branch or a few lines, fixing a line. "find" must occur exactly once in the source, matching spaces and line breaks; include a neighbouring line when a short piece could match more than once. To add lines, find the line they go after and replace it with that line followed by the new ones. The result is parsed first and not applied if it does not parse.',
    inputSchema: strictSchema({
      find: { type: 'string', description: 'Text copied exactly from the current source, occurring in it exactly once.' },
      replace: { type: 'string', description: 'The text to put in its place; "" removes it.' },
    }),
  },
]

const TOOL_NAMES = MERMAID_TOOLS.map((tool) => tool.name)

type Parsed = { ok: true; call: MermaidToolCall } | { ok: false; error: string }

/** Checks a call's name and input, turning anything malformed into a message the model can act on. */
export function parseMermaidToolCall(name: string, input: unknown): Parsed {
  const tool = MERMAID_TOOLS.find((candidate) => candidate.name === name)
  if (!tool) {
    return { ok: false, error: `There is no tool called "${name}". The diagram tools are ${TOOL_NAMES.join(', ')}.` }
  }
  if (!isInputObject(input)) {
    return { ok: false, error: unreadableInputError(name, tool) }
  }
  const fields: Record<string, string> = {}
  for (const key of Object.keys(tool.inputSchema.properties)) {
    const value = input[key]
    if (typeof value !== 'string') {
      return { ok: false, error: `${name} needs "${key}" as a string.` }
    }
    fields[key] = value
  }
  return { ok: true, call: { name, input: fields } as MermaidToolCall }
}
