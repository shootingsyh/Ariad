import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { ariadInstallConfigPath } from './config-service.js';

/**
 * On-demand ComfyUI provisioning (owner design, 2026-11-25): ComfyUI is
 * a project capability, not an Ariad install dependency. Ariad itself
 * installs nothing; when a project declares features.comfyui.enabled,
 * project initialize (and the re-runnable `project provision-comfyui`)
 * detects a machine-level ComfyUI MCP environment, registers it in the
 * project's Pi agent dir (pi/mcp.json, the file the session provider
 * reads for the artist role), and smoke-checks the server before
 * reporting success. Detection order: explicit env override, the
 * install config's registered spec, a PATH lookup, then the
 * conventional comfy-official-mcp-env layout. A successful provision
 * from any non-config source records the spec into the install config,
 * so later projects detect deterministically.
 * Update (owner directive, 2026-12-06): provisioning now also VERIFIES
 * the server - the smoke handshake must expose the environment-
 * configuration tools (COMFYUI_CONFIG_TOOLS) the artist uses to
 * research, download and install its own pipelines - and when no
 * environment is found, or the found one fails verification,
 * provisioning INSTALLS (or repairs) the conventional
 * comfy-official-mcp-env itself with uv (comfy-mcp + comfy-cli)
 * instead of only reporting the absence. The ComfyUI application and
 * its models stay the artist's own concern, managed through that MCP.
 */

export const COMFYUI_SERVER_NAME = 'comfyui';
const PRESERVED_PREFIX = 'comfyui-bridge';

function isExecutableFile(path) {
  try { accessSync(path, constants.X_OK); return true; } catch { return existsSync(path); }
}

function specFromParts(command, args, source) {
  if (typeof command !== 'string' || !command) return null;
  const list = Array.isArray(args) ? args.map(String) : [];
  return { command, args: list, exposure: 'direct', source };
}

export function detectComfyMcpServer({
  env = process.env,
  installConfigPath = ariadInstallConfigPath(),
  usersRoot = '/mnt/c/Users',
  pathValue = process.env.PATH ?? '',
} = {}) {
  if (env.ARIAD_COMFY_MCP_COMMAND) {
    let args = [];
    if (env.ARIAD_COMFY_MCP_ARGS) {
      try { args = JSON.parse(env.ARIAD_COMFY_MCP_ARGS); }
      catch { throw new Error('ARIAD_COMFY_MCP_ARGS is not valid JSON'); }
    }
    const spec = specFromParts(env.ARIAD_COMFY_MCP_COMMAND, args, 'env');
    if (spec) return spec;
  }
  try {
    if (existsSync(installConfigPath)) {
      const config = JSON.parse(readFileSync(installConfigPath, 'utf8'));
      const spec = specFromParts(config?.comfyMcp?.command, config?.comfyMcp?.args, 'install-config');
      if (spec) return spec;
    }
  } catch { /* an unreadable install config must not mask other sources */ }
  for (const dir of pathValue.split(':').filter(Boolean)) {
    for (const name of ['comfy-mcp', 'comfy_mcp']) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate)) return specFromParts(candidate, [], 'path');
    }
  }
  if (existsSync(usersRoot)) {
    let users = [];
    try { users = readdirSync(usersRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort(); } catch { users = []; }
    for (const user of users) {
      const base = join(usersRoot, user);
      const runner = join(base, 'comfy-official-mcp-env', 'comfy_mcp_runner.py');
      const python = join(base, 'AppData', 'Roaming', 'uv', 'python', 'cpython-3.11-windows-x86_64-none', 'python.exe');
      if (existsSync(runner) && existsSync(python)) {
        return specFromParts(python, [`C:\\Users\\${user}\\comfy-official-mcp-env\\comfy_mcp_runner.py`], 'scan:comfy-official-mcp-env');
      }
    }
  }
  return null;
}

