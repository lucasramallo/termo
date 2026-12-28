// A `docker` for the engine under test, that only knows the containers that the
// test gives it. As that of the tests of the engine, it is all in files.

import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * What it was called with goes to `calls`. It stops and starts a container by
 * changing its line in `containers`, and its log is what is in `log-<id>`. As with
 * the real one, that ends each time that the container does, however soon it is back.
 *
 * Compose creates what was given with `offer`, and stops it. `wait-<service>` holds it
 * up, as an image that takes long, and `fail-<service>` makes it fail with its text.
 * What it says of its files is in `config`. A container with `once-<service>` ends by
 * itself, with 0, each time that it starts, as soon as there is no `hold-<service>`.
 */
const PROGRAM = `#!/bin/sh
cd "$HOME/docker" || exit 1
printf '%s\\n' "$*" >>calls
fail() { cat "$1" >&2; exit 1; }
lock() { until mkdir lock 2>/dev/null; do sleep 0.01; done; }
change() { lock; sed "/$1/s/\\"Status\\":\\"[a-z]*\\",\\"ExitCode\\":[0-9]*/\\"Status\\":\\"$2\\",\\"ExitCode\\":$3/" containers >changed; mv changed containers; echo '"'$4'"' >>events; rmdir lock; }
once() {
  [ -e "once-$1" ] || return 0
  { while [ -e "hold-$1" ]; do sleep 0.02; done; change "$2" exited 0 die; } </dev/null >/dev/null 2>&1 &
}
case "$1" in
  ps | inspect | stats) [ ! -e down ] || fail down ;;
esac
case "$1" in
  ps) grep -o '"id":"[0-9a-f]*"' containers | cut -d'"' -f4 ;;
  inspect) cat containers ;;
  events)
    tail -n +1 -f events &
    while [ ! -e down ]; do sleep 0.05; done
    kill -9 $!
    fail down ;;
  stats) cat stats ;;
  start | stop | restart)
    while [ -e slow ]; do sleep 0.02; done
    [ ! -e refuse ] || fail refuse
    [ "$1" = start ] || { echo "$2" >>stops; change "$2" exited 137 die; }
    [ "$1" = stop ] && exit
    change "$2" running 0 start
    once "$(grep "$2" containers | grep -o 'service":"[^"]*"' | cut -d'"' -f3)" "$2" ;;
  compose)
    for service; do :; done
    case " $* " in
      *" config "*) cat config; exit ;;
      # Nothing is harmed.
      *" --dry-run "*) exit ;;
      *" stop "*)
        id=$(grep -F "service\\":\\"$service\\"" containers | grep -o '"id":"[0-9a-f]*"' | cut -d'"' -f4)
        echo "$id" >>stops
        change "$id" exited 137 die
        exit ;;
    esac
    if [ -e "wait-$service" ]; then
      echo " Image $service Pulling" >&2
      while [ -e "wait-$service" ]; do sleep 0.02; done
      echo " Image $service Pulled" >&2
    fi
    [ ! -e "fail-$service" ] || fail "fail-$service"
    # One that is there is left as it is.
    if grep -qF "service\\":\\"$service\\"" containers; then exit; fi
    [ -e "up-$service" ] || { echo "no such service: $service" >&2; exit 1; }
    lock
    cat "up-$service" >>containers
    echo '"start"' >>events
    rmdir lock
    once "$service" "$(grep -o '"id":"[0-9a-f]*"' "up-$service" | cut -d'"' -f4)" ;;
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
  /** Whole paths, for others than `compose.yaml`. */
  files?: string[]
  composeProject?: string
  status?: 'running' | 'exited' | 'restarting' | 'paused'
  exitCode?: number
  health?: 'starting' | 'healthy' | 'unhealthy'
  port?: number
  cpu?: number
  log?: string
}

const idOf = (number: number) => number.toString(16).padStart(64, '0')

export class FakeDocker {
  private readonly dir: string

  constructor(home: string) {
    this.dir = join(home, 'docker')
    mkdirSync(this.dir)
    writeFileSync(join(home, 'bin/docker'), PROGRAM)
    chmodSync(join(home, 'bin/docker'), 0o755)
    for (const name of ['containers', 'events', 'stats', 'calls', 'stops']) writeFileSync(join(this.dir, name), '')
    this.write('config', '{}')
  }

  /** In the place of all that there were, and tells it. */
  set(containers: FakeContainer[]): void {
    this.write('containers', this.linesOf(containers, 1).join(''))
    this.write('stats', this.statsOf(containers, 1))
    appendFileSync(join(this.dir, 'events'), '"start"\n')
  }

  /** What Compose can create, in the files that say so. */
  offer(containers: FakeContainer[]): void {
    this.linesOf(containers, 100).forEach((line, index) => this.write(`up-${containers[index]!.service}`, line))
    appendFileSync(join(this.dir, 'stats'), this.statsOf(containers, 100))
  }

  private statsOf(containers: FakeContainer[], first: number): string {
    const lines = containers.map(({ cpu = 1 }, index) =>
      JSON.stringify({ Container: idOf(index + first), CPUPerc: `${cpu}%`, MemUsage: '64MiB / 15GiB' })
    )
    return lines.map((line) => `${line}\n`).join('')
  }

  private linesOf(containers: FakeContainer[], first: number): string[] {
    containers.forEach(({ service, log = `${service} pronto` }, index) => this.write(`log-${idOf(index + first)}`, `${log}\n`))
    return containers.map((each, index) => {
      const { service, folder, files = [join(folder, 'compose.yaml')], composeProject = 'infra', status = 'running', exitCode = 0, health, port } = each
      const line = JSON.stringify({
        id: idOf(index + first),
        created: '2026-12-21T21:19:12.77019515Z',
        state: { Status: status, ExitCode: exitCode, Pid: 0, ...(health && { Health: { Status: health, Log: [] } }) },
        labels: {
          'com.docker.compose.project': composeProject,
          'com.docker.compose.service': service,
          'com.docker.compose.container-number': '1',
          'com.docker.compose.oneoff': 'False',
          'com.docker.compose.project.working_dir': folder,
          'com.docker.compose.project.config_files': files.join(',')
        },
        ports: port === undefined ? {} : { '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: String(port) }] }
      })
      return `${line}\n`
    })
  }

  /** At once. `slow` holds the actions up, `refuse` makes them fail with its text, and `down` is Docker stopped. */
  write(name: string, text = ''): void {
    writeFileSync(join(this.dir, 'new'), text)
    renameSync(join(this.dir, 'new'), join(this.dir, name))
  }

  remove(name: string): void {
    rmSync(join(this.dir, name))
  }

  /** The ones that made Compose create something, without its rehearsals. */
  ups(): string[] {
    return this.calls('compose').filter((call) => call.includes(' up ') && !call.includes(' --dry-run '))
  }

  /** The ones that begin with this. */
  calls(start: string): string[] {
    const path = join(this.dir, 'calls')
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf8').split('\n').filter((call) => call.startsWith(start))
  }
}
