/** Safe Windows lifecycle entrypoints for package scripts that invoke pnpm by name. */
import fs from 'node:fs'
import path from 'node:path'
export function writeWindowsPnpmShims(installDir) {
  const dir = path.join(installDir, 'shims')
  fs.mkdirSync(dir, { recursive: true })
  for (const name of ['pnpm', 'pnpx']) {
    const candidates = ['mjs', 'cjs'].map(extension => path.join(installDir, 'runtime/node_modules/pnpm/bin', `${name}.${extension}`))
    const entry = candidates.find(file => fs.existsSync(file))
    if (!entry) throw new Error(`Portable ${name} JavaScript entry not found`)
    const relative = path.relative(dir, entry).split(path.sep).join('\\')
    fs.writeFileSync(path.join(dir, `${name}.cmd`), `@echo off\r\nsetlocal DisableDelayedExpansion\r\n@"%~dp0..\\runtime\\node.exe" "%~dp0${relative}" %*\r\n`)
  }
}
