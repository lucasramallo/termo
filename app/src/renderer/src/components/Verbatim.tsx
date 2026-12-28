/**
 * What came from an agent or from the system, as it is: all the spaces, and every letter in the
 * order in which it is written. A right-to-left one would make the browser show another text.
 */
export function Verbatim({ text, className = '' }: { text: string; className?: string }) {
  return <code className={`verbatim ${className}`.trim()}>{text}</code>
}
