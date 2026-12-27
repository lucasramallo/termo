import { defineConfig } from 'electron-vite'

export default defineConfig({
  main: {},
  preload: {
    build: {
      // A sandboxed preload must be CommonJS, even though the package is ESM.
      rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } }
    }
  },
  renderer: {
    build: {
      // The CSP refuses the data: URLs that small fonts would become.
      assetsInlineLimit: 0
    }
  }
})
