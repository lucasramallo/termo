/** On top of a screen that is of no project. */
export function PageBar({ title }: { title: string }) {
  return (
    <header className="top-bar">
      <h1>{title}</h1>
    </header>
  )
}
