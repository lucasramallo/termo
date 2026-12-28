import type { AgentStatus } from '../../../shared/api'
import { containerStatusNames, serviceStatusNames, statusNames } from '../labels'
import type { ContainerStatus } from '../state/containers'
import type { ServiceStatus } from '../state/services'

export type GlyphStatus = AgentStatus | ServiceStatus | ContainerStatus

const names: Record<GlyphStatus, string> = { ...statusNames, ...serviceStatusNames, ...containerStatusNames }

/** The strokes over the circle. The colours are in the styles. */
const marks: Partial<Record<GlyphStatus, string>> = {
  needs: 'M8 4.600v4M8 11.300v.1',
  unhealthy: 'M8 4.600v4M8 11.300v.1',
  paused: 'M6.700 6v4M9.300 6v4',
  done: 'M5.300 8.200l1.900 1.900 3.500-4',
  failed: 'M5.800 5.800l4.400 4.400M10.200 5.800l-4.400 4.400'
}
const radius: Record<GlyphStatus, number> = {
  needs: 6.5,
  working: 5.5,
  done: 6,
  failed: 6.5,
  idle: 3.2,
  running: 3.2,
  stopping: 5.5,
  stopped: 3.2,
  starting: 5.5,
  restarting: 5.5,
  unhealthy: 6.5,
  paused: 6
}

interface Props {
  status: GlyphStatus
  size: number
  /** Beside its name, which is not to be read twice. */
  decorative?: boolean
}

export function StatusGlyph({ status, size, decorative = false }: Props) {
  return (
    <svg
      className="status-glyph"
      data-status={status}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      strokeWidth="1.700"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...(decorative ? { 'aria-hidden': true } : { role: 'img', 'aria-label': names[status] })}
    >
      <circle cx="8" cy="8" r={radius[status]} />
      {marks[status] && <path d={marks[status]} />}
    </svg>
  )
}
