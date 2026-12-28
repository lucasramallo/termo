import { type KeyboardEvent, useState } from 'react'
import { nameFromCommand, type TypedPlace } from '../state/services'
import { useStore } from '../state/store'
import { Icon } from './Icon'

export interface TypedService extends TypedPlace {
  name: string
  command: string
}

interface Props extends TypedService {
  /** Id of the text with what is wrong, if anything is. */
  problemId: string | undefined
  /** Which of them starts with the focus, if any. */
  autoFocus?: 'name' | 'command'
  onChange: (change: Partial<TypedService>) => void
}

/** For what is wrong, which may come below the end of a small window. */
export const intoSight = (problem: HTMLElement | null): void => problem?.scrollIntoView?.({ block: 'nearest' })

/** As in a field of a single line. */
function sendWithEnter(event: KeyboardEvent<HTMLTextAreaElement>): void {
  if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
  event.preventDefault()
  if (!event.repeat) event.currentTarget.form?.requestSubmit()
}

/** What a service is, for the dialogs that create and edit it. Without a name, it gets the one shown in its place. */
export function ServiceFields({ name, command, folder, port, problemId, autoFocus, onChange }: Props) {
  const { knowsPlaces } = useStore().state
  const [open, setOpen] = useState(folder !== '' || port !== '')
  return (
    <>
      <label className="field">
        Comando do serviço
        {/* All of it is in sight, however long. */}
        <textarea
          className="command-field"
          rows={1}
          autoComplete="off"
          spellCheck={false}
          placeholder="npm run dev"
          data-autofocus={autoFocus === 'command' || undefined}
          aria-describedby={problemId}
          value={command}
          onKeyDown={sendWithEnter}
          onChange={(event) => onChange({ command: event.target.value.replace(/[\r\n]+/g, ' ') })}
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
      {knowsPlaces && (
        <button
          className="quiet more-options"
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
          Mais opções
        </button>
      )}
      {knowsPlaces && open && (
        <div className="service-place">
          <label className="field">
            Pasta no projeto
            <input
              type="text"
              autoComplete="off"
              spellCheck={false}
              placeholder="A do projeto"
              aria-describedby={problemId}
              value={folder}
              onChange={(event) => onChange({ folder: event.target.value })}
            />
          </label>
          <label className="field" title="Em um ambiente, o serviço fica pronto quando abre esta porta">
            Porta esperada
            <input
              type="text"
              inputMode="numeric"
              autoComplete="off"
              placeholder="Nenhuma"
              aria-describedby={problemId}
              value={port}
              onChange={(event) => onChange({ port: event.target.value })}
            />
          </label>
          <p>A porta diz a um ambiente quando o serviço está pronto. Ela não muda o comando.</p>
        </div>
      )}
    </>
  )
}
