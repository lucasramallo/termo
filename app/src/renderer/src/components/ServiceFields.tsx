import { nameFromCommand } from '../state/services'

interface Props {
  name: string
  command: string
  /** Id of the text with what is wrong, if anything is. */
  problemId: string | undefined
  /** Which of them starts with the focus, if any. */
  autoFocus?: 'name' | 'command'
  onChange: (change: { name?: string; command?: string }) => void
}

/** What a service is, for the dialogs that create and edit it. Without a name, it gets the one shown in its place. */
export function ServiceFields({ name, command, problemId, autoFocus, onChange }: Props) {
  return (
    <>
      <label className="field">
        Comando do serviço
        <input
          type="text"
          autoComplete="off"
          spellCheck={false}
          placeholder="npm run dev"
          data-autofocus={autoFocus === 'command' || undefined}
          aria-describedby={problemId}
          value={command}
          onChange={(event) => onChange({ command: event.target.value })}
        />
      </label>
      <label className="field">
        Nome
        <input
          type="text"
          autoComplete="off"
          spellCheck={false}
          placeholder={command.trim() === '' ? 'dev' : nameFromCommand(command)}
          data-autofocus={autoFocus === 'name' || undefined}
          aria-describedby={problemId}
          value={name}
          onChange={(event) => onChange({ name: event.target.value })}
        />
      </label>
    </>
  )
}
