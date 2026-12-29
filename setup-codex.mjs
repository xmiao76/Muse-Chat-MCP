import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { parse, stringify } from 'smol-toml'

const { values } = parseArgs({
  options: { print: { type: 'boolean' }, edge: { type: 'boolean' } },
})
const channel = values.edge ? 'msedge' : 'chrome'
const server = fileURLToPath(new URL('./muse-server.mjs', import.meta.url))
const entry = {
  command: process.execPath,
  args: [server],
  tool_timeout_sec: 960,
  env: {
    MUSE_CHANNEL: channel,
    MUSE_PROFILE_DIR: join(homedir(), '.codex-muse-connector', channel),
    MUSE_SHIM_PORT: '0',
  },
}
const snippet = stringify({ mcp_servers: { muse: entry } }).trimEnd() + '\n'

function install() {
  const home = resolve(process.env.CODEX_HOME || join(homedir(), '.codex'))
  const config = join(home, 'config.toml')
  let current = ''
  try {
    current = readFileSync(config, 'utf8').replace(/^\uFEFF/, '')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  // Validate both documents, but never reserialize unrelated settings or comments.
  const servers = parse(current).mcp_servers
  if (servers !== undefined && (typeof servers !== 'object' || Array.isArray(servers))) {
    throw new Error('Expected an MCP server table')
  }
  if (servers && Object.hasOwn(servers, 'muse')) {
    console.log('Muse already has an entry in ' + config + '. No changes made.')
    console.log('To see the settings for this checkout, run node setup-codex.mjs --print')
    return
  }
  const addition = ((current ? '\n\n' : '') + snippet).replaceAll('\n', current.includes('\r\n') ? '\r\n' : '\n')
  const result = parse(current + addition)
  if (result.mcp_servers?.muse?.args?.[0] !== server) throw new Error('Invalid Muse entry')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  appendFileSync(config, addition, { mode: 0o600 })
  console.log('Registered Muse in ' + config + ' using ' + channel + '.')
  console.log('Restart Codex and ask it to call muse_login. Sign in when the browser opens.')
}

if (values.print) {
  process.stdout.write(snippet)
} else {
  try {
    install()
  } catch (error) {
    // Parser diagnostics can contain private lines from config.toml.
    console.error('Could not install Muse. Check config.toml and directory permissions' +
      (error.code ? ' (' + error.code + ')' : '') + '.')
    console.error('Use node setup-codex.mjs --print to review the entry for manual setup.')
    process.exitCode = 1
  }
}
