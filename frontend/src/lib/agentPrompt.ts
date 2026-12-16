/**
 * Builds the plain-text prompt a user pastes into a coding agent (Claude Code and
 * friends) so the diagrams it writes land in an Excalibur project folder already
 * named the way the diagrams in there are named.
 *
 * Everything here is pure and deterministic: the same request always produces the
 * same string, byte for byte, so the preview in the dialog is exactly what gets
 * copied.
 */

import { symbolKindHint, type SymbolEntry, type SymbolKind } from './symbols'

import presets from '../data/agentPrompts.json'

export type AgentPromptPreset = string
export type AgentPromptInputs = Record<string, string>
type PresetDefinition = typeof presets[number]

const ids = new Set<string>()
for (const preset of presets) {
  if (!preset.id || ids.has(preset.id) || !preset.label || !preset.task.length ||
      Boolean(preset.field) !== preset.task.some(line => line.includes('{{input}}'))) {
    throw new Error(`Invalid prompt preset: ${preset.id}`)
  }
  ids.add(preset.id)
}
if (!presets.length) throw new Error('At least one prompt preset is required.')

export const AGENT_PROMPT_PRESETS: readonly PresetDefinition[] = presets
export const EMPTY_AGENT_PROMPT_INPUTS: AgentPromptInputs = Object.fromEntries(
  presets.flatMap(preset => preset.field ? [[preset.field, '']] : []),
)

export function agentPromptPreset(id: AgentPromptPreset): PresetDefinition {
  return AGENT_PROMPT_PRESETS.find((preset) => preset.id === id) ?? AGENT_PROMPT_PRESETS[0]
}

export function isAgentPromptPreset(value: string): value is AgentPromptPreset {
  return AGENT_PROMPT_PRESETS.some((preset) => preset.id === value)
}

/** The message to show when the preset's required field is still empty, else null. */
export function agentPromptInputError(
  preset: AgentPromptPreset,
  inputs: AgentPromptInputs,
): string | null {
  const definition = agentPromptPreset(preset)
  if (!definition.field) {
    return null
  }
  return inputs[definition.field]?.trim() ? null : definition.missingMessage
}

/** One diagram already sitting in the project folder. */
export type AgentPromptFile = {
  relativePath: string
  title?: string | null
}

/** One name the project's diagrams already use, and how widely. */
export type AgentPromptSymbol = {
  display: string
  kind: SymbolKind
  owner?: string
  /** How many documents in the project mention it. */
  documents: number
}

export type AgentPromptRequest = {
  preset: AgentPromptPreset
  inputs: AgentPromptInputs
  project: { name: string; path: string }
  files: readonly AgentPromptFile[]
  symbols: readonly AgentPromptSymbol[]
}

export const AGENT_PROMPT_SYMBOL_LIMIT = 80

/** Sections the vocabulary is grouped into, in the order they are printed. */
const VOCABULARY_GROUPS: ReadonlyArray<{ title: string; kinds: readonly SymbolKind[] }> = [
  { title: 'Classes and entities', kinds: ['class', 'entity'] },
  { title: 'Participants, nodes, and states', kinds: ['participant', 'node', 'state'] },
  { title: 'Members and attributes', kinds: ['member', 'attribute'] },
  { title: 'Other labels', kinds: ['text'] },
]

/** Ties are broken by kind so the structural names sort above stray text labels. */
const KIND_RANK: Record<SymbolKind, number> = {
  class: 0,
  entity: 0,
  participant: 1,
  node: 1,
  state: 1,
  member: 2,
  attribute: 2,
  text: 3,
}

/**
 * The project's vocabulary, busiest name first: every symbol the index found,
 * counted by how many documents mention it. The qualified `Owner.member` copies
 * the index also files are dropped, since the member entry already carries its
 * owner.
 */
