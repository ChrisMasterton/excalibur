import { renderableMermaidSource } from '../../mermaidSymbols'
import type { AssistantToolCall, AssistantToolResult, MermaidApplyResult } from '../types'
import { parseMermaidToolCall, type MermaidToolCall } from './tools'

/** Why `source` does not parse, or null when it does. */
export type MermaidValidator = (source: string) => Promise<string | null>

/**
 * The source as the model reads it, and Mermaid's complaint when it does not
 * parse, so "fix my diagram" needs no pasted error.
 */
export async function describeMermaid(source: string, validate: MermaidValidator) {
  const text = source.replace(/^\uFEFF/, '')
  const block = `<diagram>\n${text}\n</diagram>`
  if (!renderableMermaidSource(text)) {
    return block
  }
  const error = await validate(text)
  return error ? `${block}\n<render_error>\n${error}\n</render_error>` : block
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

const splitLines = (source: string) => source.split(/\r?\n/)

function lineCount(source: string) {
  const text = source.replace(/\r?\n$/, '')
  return text ? splitLines(text).length : 0
}

/** What an edit did to the lines, by the stretch between the lines it left alone at either end. */
function describeLineChange(before: string, after: string) {
  const old = splitLines(before)
  const next = splitLines(after)
  let start = 0
  while (start < old.length && start < next.length && old[start] === next[start]) {
    start += 1
  }
  let end = 0
  while (end < old.length - start && end < next.length - start && old[old.length - 1 - end] === next[next.length - 1 - end]) {
    end += 1
  }
  const removed = old.length - start - end
  const added = next.length - start - end
  if (!removed) return `Added ${plural(added, 'line')}`
  if (!added) return `Removed ${plural(removed, 'line')}`
  if (removed === added) return `Edited ${plural(added, 'line')}`
  return `Replaced ${plural(removed, 'line')} with ${added}`
}

/** Every start index of `find` in `source`, overlapping ones included: "exactly once" means exactly once. */
function occurrences(source: string, find: string) {
  const found: number[] = []
  for (let index = source.indexOf(find); index !== -1; index = source.indexOf(find, index + 1)) {
    found.push(index)
  }
  return found
}

type Outcome = { ok: true; source: string } | { ok: false; error: string }

function runEdit(source: string, find: string, replace: string): Outcome {
  if (!find) {
    return { ok: false, error: '"find" is empty. Give the exact text to replace, or use replace_diagram to write the whole diagram.' }
  }
  let found = occurrences(source, find)
  // A file saved with Windows line endings still matches text written with plain ones.
  if (!found.length && source.includes('\r\n') && !find.includes('\r')) {
    find = find.replace(/\n/g, '\r\n')
    replace = replace.replace(/\r?\n/g, '\r\n')
    found = occurrences(source, find)
  }
  if (!found.length) {
    return {
      ok: false,
      error:
        '"find" does not occur in the current source, so nothing was changed. It has to match the source exactly, spaces and line breaks included, as it stands after any earlier changes.',
    }
  }
  if (found.length > 1) {
    return {
      ok: false,
      error: `"find" occurs ${found.length} times in the current source, so it is unclear which to change, and nothing was changed. Include more of the surrounding text so it matches exactly once.`,
    }
  }
  const [index] = found
  return { ok: true, source: `${source.slice(0, index)}${replace}${source.slice(index + find.length)}` }
}

function runCall(source: string, call: MermaidToolCall): Outcome {
  return call.name === 'replace_diagram' ? { ok: true, source: call.input.source } : runEdit(source, call.input.find, call.input.replace)
}

/**
 * Applies one step's calls to `source` in order, each to the result of the
 * one before. A change is kept only if the whole diagram still parses; one
 * that does not leaves the source as that call found it and tells the model
 * what Mermaid said.
 */
export async function applyMermaidCalls(
  source: string,
  calls: readonly AssistantToolCall[],
  validate: MermaidValidator,
): Promise<MermaidApplyResult> {
  let current = source
  const results: AssistantToolResult[] = []
  const summaries: string[] = []

  for (const call of calls) {
    const parsed = parseMermaidToolCall(call.name, call.input)
    if (!parsed.ok) {
      results.push({ callId: call.id, output: parsed.error, isError: true })
      continue
    }
    const outcome = runCall(current, parsed.call)
    if (!outcome.ok) {
      results.push({ callId: call.id, output: outcome.error, isError: true })
      continue
    }
    const next = outcome.source
    if (next === current) {
      results.push({ callId: call.id, output: 'The source already reads exactly like that, so nothing changed.', isError: false })
      continue
    }
    if (!renderableMermaidSource(next)) {
      results.push({ callId: call.id, output: 'The change was not applied because the diagram would be empty.', isError: true })
      continue
    }
    const error = await validate(next)
    if (error) {
      results.push({
        callId: call.id,
        output: `The change was not applied because the result does not parse as Mermaid. The diagram is unchanged. Mermaid said:\n${error}`,
        isError: true,
      })
      continue
    }
    const lines = lineCount(next)
    if (parsed.call.name === 'replace_diagram') {
      summaries.push(`${renderableMermaidSource(current) ? 'Replaced' : 'Wrote'} the diagram (${plural(lines, 'line')})`)
      results.push({ callId: call.id, output: `Replaced the diagram. It parses, and has ${plural(lines, 'line')}.`, isError: false })
    } else {
      summaries.push(describeLineChange(current, next))
      results.push({ callId: call.id, output: `Edited the diagram. It parses, and has ${plural(lines, 'line')}.`, isError: false })
    }
    current = next
  }

  return { source: current, results, summaries, changed: current !== source }
}
