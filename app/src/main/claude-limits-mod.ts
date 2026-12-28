// The module of the plugin for Claude Code that tells the engine the limits of
// the person's plan. It runs inside Claude Code, which calls it after each
// answer, and has no access to Node: only to what `$` offers.

/** Its path in the plugin, relative to `hooks/hooks.json`. */
export const LIMITS_MODULE = './limits.js'

/**
 * Only the limits leave Claude Code, although the event has more. They go after
 * every answer, even when nothing moved, so that their age is right. A `termod`
 * from before this command prints its usage and exits, which changes nothing.
 */
export const LIMITS_SOURCE = `// Envia ao Termo os limites do plano. Fora do Termo, não faz nada.
export function register(on) {
  on('session.measure', async ($, e, next) => {
    const result = await next(e)
    try {
      const termod = await $.env.get('TERMO_HOOK')
      if (termod && e.rateLimits.length > 0) {
        const stdin = JSON.stringify(e.rateLimits)
        await $.process.run([termod, 'limits', 'claude'], { stdin, timeoutMs: 1000 })
      }
    } catch {
      // Um aviso perdido não pode atrapalhar o Claude Code.
    }
    return result
  })
}
`
