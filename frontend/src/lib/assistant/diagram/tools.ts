import type { AssistantToolDefinition } from '../types'

/**
 * The tools the model edits a diagram with, and the checks every call's input
 * goes through. The schemas are strict-mode friendly for any model (all
 * properties required, nothing extra, no optional values), but nothing
 * upstream enforces them, so each input is validated again here.
 */

export const NODE_SHAPES = ['rectangle', 'ellipse', 'diamond'] as const
export const DIRECTIONS = ['left-to-right', 'top-to-bottom'] as const

export type AddNodeInput = { id: string; label: string; shape: (typeof NODE_SHAPES)[number] }
export type RenameNodeInput = { id: string; label: string }
export type ConnectInput = { from: string; to: string; label: string }
export type DisconnectInput = { from: string; to: string }
export type RemoveNodeInput = { id: string }
export type ArrangeInput = { direction: (typeof DIRECTIONS)[number] }

export type ToolCall =
  | { name: 'add_node'; input: AddNodeInput }
  | { name: 'rename_node'; input: RenameNodeInput }
  | { name: 'connect'; input: ConnectInput }
  | { name: 'disconnect'; input: DisconnectInput }
  | { name: 'remove_node'; input: RemoveNodeInput }
  | { name: 'arrange_diagram'; input: ArrangeInput }

export type ToolName = ToolCall['name']

const MAX_ID_LENGTH = 64
const MAX_LABEL_LENGTH = 200

const idProperty = (description: string) => ({ type: 'string', description })

function schema(properties: Record<string, unknown>): AssistantToolDefinition['inputSchema'] {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false }
}

export const DIAGRAM_TOOLS: AssistantToolDefinition[] = [
  {
    name: 'add_node',
    description:
      'Add a node to the diagram. You choose its id: a new short, readable one such as "sign-in", which you can use straight away in other calls in the same step. It is placed automatically next to whatever you connect it to.',
    inputSchema: schema({
      id: idProperty('A new id for the node, not already used in the diagram, e.g. "sign-in".'),
      label: { type: 'string', description: 'The text shown in the node. May be empty.' },
      shape: {
        type: 'string',
        enum: [...NODE_SHAPES],
        description: 'rectangle for steps, pages and things; diamond for decisions; ellipse for starts, ends and states.',
      },
    }),
  },
  {
    name: 'rename_node',
    description: 'Change the text shown in an existing node.',
    inputSchema: schema({
      id: idProperty('The id of the node to rename.'),
      label: { type: 'string', description: 'The new text for the node.' },
    }),
  },
  {
    name: 'connect',
    description:
      'Draw an arrow from one node to another. If that arrow already exists, this changes its label instead of adding a second one.',
    inputSchema: schema({
      from: idProperty('The id of the node the arrow starts at.'),
      to: idProperty('The id of the node the arrow points to.'),
      label: { type: 'string', description: 'Text on the arrow, or "" for none.' },
    }),
  },
  {
    name: 'disconnect',
    description: 'Remove the arrow from one node to another.',
    inputSchema: schema({
      from: idProperty('The id of the node the arrow starts at.'),
      to: idProperty('The id of the node the arrow points to.'),
    }),
  },
  {
    name: 'remove_node',
    description: 'Delete a node, along with every arrow to or from it.',
    inputSchema: schema({
      id: idProperty('The id of the node to delete.'),
    }),
  },
  {
    name: 'arrange_diagram',
    description:
      'Lay the whole diagram out again from scratch, moving every node. Only use this when the user asks to tidy up, re-layout or change the direction of the diagram.',
    inputSchema: schema({
      direction: { type: 'string', enum: [...DIRECTIONS], description: 'Which way the arrows should flow.' },
    }),
  },
]

const TOOL_NAMES = DIAGRAM_TOOLS.map((tool) => tool.name)

type Parsed = { ok: true; call: ToolCall } | { ok: false; error: string }

function readString(name: string, input: Record<string, unknown>, key: string) {
  const value = input[key]
  return typeof value === 'string' ? value : new Error(`${name} needs "${key}" as a string.`)
}

function readId(name: string, input: Record<string, unknown>, key: string) {
  const value = readString(name, input, key)
  if (value instanceof Error) {
    return value
  }
  const id = value.trim()
  if (!id) {
    return new Error(`${name} needs a non-empty "${key}".`)
  }
  if (id.length > MAX_ID_LENGTH) {
    return new Error(`"${key}" is too long; ids should be short, like "sign-in".`)
  }
  return id
}

function readLabel(name: string, input: Record<string, unknown>, key: string) {
  const value = readString(name, input, key)
  if (value instanceof Error) {
    return value
  }
  const label = value.trim()
  if (label.length > MAX_LABEL_LENGTH) {
    return new Error(`"${key}" is ${label.length} characters long; keep it under ${MAX_LABEL_LENGTH}.`)
  }
  return label
}

function readEnum<T extends string>(name: string, input: Record<string, unknown>, key: string, options: readonly T[]) {
  const value = readString(name, input, key)
  if (value instanceof Error) {
    return value
  }
  return (options as readonly string[]).includes(value)
    ? (value as T)
    : new Error(`"${key}" must be one of ${options.map((option) => `"${option}"`).join(', ')}, not "${value}".`)
}

/** Checks a call's name and input, turning anything malformed into a message the model can act on. */
export function parseToolCall(name: string, input: unknown): Parsed {
  if (!TOOL_NAMES.includes(name)) {
    return { ok: false, error: `There is no tool called "${name}". The diagram tools are ${TOOL_NAMES.join(', ')}.` }
  }
  const keys = Object.keys((DIAGRAM_TOOLS.find((tool) => tool.name === name)!.inputSchema.properties))
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {
      ok: false,
      error: `The input to ${name} could not be read. Send a JSON object with ${keys.map((key) => `"${key}"`).join(', ')}.`,
    }
  }
  const record = input as Record<string, unknown>
  const fields: Record<string, string | Error> = {}
  switch (name) {
    case 'add_node':
      fields.id = readId(name, record, 'id')
      fields.label = readLabel(name, record, 'label')
      fields.shape = readEnum(name, record, 'shape', NODE_SHAPES)
      break
    case 'rename_node':
      fields.id = readId(name, record, 'id')
      fields.label = readLabel(name, record, 'label')
      break
    case 'connect':
      fields.from = readId(name, record, 'from')
      fields.to = readId(name, record, 'to')
      fields.label = readLabel(name, record, 'label')
      break
    case 'disconnect':
      fields.from = readId(name, record, 'from')
      fields.to = readId(name, record, 'to')
      break
    case 'remove_node':
      fields.id = readId(name, record, 'id')
      break
    case 'arrange_diagram':
      fields.direction = readEnum(name, record, 'direction', DIRECTIONS)
      break
  }
  const problem = Object.values(fields).find((value): value is Error => value instanceof Error)
  if (problem) {
    return { ok: false, error: problem.message }
  }
  return { ok: true, call: { name, input: fields } as ToolCall }
}
