/** Sanitize local launch tokens before publishing CI output or failure logs. */
const fs = require('node:fs')
const path = require('node:path')
function redact(text) {
  return String(text).replace(/([?&]token=)[^&\s"'<>]+/giu, '$1<redacted>')
}
module.exports = { redact }
if (require.main === module) {
  if (process.argv[2] === '--failure-logs') {
    const root = path.resolve(process.argv[3]), out = path.resolve(process.argv[4])
    fs.mkdirSync(out, { recursive: true })
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^tandem-ci-[a-z0-9]+$/iu.test(entry.name)) continue
      const fixture = path.join(root, entry.name)
      if (fixture === out) continue
      function visit(dir) {
        for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
          const file = path.join(dir, item.name)
          if (item.isDirectory()) { if (!['node_modules', 'core', 'home', 'runtime', 'system-bin', 'downloads'].includes(item.name)) visit(file) }
          else if (item.isFile() && (item.name === 'web.log' && path.basename(dir) === 'state' || item.name === 'last-service.json' && dir === fixture)) {
            const target = path.join(out, entry.name, path.relative(fixture, file))
            fs.mkdirSync(path.dirname(target), { recursive: true })
            fs.writeFileSync(target, redact(fs.readFileSync(file, 'utf8')))
          }
        }
      }
      visit(fixture)
    }
  } else {
    let input = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => { input += chunk })
    process.stdin.on('end', () => process.stdout.write(redact(input)))
  }
}
