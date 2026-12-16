import { useCallback, useEffect, useRef, useState } from 'react'

const SAVE_FEEDBACK_HOLD_MS = 100

/** A brief acknowledgement belongs to the tab that was saved. */
export function useSaveFeedback() {
  const [savedId, setSavedId] = useState<string | null>(null)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])

  const showSaveFeedback = useCallback((id: string) => {
    clearTimeout(timer.current)
    setSavedId(id)
    timer.current = window.setTimeout(() => setSavedId(null), SAVE_FEEDBACK_HOLD_MS)
  }, [])

  return { savedId, showSaveFeedback }
}
