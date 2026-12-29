// What an agent draws is not what it said: it indents, marks and breaks the
// lines by the width of the terminal. This undoes it, as far as it can be told
// from the text. The plain copy is always there for when it guesses wrong.

/** How short of the width a line may stop and still have been broken by it. */
const SLACK = 4

/** Before what Claude Code says and before what its tools answer. */
const MARK = /^( *)[⏺●⎿]( )/

/** Starts something of its own: a list item, a heading, a quote, a table or a fence. */
const OWN_LINE = /^(?:[-*+•] |\d+[.)] |#{1,6} |[>|│┌└├]|```)/
const LIST_MARK = /^(?:[-*+•]|\d+[.)]) +/

/** Ends a line of code or of a command, which is not to be joined. */
const CODE_END = /[{};\\]$/

const indentOf = (line: string) => line.length - line.trimStart().length

/** `column` is where the selection starts, and `cols` the width of the terminal. */
export function cleanCopy(selection: string, column: number, cols: number): string {
  const lines = selection.split(/\r?\n/)
  // The first one has the indent that was left out of the selection.
  lines[0] = ' '.repeat(column) + lines[0]!
  const marked = lines.map((line) => line.trimEnd().replace(MARK, '$1 $2'))
  const first = marked.findIndex((line) => line !== '')
  if (first === -1) return ''
  const kept = marked.slice(first, marked.findLastIndex((line) => line !== '') + 1)
  const margin = Math.min(...kept.filter((line) => line !== '').map(indentOf))

  const joined: string[] = []
  // As it was on the screen, which tells whether the next one did not fit.
  let previous = ''
  /** Where the lines that go on from the last one start. */
  let indent = 0
  let fenced = false
  for (const line of kept) {
    const text = line.trimStart()
    const separator = fenced ? undefined : breakBetween(previous, line, indent, cols)
    if (separator === undefined) {
      joined.push(line.slice(margin))
      indent = indentOf(line) + (LIST_MARK.exec(text)?.[0].length ?? 0)
    } else {
      joined[joined.length - 1] += separator + text
    }
    if (text.startsWith('```')) fenced = !fenced
    previous = line
  }
  return joined.join('\n')
}

/** What goes between two lines that the width broke apart. Undefined if it did not. */
function breakBetween(previous: string, line: string, indent: number, cols: number): string | undefined {
  const text = line.trimStart()
  if (previous === '' || text === '' || indentOf(line) !== indent) return undefined
  if (OWN_LINE.test(text) || CODE_END.test(previous) || previous.trimStart().startsWith('```')) return undefined
  const word = text.split(' ', 1)[0]!
  if (previous.length + 1 + word.length <= cols - SLACK) return undefined
  // A word that no line could hold, such as a long address, is cut anywhere.
  const last = previous.slice(previous.lastIndexOf(' ') + 1)
  const isCut = previous.length >= cols - SLACK && last.length + word.length > cols - indent - SLACK
  return isCut ? '' : ' '
}
