// Lets plain Node, which strips types, follow the imports without extension.
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, nextResolve) {
    const relative = specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier)
    return nextResolve(relative ? `${specifier}.ts` : specifier, context)
  }
})
