import type { SessionKind } from '../../../shared/api'

const icons = {
  plus: { box: 16, stroke: 1.4, path: 'M8 3v10M3 8h10' },
  folder: {
    box: 16,
    stroke: 1.4,
    path: 'M14 8V6a1.500 1.500 0 0 0-1.500-1.500H8L6.500 3h-3A1.500 1.500 0 0 0 2 4.500v7A1.500 1.500 0 0 0 3.500 13H8M12 10v4M10 12h4'
  },
  'chevron-down': { box: 12, stroke: 1.5, path: 'M3 4.500L6 7.500l3-3' },
  'chevron-right': { box: 12, stroke: 1.5, path: 'M4.500 3l3 3-3 3' },
  close: { box: 14, stroke: 1.4, path: 'M3 3l8 8M11 3l-8 8' },
  expand: { box: 14, stroke: 1.4, path: 'M8.500 2H12v3.500M12 2L8.300 5.700M5.500 12H2V8.500M2 12l3.700-3.700' },
  collapse: { box: 14, stroke: 1.4, path: 'M12 5.500H8.500V2M8.500 5.500L12.200 1.800M2 8.500h3.500V12M5.500 8.500L1.800 12.200' },
  swap: { box: 14, stroke: 1.4, path: 'M2 4.500h9M8.500 2L11 4.500 8.500 7M12 9.500H3M5.500 7L3 9.500 5.500 12' },
  now: {
    box: 16,
    stroke: 1.4,
    path: 'M2 9.500V12a1.500 1.500 0 0 0 1.500 1.500h9A1.500 1.500 0 0 0 14 12V9.500M2 9.500l1.800-6h8.400l1.800 6M2 9.500h3.600l.9 1.500h3l.9-1.500H14'
  },
  search: { box: 16, stroke: 1.4, path: 'M2.500 7a4.500 4.500 0 1 0 9 0 4.500 4.500 0 1 0-9 0M10.500 10.500L14 14' },
  settings: {
    box: 16,
    stroke: 1.4,
    path: 'M2 5h5.500M11.500 5H14M2 11h2.500M8.500 11H14M7.500 5a2 2 0 1 0 4 0 2 2 0 1 0-4 0M4.500 11a2 2 0 1 0 4 0 2 2 0 1 0-4 0'
  },
  pencil: { box: 14, stroke: 1.3, path: 'M8.500 3.500l2 2M2.500 11.500l.5-2.500L9.500 2.500l2 2L5 11z' },
  keyboard: {
    box: 16,
    stroke: 1.4,
    path: 'M3 3.500h10A1.500 1.500 0 0 1 14.500 5v6a1.500 1.500 0 0 1-1.500 1.500H3A1.500 1.500 0 0 1 1.500 11V5A1.500 1.500 0 0 1 3 3.500M4.500 6.500h0M6.800 6.500h0M9.200 6.500h0M11.500 6.500h0M5.500 9.700h5'
  },
  restart: { box: 14, stroke: 1.4, path: 'M11.500 7a4.500 4.500 0 1 1-1.400-3.300M11.500 1.800v2.400H9.100' },
  start: { box: 14, stroke: 1.4, path: 'M4.500 2.800v8.400L11 7z' },
  stop: { box: 14, stroke: 1.4, path: 'M3.500 3.500h7v7h-7z' },
  more: { box: 14, stroke: 1.8, path: 'M2.800 7h0M7 7h0M11.200 7h0' },
  history: { box: 16, stroke: 1.4, path: 'M2.500 8a5.500 5.500 0 1 0 1.700-4M2.300 2.300v2.400h2.400M8 5v3.200l2.200 1.300' },
  monitor: { box: 16, stroke: 1.4, path: 'M1.500 8.500h3l2-5 3 9 2-4h3' },
  panel: {
    box: 16,
    stroke: 1.4,
    path: 'M3.500 2.500h9A1.500 1.500 0 0 1 14 4v8a1.500 1.500 0 0 1-1.500 1.500h-9A1.500 1.500 0 0 1 2 12V4a1.500 1.500 0 0 1 1.500-1.500M5 10.500v-2M8 10.500v-5M11 10.500V7'
  },
  // The kinds of session.
  shell: { box: 16, stroke: 1.7, path: 'M3.500 4.500L7 8l-3.500 3.500M8.500 12h4' },
  claude: { box: 16, stroke: 1.7, path: 'M8 2.500v11M3.200 5.200l9.600 5.600M12.800 5.200l-9.600 5.600' },
  codex: { box: 16, stroke: 1.7, path: 'M8 2.200l5 2.900v5.800l-5 2.900-5-2.900V5.100z' },
  service: {
    box: 16,
    stroke: 1.5,
    path: 'M3.500 2.500h9a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1M3.500 8.500h9a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1v-3a1 1 0 0 1 1-1M5.300 5h0M5.300 11h0'
  },
  logs: { box: 16, stroke: 1.5, path: 'M3 4h10M3 8h10M3 12h6' }
} satisfies Record<string, { box: number; stroke: number; path: string }> & Record<SessionKind, unknown>

export type IconName = keyof typeof icons

/** Always beside a text or inside something with a label, so it has none. */
export function Icon({ name, size }: { name: IconName; size: number }) {
  const { box, stroke, path } = icons[name]
  return (
    <svg
      className="icon"
      width={size}
      height={size}
      viewBox={`0 0 ${box} ${box}`}
      fill="none"
      stroke="currentColor"
      strokeWidth={stroke}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={path} />
    </svg>
  )
}

export function Logo() {
  return (
    <svg className="icon" width="18" height="18" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true">
      <rect x="0.500" y="0.500" width="7.400" height="13" rx="2" />
      <rect x="9.300" y="0.500" width="4.200" height="5.700" rx="1.500" fill="#77777d" />
      <rect x="9.300" y="7.800" width="4.200" height="5.700" rx="1.500" />
    </svg>
  )
}
