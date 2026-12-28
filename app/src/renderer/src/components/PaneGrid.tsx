import { type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, useRef } from 'react'
import type { Session } from '../../../shared/api'
import { gridAreas, MAX_SPLIT, MIN_SPLIT, SPLIT_STEP } from '../state/panes'
import { currentPanes, focusedPane, loggedSession, showsPanes, useStore } from '../state/store'
import { EmptyState } from './EmptyState'
import { PaneFrame } from './PaneFrame'

/** Between columns, and between the grid and the edge of the window, in pixels. */
const GAP = 10
const MARGIN = 12

export interface PaneGridProps {
  /**
   * The content of a pane. It stays mounted while the session is in the grid,
   * even if hidden. `focused` is false in all of them while the grid is hidden.
   */
  renderTerminal: (session: Session, focused: boolean) => ReactNode
}

export function PaneGrid({ renderTerminal }: PaneGridProps) {
  const { state, actions } = useStore()
  const grid = useRef<HTMLDivElement>(null)
  const dragged = useRef<number | null>(null)

  const panes = currentPanes(state).flatMap((id) => state.sessions.find((session) => session.id === id) ?? [])
  const focused = focusedPane(state)
  const inPanel = loggedSession(state)
  const { maximized } = state
  const { split } = state.layout

  if (panes.length === 0) {
    return (
      <EmptyState action="Nova sessão" shortcut="new-session" onAction={actions.openNewSession}>
        Nenhuma sessão no painel. Clique em uma na lateral ou abra outra.
      </EmptyState>
    )
  }

  const areas = gridAreas(panes.length)
  const columns = panes.length > 1 && !maximized
  const style: CSSProperties = {
    gridTemplateColumns: columns ? `minmax(0, ${split}fr) minmax(0, ${1 - split}fr)` : 'minmax(0, 1fr)',
    gridTemplateRows: columns && panes.length > 2 ? 'minmax(0, 1fr) minmax(0, 1fr)' : 'minmax(0, 1fr)'
  }

  const dragSplit = (event: PointerEvent) => {
    if (!event.currentTarget.hasPointerCapture(event.pointerId) || !grid.current) return
    const { left, width } = grid.current.getBoundingClientRect()
    actions.setSplit((event.clientX - left - GAP / 2) / (width - GAP - MARGIN))
  }
  const stepSplit = (event: KeyboardEvent) => {
    const step = { ArrowLeft: -SPLIT_STEP, ArrowRight: SPLIT_STEP }[event.key]
    // With the modifiers of a shortcut, it was already taken.
    if (step === undefined || event.defaultPrevented) return
    event.preventDefault()
    actions.setSplit(split + step)
  }

  return (
    <div className="panes" ref={grid} style={style}>
      {panes.map((session, index) => {
        const { id } = session
        const isFocused = id === focused
        const next = panes[(index + 1) % panes.length]!
        return (
          <PaneFrame
            // A service that starts again goes on in the same pane, with another session.
            key={session.serviceId != null ? `service ${session.serviceId}` : id}
            session={session}
            position={index + 1}
            count={panes.length}
            area={maximized ? '1 / 1 / 2 / 2' : areas[index]!}
            focused={isFocused}
            hidden={maximized && !isFocused}
            next={next}
            onDragStart={() => (dragged.current = id)}
            onDragEnd={() => (dragged.current = null)}
            accepts={() => dragged.current !== null}
            onDrop={() => {
              if (dragged.current !== null && dragged.current !== id) actions.swapPanes(dragged.current, id)
            }}
          >
            {id !== inPanel && renderTerminal(session, isFocused && showsPanes(state))}
          </PaneFrame>
        )
      })}
      {columns && (
        <div
          className="splitter"
          role="separator"
          aria-orientation="vertical"
          aria-label="Largura das colunas"
          aria-valuemin={MIN_SPLIT * 100}
          aria-valuemax={MAX_SPLIT * 100}
          aria-valuenow={Math.round(split * 100)}
          tabIndex={0}
          style={{ left: `calc(${GAP / 2}px + (100% - ${GAP + MARGIN}px) * ${split})` }}
          onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
          onPointerMove={dragSplit}
          onKeyDown={stepSplit}
        />
      )}
    </div>
  )
}
