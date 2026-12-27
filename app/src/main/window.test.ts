import { describe, expect, it } from 'vitest'
import { windowOptions } from './window'

describe('windowOptions', () => {
  it('isolates the renderer from Node', () => {
    expect(windowOptions().webPreferences).toMatchObject({
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    })
  })
})
