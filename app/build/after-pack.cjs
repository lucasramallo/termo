// The demo app that comes with Electron is of no use in the package.
const { rmSync } = require('node:fs')
const { join } = require('node:path')

exports.default = async ({ appOutDir, electronPlatformName }) => {
  if (electronPlatformName === 'linux') rmSync(join(appOutDir, 'resources', 'default_app.asar'), { force: true })
}
