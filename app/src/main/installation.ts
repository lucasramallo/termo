// Notices a newer app installed over the one that is running. The installer
// puts it at the same path, and moves away the one whose files are in use here.

import { statSync } from 'node:fs'

/** Between two looks at an installation that is not the same as before. */
const SETTLE_MS = 1000

export class Installation {
  /** Whether a whole installation, other than the one running, is in its place. */
  replaced = false

  private readonly files: string[]
  private readonly settleMs: number
  private readonly original: string | undefined
  private checking: Promise<boolean> | undefined

  /** `files` are the ones that change with a version. */
  constructor(files: string[], settleMs = SETTLE_MS) {
    this.files = files
    this.settleMs = settleMs
    this.original = this.look()
  }

  /** Looks again. It takes a moment only if there is something new, which may still be on its way. */
  check(): Promise<boolean> {
    this.checking ??= this.compare().finally(() => (this.checking = undefined))
    return this.checking
  }

  private async compare(): Promise<boolean> {
    const found = this.look()
    if (this.original === undefined || found === undefined || found === this.original) return (this.replaced = false)
    await new Promise((resolve) => setTimeout(resolve, this.settleMs))
    // If it is still changing, a later check will tell.
    return (this.replaced = this.look() === found)
  }

  /** Sizes and times, which the installer keeps: the same package installed again is not another version. */
  private look(): string | undefined {
    // Electron would answer for what is inside of an `.asar`. Nothing else runs
    // before it is back, since nothing here waits.
    const { noAsar } = process
    process.noAsar = true
    try {
      return this.files
        .map((file) => {
          const { size, mtimeNs } = statSync(file, { bigint: true })
          if (size === 0n) throw new Error('not written yet')
          return `${size} ${mtimeNs}`
        })
        .join('\n')
    } catch {
      // Missing, or between two versions.
      return undefined
    } finally {
      process.noAsar = noAsar
    }
  }
}
