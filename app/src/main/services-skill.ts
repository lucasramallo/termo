// The skill that teaches an agent to leave to Termo what has to keep running.
// Its description is in the context of every session, also outside of Termo.

import type { AgentName } from '../shared/protocol'

/**
 * Codex, since 0.176, shows the model only the name of a skill, so there the
 * name has to tell what it is for. The one of the plugin comes before it.
 */
export const SKILL_NAMES: Record<AgentName, string> = { claude: 'termo-services', codex: 'run-servers-and-workers' }

/** Codex may block the socket of the engine. */
const SANDBOX = `
If a \`service\` command cannot connect because of the sandbox, ask for permission to run it outside of it. If that is refused, work as usual.
`

export const servicesSkill = (agent: AgentName) => `---
name: ${SKILL_NAMES[agent]}
description: Run servers, workers, databases or whole systems that must keep running (dev servers, APIs, queues, "sobe o projeto", "start the app"). Use it INSTEAD of background shell commands whenever TERMO_HOOK is set.
---

# Services in Termo

Termo is the terminal around this session. It keeps programs running after the session ends, and shows their state and logs to the person. Answer the person in their language.

## Steps

1. Run \`test -n "$TERMO_HOOK" && "$TERMO_HOOK" service list\`. If TERMO_HOOK is not set, automatic services are off, or the command does not exist, forget this skill and work as usual.
2. Prepare the project as usual: dependencies, \`.env\`, builds.
3. Send everything that is not running yet in ONE request:

\`\`\`sh
"$TERMO_HOOK" service apply <<'JSON'
{
  "environment": "Shop",
  "containers": [
    { "name": "postgres", "folder": "/home/ana/shop" }
  ],
  "services": [
    { "name": "api", "folder": "/home/ana/shop/api", "command": "npm run dev", "port": 3000, "needs": ["postgres"] },
    { "name": "worker", "folder": "/home/ana/shop/api", "command": "npm run worker", "needs": ["postgres"] }
  ]
}
JSON
\`\`\`

4. The person is asked to authorize it, and then it starts. While the answer is \`{"pending": "<id>"}\`, run \`"$TERMO_HOOK" service wait <id>\`.
5. Check with \`service list\`, and read \`service logs <name>\` if something fails. Then run what needs them, such as migrations.

Later, use \`service start\`, \`stop\` or \`restart\` with a name. To change a command, send it again with \`apply\`.
${agent === 'codex' ? SANDBOX : ''}
## The request

- \`environment\`: the name of the system. Leave it out for a single service.
- \`services\`: \`command\` stays in the foreground: no \`&\`, \`nohup\` or \`-d\`. Give the \`port\` that it opens, if you know it.
- \`containers\`: databases and whatever else comes from a compose file, never a \`docker compose up\` command. \`name\` is the one of the service in the file. Add \`files\`, a list of absolute paths, only if the compose file is not the default one of the folder.
- \`folder\`: always absolute.
- \`needs\`: names in this request that have to be ready first.

## Rules

- Never put a password or a token in a command. Leave it in the \`.env\` of the project.
- If the person refuses, tell them what will not run and stop there. Do not start it in a background shell instead.
- Never try to remove a service, a container or an environment: only the person does.
- Tests, builds, migrations and anything else that ends are not services.
`
