// A `docker` for the engine under test, that only knows the containers that the
// test gives it. As that of the tests of the engine, it is all in files.

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * What it was called with goes to `calls`. It stops and starts a container by
 * changing its line in `containers`, and its log is what is in `log-<id>`. As with
 * the real one, that ends each time that the container does, however soon it is back.
 *
 * While Docker is down, a new `events` waits for `ps` to be the one that fails: the
 * engine keeps showing the containers if `events` fails first (`watch_containers`).
 */
const PROGRAM = `#!/bin/sh
cd "$HOME/docker" || exit 1
printf '%s\\n' "$*" >>calls
fail() { cat "$1" >&2; exit 1; }
change() { sed "/$1/s/\\"Status\\":\\"[a-z]*\\",\\"ExitCode\\":[0-9]*/\\"Status\\":\\"$2\\",\\"ExitCode\\":$3/" containers >changed; mv changed containers; echo '"'$4'"' >>events; }
case "$1" in
  ps | inspect | stats) [ ! -e down ] || fail down ;;
esac
case "$1" in
  ps) grep -o '"id":"[0-9a-f]*"' containers | cut -d'"' -f4 ;;
  inspect) cat containers ;;
  events)
    while [ -e down ]; do sleep 0.02; done
    tail -n +1 -f events &
    while [ ! -e down ]; do sleep 0.05; done
    kill -9 $!
    fail down ;;
  stats) cat stats ;;
  start | stop | restart)
    while [ -e slow ]; do sleep 0.02; done
    [ ! -e refuse ] || fail refuse
    [ "$1" = start ] || { echo "$2" >>stops; change "$2" exited 137 die; }
    [ "$1" = stop ] || change "$2" running 0 start ;;
  logs)
    for id; do :; done
    stops=$(grep -c "$id" stops)
    cat "log-$id"
    while [ "$(grep -c "$id" stops)" = "$stops" ] && grep "$id" containers | grep -q '"running"'; do sleep 0.02; done ;;
esac
`

export interface FakeContainer {
  service: string
  /** Of the Compose file. */
  folder: string
  composeProject?: string
  status?: 'running' | 'exited' | 'restarting' | 'paused'
  exitCode?: number
  health?: 'starting' | 'healthy' | 'unhealthy'
  port?: number
  cpu?: number
  log?: string
}

export class FakeDocker {
  private readonly dir: string

  constructor(home: string) {
    this.dir = join(home, 'docker')
    mkdirSync(this.dir)
    writeFileSync(join(home, 'bin/docker'), PROGRAM)
    chmodSync(join(home, 'bin/docker'), 0o755)
    for (const name of ['containers', 'events', 'stats', 'calls', 'stops']) writeFileSync(join(this.dir, name), '')
  }

  /** In the place of all that there were, and tells it. */
  set(containers: FakeContainer[]): void {
    const idOf = (index: number) => (index + 1).toString(16).padStart(64, '0')
    const lines = containers.map((each, index) => {
      const { service, folder, composeProject = 'infra', status = 'running', exitCode = 0, health, port } = each
      return JSON.stringify({
        id: idOf(index),
        created: '2026-12-21T21:19:12.77019515Z',
        state: { Status: status, ExitCode: exitCode, Pid: 0, ...(health && { Health: { Status: health, Log: [] } }) },
        labels: {
          'com.docker.compose.project': composeProject,
          'com.docker.compose.service': service,
          'com.docker.compose.container-number': '1',
          'com.docker.compose.oneoff': 'False',
          'com.docker.compose.project.working_dir': folder,
          'com.docker.compose.project.config_files': join(folder, 'compose.yaml')
        },
        ports: port === undefined ? {} : { '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: String(port) }] }
      })
    })
    containers.forEach(({ service, log = `${service} pronto` }, index) => this.write(`log-${idOf(index)}`, `${log}\n`))
    const stats = containers.map(({ cpu = 1 }, index) =>
      JSON.stringify({ Container: idOf(index), CPUPerc: `${cpu}%`, MemUsage: '64MiB / 15GiB' })
    )
    this.write('stats', stats.map((line) => `${line}\n`).join(''))
    this.write('containers', lines.map((line) => `${line}\n`).join(''))
    appendFileSync(join(this.dir, 'events'), '"start"\n')
  }

  /** At once. `slow` holds the actions up, `refuse` makes them fail with its text, and `down` is Docker stopped. */
  write(name: string, text = ''): void {
    writeFileSync(join(this.dir, 'new'), text)
    renameSync(join(this.dir, 'new'), join(this.dir, name))
  }

  remove(name: string): void {
    rmSync(join(this.dir, name))
  }

  /** The ones that begin with this. */
  calls(start: string): string[] {
    const path = join(this.dir, 'calls')
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf8').split('\n').filter((call) => call.startsWith(start))
  }
}
