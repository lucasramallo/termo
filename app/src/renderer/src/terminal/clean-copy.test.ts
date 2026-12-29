import { describe, expect, it } from 'vitest'
import { cleanCopy } from './clean-copy'

const clean = (lines: string[], column = 0, cols = 40) => cleanCopy(lines.join('\n'), column, cols)

describe('cleanCopy', () => {
  it('takes away the mark, the indent and the spaces at the end', () => {
    expect(clean(['● Done.   ', '', '  Run it now.  ', ''])).toBe('Done.\n\nRun it now.')
  })

  it('joins what the width broke apart', () => {
    expect(clean(['  The engine keeps the sessions alive', '  when the window is closed.'])).toBe(
      'The engine keeps the sessions alive when the window is closed.'
    )
  })

  it('knows where a selection that starts in the middle of a line was', () => {
    expect(clean(['The engine keeps the sessions alive', '  when the window is closed.'], 2)).toBe(
      'The engine keeps the sessions alive when the window is closed.'
    )
  })

  it('leaves short lines and commands as they are', () => {
    expect(clean(['  npm install', '  npm test'])).toBe('npm install\nnpm test')
    expect(clean(['  docker run --rm --name api-server \\', '  postgres'])).toBe(
      'docker run --rm --name api-server \\\npostgres'
    )
  })

  it('keeps the indent of code', () => {
    expect(clean(['  if (ready) {', '    start()', '  }'])).toBe('if (ready) {\n  start()\n}')
  })

  it('joins the lines of a list item, and not the items', () => {
    const lines = ['  - the first item is long enough to', '    go on in another line', '  - the second']
    expect(clean(lines)).toBe('- the first item is long enough to go on in another line\n- the second')
  })

  it('does not join inside a fence', () => {
    const lines = ['```', 'a line that fills all the width here', 'another', '```']
    expect(clean(lines)).toBe(lines.join('\n'))
  })

  it('puts back together a word that no line could hold', () => {
    expect(clean(['https://example.com/a/very/long/addres', 's/that/goes/on'])).toBe(
      'https://example.com/a/very/long/address/that/goes/on'
    )
  })

  it('gives nothing for blanks', () => {
    expect(clean(['   ', ''])).toBe('')
  })
})
