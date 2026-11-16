// Assert ownership and teardown of a CI service without persisting its token URL.
const fs = require('node:fs')
const net = require('node:net')

function readSnapshot(file) {
  const { pid, port } = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port < 3190 || port > 3199) {
    throw Error('CI service must have a positive PID and port in 3190-3199')
  }
  return { pid, port }
}
function exists(pid) {
  try { process.kill(pid, 0); return true } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}
function portOpen(port) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port })
    socket.setTimeout(1000)
    socket.once('connect', () => { socket.destroy(); resolve(true) })
    socket.once('error', error => {
      socket.destroy()
      if (error.code === 'ECONNREFUSED') resolve(false)
      else reject(error)
    })
    socket.once('timeout', () => { socket.destroy(); reject(Error('Port teardown query timed out')) })
  })
}
async function main() {
  const [action, file, destination] = process.argv.slice(2)
  const snapshot = readSnapshot(file)
  if (action === 'capture' && destination) {
    fs.writeFileSync(destination, JSON.stringify(snapshot))
    return
  }
  if (action !== 'stopped') throw Error('Usage: verify-installer-service.cjs capture <record> <snapshot> | stopped <snapshot>')
  const deadline = Date.now() + 15000
  do {
    if (!exists(snapshot.pid) && !await portOpen(snapshot.port)) {
      console.log(`Stopped: PID ${snapshot.pid} absent; port ${snapshot.port} closed`)
      return
    }
    await new Promise(resolve => setTimeout(resolve, 150))
  } while (Date.now() < deadline)
  throw Error(`Service teardown failed for PID ${snapshot.pid}, port ${snapshot.port}; preserve CI logs`)
}
main().catch(error => { console.error(error); process.exitCode = 1 })
