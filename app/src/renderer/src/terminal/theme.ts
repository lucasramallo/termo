// How terminals look. The colors are the ones of the terminals in
// docs/prototipo/v2.html; it has no bright variants besides gray and white.

import type { ITerminalOptions, ITheme } from '@xterm/xterm'

const colors: ITheme = {
  foreground: '#d6d6da',
  cursor: '#f4f4f5',
  cursorAccent: '#0b0b0c',
  selectionBackground: '#434348',
  scrollbarSliderBackground: '#2a2a2d',
  scrollbarSliderHoverBackground: '#434348',
  scrollbarSliderActiveBackground: '#434348',
  // Dark because it is mostly a background. As text, the minimum contrast makes it lighter.
  black: '#2a2a2d',
  red: '#ff8f87',
  green: '#6fcf97',
  yellow: '#f5b85a',
  blue: '#8ab4ff',
  magenta: '#c9b0ff',
  cyan: '#8fc7d4',
  white: '#d6d6da',
  brightBlack: '#8a8a90',
  brightRed: '#ffb1ab',
  brightGreen: '#96e2b5',
  brightYellow: '#ffd28c',
  brightBlue: '#b0ccff',
  brightMagenta: '#dfd0ff',
  brightCyan: '#b5dfe9',
  brightWhite: '#f4f4f5'
}

/** `--pane` and `--pane-focused` of styles.css: WebGL draws its own background. */
const PANE = '#0e0e10'
const PANE_FOCUSED = '#121214'

export function themeFor({ focused, exited }: { focused: boolean; exited: boolean }): ITheme & { background: string } {
  const background = focused ? PANE_FOCUSED : PANE
  // There is no cursor where nothing can be typed: it looks like the text under it.
  const cursor = exited && { cursor: background, cursorAccent: colors.foreground }
  return { ...colors, background, ...cursor }
}

export const FONT_FAMILY = 'Geist Mono'

export const appearance: ITerminalOptions = {
  fontFamily: `'${FONT_FAMILY}', ui-monospace, monospace`,
  fontSize: 12.5,
  // Rows of 21 pixels, as in the prototype.
  lineHeight: 1.25,
  // The AA level, for any color that programs choose.
  minimumContrastRatio: 4.5
}
