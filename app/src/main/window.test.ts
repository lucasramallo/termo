import { describe, expect, it } from 'vitest'
import { isAllowedNavigation, windowOptions } from './window'

describe('windowOptions', () => {
  it('isolates the renderer from Node', () => {
    expect(windowOptions().webPreferences).toMatchObject({
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    })
  })

  it('has only the buttons of the system over the page', () => {
    expect(windowOptions()).toMatchObject({ titleBarStyle: 'hidden', titleBarOverlay: { color: '#050506' } })
    expect(windowOptions(false).titleBarOverlay).toBeUndefined()
  })

  it('goes on processing the output while minimized', () => {
    expect(windowOptions().webPreferences?.backgroundThrottling).toBe(false)
  })
})

describe('isAllowedNavigation', () => {
  const current = 'http://localhost:5173/'

  it('allows the loaded page to reload itself', () => {
    expect(isAllowedNavigation(current, current)).toBe(true)
  })

  it.each(['http://localhost:5173/other', 'https://example.com/', 'file:///etc/passwd', 'javascript:alert(1)'])(
    'blocks %s',
    (target) => {
      expect(isAllowedNavigation(target, current)).toBe(false)
    }
  )
})
