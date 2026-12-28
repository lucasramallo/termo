// The commands about plugins of both agents. It tells which one it is by the
// name it is called with, keeps its state in HOME and does what the real ones
// were seen to do.

/** What both scripts know about the files of an agent. */
const COMMON = `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const home = process.env.HOME
const agent = path.basename(process.argv[1])
const args = process.argv.slice(2)
const record = (file, value) => fs.appendFileSync(path.join(home, file), JSON.stringify(value) + '\\n')
const readJson = (file, otherwise) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : otherwise)
const stateFile = path.join(home, 'state-' + agent)
const state = readJson(stateFile, {})
const behavior = readJson(path.join(home, 'behave'), {})
// Codex runs a copy of the plugin, and an approval is only for those bytes.
const copy = path.join(home, '.codex/plugins/cache/termo/termo-status')
const approval = path.join(home, 'approved-codex')
const digest = () => {
  const hash = require('node:crypto').createHash('sha256')
  for (const name of fs.readdirSync(copy, { recursive: true }).sort()) {
    const file = path.join(copy, name)
    if (fs.statSync(file).isFile()) hash.update(name + '\\0').update(fs.readFileSync(file)).update('\\0')
  }
  return hash.digest('hex')
}
const approved = () =>
  fs.existsSync(copy) && fs.existsSync(approval) && fs.readFileSync(approval, 'utf8') === digest()
`

/** What `$HOME/behave` says changes what it does. */
export const FAKE_AGENT = `${COMMON}
const call = args.join(' ')
record('calls', { agent, args, env: process.env, cwd: process.cwd(), stdin: fs.fstatSync(0).isCharacterDevice() })

const { fail = {}, hang, meet, print = {} } = behavior
// By hand is with /hooks in FAKE_SESSION.
const trust = behavior.trust === 'by-hand' ? (approved() ? 'trusted' : 'untrusted') : (behavior.trust ?? 'trusted')
// What Codex knows of the marketplace with the skill, apart from the other.
const { services = {} } = state
const save = () => {
  const { services: _, ...others } = state
  fs.writeFileSync(stateFile, JSON.stringify({ ...others, ...(Object.keys(services).length > 0 && { services }) }))
}
const finish = (code, text) => {
  if (text) process.stderr.write(text + '\\n')
  process.exit(code)
}
const manifest = agent === 'claude' ? '.claude-plugin' : '.codex-plugin'
const source = () => path.join(state.marketplace, 'termo-status')
const version = (dir) => JSON.parse(fs.readFileSync(path.join(dir, manifest, 'plugin.json'), 'utf8')).version
const known = () => state.marketplace || finish(1, 'Error: marketplace termo is unknown')

/** What Codex does with a plugin and its marketplace, which it copies to a folder of its own. */
const inMarketplace = (marketplace, plugin, known, copy) => {
  const id = plugin + '@' + marketplace
  return {
    // Of one that it does not know, the list is empty.
    ['plugin list --marketplace ' + marketplace + ' --json']: () => console.log(JSON.stringify({
      installed: known.plugin ? [{ pluginId: id, installed: true, ...known.plugin }] : [],
      available: []
    })),
    ['plugin add ' + id]: () => {
      if (!known.marketplace) finish(1, 'Error: marketplace ' + marketplace + ' is unknown')
      fs.rmSync(copy, { recursive: true, force: true })
      fs.cpSync(path.join(known.marketplace, plugin), copy, { recursive: true })
      known.plugin = { version: version(copy), enabled: true }
    },
    ['plugin remove ' + id]: () => {
      fs.rmSync(copy, { recursive: true, force: true })
      delete known.plugin
    },
    ['plugin marketplace remove ' + marketplace]: () => {
      if (known.plugin) finish(1, 'the plugin would stay behind')
      if (!known.marketplace) finish(1, 'Error: marketplace \`' + marketplace + '\` is not configured or installed')
      delete known.marketplace
    }
  }
}

const commands = {
  claude: {
    'plugin list --json': () => console.log(JSON.stringify([
      { id: 'other@builtin', version: '9', scope: 'user', enabled: true },
      ...(state.others ?? []).map(({ id }) => ({ id, version: '1', scope: 'user', enabled: true })),
      ...(state.plugin ? [{ id: 'termo-status@termo', scope: 'user', readFromFolder: source(), ...state.plugin }] : [])
    ])),
    'plugin marketplace add': () => { state.marketplace = args[3] },
    'plugin install termo-status@termo': () => { known(); state.plugin = { version: version(source()), enabled: true } },
    'plugin update termo-status@termo': () => { known(); state.plugin.version = version(source()) },
    'plugin enable termo-status@termo': () => { state.plugin.enabled = true },
    'plugin uninstall termo-status@termo': () => {
      if (!state.plugin) finish(1, 'Plugin "termo-status@termo" is not installed')
      delete state.plugin
    },
    'plugin marketplace remove termo': () => {
      if (!state.marketplace) finish(1, "Marketplace 'termo' not found in configuration. Available marketplaces: x")
      delete state.marketplace
    }
  },
  codex: {
    // Without a marketplace it first downloads the whole catalog of OpenAI,
    // which may take minutes.
    'plugin list --json': () => finish(1, 'the catalog is still on its way'),
    ...inMarketplace('termo', 'termo-status', state, copy),
    ...inMarketplace('termo-services', 'termo-services', services, path.join(home, '.codex/plugins/cache/termo-services/termo-services')),
    'plugin marketplace add': () => {
      const { name } = readJson(path.join(args[3], '.agents/plugins/marketplace.json'))
      const known = name === 'termo' ? state : services
      if (known.marketplace && known.marketplace !== args[3]) {
        finish(1, "Error: marketplace '" + name + "' is already added from a different source; remove it before adding this source")
      }
      known.marketplace = args[3]
    },
    'app-server': () => {
      record('servers', process.pid)
      let ready = 0
      const say = (message) => process.stdout.write(JSON.stringify(message) + '\\n')
      require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method } = JSON.parse(line)
        record('requests', method)
        if (method === 'initialize') { ready = 1; say({ method: 'some/notice', params: {} }); say({ id, result: {} }) }
        if (method === 'initialized' && ready === 1) ready = 2
        if (method === 'account/rateLimits/read') {
          const { limits } = behavior
          if (limits === 'exit') process.exit(1)
          if (limits !== 'silent') say({ id, ...limits })
          return
        }
        if (method !== 'hooks/list') return
        if (trust === 'silent') return
        if (ready !== 2) return say({ id, error: { message: 'Not initialized' } })
        if (process.env.CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED !== '1') {
          return say({ id, error: { message: 'It could turn on the remote control' } })
        }
        const hook = (pluginId, trustStatus) => ({ pluginId, trustStatus, currentHash: 'sha256:0' })
        const hooks = [hook(null, 'untrusted'), hook('termo-status@termo', 'trusted'), hook('termo-status@termo', trust)]
        say({ id, result: { data: [{ cwd: process.cwd(), hooks, warnings: [], errors: [] }] } })
      })
    }
  }
}

if (hang === call) {
  const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' })
  record('hung', [process.pid, child.pid])
  setInterval(() => {}, 1000)
} else {
  if (meet) {
    // Both agents have to be running at the same time to go on.
    fs.writeFileSync(path.join(home, 'met-' + agent), '')
    const other = path.join(home, 'met-' + (agent === 'claude' ? 'codex' : 'claude'))
    while (!fs.existsSync(other)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
  }
  if (fail[call]) finish(1, fail[call])
  if (print[call]) { console.log(print[call]); process.exit(0) }
  const name = Object.keys(commands[agent]).find((known) => call === known || (known.endsWith(' add') && call.startsWith(known + ' ')))
  if (!name) finish(2, 'unknown command: ' + call)
  commands[agent][name]()
  if (name !== 'app-server') save()
}
`

