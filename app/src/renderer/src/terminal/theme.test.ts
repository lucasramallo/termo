import { expect, it } from 'vitest'
import { themeFor } from './theme'

function luminance(color: string): number {
  const [r, g, b] = [1, 3, 5].map((start) => {
    const value = Number.parseInt(color.slice(start, start + 2), 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

it.each([true, false])('has legible colors on the background of a pane (focused: %s)', (focused) => {
  const { background, cursorAccent, selectionBackground, black, ...others } = themeFor({ focused, exited: false })
  for (const [name, color] of Object.entries(others) as [string, string][]) {
    if (name.startsWith('scrollbar')) continue
    const ratio = (luminance(color) + 0.05) / (luminance(background) + 0.05)
    expect(ratio, name).toBeGreaterThanOrEqual(4.5)
  }
})

it('has no cursor to be seen after the session ends', () => {
  const { background, foreground, cursor, cursorAccent } = themeFor({ focused: true, exited: true })
  expect([cursor, cursorAccent]).toEqual([background, foreground])
})