export function registerComfyMcpInInstallConfig(spec, installConfigPath = ariadInstallConfigPath()) {
  let config = {};
  if (existsSync(installConfigPath)) {
    try { config = JSON.parse(readFileSync(installConfigPath, 'utf8')); } catch { config = {}; }
  }
  config.comfyMcp = { command: spec.command, args: spec.args };
  mkdirSync(dirname(installConfigPath), { recursive: true });
  const temporary = `${installConfigPath}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  renameSync(temporary, installConfigPath);
  return installConfigPath;
}

export function mergeComfyuiServer(existingConfig, spec, serverName = COMFYUI_SERVER_NAME) {
  const config = (existingConfig && typeof existingConfig === 'object') ? existingConfig : {};
  const servers = { ...(config.mcpServers ?? {}) };
  const entry = { command: spec.command, args: spec.args, exposure: spec.exposure ?? 'direct' };
  let preservedAs = null;
  const current = servers[serverName];
  const same = current && current.command === entry.command
    && JSON.stringify(current.args ?? []) === JSON.stringify(entry.args);
  if (current && !same) {
    let candidate = PRESERVED_PREFIX;
    let n = 2;
    while (servers[candidate]) { candidate = `${PRESERVED_PREFIX}-${n}`; n += 1; }
    servers[candidate] = current;
    preservedAs = candidate;
  }
  servers[serverName] = entry;
  return { config: { ...config, mcpServers: servers }, preservedAs, changed: !same };
}

export function writeProjectMcpConfig(piDir, spec) {
  const path = join(piDir, 'mcp.json');
  let existing = null;
  if (existsSync(path)) {
    try { existing = JSON.parse(readFileSync(path, 'utf8')); }
    catch (error) { throw new Error(`COMFYUI_MCP_CONFIG_INVALID: ${path}: ${error.message}`); }
  }
  const { config, preservedAs, changed } = mergeComfyuiServer(existing, spec);
  mkdirSync(piDir, { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n');
  renameSync(temporary, path);
  return { path, preservedAs, changed, servers: Object.keys(config.mcpServers) };
}

export function smokeComfyMcpServer(spec, { timeoutMs = 30000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawn(spec.command, spec.args ?? [], { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      rejectPromise(new Error(`COMFYUI_MCP_SMOKE_FAILED: spawn: ${error.message}`));
      return;
    }
    let buffer = '';
    let stderrTail = '';
    let settled = false;
    const waiters = new Map();
    let seq = 0;
    const fail = (message) => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      rejectPromise(new Error(`COMFYUI_MCP_SMOKE_FAILED: ${message}${stderrTail ? ` (stderr: ${stderrTail.slice(-300)})` : ''}`));
    };
    const timer = setTimeout(() => fail(`no tools/list response within ${timeoutMs}ms`), timeoutMs);
    child.on('error', error => { clearTimeout(timer); fail(`spawn: ${error.message}`); });
    child.stderr.on('data', chunk => { stderrTail = (stderrTail + chunk.toString()).slice(-1200); });
    child.stdout.on('data', chunk => {
      buffer += chunk.toString();
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id && waiters.has(msg.id)) { const done = waiters.get(msg.id); waiters.delete(msg.id); done(msg); }
      }
    });
    const send = (method, params) => new Promise(done => {
      seq += 1;
      waiters.set(seq, done);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: seq, method, params }) + '\n');
    });
    (async () => {
      const init = await send('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'ariad-provisioning', version: '1' },
      });
      if (settled) return;
      if (init.error) { clearTimeout(timer); fail(`initialize: ${JSON.stringify(init.error).slice(0, 200)}`); return; }
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const listed = await send('tools/list', {});
      if (settled) return;
      clearTimeout(timer);
      const toolNames = (listed.result?.tools ?? []).map(tool => tool.name).filter(Boolean);
      if (!toolNames.length) { fail('tools/list returned no tools'); return; }
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      resolvePromise({ serverName: init.result?.serverInfo?.name ?? null, toolNames });
    })().catch(error => { clearTimeout(timer); fail(error.message); });
  });
}

export const COMFYUI_CONFIG_TOOLS = ['search_models', 'download_model', 'install_node', 'update_comfyui'];

export async function verifyComfyMcpServer(spec, { timeoutMs = 30000 } = {}) {
  const smokeResult = await smokeComfyMcpServer(spec, { timeoutMs });
  const missing = COMFYUI_CONFIG_TOOLS.filter(name => !smokeResult.toolNames.includes(name));
  if (missing.length) {
    throw new Error(`COMFYUI_MCP_VERIFY_FAILED: server (${spec.command}) does not expose the environment-configuration tools: ${missing.join(', ')}`);
  }
  return { ...smokeResult, configTools: [...COMFYUI_CONFIG_TOOLS] };
}

function runProcess(command, args, { timeoutMs = 600000 } = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    let child;
    try {
      child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      rejectPromise(new Error(`COMFYUI_MCP_INSTALL_FAILED: spawn ${command}: ${error.message}`));
      return;
    }
    let out = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      rejectPromise(new Error(`COMFYUI_MCP_INSTALL_FAILED: ${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(new Error(`COMFYUI_MCP_INSTALL_FAILED: ${command}: ${error.message}`));
    });
    child.stdout.on('data', chunk => { out = (out + chunk.toString()).slice(-2000); });
    child.stderr.on('data', chunk => { out = (out + chunk.toString()).slice(-2000); });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolvePromise({ output: out });
      else rejectPromise(new Error(`COMFYUI_MCP_INSTALL_FAILED: ${command} exited ${code}: ${out.slice(-500)}`));
    });
  });
}

