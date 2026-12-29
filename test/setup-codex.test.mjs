import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { parse } from 'smol-toml'

const script = fileURLToPath(new URL('../setup-codex.mjs', import.meta.url))
const server = fileURLToPath(new URL('../muse-server.mjs', import.meta.url))

function sandbox(t) {
  const home = mkdtempSync(join(tmpdir(), 'Muse config test '))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = join(home, 'config.toml')
  const run = (...args) => spawnSync(process.execPath, [script, ...args], {
    cwd: home, env: { ...process.env, CODEX_HOME: home }, encoding: 'utf8',
  })
  return { file, run, read: () => readFileSync(file, 'utf8') }
}

test('preview shows usable Edge settings without creating a config file', t => {
  const { file, run } = sandbox(t)
  const result = run('--edge', '--print')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(file), false)
  const entry = parse(result.stdout).mcp_servers.muse
  assert.equal(entry.env.MUSE_CHANNEL, 'msedge')
  assert.equal(entry.command, process.execPath)
  assert.deepEqual(entry.args, [server])
})

test('setup preserves comments, other servers and an existing Muse entry', t => {
  const { file, run, read } = sandbox(t)
  const original = '# Settings\r\n[mcp_servers.example]\r\ncommand = "example"'
  writeFileSync(file, original)
  assert.equal(run().status, 0)
  const installed = read()
  assert.ok(installed.startsWith(original + '\r\n'))
  assert.equal(parse(installed).mcp_servers.example.command, 'example')
  assert.equal(run('--edge').status, 0)
  assert.equal(read(), installed)
  const custom = '[mcp_servers."muse"]\ncommand = "custom"\n'
  writeFileSync(file, custom)
  assert.equal(run().status, 0)
  assert.equal(read(), custom)
})

test('invalid TOML stays untouched and private', t => {
  const { file, run, read } = sandbox(t)
  const broken = 'setting = "private example'
  writeFileSync(file, broken)
  const result = run()
  assert.notEqual(result.status, 0)
  assert.doesNotMatch(result.stdout + result.stderr, /private example/)
  assert.equal(read(), broken)
})

test('a fresh registration works over MCP stdio from another directory', { timeout: 20000 }, async t => {
  const { run, read } = sandbox(t)
  const result = run()
  assert.equal(result.status, 0, result.stderr)
  const { command, args, env, tool_timeout_sec } = parse(read()).mcp_servers.muse
  assert.equal(tool_timeout_sec, 960)
  assert.equal(env.MUSE_CHANNEL, 'chrome')
  assert.equal(env.MUSE_SHIM_PORT, '0')
  assert.ok(isAbsolute(env.MUSE_PROFILE_DIR))
  const client = new Client({ name: 'muse-setup-test', version: '1.0.0' })
  t.after(() => client.close())
  await client.connect(new StdioClientTransport({ command, args, env: { ...process.env, ...env }, cwd: tmpdir() }))
  assert.equal(client.getServerVersion().version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url))).version)
  const { tools } = await client.listTools()
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'muse_chat', 'muse_chats', 'muse_close', 'muse_dump_dom', 'muse_login', 'muse_media',
    'muse_new_chat', 'muse_open_chat', 'muse_read_chat', 'muse_read_last', 'muse_status', 'muse_wait_video',
  ])
  const response = await client.callTool({ name: 'muse_status', arguments: {} })
  const status = JSON.parse(response.content[0].text)
  assert.equal(status.connectorVersion, client.getServerVersion().version)
  assert.equal(status.browserRunning, false)
  assert.equal(status.profileDir, env.MUSE_PROFILE_DIR)
})
