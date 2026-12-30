// lokke:generated 6c8d978693379cd5082afbd6bbcb782881686b52bd38897b4ceff51c92c19945
import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'

const LIMIT = 350
const NOT_TEXT = /\.(png|jpe?g|gif|webp|pdf|ipynb)$/i

/** Files of a plain "cat a b"; none when the output is piped, redirected or chained. */
function catTargets(command) {
  const text = (Array.isArray(command) ? command.at(-1) : command)?.trim() ?? ''
  if (!/^cat\s/.test(text) || /[|<>;&\n\x60]|\$\(/.test(text)) return []
  const words = text.match(/(?:"[^"]*"|'[^']*'|\\.|[^\s"'\\])+/g) ?? []
  return words.slice(1).filter((w) => !w.startsWith('-')).map((w) => w.replace(/"([^"]*)"|'([^']*)'|\\(.)/g, '$1$2$3'))
}

function countLines(path) {
  if (NOT_TEXT.test(path) || !existsSync(path) || !statSync(path).isFile()) return 0
  const data = readFileSync(path)
  let lines = data.length && data.at(-1) !== 10 ? 1 : 0
  for (const byte of data) if (byte === 10) lines++
  return lines
}

try {
  const claude = process.argv[2] === 'claude'
  const call = JSON.parse(readFileSync(0, 'utf8'))
  const input = call.tool_input ?? {}
  // Claude Code identifies subagents, which may read whole files. Codex does not.
  const exempt = claude && call.agent_id
  let targets = []
  if (!exempt && call.tool_name === 'Bash') targets = catTargets(input.command)
  if (!exempt && call.tool_name === 'Read' && input.offset == null && input.limit == null) targets = [input.file_path]

  const lines = targets.reduce((sum, path) => sum + countLines(resolve(call.cwd ?? '.', path)), 0)
  if (lines > LIMIT) {
    const how = claude ? 'com offset/limit' : 'por intervalo de linhas (ex.: sed -n 1,200p)'
    console.log(JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Leitura de ' + lines + ' linhas (limite: ' + LIMIT + '). Para entender o conteúdo, delegue ao agente reader. Para editar, leia só o trecho ' + how + '.',
      },
    }))
  }
} catch {
  // Never block work because of the guard itself.
}