function resolveComfyInstallUser(usersRoot) {
  if (!existsSync(usersRoot)) return null;
  let users = [];
  try { users = readdirSync(usersRoot, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort(); } catch { return null; }
  const qualifies = user => existsSync(join(usersRoot, user, '.local', 'bin', 'uv.exe'))
    || existsSync(join(usersRoot, user, 'AppData', 'Roaming', 'uv'));
  const withEnv = users.filter(user => qualifies(user) && existsSync(join(usersRoot, user, 'comfy-official-mcp-env')));
  if (withEnv.length) return withEnv[0];
  const any = users.filter(qualifies);
  return any.length ? any[0] : null;
}

export async function installComfyMcpEnv({
  usersRoot = '/mnt/c/Users',
  run = runProcess,
  timeoutMs = 600000,
} = {}) {
  const user = resolveComfyInstallUser(usersRoot);
  if (!user) {
    throw new Error(`COMFYUI_MCP_INSTALL_UNAVAILABLE: no Windows user under ${usersRoot} has uv installed (.local\\bin\\uv.exe or AppData\\Roaming\\uv); install uv for the user first, then re-run provision`);
  }
  const userHomeWsl = join(usersRoot, user);
  const userHomeWin = `C:\\Users\\${user}`;
  const envDirWsl = join(userHomeWsl, 'comfy-official-mcp-env');
  const envDirWin = `${userHomeWin}\\comfy-official-mcp-env`;
  const uvExe = join(userHomeWsl, '.local', 'bin', 'uv.exe');
  const venvPythonWin = `${envDirWin}\\Scripts\\python.exe`;
  if (!existsSync(join(envDirWsl, 'Scripts', 'python.exe'))) {
    await run(uvExe, ['venv', '--python', '3.11', envDirWin], { timeoutMs });
  }
  await run(uvExe, ['pip', 'install', '--python', venvPythonWin, 'comfy-mcp', 'comfy-cli'], { timeoutMs });
  const uvPythonRoot = join(userHomeWsl, 'AppData', 'Roaming', 'uv', 'python');
  let basePythonDir = null;
  try {
    basePythonDir = readdirSync(uvPythonRoot, { withFileTypes: true })
      .filter(e => e.isDirectory() && /^cpython-3\.11/.test(e.name))
      .map(e => e.name).sort()[0] ?? null;
  } catch { basePythonDir = null; }
  if (!basePythonDir) {
    throw new Error('COMFYUI_MCP_INSTALL_FAILED: uv CPython 3.11 base interpreter not found after venv creation');
  }
  const basePythonWin = `${userHomeWin}\\AppData\\Roaming\\uv\\python\\${basePythonDir}\\python.exe`;
  mkdirSync(envDirWsl, { recursive: true });
  writeFileSync(join(envDirWsl, 'comfy_mcp_runner.py'), [
    'import os, site, sys',
    `os.environ['COMFY_BIN'] = r'${envDirWin}\\comfy-shim.cmd'`,
    `site.addsitedir(r'${envDirWin}\\Lib\\site-packages')`,
    'from comfy_mcp.server import main',
    "if __name__ == '__main__':",
    '    main()',
    '',
  ].join('\n'));
  writeFileSync(join(envDirWsl, 'comfy_shim.py'), [
    'import site, sys',
    `site.addsitedir(r'${envDirWin}\\Lib\\site-packages')`,
    'from comfy_cli.__main__ import main',
    "if __name__ == '__main__':",
    '    sys.exit(main())',
    '',
  ].join('\n'));
  writeFileSync(join(envDirWsl, 'comfy-shim.cmd'), `@echo off\n"${basePythonWin}" "${envDirWin}\\comfy_shim.py" %*\n`);
  return { command: basePythonWin, args: [`${envDirWin}\\comfy_mcp_runner.py`], exposure: 'direct', source: 'installed' };
}

export async function provisionProjectComfyui({
  workspace,
  spec = null,
  smoke = true,
  install = true,
  installer = installComfyMcpEnv,
  installConfigPath = ariadInstallConfigPath(),
  detectOptions = {},
  installOptions = {},
} = {}) {
  if (!workspace) throw new Error('workspace is required');
  let candidate = spec ?? detectComfyMcpServer({ installConfigPath, ...detectOptions });
  let installed = false;
  let smokeResult = null;
  if (candidate && smoke) {
    try {
      smokeResult = await verifyComfyMcpServer(candidate);
    } catch (error) {
      if (spec || !install) throw error;
      candidate = null; // a detected environment that fails verification is repaired by installing
    }
  }
  if (!candidate) {
    if (!install) {
      throw new Error(
        'COMFYUI_MCP_NOT_DETECTED: this project declares the comfyui capability but no ComfyUI MCP environment was found on this machine '
        + '(looked at ARIAD_COMFY_MCP_COMMAND, the install config, PATH, and the conventional comfy-official-mcp-env layout), '
        + 'and installation is disabled for this call. Re-run with installation enabled: ariad project provision-comfyui <name>',
      );
    }
    candidate = await installer({ ...installOptions });
    installed = true;
    if (smoke) smokeResult = await verifyComfyMcpServer(candidate);
  }
  const piDir = join(workspace, '.ariad', 'pi');
  const written = writeProjectMcpConfig(piDir, candidate);
  let registeredInInstallConfig = false;
  if (candidate.source && candidate.source !== 'install-config') {
    try { registerComfyMcpInInstallConfig(candidate, installConfigPath); registeredInInstallConfig = true; } catch { /* registration is a cache, never the deliverable */ }
  }
  return {
    provisioned: true,
    serverName: COMFYUI_SERVER_NAME,
    source: candidate.source ?? 'explicit',
    command: candidate.command,
    args: candidate.args,
    mcpConfigPath: written.path,
    configChanged: written.changed,
    preservedAs: written.preservedAs,
    servers: written.servers,
    registeredInInstallConfig,
    installed,
    smoke: smokeResult ? { serverName: smokeResult.serverName, toolCount: smokeResult.toolNames.length, toolNames: smokeResult.toolNames } : null,
  };
}
