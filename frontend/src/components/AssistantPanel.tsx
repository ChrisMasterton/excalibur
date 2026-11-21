import { useEffect, useId, useRef, type KeyboardEvent } from 'react'
import { EMPTY_STATE, type ThreadEntry } from '../lib/assistant/thread'
import type { DiagramKind } from '../types'
import { DockedPanel } from './DockedPanel'
import { Icon } from './Icon'
import { IconButton } from './IconButton'

type AssistantPanelProps = {
  /** The tab whose conversation is shown; the thread scrolls to its end when it changes. */
  documentId: string | null
  /** The kind of document the conversation is about; the empty panel's examples follow it. */
  kind: DiagramKind
  entries: readonly ThreadEntry[]
  draft: string
  isRunning: boolean
  /** The OpenRouter model id, e.g. `openai/gpt-6-luna`; it names the vendor too. */
  model: string
  keyMissing: boolean
  onDraftChange: (draft: string) => void
  onSend: () => void
  onStop: () => void
  onRetry: () => void
  onNewChat: () => void
  onOpenSettings: () => void
  onClose: () => void
}

/**
 * The conversation beside the editor: what the user asked, what the model said
 * and the changes it made. Model text and change summaries are only ever text
 * nodes. The thread is a polite live region, so each new line is announced
 * without interrupting.
 */
export function AssistantPanel({
  documentId,
  kind,
  entries,
  draft,
  isRunning,
  model,
  keyMissing,
  onDraftChange,
  onSend,
  onStop,
  onRetry,
  onNewChat,
  onOpenSettings,
  onClose,
}: AssistantPanelProps) {
  const inputId = useId()
  const hintId = useId()
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  // Opening the panel is asking to type.
  useEffect(() => {
    inputRef.current?.focus()
  }, [])

  useEffect(() => {
    const scroller = scrollRef.current
    if (scroller) {
      scroller.scrollTop = scroller.scrollHeight
    }
  }, [documentId, entries, isRunning])

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter sends and Shift+Enter breaks the line; an IME composition keeps its Enter.
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) {
      return
    }
    event.preventDefault()
    if (!isRunning) {
      onSend()
    }
  }

  const fillExample = (example: string) => {
    onDraftChange(example)
    inputRef.current?.focus()
  }

  const last = entries[entries.length - 1]
  const emptyState = EMPTY_STATE[kind]

  return (
    <DockedPanel
      label="Assistant"
      className="assistant-panel"
      title="Assistant"
      subtitle={model}
      actions={
        <IconButton icon="compose" label="New chat" size="sm" disabled={isRunning || !entries.length} onClick={onNewChat} />
      }
      closeLabel="Close assistant"
      onClose={onClose}
    >
      <div ref={scrollRef} className="assistant-scroll">
        {entries.length ? null : (
          <div className="assistant-intro">
            <p>{emptyState.intro}</p>
            <p className="assistant-intro-label">Try</p>
            <ul className="assistant-examples">
              {emptyState.examples.map((example) => (
                <li key={example}>
                  <button type="button" className="assistant-example" onClick={() => fillExample(example)}>
                    {example}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="assistant-thread" role="log" aria-label="Conversation" aria-live="polite">
          {entries.map((entry) => (
            <ThreadLine
              key={entry.id}
              entry={entry}
              actionable={entry === last && !isRunning}
              onRetry={onRetry}
              onOpenSettings={onOpenSettings}
            />
          ))}
          {isRunning ? (
            <p className="assistant-working">
              <Icon name="spinner" size={14} />
              Working…
            </p>
          ) : null}
        </div>
      </div>

      {keyMissing ? (
        <div className="assistant-key-note">
          <p>Add an OpenRouter API key in Settings to use the assistant.</p>
          <button type="button" className="assistant-text-button" onClick={onOpenSettings}>
            Open Settings
          </button>
        </div>
      ) : null}

      <form
        className="assistant-composer"
        onSubmit={(event) => {
          event.preventDefault()
          if (!isRunning) onSend()
        }}
      >
        <label className="visually-hidden" htmlFor={inputId}>
          Message the assistant
        </label>
        <textarea
          ref={inputRef}
          id={inputId}
          className="assistant-input"
          rows={3}
          value={draft}
          placeholder="Describe a diagram, or a change to this one"
          aria-describedby={hintId}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={handleKeyDown}
        />
        <div className="assistant-composer-row">
          <span id={hintId} className="assistant-hint">
            Enter to send, Shift+Enter for a new line
          </span>
          {isRunning ? (
            <IconButton icon="stop" label="Stop" showLabel className="assistant-stop" onClick={onStop} />
          ) : (
            <IconButton icon="send" label="Send" showLabel primary type="submit" disabled={!draft.trim()} />
          )}
        </div>
      </form>
    </DockedPanel>
  )
}

type ThreadLineProps = {
  entry: ThreadEntry
  /** Only the last line, while nothing runs, offers its follow-up buttons. */
  actionable: boolean
  onRetry: () => void
  onOpenSettings: () => void
}

function ThreadLine({ entry, actionable, onRetry, onOpenSettings }: ThreadLineProps) {
  switch (entry.kind) {
    case 'user':
      return (
        <div className="assistant-entry assistant-user">
          <span className="visually-hidden">You: </span>
          {entry.text}
        </div>
      )
    case 'assistant':
      return (
        <div className="assistant-entry assistant-reply">
          <span className="visually-hidden">Assistant: </span>
          {entry.text}
        </div>
      )
    case 'actions':
      return (
        <ul className="assistant-entry assistant-actions" aria-label="Changes made">
          {entry.summaries.map((summary, index) => (
            <li key={index}>
              <Icon name="check" size={14} />
              <span>{summary}</span>
            </li>
          ))}
        </ul>
      )
    case 'notice':
      return <p className="assistant-entry assistant-notice">{entry.text}</p>
    case 'error':
      return (
        <div className="assistant-entry assistant-error">
          <p>{entry.text}</p>
          {actionable ? (
            <div className="assistant-error-actions">
              <button type="button" className="assistant-text-button" onClick={onRetry}>
                Retry
              </button>
              {entry.auth ? (
                <button type="button" className="assistant-text-button" onClick={onOpenSettings}>
                  Open Settings
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      )
  }
}
