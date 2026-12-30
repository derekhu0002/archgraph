'use strict';

// `npx archgraph-argo modeler` CLI: zero-config local web service backed by the
// workspace .qea model (the only data source).

const path = require('node:path');
const { spawn } = require('node:child_process');

const { resolveQeaTarget, assertQeaModel, loadModelerSchema } = require('./modeler-qea.js');
const { createModelerService, DEFAULT_HOST, DEFAULT_PORT } = require('./modeler-service.js');

const USAGE = `Usage: archgraph-argo modeler [options]

Start the local ArchGraph modeler web service using a workspace .qea model as
the single data source (EA-compatible SQLite working model).

Options:
  --workspace <dir>   Workspace root directory (default: current directory)
  --qea <file>        Explicit .qea model file (inside or outside the workspace)
  --port <n>          Local HTTP port (default: ${DEFAULT_PORT}, 0 = ephemeral)
  --host <host>       Bind address (default: ${DEFAULT_HOST})
  --choose            Start with the project picker and no default database
  --no-open           Do not open the browser automatically
  -h, --help          Show this help

.qea target resolution matches argo-init: --qea > ARGO_EA_QEA (existing file)
> the single *.qea at the workspace root. Missing/ambiguous targets fail with a
clear error and never modify the model file.
`;

function parseModelerArgs(argv = []) {
  const parsed = {
    workspace: process.cwd(),
    qea: undefined,
    port: undefined,
    host: DEFAULT_HOST,
    noOpen: false,
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
    } else if (arg === '--choose') {
      parsed.choose = true;
    } else if (arg === '--no-open') {
      parsed.noOpen = true;
    } else if (arg === '--workspace' || arg === '-w') {
      const value = argv[++index];
      if (!value) throw new Error('--workspace requires a directory path');
      parsed.workspace = path.resolve(value);
    } else if (arg === '--qea') {
      const value = argv[++index];
      if (!value) throw new Error('--qea requires a .qea file path');
      parsed.qea = value;
    } else if (arg === '--port' || arg === '-p') {
      const value = argv[++index];
      if (value === undefined || value === '') throw new Error('--port requires a number');
      const port = Number(value);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid --port value: ${value}`);
      parsed.port = port;
    } else if (arg === '--host') {
      const value = argv[++index];
      if (!value) throw new Error('--host requires an address');
      parsed.host = value;
    } else {
      throw new Error(`unknown modeler option: ${arg}`);
    }
  }
  parsed.workspace = path.resolve(parsed.workspace);
  return parsed;
}

function openBrowser(url) {
  try {
    let command;
    let args;
    if (process.platform === 'win32') {
      command = 'cmd';
      args = ['/c', 'start', '', url];
    } else if (process.platform === 'darwin') {
      command = 'open';
      args = [url];
    } else {
      command = 'xdg-open';
      args = [url];
    }
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

async function startModeler(argv = [], options = {}) {
  const parsed = parseModelerArgs(argv);
  if (!argv.length && !options.qea && !options.workspaceRoot) parsed.choose = true;
  if (parsed.help) return { help: true, usage: USAGE };
  const workspaceRoot = path.resolve(options.workspaceRoot || parsed.workspace);
  if (parsed.choose && parsed.qea) throw new Error('--choose cannot be combined with --qea');
  const target = parsed.choose ? { source:'picker', qeaPath:null } : resolveQeaTarget({
    workspaceRoot,
    qea: parsed.qea !== undefined ? parsed.qea : options.qea,
    env: options.env || process.env,
  });
  if (!parsed.choose) assertQeaModel(target.qeaPath);
  const context = parsed.choose ? null : options.context || loadModelerSchema(workspaceRoot,{multiple:true});
  const service = createModelerService({
    workspaceRoot,
    choose: parsed.choose,
    qeaPath: target.qeaPath,
    source: target.source,
    host: parsed.host,
    port: parsed.port !== undefined ? parsed.port : options.port,
    context,
    staticDir: options.staticDir,
    lockOptions: options.lockOptions,
  });
  const address = await service.start();
  const url = `http://${address.host}:${address.port}/`;
  return { help: false, parsed, workspaceRoot, target, service, address, url, schema: context };
}

async function runModeler(argv = [], options = {}) {
  let started;
  try {
    started = await startModeler(argv, options);
  } catch (error) {
    const action = error && error.action ? `\nHint: ${error.action}` : '';
    process.stderr.write(`modeler 启动失败: ${error && error.message ? error.message : error}${action}\n`);
    process.exitCode = 1;
    return null;
  }
  if (started.help) {
    process.stdout.write(USAGE);
    return started;
  }
  const { service, address, url, target, schema } = started;
  process.stdout.write(
    `ArchGraph modeler 已启动: ${url}\n`
    + (schema ? `数据源 (.qea): ${target.qeaPath} (source=${target.source})\n`
    + `工作区 schema: ${schema.language}\n` : `请选择项目\n`),
  );
  if (!started.parsed.noOpen && options.openBrowser !== false) openBrowser(url);
  if (options.wait === false) return started;

  await new Promise((resolve) => {
    let stopping = false;
    const shutdown = async () => {
      if (stopping) return;
      stopping = true;
      process.removeListener('SIGINT', shutdown);
      process.removeListener('SIGTERM', shutdown);
      try { await service.stop(); } catch { /* ignore */ }
      resolve();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    if (service.server && typeof service.server.once === 'function') {
      service.server.once('close', resolve);
    }
    if (options.signal) options.signal.addEventListener('abort', shutdown, { once: true });
  });
  return started;
}

module.exports = {
  USAGE,
  parseModelerArgs,
  openBrowser,
  startModeler,
  runModeler,
};

if (require.main === module) {
  runModeler(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`modeler 启动失败: ${error && error.message ? error.message : error}\n`);
    process.exitCode = 1;
  });
}