export function collectPromptSymbols(
  entries: readonly SymbolEntry[],
  limit = AGENT_PROMPT_SYMBOL_LIMIT,
): AgentPromptSymbol[] {
  const bySymbol = new Map<string, { entry: SymbolEntry; documents: Set<string> }>()

  for (const entry of entries) {
    if (entry.display.includes('.')) {
      continue
    }
    const existing = bySymbol.get(entry.symbol)
    if (existing) {
      existing.documents.add(entry.doc.path)
      // Prefer the spelling used by the more structural kind, then the first alphabetically.
      const better =
        KIND_RANK[entry.kind] < KIND_RANK[existing.entry.kind] ||
        (KIND_RANK[entry.kind] === KIND_RANK[existing.entry.kind] &&
          entry.display.localeCompare(existing.entry.display) < 0)
      if (better) {
        existing.entry = entry
      }
      continue
    }
    bySymbol.set(entry.symbol, { entry, documents: new Set([entry.doc.path]) })
  }

  return [...bySymbol.values()]
    .map(({ entry, documents }) => ({
      display: entry.display,
      kind: entry.kind,
      ...(entry.owner ? { owner: entry.owner } : {}),
      documents: documents.size,
    }))
    .sort(
      (a, b) =>
        b.documents - a.documents ||
        KIND_RANK[a.kind] - KIND_RANK[b.kind] ||
        a.display.localeCompare(b.display),
    )
    .slice(0, limit)
}

function taskSection(preset: AgentPromptPreset, inputs: AgentPromptInputs): string[] {
  const { task, field, placeholder } = agentPromptPreset(preset)
  const value = field ? inputs[field]?.trim() || placeholder : ''
  return task.map(line => line.replaceAll('{{input}}', () => value))
}

function filesSection(files: readonly AgentPromptFile[]): string[] {
  if (!files.length) {
    return ['Existing diagrams: none yet.']
  }
  const lines = ['Existing diagrams in that folder:']
  for (const file of files) {
    const title = file.title?.trim()
    lines.push(title ? `- ${file.relativePath} — ${title}` : `- ${file.relativePath}`)
  }
  return lines
}

function vocabularySection(symbols: readonly AgentPromptSymbol[]): string[] {
  if (!symbols.length) {
    return [
      'Vocabulary: the project has no indexed names yet, so pick names straight from the code and stay consistent across the diagrams you write.',
    ]
  }
  const lines = [
    'Vocabulary already used by those diagrams. Reuse THESE exact names for the same concepts; do not invent synonyms, re-case them, or pluralise them:',
  ]
  for (const group of VOCABULARY_GROUPS) {
    const members = symbols.filter((symbol) => group.kinds.includes(symbol.kind))
    if (!members.length) {
      continue
    }
    lines.push('', `${group.title}:`)
    for (const symbol of members) {
      lines.push(`- ${symbol.display} (${symbolKindHint(symbol.kind, symbol.owner)})`)
    }
  }
  return lines
}

function outputContract(projectPath: string): string[] {
  return [
    '## Output contract',
    '',
    `- Write each diagram as its own file directly into ${projectPath}. No subfolders.`,
    '- Use the `.mmd` extension.',
    '- Write RAW Mermaid only: no Markdown code fences, no prose before or after the diagram, no explanation in the file.',
    '- Start every file with YAML frontmatter carrying a human-readable `title:`, exactly like this:',
    '',
    '    ---',
    '    title: Checkout and payment capture',
    '    ---',
    '    sequenceDiagram',
    '',
    '- Name files in kebab-case after the title, e.g. `checkout-and-payment-capture.mmd`.',
    '- Prefer one diagram per concern; several readable diagrams beat one crowded one.',
    '- Avoid `<br/>` in labels. Keep labels short instead.',
    '- Node, class, entity, and participant identifiers must be plain identifiers and must match the vocabulary above wherever the concept already exists there.',
    '- Do not overwrite an existing file unless you are updating that exact diagram.',
    '',
    'After writing files, use Rescan folder in the Excalibur project menu to show them in the app.',
  ]
}

/** The whole prompt, ready to paste into a coding agent. */
export function buildAgentPrompt(request: AgentPromptRequest): string {
  const { preset, inputs, project, files, symbols } = request
  const lines = [
    '## Task',
    '',
    ...taskSection(preset, inputs),
    '',
    '## Project context',
    '',
    `Write the diagrams into the Excalibur project "${project.name}".`,
    `Project folder: ${project.path}`,
    '',
    ...filesSection(files),
    '',
    ...vocabularySection(symbols),
    '',
    ...outputContract(project.path),
  ]
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`
}
