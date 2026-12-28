// What keeps a press from being an answer to something that the person did not see.

import { type KeyboardEvent, useEffect, useState } from 'react'
import { useStore } from '../state/store'

/** Until a press can be an answer: one that was on its way was for something else. */
export const FIRST_LOOK_MS = 700

/** A key held down since before would press over and over. */
export function ignoreHeld(event: KeyboardEvent): void {
  if (event.repeat) event.preventDefault()
}

/** This very content has been in front of the person for a while, with the window active. */
export function useSeen(content: object, ms: number): boolean {
  const { windowActive } = useStore().state
  const [seen, setSeen] = useState<object | null>(null)
  useEffect(() => {
    if (!windowActive) return
    const timer = setTimeout(() => setSeen(content), ms)
    return () => {
      clearTimeout(timer)
      setSeen(null)
    }
  }, [content, ms, windowActive])
  return seen === content
}