/**
 * An agent at work, in a terminal. The keyboard is the person: a prompt, the
 * key that answers, `/hooks` (approves, only Codex) and `/exit`. What the
 * model decides comes from the test, as lines of JSON in `cues-<session>`.
 *
 * At each step it runs the hooks that it finds installed, the way the real ones
 * do: those of the person, of other plugins, and of Termo as its activation
 * wrote them. Codex runs none that was not approved, nor outside of its own process.
 */
export const FAKE_SESSION = `${COMMON}
const { spawn, spawnSync } = require('node:child_process')
const codex = agent === 'codex'
const say = (text) => process.stdout.write(text + '\\r\\n')

const own = codex ? path.join(home, '.codex/hooks.json') : path.join(home, '.claude/settings.json')
const folders = (state.others ?? []).map(({ folder }) => folder)
const installed = state.plugin?.enabled && state.marketplace
if (installed) folders.push(codex ? copy : path.join(state.marketplace, 'termo-status'))
// Read once: a session goes on with the hooks that it started with.
const sources = [own, ...folders.map((folder) => path.join(folder, 'hooks/hooks.json'))].map((file) => ({
  ofTermo: file.includes('termo-status'),
  hooks: readJson(file, {}).hooks ?? {}
}))

const refusal = () => {
  if (!installed) return 'the plugin is not installed'
  if (codex && !args.includes('--no-daemon')) return 'they would run in the shared server'
  if (codex && behavior.trust !== 'trusted' && !approved()) return 'they were not approved'
}

const conversation = require('node:crypto').randomUUID()
const context = {
  session_id: conversation,
  transcript_path: path.join(home, agent + '-transcript.jsonl'),
  cwd: process.cwd(),
  permission_mode: 'default',
  ...(codex && { model: 'fake' })
}
let turn = 0
function hook(name, fields = {}) {
  const refused = refusal()
  const input = JSON.stringify({ ...context, ...(codex && turn > 0 && { turn_id: 'turn-' + turn }), hook_event_name: name, ...fields })
  for (const { ofTermo, hooks } of sources) {
    if (ofTermo && refused) continue
    for (const { matcher, hooks: commands } of hooks[name] ?? []) {
      if (matcher && matcher !== fields.notification_type) continue
      for (const { command, timeout = 60 } of commands) {
        const { status, stdout, stderr } = spawnSync('sh', ['-c', command], { input, timeout: timeout * 1000, encoding: 'utf8' })
        record('hooks', { agent, name, ofTermo, status, output: stdout + stderr })
      }
    }
  }
}

let started = false
let uses = 0
let line = ''
let onKey = type
let busy = false
let reminder

function type(key) {
  if (key === '\\r') {
    const text = line
    line = ''
    say('')
    submit(text)
  } else if (key >= ' ' && key !== '\\x7f') {
    line += key
    process.stdout.write(key)
  }
}

function submit(text) {
  if (text === '') return
  if (text === '/exit') {
    if (started) hook('SessionEnd', { reason: 'prompt_input_exit' })
    process.exit(0)
  }
  if (codex && text === '/hooks') {
    if (installed) fs.writeFileSync(approval, digest())
    return say(installed ? 'hooks approved' : 'no hooks to approve')
  }
  onKey = () => {}
  turn += 1
  // Codex tells that it started only now.
  if (codex && !started) hook('SessionStart', { source: 'startup' })
  started = true
  hook('UserPromptSubmit', { prompt: text })
  const refused = refusal()
  say('working' + (refused ? ' without hooks: ' + refused : ''))
  busy = true
}

/** Calls back with the first key that answers. */
function waitForAnswer(keys, then) {
  onKey = (key) => {
    if (!keys.includes(key)) return
    clearTimeout(reminder)
    onKey = () => {}
    then()
  }
}

const cues = {
  /** Runs a command, after a permission. */
  run({ command }) {
    const tool = { tool_name: 'Bash', tool_input: { command } }
    const use = { tool_use_id: 'use-' + (uses += 1) }
    const described = { command, description: 'Runs ' + command }
    // Codex describes it only when it asks.
    if (!codex) tool.tool_input = described
    hook('PreToolUse', { ...tool, ...use })
    hook('PermissionRequest', { tool_name: 'Bash', tool_input: described })
    say('allow ' + command + '?')
    if (!codex) {
      const waiting = { message: 'Claude needs your permission to use Bash', notification_type: 'permission_prompt' }
      reminder = setTimeout(() => hook('Notification', waiting), 6000)
    }
    waitForAnswer(codex ? '\\ry1' : '\\r1', () => {
      say('running')
      spawn('sh', ['-c', command], { stdio: 'ignore' }).on('exit', (code) => {
        hook('PostToolUse', { ...tool, ...use, tool_response: codex ? '' : { stdout: '', stderr: '', interrupted: false } })
        say('exit code ' + code)
        busy = true
      })
    })
  },
  ask({ question }) {
    const options = [{ label: 'Sim', description: '' }, { label: 'Não', description: '' }]
    const tool = {
      tool_name: codex ? 'request_user_input' : 'AskUserQuestion',
      tool_input: { questions: [{ question, header: 'Escolha', options }] }
    }
    const use = { tool_use_id: 'use-' + (uses += 1) }
    hook('PreToolUse', { ...tool, ...use })
    if (!codex) hook('PermissionRequest', tool)
    say(question)
    waitForAnswer('\\r1', () => {
      hook('PostToolUse', { ...tool, ...use, tool_response: { answers: { [question]: 'Sim' } } })
      say('answered')
      busy = true
    })
  },
  stop() {
    hook('Stop', { stop_hook_active: false, last_assistant_message: 'ok', ...(!codex && { background_tasks: [] }) })
    say('finished')
    onKey = type
  }
}

const cueFile = path.join(home, 'cues-' + process.env.TERMO_SESSION)
const readCues = () => (fs.existsSync(cueFile) ? fs.readFileSync(cueFile, 'utf8').split('\\n').slice(0, -1) : [])
// Those of an agent that was here before are not for this one.
let taken = readCues().length
setInterval(() => {
  const cue = busy && readCues()[taken]
  if (!cue) return
  taken += 1
  busy = false
  const { do: name, ...fields } = JSON.parse(cue)
  cues[name](fields)
}, 20)

process.stdin.setRawMode(true)
process.stdin.setEncoding('utf8').on('data', (keys) => {
  for (const key of keys) onKey(key)
})
record('sessions', { agent, pid: process.pid, session: Number(process.env.TERMO_SESSION), args })
if (!codex) {
  hook('SessionStart', { source: 'startup' })
  started = true
}
say(['fake', agent, 'ready', ...args].join(' '))
`
