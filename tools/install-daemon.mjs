/**
 * Install the WorkBuddy proxy as a launchd agent.
 *
 * The proxy has to outlive MiniMax Code: the host starts and stops the
 * plugin's MCP server with its own lifecycle, and a provider whose base URL
 * points at a dead port fails every request.
 *
 * The agent binds the port the host's configuration already points at, so
 * nothing in `config.yaml` has to change.
 *
 * Usage: node tools/install-daemon.mjs [--uninstall]
 */

import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const label = 'com.workbuddy.proxy'
const plistPath = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`)

if (process.argv.includes('--uninstall')) {
  try {
    execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${label}`], { stdio: 'ignore' })
  } catch {
    // Not loaded.
  }
  try {
    execFileSync('rm', ['-f', plistPath])
  } catch {
    // Nothing to remove.
  }
  console.log('已卸载代理守护进程')
  process.exit(0)
}

/** The port the host's configuration points at, if it says anything yet. */
function configuredPort() {
  try {
    const config = readFileSync(join(homedir(), '.minimax', 'config.yaml'), 'utf8')
    const match = config.match(/^ {2}workbuddy:[\s\S]*?baseURL: http:\/\/127\.0\.0\.1:(\d+)/mu)
    if (match !== null) return Number(match[1])
  } catch {
    // No configuration yet.
  }
  return 18793
}

const port = configuredPort()
const node = process.execPath
const logDir = join(homedir(), '.minimax', 'workbuddy-connect')

const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${label}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node}</string>
    <string>${join(root, 'lib', 'proxy-daemon.mjs')}</string>
    <string>workbuddy</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>WorkingDirectory</key>
  <string>${root}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>WORKBUDDY_CONNECT_HOME</key>
    <string>${logDir}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>${join(logDir, 'proxy.log')}</string>
  <key>StandardErrorPath</key>
  <string>${join(logDir, 'proxy.error.log')}</string>
</dict>
</plist>
`

mkdirSync(dirname(plistPath), { recursive: true })
mkdirSync(logDir, { recursive: true })
writeFileSync(plistPath, plist)
chmodSync(plistPath, 0o644)

// Replace a running agent with the new definition.
try {
  execFileSync('launchctl', ['bootout', `gui/${process.getuid()}/${label}`], { stdio: 'ignore' })
} catch {
  // Not loaded yet.
}
try {
  execFileSync('launchctl', ['bootstrap', `gui/${process.getuid()}`, plistPath], { stdio: 'ignore' })
} catch {
  // Already loaded: restart it with the new definition.
  execFileSync('launchctl', ['kickstart', `-k`, `gui/${process.getuid()}/${label}`], { stdio: 'ignore' })
}

console.log(`已安装并启动代理守护进程：${label}`)
console.log(`  plist: ${plistPath}`)
console.log(`  端口: ${port}（跟随宿主配置）`)
console.log(`  日志: ${join(logDir, 'proxy.log')}`)
