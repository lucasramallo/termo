// The commands about plugins of both agents. It tells which one it is by the
// name it is called with, keeps its state in HOME and does what the real ones
// were seen to do.

/** What `$HOME/behave` says changes what it does. */
export const FAKE_AGENT = `#!${process.execPath}
const fs = require('node:fs')
const path = require('node:path')
const home = process.env.HOME
const agent = path.basename(process.argv[1])
const args = process.argv.slice(2)
const call = args.join(' ')
const record = (file, value) => fs.appendFileSync(path.join(home, file), JSON.stringify(value) + '\\n')
record('calls', { agent, args, env: process.env, cwd: process.cwd(), stdin: fs.fstatSync(0).isCharacterDevice() })

const { fail = {}, hang, meet, trust = 'trusted', print = {} } = JSON.parse(fs.readFileSync(path.join(home, 'behave'), 'utf8'))
const stateFile = path.join(home, 'state-' + agent)
const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {}
const save = () => fs.writeFileSync(stateFile, JSON.stringify(state))
const finish = (code, text) => {
  if (text) process.stderr.write(text + '\\n')
  process.exit(code)
}
const manifest = agent === 'claude' ? '.claude-plugin' : '.codex-plugin'
const source = () => path.join(state.marketplace, 'termo-status')
const version = (dir) => JSON.parse(fs.readFileSync(path.join(dir, manifest, 'plugin.json'), 'utf8')).version
const known = () => state.marketplace || finish(1, 'Error: marketplace termo is unknown')

const commands = {
  claude: {
    'plugin list --json': () => console.log(JSON.stringify([
      { id: 'other@builtin', version: '9', scope: 'user', enabled: true },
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
    'plugin list --json': () => console.log(JSON.stringify({
      installed: state.plugin ? [{ pluginId: 'termo-status@termo', installed: true, ...state.plugin }] : [],
      available: []
    })),
    'plugin marketplace add': () => {
      if (state.marketplace && state.marketplace !== args[3]) {
        finish(1, "Error: marketplace 'termo' is already added from a different source; remove it before adding this source")
      }
      state.marketplace = args[3]
    },
    'plugin add termo-status@termo': () => { known(); state.plugin = { version: version(source()), enabled: true } },
    'plugin remove termo-status@termo': () => { delete state.plugin },
    'plugin marketplace remove termo': () => {
      if (state.plugin) finish(1, 'the plugin would stay behind')
      if (!state.marketplace) finish(1, 'Error: marketplace \`termo\` is not configured or installed')
      delete state.marketplace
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
