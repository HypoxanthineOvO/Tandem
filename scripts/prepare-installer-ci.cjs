// Materialize native Core and plugin releases for the installer integration job.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

async function main() {
  const target = process.env.TARGET
  if (!['linux-x64', 'darwin-arm64', 'darwin-x64', 'win32-x64'].includes(target) || !process.env.RUNNER_TEMP) {
    throw Error('TARGET and RUNNER_TEMP must identify an installer CI fixture')
  }
  const directory = path.join(process.env.RUNNER_TEMP, 'tandem-ci-artifacts')
  fs.mkdirSync(directory, { recursive: true })
  const manifest = JSON.parse(fs.readFileSync('manifest.lock.json', 'utf8'))
  for (const component of manifest.components) {
    if (component.kind === 'core') {
      const artifact = `tandem-core-0.1.0-${target}.tar.gz`
      const source = path.join('.ci-core', 'artifacts', artifact)
      fs.copyFileSync(source, path.join(directory, artifact))
      component.platformArtifacts = {
        [target]: {
          artifact,
          sha256: crypto.createHash('sha256').update(fs.readFileSync(source)).digest('hex'),
          url: component.url,
        },
      }
    } else {
      const response = await fetch(component.url)
      if (!response.ok) throw Error(`${component.url}: ${response.status}`)
      fs.writeFileSync(path.join(directory, component.artifact), Buffer.from(await response.arrayBuffer()))
    }
  }
  fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest))
}
main().catch(error => { console.error(error); process.exitCode = 1 })
