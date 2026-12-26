'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'install-argo.ps1');

const ENV_KEYS = [
  'ARGO_EMBEDDING_BASE_URL',
  'ARGO_EMBEDDING_MODEL',
  'ARGO_EMBEDDING_PROVIDER',
  'ARGO_EMBEDDING_MODEL_VERSION',
  'ARGO_EMBEDDING_DIMENSIONS',
  'ARGO_NEO4J_DATABASE_URL',
  'ARGO_NEO4J_DATABASE_USERNAME',
  'ARGO_NEO4J_DATABASE_PASSWORD',
  'QWEN_KEY',
  'ARGO_LIVE_PROVIDER_E2E',
  'ARGO_W31_LIVE_MUTATION_VECTOR_E2E',
];

function buildInstallArgs(opts) {
  return [
    '-NoProfile',
    '-ExecutionPolicy', 'Bypass',
    '-File', SCRIPT,
    '-ArgoRoot', opts.argoRoot,
    '-SkillsRoot', opts.skillsRoot,
    '-PromptsRoot', opts.promptsRoot,
    '-McpPath', opts.mcpPath,
    '-CursorSkillsRoot', opts.cursorSkillsRoot,
    '-CursorMcpPath', opts.cursorMcpPath,
    '-CursorMcpBridgesRoot', opts.cursorMcpBridgesRoot,
    '-CursorRulesRoot', opts.cursorRulesRoot,
    '-OpenCodeSkillsRoot', opts.openCodeSkillsRoot,
    '-OpenCodeAgentsPath', opts.openCodeAgentsPath,
    '-OpenCodeConfigPath', opts.openCodeConfigPath,
    '-CopilotAgentsRoot', opts.copilotAgentsRoot,
    '-CursorAgentsRoot', opts.cursorAgentsRoot,
    '-OpenCodeAgentsRoot', opts.openCodeAgentsRoot,
    '-PluginsRoot', opts.pluginsRoot,
    '-DshHome', opts.dshHome,
    '-OpenClawHome', opts.openClawHome,
    '-OpenClawWorkspace', opts.openClawWorkspace,
    '-SkipOpenClaw',
    '-SkipCodex',
    '-SkipDeps',
    ...(opts.openCodeSystemConfigPath ? ['-OpenCodeSystemConfigPath', opts.openCodeSystemConfigPath] : []),
    ...(opts.skipEnv ? ['-SkipEnv'] : []),
    ...(opts.extraArgs || []),
  ];
}

function hostPaths(tmp) {
  return {
    argoRoot: path.join(tmp, '.argo'),
    skillsRoot: path.join(tmp, '.copilot', 'skills'),
    promptsRoot: path.join(tmp, 'Code', 'User', 'prompts'),
    mcpPath: path.join(tmp, 'vscode', 'mcp.json'),
    cursorSkillsRoot: path.join(tmp, '.cursor', 'skills'),
    cursorMcpPath: path.join(tmp, '.cursor', 'mcp.json'),
    cursorMcpBridgesRoot: path.join(tmp, '.cursor', 'mcp-bridges'),
    openCodeSkillsRoot: path.join(tmp, '.config', 'opencode', 'skills'),
    openCodeAgentsPath: path.join(tmp, '.config', 'opencode', 'AGENTS.md'),
    openCodeConfigPath: path.join(tmp, '.config', 'opencode', 'opencode.json'),
    copilotAgentsRoot: path.join(tmp, '.copilot', 'agents'),
    cursorAgentsRoot: path.join(tmp, '.cursor', 'agents'),
    cursorRulesRoot: path.join(tmp, '.cursor', 'rules'),
    openCodeAgentsRoot: path.join(tmp, '.config', 'opencode', 'agents'),
    pluginsRoot: path.join(tmp, '.argo', 'plugins'),
    dshHome: path.join(tmp, '.dsh'),
    openClawHome: path.join(tmp, '.openclaw'),
    openClawWorkspace: path.join(tmp, '.openclaw', 'workspace'),
  };
}

let resolvedPowerShell = null;
function resolvePowerShell() {
  if (resolvedPowerShell) return resolvedPowerShell;
  const candidates = [
    process.env.ARGO_POWERSHELL,
    process.platform === 'win32' ? 'powershell.exe' : 'pwsh',
    'pwsh',
    'powershell',
    'powershell.exe',
  ].filter(Boolean);
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-NoProfile', '-Command', 'exit 0'], { encoding: 'utf8' });
    if (!probe.error && probe.status === 0) {
      resolvedPowerShell = candidate;
      return candidate;
    }
  }
  resolvedPowerShell = candidates[0];
  return resolvedPowerShell;
}

function runInstall(opts) {
  const spawnOpts = { cwd: ROOT, encoding: 'utf8' };
  if (opts.timeout) {
    spawnOpts.timeout = opts.timeout;
  }
  if (opts.env) {
    spawnOpts.env = { ...process.env, ...opts.env };
  }
  return spawnSync(resolvePowerShell(), buildInstallArgs(opts), spawnOpts);
}

test('install-argo.ps1 deploys toolchain, skill, and rules without secrets or temp', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-install-test-'));
  const paths = hostPaths(tmp);
  const {
    argoRoot, skillsRoot, promptsRoot, mcpPath,
    cursorSkillsRoot, cursorMcpPath, cursorMcpBridgesRoot,
    openCodeSkillsRoot, openCodeAgentsPath, openCodeConfigPath,
    copilotAgentsRoot, cursorAgentsRoot, openCodeAgentsRoot,
    pluginsRoot, cursorRulesRoot,
  } = paths;
  try {
    const result = runInstall({ ...paths, skipEnv: true });
    assert.equal(result.status, 0, `install script exited with ${result.status}: ${result.stderr}`);

    // 1) schema
    assert.ok(fs.existsSync(path.join(argoRoot, 'schema', 'SystemArchitecture.schema.json')));
    // 2) scripts
    assert.ok(fs.existsSync(path.join(argoRoot, 'scripts', 'argo-mcp-server.js')));
    // 2a) the framework agent-cost log ships with the toolchain (background measurement).
    assert.ok(
      fs.existsSync(path.join(argoRoot, 'scripts', 'graph-rag', 'agentCostLog.js')),
      'the consolidated agent-cost log must be deployed with argo/scripts',
    );
    // 2b) defaults (workspace bootstrap templates)
    assert.ok(fs.existsSync(path.join(argoRoot, 'defaults', 'design', 'KG', 'SystemArchitecture.json')));
    assert.ok(fs.existsSync(path.join(argoRoot, 'defaults', 'EA-model-template.qea')));
    // 3) argo-init skill (+ global ea-human-reconcile skill)
    assert.ok(fs.existsSync(path.join(skillsRoot, 'argo-init', 'SKILL.md')));
    assert.ok(fs.existsSync(path.join(skillsRoot, 'ea-human-reconcile', 'SKILL.md')), 'Copilot ea-human-reconcile skill must be deployed');
    assert.ok(!fs.existsSync(path.join(skillsRoot, 'agent-search-diagnosis', 'SKILL.md')), 'Copilot must NOT get the OpenCode-only agent-search-diagnosis skill');
    // 4) global rule
    assert.ok(fs.existsSync(path.join(promptsRoot, 'archgraph.instructions.md')));

    // 5) dependency manifest is deployed so `npm install` can resolve neo4j-driver.
    const manifestPath = path.join(argoRoot, 'package.json');
    assert.ok(fs.existsSync(manifestPath), 'dependency manifest must be deployed');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.ok(manifest.dependencies && manifest.dependencies['neo4j-driver']);

    // 5b) npm package manifest ships the defaults directory.
    const npmManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.ok(Array.isArray(npmManifest.files) && npmManifest.files.includes('argo/defaults'));
    assert.ok(npmManifest.files.includes('argo/agents'), 'npm package must ship the agents directory');
    assert.ok(npmManifest.files.includes('argo/mcp-bridges'), 'npm package must ship the Cursor mcp-bridges');

    // temp stays in the repository, and no .env is written in non-interactive mode.
    assert.ok(!fs.existsSync(path.join(argoRoot, 'temp')), 'temp must not be deployed');
    assert.ok(!fs.existsSync(path.join(argoRoot, '.env')), '.env must only be generated interactively');

    // 6) VS Code (Copilot) MCP config registers the deployed argo server.
    assert.ok(fs.existsSync(mcpPath), 'VS Code MCP config must be written');
    const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    assert.ok(mcp.servers && mcp.servers.argo);
    assert.equal(mcp.servers.argo.type, 'stdio');
    assert.equal(mcp.servers.argo.command, 'node');
    assert.ok(mcp.servers.argo.args[0].endsWith('argo-mcp-server.js'));
    assert.ok(!mcp.servers.argo.cwd, 'cwd must be omitted; workspace is discovered dynamically via MCP roots');
    assert.ok(!mcp.servers.argo.env, 'env must be omitted; workspace is discovered dynamically via MCP roots');
    // 6b) the default remote graph-mcp server is registered next to argo.
    // VS Code mcp.json remote servers use {type: http, url} (not type: remote).
    assert.ok(mcp.servers['graph-mcp'], 'graph-mcp remote must be registered by default in VS Code');
    assert.equal(mcp.servers['graph-mcp'].type, 'http');
    assert.equal(mcp.servers['graph-mcp'].url, 'https://argo.derekworkspacev5.com/mcp');

    // 7) Cursor skill + MCP config.
    assert.ok(fs.existsSync(path.join(cursorSkillsRoot, 'argo-init', 'SKILL.md')), 'Cursor skill must be deployed');
    assert.ok(fs.existsSync(path.join(cursorSkillsRoot, 'ea-human-reconcile', 'SKILL.md')), 'Cursor ea-human-reconcile skill must be deployed');
    assert.ok(fs.existsSync(cursorMcpPath), 'Cursor MCP config must be written');
    const cursorMcp = JSON.parse(fs.readFileSync(cursorMcpPath, 'utf8'));
    assert.ok(cursorMcp.mcpServers && cursorMcp.mcpServers.argo);
    assert.equal(cursorMcp.mcpServers.argo.type, 'stdio');
    assert.equal(cursorMcp.mcpServers.argo.command, 'node');
    assert.ok(cursorMcp.mcpServers.argo.args[0].endsWith('argo-mcp-server.js'));
    assert.ok(!cursorMcp.mcpServers.argo.cwd, 'Cursor cwd must be omitted; per-session workspace is injected via preToolUse hook');
    assert.deepEqual(
      cursorMcp.mcpServers.argo.env,
      { ARGO_WORKSPACE_ROOT_TRUSTED: '1' },
      'Cursor argo MCP server must opt into the trusted sessionWorkspaceRoot channel driven by ~/.cursor/hooks.json',
    );
    const cursorHookScript = path.join(argoRoot, 'scripts', 'cursor-argo-workspace-hook.js');
    assert.ok(fs.existsSync(cursorHookScript), 'Cursor preToolUse workspace hook script must be deployed under ~/.argo/scripts');
    const cursorHooksPath = path.join(path.dirname(cursorMcpPath), 'hooks.json');
    assert.ok(fs.existsSync(cursorHooksPath), 'Cursor user hooks.json must be written next to mcp.json');
    const cursorHooks = JSON.parse(fs.readFileSync(cursorHooksPath, 'utf8'));
    assert.equal(cursorHooks.version, 1, 'Cursor hooks.json must declare schema version 1');
    assert.ok(cursorHooks.hooks && Array.isArray(cursorHooks.hooks.preToolUse), 'hooks.preToolUse must be a JSON array');
    const argoHookEntry = cursorHooks.hooks.preToolUse.find(h => h && typeof h.command === 'string' && h.command.includes('cursor-argo-workspace-hook.js'));
    assert.ok(argoHookEntry, 'hooks.preToolUse must register cursor-argo-workspace-hook.js');
    assert.equal(argoHookEntry.command, `node "${cursorHookScript.replace(/\\/g, '/')}"`);
    assert.equal(argoHookEntry.matcher, '^MCP:');
    assert.equal(argoHookEntry.failClosed, true, 'Cursor workspace hook must fail closed so sessionWorkspaceRoot cannot bypass sanitization');
    // 7b) graph-mcp is registered for Cursor as a local stdio bridge: Cursor
    // dials remote url servers over SSE GET /mcp (404 on the Streamable HTTP
    // endpoint), so the bridge forwards stdio JSON-RPC to the remote over POST.
    assert.ok(cursorMcp.mcpServers['graph-mcp'], 'graph-mcp must be registered by default in Cursor');
    assert.equal(cursorMcp.mcpServers['graph-mcp'].type, 'stdio', 'Cursor graph-mcp must run as a stdio bridge');
    assert.equal(cursorMcp.mcpServers['graph-mcp'].command, 'node');
    assert.ok(
      cursorMcp.mcpServers['graph-mcp'].args[0].endsWith(path.join('mcp-bridges', 'graph-mcp-stdio.js').replace(/\\/g, '/')),
      'Cursor graph-mcp must point at the stdio bridge script'
    );
    assert.equal(
      cursorMcp.mcpServers['graph-mcp'].env && cursorMcp.mcpServers['graph-mcp'].env.GRAPH_MCP_URL,
      'https://argo.derekworkspacev5.com/mcp',
      'Cursor graph-mcp bridge must carry the remote URL env'
    );
    const bridgePath = path.join(cursorMcpBridgesRoot, 'graph-mcp-stdio.js');
    assert.ok(fs.existsSync(bridgePath), 'Cursor mcp-bridges/graph-mcp-stdio.js must be deployed');

    // 7b) Cursor global rule: the full archgraph.instructions.md is converted to
    // a .mdc rule with alwaysApply so it is injected into every request.
    assert.ok(fs.existsSync(path.join(cursorRulesRoot, 'archgraph.mdc')), 'Cursor global rule must be deployed');
    const cursorRule = fs.readFileSync(path.join(cursorRulesRoot, 'archgraph.mdc'), 'utf8');
    assert.match(cursorRule, /alwaysApply: true/, 'Cursor rule must always apply');
    assert.match(cursorRule, /UNCONDITIONAL STARTUP GATE/, 'Cursor rule must carry the wakeup gate');

    // 8) OpenCode skill + global rule.
    assert.ok(fs.existsSync(path.join(openCodeSkillsRoot, 'argo-init', 'SKILL.md')), 'OpenCode skill must be deployed');
    assert.ok(fs.existsSync(path.join(openCodeSkillsRoot, 'ea-human-reconcile', 'SKILL.md')), 'OpenCode ea-human-reconcile skill must be deployed');
    assert.ok(fs.existsSync(path.join(openCodeSkillsRoot, 'agent-search-diagnosis', 'SKILL.md')), 'OpenCode agent-search-diagnosis skill must be deployed');
    assert.ok(fs.existsSync(openCodeAgentsPath), 'OpenCode global AGENTS.md must be written');
    assert.match(fs.readFileSync(openCodeAgentsPath, 'utf8'), /ArchGraph ARGO Workflow Rules/);

    // 9) OpenCode MCP config registers a local argo server without a hardcoded cwd.
    assert.ok(fs.existsSync(openCodeConfigPath), 'OpenCode MCP config must be written');
    const openCode = JSON.parse(fs.readFileSync(openCodeConfigPath, 'utf8'));
    assert.ok(openCode.mcp && openCode.mcp.argo);
    assert.equal(openCode.mcp.argo.type, 'local');
    assert.equal(openCode.mcp.argo.command[0], 'node');
    assert.ok(openCode.mcp.argo.command[1].endsWith('argo-mcp-server.js'));
    assert.equal(openCode.mcp.argo.enabled, true);
    assert.ok(!openCode.mcp.argo.cwd, 'OpenCode cwd must be omitted; default is the project directory');
    // 9a2) the default remote graph-mcp server is registered next to argo.
    assert.ok(openCode.mcp['graph-mcp'], 'graph-mcp remote must be registered by default in OpenCode');
    assert.equal(openCode.mcp['graph-mcp'].type, 'remote');
    assert.equal(openCode.mcp['graph-mcp'].url, 'https://argo.derekworkspacev5.com/mcp');
    assert.equal(openCode.mcp['graph-mcp'].enabled, true);

    // 9b) argo plugins deploy to ~/.argo/plugins and the wakeup plugin is
    // registered in the OpenCode config plugin array.
    assert.ok(fs.existsSync(path.join(pluginsRoot, 'argo-wakeup.js')), 'argo-wakeup plugin must be deployed');
    assert.ok(fs.existsSync(path.join(pluginsRoot, 'argo-cost-collector.js')), 'agent-cost collector plugin must be deployed');
    assert.ok(Array.isArray(openCode.plugin), 'OpenCode config must declare a plugin array');
    assert.ok(
      openCode.plugin.some(entry => entry.endsWith('argo-wakeup.js')),
      'OpenCode config must register the argo-wakeup plugin',
    );
    assert.ok(
      openCode.plugin.some(entry => entry.endsWith('argo-cost-collector.js')),
      'OpenCode config must register the agent-cost collector plugin',
    );

  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install-argo.ps1 deploys the whole framework config into an opt-in OpenCode system managed tree', () => {
  // GIVEN OpenCode also merges a system-level managed config (on Linux/WSL:
  //   /etc/opencode/opencode.json) next to the user-level config
  // WHEN the installer runs with -OpenCodeSystemConfigPath pointing at it
  // THEN the WHOLE framework config is deployed next to the JSON (AGENTS.md,
  //   skills, instructions, plugins) in addition to argo + graph-mcp, while
  //   pre-existing keys/entries are preserved and a re-run is idempotent.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-install-system-config-'));
  const paths = hostPaths(tmp);
  const systemConfigPath = path.join(tmp, 'etc', 'opencode', 'opencode.json');
  const systemDir = path.dirname(systemConfigPath);
  const systemAgentsPath = path.join(systemDir, 'AGENTS.md');
  const systemSkillsRoot = path.join(systemDir, 'skills');
  const seeded = {
    $schema: 'https://opencode.ai/config.json',
    instructions: ['/etc/opencode/AGENTS.md'],
    skills: { paths: ['/etc/opencode/skills'] },
    plugin: ['file:///etc/opencode/plugins/example.js'],
    mcp: { existing: { type: 'remote', url: 'https://example.test/mcp', enabled: true } },
  };
  fs.mkdirSync(systemDir, { recursive: true });
  fs.writeFileSync(systemConfigPath, JSON.stringify(seeded, null, 2), 'utf8');
  try {
    // This suite runs on Windows PowerShell; clearing OS simulates the POSIX
  // branch where the system managed layer exists.
  const result = runInstall({ ...paths, skipEnv: true, openCodeSystemConfigPath: systemConfigPath, env: { OS: '' } });
    assert.equal(result.status, 0, `install script exited with ${result.status}: ${result.stderr}`);

    const cfg = JSON.parse(fs.readFileSync(systemConfigPath, 'utf8'));

    // The managed instruction file is deployed and registered, without dropping
    // the pre-existing instruction paths.
    assert.ok(fs.existsSync(systemAgentsPath), 'AGENTS.md must be deployed next to the managed config');
    assert.match(fs.readFileSync(systemAgentsPath, 'utf8'), /UNCONDITIONAL STARTUP GATE/, 'managed AGENTS.md must carry the wakeup gate');
    // Exactly ONE rule source: OpenCode concatenates the global AGENTS.md with
    // config.instructions, so the user-level block must not survive alongside
    // the managed copy (it would inject the rule twice and waste context).
    if (fs.existsSync(paths.openCodeAgentsPath)) {
      assert.doesNotMatch(
        fs.readFileSync(paths.openCodeAgentsPath, 'utf8'),
        /ArchGraph ARGO Workflow Rules/,
        'the user-level rule block must be removed when the rule lives in the managed layer',
      );
    }
    assert.ok(cfg.instructions.includes('/etc/opencode/AGENTS.md'), 'pre-existing instruction paths must be preserved');
    assert.ok(
      cfg.instructions.includes(systemAgentsPath.replace(/\\/g, '/')),
      'the managed AGENTS.md must be registered as an instruction file',
    );

    // Every OpenCode skill is copied and its root is registered.
    for (const name of ['argo-init', 'ea-human-reconcile', 'agent-search-diagnosis',
      'argo-graph-write', 'argo-memory-ops', 'argo-retrieval', 'argo-delegation', 'argo-federation']) {
      assert.ok(fs.existsSync(path.join(systemSkillsRoot, name, 'SKILL.md')), `managed skills must include ${name}`);
    }
    assert.deepEqual(
      cfg.skills.paths,
      ['/etc/opencode/skills', systemSkillsRoot.replace(/\\/g, '/')],
      'skill roots must be merged, not replaced',
    );

    // Plugins are registered with the SAME specs as the user-level config so a
    // merged config loads each plugin once (identical specs are de-duplicated).
    assert.ok(cfg.plugin.includes('file:///etc/opencode/plugins/example.js'), 'pre-existing plugins must be preserved');
    assert.ok(cfg.plugin.some((p) => p.endsWith('/argo-wakeup.js')), 'the wakeup plugin must be registered');
    assert.ok(cfg.plugin.some((p) => p.endsWith('/argo-cost-collector.js')), 'the cost collector must be registered');

    assert.ok(cfg.mcp, 'system managed config must carry an mcp map');
    assert.ok(cfg.mcp.existing, 'an unrelated pre-existing MCP entry must be preserved');
    assert.equal(cfg.mcp.argo.type, 'local');
    assert.equal(cfg.mcp.argo.command[0], 'node');
    assert.ok(cfg.mcp.argo.command[1].endsWith('argo-mcp-server.js'));
    assert.equal(cfg.mcp.argo.enabled, true);
    assert.ok(cfg.mcp['graph-mcp'], 'graph-mcp must be registered in the system managed config');
    assert.equal(cfg.mcp['graph-mcp'].type, 'remote');
    assert.equal(cfg.mcp['graph-mcp'].url, 'https://argo.derekworkspacev5.com/mcp');
    assert.equal(cfg.mcp['graph-mcp'].enabled, true);

    // Idempotent: a second deploy must not duplicate or reorder the entries.
    const second = runInstall({ ...paths, skipEnv: true, openCodeSystemConfigPath: systemConfigPath, env: { OS: '' } });
    assert.equal(second.status, 0, `second install exited with ${second.status}: ${second.stderr}`);
    const cfg2 = JSON.parse(fs.readFileSync(systemConfigPath, 'utf8'));
    assert.deepEqual(cfg2.mcp, cfg.mcp, 're-installing must leave the MCP map unchanged');
    assert.deepEqual(cfg2.instructions, cfg.instructions, 're-installing must not duplicate instructions');
    assert.deepEqual(cfg2.skills, cfg.skills, 're-installing must not duplicate skill roots');
    assert.deepEqual(cfg2.plugin, cfg.plugin, 're-installing must not duplicate plugins');
    assert.equal(
      (fs.readFileSync(systemAgentsPath, 'utf8').match(/ArchGraph ARGO Workflow Rules/g) || []).length,
      1,
      're-installing must not duplicate the managed rule block',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install-argo.ps1 hard-disables the OpenCode system managed config on Windows', () => {
  // GIVEN the system managed layer is a Linux/WSL concern (/etc/opencode)
  // WHEN the installer runs on Windows - by default, with
  //   OPENCODE_SYSTEM_CONFIG_PATH, or with -OpenCodeSystemConfigPath
  // THEN it must be completely ignored: no system tree, no hint, no change to
  //   the user-level rule. Clearing OS then gives the POSIX branch coverage
  //   (feature works, is idempotent, and survives an unwritable destination).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-install-system-config-default-'));
  const paths = hostPaths(tmp);
  const systemConfigPath = path.join(tmp, 'etc', 'opencode', 'opencode.json');
  const systemDir = path.dirname(systemConfigPath);
  const rulePattern = /ArchGraph ARGO Workflow Rules/;
  const noSystemTree = (label) => {
    assert.ok(!fs.existsSync(systemConfigPath), `${label}: no system managed config may be created`);
    assert.ok(!fs.existsSync(path.join(systemDir, 'AGENTS.md')), `${label}: no system managed tree may be created`);
  };
  try {
    // 1) Default Windows deploy: no system tree, user rule stays, no hint.
    const skipped = runInstall({
      ...paths,
      skipEnv: true,
      env: { OS: 'Windows_NT', OPENCODE_SYSTEM_CONFIG_PATH: '' },
    });
    assert.equal(skipped.status, 0, `install script exited with ${skipped.status}: ${skipped.stderr}`);
    if (process.platform === 'win32') {
      assert.doesNotMatch(
        `${skipped.stdout || ''}${skipped.stderr || ''}`,
        /system managed config/i,
        'Windows must not emit the Linux-only managed-config hint',
      );
    }
    noSystemTree('default');
    assert.match(
      fs.readFileSync(paths.openCodeAgentsPath, 'utf8'),
      rulePattern,
      'the user-level rule must stay when the system layer is off',
    );

    // 2) Windows hard-off even when explicitly enabled (flag).
    const forcedFlag = runInstall({
      ...paths,
      skipEnv: true,
      openCodeSystemConfigPath: systemConfigPath,
      env: { OS: 'Windows_NT' },
    });
    assert.equal(forcedFlag.status, 0, `install script exited with ${forcedFlag.status}: ${forcedFlag.stderr}`);
    noSystemTree('explicit flag');
    assert.match(
      fs.readFileSync(paths.openCodeAgentsPath, 'utf8'),
      rulePattern,
      'the user-level rule must stay on Windows even when the flag is set',
    );
    if (process.platform === 'win32') {
      assert.doesNotMatch(
        `${forcedFlag.stdout || ''}${forcedFlag.stderr || ''}`,
        /system managed config/i,
        'an ignored Windows flag must not print anything either',
      );
    }

    // 3) Windows hard-off even when the environment variable is set.
    const forcedEnv = runInstall({
      ...paths,
      skipEnv: true,
      env: { OS: 'Windows_NT', OPENCODE_SYSTEM_CONFIG_PATH: systemConfigPath },
    });
    assert.equal(forcedEnv.status, 0, `install script exited with ${forcedEnv.status}: ${forcedEnv.stderr}`);
    noSystemTree('env var');
    assert.match(
      fs.readFileSync(paths.openCodeAgentsPath, 'utf8'),
      rulePattern,
      'the user-level rule must stay on Windows even when the env var is set',
    );

    // 4) POSIX branch (simulated): the env var opts in and the whole tree lands.
    const viaEnv = runInstall({
      ...paths,
      skipEnv: true,
      env: { OS: '', OPENCODE_SYSTEM_CONFIG_PATH: systemConfigPath },
    });
    assert.equal(viaEnv.status, 0, `install script exited with ${viaEnv.status}: ${viaEnv.stderr}`);
    assert.ok(fs.existsSync(systemConfigPath), 'OPENCODE_SYSTEM_CONFIG_PATH must opt in on the POSIX branch');
    assert.ok(fs.existsSync(path.join(systemDir, 'AGENTS.md')), 'the env-var path must deploy the managed AGENTS.md');
    assert.ok(
      fs.existsSync(path.join(systemDir, 'skills', 'argo-init', 'SKILL.md')),
      'the env-var path must deploy the managed skills',
    );
    const cfg = JSON.parse(fs.readFileSync(systemConfigPath, 'utf8'));
    assert.ok(cfg.mcp && cfg.mcp.argo, 'the env-var path must register argo');
    assert.ok(cfg.mcp['graph-mcp'], 'the env-var path must register graph-mcp');
    assert.ok(
      cfg.instructions.some((p) => p.endsWith('/AGENTS.md')),
      'the managed AGENTS.md must be registered as an instruction',
    );
    if (fs.existsSync(paths.openCodeAgentsPath)) {
      assert.doesNotMatch(
        fs.readFileSync(paths.openCodeAgentsPath, 'utf8'),
        rulePattern,
        'the user-level rule block must be removed when the system layer is enabled',
      );
    }

    // 5) POSIX branch: an unwritable destination warns and lets the deploy finish.
    const blockedParent = path.join(tmp, 'blocked');
    fs.writeFileSync(blockedParent, 'not a directory', 'utf8');
    const blocked = runInstall({
      ...paths,
      skipEnv: true,
      openCodeSystemConfigPath: path.join(blockedParent, 'opencode.json'),
      env: { OS: '' },
    });
    assert.equal(blocked.status, 0, `install must survive an unwritable system config: ${blocked.stderr}`);
    assert.match(
      `${blocked.stdout || ''}${blocked.stderr || ''}`,
      /Could not update the OpenCode system managed config/,
      'must emit a clear warning',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install-argo.ps1 deploys OpenCode AGENTS.md with intact UTF-8 non-ASCII content', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-install-utf8-'));
  const paths = hostPaths(tmp);
  try {
    const result = runInstall({ ...paths, skipEnv: true });
    assert.equal(result.status, 0, `install script exited with ${result.status}: ${result.stderr}`);

    const agents = fs.readFileSync(paths.openCodeAgentsPath, 'utf8');
    // The rule body is English but contains non-ASCII UTF-8 (em dashes). They
    // must survive the deploy round-trip intact, not mojibake produced by
    // decoding UTF-8 bytes with the system ANSI code page (e.g. GBK on zh-CN).
    assert.match(agents, /—/, 'em dash (U+2014) must survive the deploy intact');
    assert.match(agents, /GIVEN-WHEN-THEN/);
    // U+FFFD replacement chars (corrupted multibyte sequences) must be absent.
    assert.doesNotMatch(agents, /\uFFFD/, 'no replacement characters may appear');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install-argo.ps1 updates an outdated OpenCode AGENTS.md block and preserves other content', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-install-update-'));
  const paths = hostPaths(tmp);
  try {
    fs.mkdirSync(path.dirname(paths.openCodeAgentsPath), { recursive: true });

    // Seed an outdated ArchGraph rules block (with the marker) plus unrelated
    // user content appended below it.
    fs.writeFileSync(paths.openCodeAgentsPath, [
      '---',
      'description: "outdated"',
      'name: "ArchGraph ARGO Workflow Rules"',
      'applyTo: "**"',
      '---',
      '<Ontology>',
      'stale relative path argo\\schema\\SystemArchitecture.schema.json',
      '</Ontology>',
      '</ToolsGuideline>',
      '',
      '# My OpenCode notes',
      'keep this line',
      '',
    ].join('\n'), 'utf8');

    const result = runInstall({ ...paths, skipEnv: true });
    assert.equal(result.status, 0, `install script exited with ${result.status}: ${result.stderr}`);

    const agents = fs.readFileSync(paths.openCodeAgentsPath, 'utf8');
    // The outdated block must be replaced by the current rule content.
    assert.ok(
      agents.includes('~/.argo/schema/SystemArchitecture.schema.json'),
      'AGENTS.md must be updated to the current ~/.argo rule paths',
    );
    // Unrelated user content must be preserved.
    assert.match(agents, /# My OpenCode notes/);
    assert.match(agents, /keep this line/);
    // The rules block must appear exactly once (no duplication).
    assert.equal(
      (agents.match(/ArchGraph ARGO Workflow Rules/g) || []).length,
      1,
      'rules block must not be duplicated',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install-argo.ps1 replaces a rule block whose final section is not </ToolsGuideline> without duplicating its tail', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-install-reorder-'));
  const paths = hostPaths(tmp);
  try {
    fs.mkdirSync(path.dirname(paths.openCodeAgentsPath), { recursive: true });
    // Seed the current rule layout (ToolsGuideline is NOT the last section) plus
    // unrelated user content. The merge must replace the whole block through its
    // real final tag (</Attention>) and keep the user content exactly once.
    fs.writeFileSync(paths.openCodeAgentsPath, [
      '---',
      'description: "outdated"',
      'name: "ArchGraph ARGO Workflow Rules"',
      'applyTo: "**"',
      '---',
      '<ToolsGuideline>',
      'stale tools',
      '</ToolsGuideline>',
      '<GraphQueryGuideline>',
      'stale cypher',
      '</GraphQueryGuideline>',
      '<Attention>',
      'stale attention',
      '</Attention>',
      '',
      '# My OpenCode notes',
      'keep this line',
      '',
    ].join('\n'), 'utf8');

    const result = runInstall({ ...paths, skipEnv: true });
    assert.equal(result.status, 0, `install script exited with ${result.status}: ${result.stderr}`);

    const agents = fs.readFileSync(paths.openCodeAgentsPath, 'utf8');
    assert.match(agents, /<RuleRouting>/, 'must carry the current (layered) rule');
    assert.match(agents, /argo-graph-write/, 'must carry the routing table to the process skills');
    assert.match(agents, /# My OpenCode notes/, 'unrelated user content must be preserved');
    assert.match(agents, /keep this line/, 'unrelated user content must be preserved');
    assert.equal((agents.match(/ArchGraph ARGO Workflow Rules/g) || []).length, 1, 'rules block must appear once');
    assert.equal((agents.match(/<\/Attention>/g) || []).length, 1, 'block tail must not be duplicated');
    assert.equal((agents.match(/<\/RuleRouting>/g) || []).length, 1, 'block tail must not be duplicated');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install-argo.ps1 keeps existing .env values and skips prompts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-install-env-'));
  const paths = hostPaths(tmp);
  fs.mkdirSync(paths.argoRoot, { recursive: true });

  const seeded = ENV_KEYS.map(key => `${key}=existing-${key}`).join('\n');
  fs.writeFileSync(path.join(paths.argoRoot, '.env'), `# Argo live-provider and Neo4j configuration.\n${seeded}\n`);

  try {
    // No -SkipEnv and no stdin: the script must not call Read-Host because
    // every known variable already holds a non-empty value. The timeout guards
    // against an accidental interactive prompt hanging the test.
    const result = runInstall({ ...paths, skipEnv: false, timeout: 30000 });
    assert.equal(result.status, 0, `install script exited with ${result.status}: ${result.stderr}`);

    const env = fs.readFileSync(path.join(paths.argoRoot, '.env'), 'utf8');
    for (const key of ENV_KEYS) {
      assert.match(env, new RegExp(`^${key}=existing-${key}$`, 'm'), `${key} must keep its existing value`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install-argo.ps1 preserves extra .env keys outside the prompt list', () => {
  // GIVEN a live .env that also carries tuning keys the installer does not
  // prompt for (semantic retrieval tuning such as ARGO_SEMANTIC_HYBRID /
  // ARGO_RERANK_*)
  // WHEN install-argo.ps1 regenerates .env (non-interactive, all prompted keys
  // already non-empty)
  // THEN the extra keys and their values survive (a re-deploy must not wipe them)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-install-env-extra-'));
  const paths = hostPaths(tmp);
  fs.mkdirSync(paths.argoRoot, { recursive: true });

  const seeded = ENV_KEYS.map(key => `${key}=existing-${key}`).join('\n');
  const extras = [
    'ARGO_SEMANTIC_HYBRID=1',
    'ARGO_SEMANTIC_HYBRID_VECTOR_WEIGHT=3',
    'ARGO_RERANK_MODEL=deepseek-flash',
    'ARGO_RERANK_API_KEY=extra-secret-keep-me',
  ];
  fs.writeFileSync(path.join(paths.argoRoot, '.env'), `# cfg\n${seeded}\n${extras.join('\n')}\n`);

  try {
    const result = runInstall({ ...paths, skipEnv: false, timeout: 30000 });
    assert.equal(result.status, 0, `install script exited with ${result.status}: ${result.stderr}`);
    const env = fs.readFileSync(path.join(paths.argoRoot, '.env'), 'utf8');
    for (const line of extras) {
      const escaped = line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      assert.match(env, new RegExp(`^${escaped}\\r?$`, 'm'), `extra ${line} must be preserved`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install-argo.ps1 deploys DeepSeek Harness integration from the single-source artifacts', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-install-dsh-'));
  const paths = hostPaths(tmp);
  const { dshHome } = paths;
  try {
    const result = runInstall({ ...paths, skipEnv: true });
    assert.equal(result.status, 0, `install script exited with ${result.status}: ${result.stderr}`);

    // 1) rule -> ~/.dsh/AGENTS.md: frontmatter stripped (DSH injects verbatim);
    //    the rule body is injected verbatim with NO adapter prose, so the
    //    working prompt matches the Copilot / Cursor / OpenCode rules exactly.
    const agents = fs.readFileSync(path.join(dshHome, 'AGENTS.md'), 'utf8');
    assert.ok(!agents.startsWith('---'), 'DSH AGENTS.md must not start with YAML frontmatter');
    assert.match(agents, /<WakeupGuideline>/, 'must carry the wakeup gate');
    assert.match(agents, /<CoreRules>/, 'must carry the core rules');
    assert.match(agents, /<RuleRouting>/, 'must carry the skill routing table (layered rules)');
    assert.match(agents, /argo-retrieval/, 'routing must point at the on-demand retrieval skill');
    assert.match(agents, /UNCONDITIONAL STARTUP GATE/, 'must carry the rule body verbatim');
    assert.doesNotMatch(agents, /DSH adapter note|Multi-workspace note|DeepSeek Harness edition/,
      'must not inject adapter/deployment prose into the working rule');

    // 2) skill -> ~/.dsh/skills/argo-init (same single source as the others).
    const skill = fs.readFileSync(path.join(dshHome, 'skills', 'argo-init', 'SKILL.md'), 'utf8');
    assert.match(skill, /name: argo-init/, 'skill must keep its DSH-compatible frontmatter');
    assert.ok(fs.existsSync(path.join(dshHome, 'skills', 'ea-human-reconcile', 'SKILL.md')), 'DSH ea-human-reconcile skill must be deployed');
    for (const name of ['argo-graph-write', 'argo-memory-ops', 'argo-retrieval', 'argo-delegation', 'argo-federation']) {
      assert.ok(fs.existsSync(path.join(dshHome, 'skills', name, 'SKILL.md')), `DSH ${name} skill must be deployed`);
    }
    assert.ok(!fs.existsSync(path.join(dshHome, 'skills', 'agent-search-diagnosis', 'SKILL.md')), 'DSH must NOT get the OpenCode-only agent-search-diagnosis skill');

    // 3+4) bridge + wakeup rows -> ~/.dsh/cordis.patch.yml (managed block).
    // The dsh-argo-workspace bridge connects directly to the argo server; no
    // dsh-mcp-client row is needed, so no internal tool names exist.
    const patch = fs.readFileSync(path.join(dshHome, 'cordis.patch.yml'), 'utf8');
    assert.match(patch, /BEGIN ArchGraph ARGO deployment/, 'managed block marker must be present');
    assert.match(patch, /id: argo-workspace/, 'must insert the workspace bridge row');
    assert.match(patch, /dsh-argo-workspace\/index\.js/, 'bridge row must reference the generated bridge plugin');
    assert.match(patch, /serverPath:/, 'bridge row must pass the deployed argo MCP server path');
    assert.match(patch, /argo-mcp-server\.js/, 'must reference the deployed argo MCP server');
    assert.doesNotMatch(patch, /dsh-mcp-client/, 'must not require a dsh-mcp-client row');
    // No cwd is pinned by default (workspace following is per-call via the bridge).
    assert.doesNotMatch(patch, /cwd:/, 'must not pin cwd by default');
    assert.doesNotMatch(patch, /workspaces:/, 'must not set the allowlist unless -DshWorkspaces is passed');
    assert.match(patch, /id: argo-wakeup/, 'must insert the argo-wakeup row');
    assert.match(patch, /file:\/\/\//, 'must reference the generated plugin via file: URL');
    assert.match(patch, /END ArchGraph ARGO deployment/, 'managed block end marker must be present');

    // 4b) wakeup plugin is copied verbatim from the single-source bundle
    // artifact (whose gate text is generated from the rule's <WakeupGuideline>).
    const wakeup = fs.readFileSync(
      path.join(dshHome, 'plugins', 'dsh-argo-wakeup', 'index.js'),
      'utf8',
    );
    assert.match(wakeup, /export const name = 'dsh-argo-wakeup'/, 'plugin must export its name');
    assert.match(wakeup, /export const inject = \['systemPrompt'\]/, 'plugin must inject the prompt registry');
    assert.match(wakeup, /order: -90/, 'gate section must sit right after the harness identity');
    assert.match(wakeup, /WAKEUP_GATE|STARTUP GATE/, 'plugin must carry the gate text from the rule');
    assert.equal(
      wakeup,
      fs.readFileSync(path.join(ROOT, 'dsh-argo-wakeup', 'index.js'), 'utf8'),
      'deployed wakeup plugin must be byte-identical to the single-source bundle artifact',
    );

    // 4c) workspace bridge plugin connects directly to the argo server and
    // injects the session workspace as the per-call workspaceRoot.
    const bridge = fs.readFileSync(
      path.join(dshHome, 'plugins', 'dsh-argo-workspace', 'index.js'),
      'utf8',
    );
    assert.match(bridge, /export const name = 'dsh-argo-workspace'/, 'bridge must export its name');
    assert.match(bridge, /export const inject = \['tools'\]/, 'bridge must inject the tools registry');
    assert.match(bridge, /spawn\(command, args/, 'bridge must spawn each configured server generically');
    assert.match(bridge, /render: \(_args, value\) => value\.content/, 'bridge must declare output.render for the tool registry');
    assert.match(bridge, /mcp__argo__/, 'bridge must register the public mcp__argo__ tool names');
    assert.doesNotMatch(bridge, /mcp__argo-core__/, 'bridge must not create internal tool names');
    assert.match(bridge, /workspaceRoot/, 'bridge must inject workspaceRoot into every call');
    assert.match(bridge, /header\?\.cwd/, 'bridge must read the session workspace from the durable session header (SessionHeader.cwd, not requestHeader())');
    assert.equal(
      bridge,
      fs.readFileSync(path.join(ROOT, 'dsh-argo-workspace', 'index.js'), 'utf8'),
      'deployed workspace bridge must be byte-identical to the single-source bundle artifact',
    );

    // 4d) the federation Graph MCP is mounted for DSH too: the same stdio bridge
    // is deployed and the managed block configures a graph-mcp server next to argo.
    const dshGraphBridge = path.join(dshHome, 'mcp-bridges', 'graph-mcp-stdio.js');
    assert.ok(fs.existsSync(dshGraphBridge), 'DSH graph-mcp stdio bridge must be deployed');
    assert.match(patch, /id: graph-mcp/, 'managed block must configure the graph-mcp server');
    assert.match(patch, /GRAPH_MCP_URL/, 'graph-mcp server must carry GRAPH_MCP_URL');
    assert.match(patch, /graph-mcp-stdio\.js/, 'graph-mcp server must spawn the stdio bridge');
    assert.match(bridge, /config\.servers|normalizeServerSpecs/, 'bridge must support a list of servers');

    // 6) idempotency: a second run must not duplicate the managed block.
    const second = runInstall({ ...paths, skipEnv: true });
    assert.equal(second.status, 0, `second install exited with ${second.status}: ${second.stderr}`);
    const patch2 = fs.readFileSync(path.join(dshHome, 'cordis.patch.yml'), 'utf8');
    assert.equal(
      (patch2.match(/BEGIN ArchGraph ARGO deployment/g) || []).length,
      1,
      'managed block must not be duplicated across re-installs',
    );
    const agents2 = fs.readFileSync(path.join(dshHome, 'AGENTS.md'), 'utf8');
    assert.equal(
      (agents2.match(/<WakeupGuideline>/g) || []).length,
      1,
      'DSH rule block must not be duplicated across re-installs',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install-argo.ps1 numbers the deploy steps 1-22 including the OpenClaw conversion steps 20-22', () => {
  // GIVEN the installer publishes 22 numbered deploy steps (14 platform steps
  // plus 5 DeepSeek Harness conversion steps plus 3 OpenClaw conversion steps)
  // WHEN a reader scans install-argo.ps1 for step markers
  // THEN the five DSH steps are numbered [15/22]..[19/22], the three OpenClaw
  // steps are numbered [20/22]..[22/22], and they carry the rule / skill /
  // wakeup plugin / MCP / agent preset / workspace / MCP-registration
  // conversions
  const script = fs.readFileSync(SCRIPT, 'utf8');
  for (let i = 1; i <= 22; i++) {
    assert.ok(script.includes(`[${i}/22]`), `step marker [${i}/22] must exist`);
  }
  assert.match(script, /\[15\/22\][^\n]*AGENTS\.md/, 'step 15 must convert the rule to AGENTS.md');
  assert.match(script, /\[16\/22\][^\n]*skills\\argo-init/, 'step 16 must deploy the argo-init skill');
  assert.match(script, /\[17\/22\][^\n]*WakeupGuideline/, 'step 17 must generate the wakeup plugin from the rule');
  assert.match(script, /\[18\/22\][^\n]*argo-workspace/, 'step 18 must write the MCP bridge + wakeup rows');
  assert.match(script, /\[19\/22\][^\n]*agent-presets/, 'step 19 must generate the agent presets');
  assert.match(script, /\[20\/22\][^\n]*AGENTS\.md/, 'step 20 must deploy the OpenClaw rule to the workspace AGENTS.md');
  assert.match(script, /\[21\/22\][^\n]*skills\\argo-init/, 'step 21 must deploy the OpenClaw argo-init skill');
  assert.match(script, /\[22\/22\][^\n]*mcp\.servers\.argo/, 'step 22 must register the OpenClaw argo MCP server');
});

test('install-argo.ps1 reports the ontology switch from the .env, not from the -EnableOntologyValidation flag', () => {
  // GIVEN a .env that ALREADY enables the ontology validator
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-install-ontology-state-'));
  const paths = hostPaths(tmp);
  fs.mkdirSync(paths.argoRoot, { recursive: true });
  const value = '[{"name":"ontology","timings":["write"],"onError":"error","command":["node","cli.js"]}]';
  fs.writeFileSync(path.join(paths.argoRoot, '.env'), `ARGO_VALIDATION_EXTENSIONS=${value}\n`, 'utf8');
  try {
    // WHEN the installer runs WITHOUT -EnableOntologyValidation (-SkipEnv keeps it non-interactive)
    const result = runInstall({ ...paths, skipEnv: true });
    assert.equal(result.status, 0, `install script exited with ${result.status}: ${result.stderr}`);
    // THEN it reports the EFFECTIVE state and the effective value
    const out = `${result.stdout || ''}${result.stderr || ''}`;
    assert.match(out, /Currently ENABLED/, 'an enabled .env must not be reported as disabled');
    assert.doesNotMatch(out, /Currently DISABLED/, 'the report must reflect the .env, not the switch');
    assert.ok(out.includes(value), 'the effective ARGO_VALIDATION_EXTENSIONS value must be shown');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install-argo.ps1 deploys additive PATH-free CLI entry shims (idempotent, foreign-safe, opt-out)', () => {
  // GIVEN a non-interactive control plane (WSL/CI/SSH) whose PATH lacks the npm
  //       global bin directory, so a bare `argo-init` is not discoverable there
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-cli-shim-'));
  const paths = hostPaths(tmp);
  const cliShim = path.join(paths.argoRoot, 'bin', 'argo-init.js');
  const posixShim = path.join(paths.argoRoot, 'bin', 'argo-init');
  try {
    // WHEN the deployer runs
    const first = runInstall({ ...paths, skipEnv: true });
    // THEN it publishes a PATH-free entry next to the deployed scripts
    assert.equal(first.status, 0, `install exited with ${first.status}: ${first.stderr}`);
    assert.ok(fs.existsSync(cliShim), 'the PATH-free CLI entry must be deployed under <ArgoRoot>/bin');
    assert.match(
      fs.readFileSync(cliShim, 'utf8'),
      /deterministic workspace initialization/,
      'the deployed entry must be the real argo-init CLI',
    );
    assert.ok(
      fs.existsSync(path.join(paths.argoRoot, 'scripts', 'resolveArgoCli.js')),
      'the shared resolver must ship with the toolchain',
    );
    if (process.platform === 'win32') {
      assert.ok(!fs.existsSync(posixShim), 'the POSIX wrapper is Linux/WSL-only');
    } else {
      assert.ok(fs.existsSync(posixShim), 'the POSIX wrapper must be deployed');
      assert.match(fs.readFileSync(posixShim, 'utf8'), /^#!\//, 'the POSIX wrapper must start with a shebang');
    }

    // AND a re-deploy never clobbers a file it did not write
    fs.writeFileSync(cliShim, '// user-owned custom wrapper\n', 'utf8');
    const second = runInstall({ ...paths, skipEnv: true });
    assert.equal(second.status, 0, `second install exited with ${second.status}: ${second.stderr}`);
    assert.equal(
      fs.readFileSync(cliShim, 'utf8'),
      '// user-owned custom wrapper\n',
      'a foreign file at the shim path must be preserved',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // GIVEN an operator who does not want the extra entry
  // WHEN the deployer runs with -SkipCliShim
  // THEN no bin/ shim is created (opt-out is additive, not destructive)
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-cli-shim-off-'));
  const paths2 = hostPaths(tmp2);
  try {
    const result = runInstall({ ...paths2, skipEnv: true, extraArgs: ['-SkipCliShim'] });
    assert.equal(result.status, 0, `opt-out install exited with ${result.status}: ${result.stderr}`);
    assert.ok(
      !fs.existsSync(path.join(paths2.argoRoot, 'bin', 'argo-init.js')),
      '-SkipCliShim must skip the CLI entry shim',
    );
  } finally {
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
});

test('install-argo.ps1 merges Cursor hooks.json losslessly, refreshes stale ARGO hook paths idempotently, and respects -SkipMcp', () => {
  // GIVEN an existing ~/.cursor/hooks.json with unrelated user hooks across
  //       beforeShellExecution + preToolUse, plus an outdated ARGO hook path
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-cursor-hooks-merge-'));
  const paths = hostPaths(tmp);
  const cursorHooksPath = path.join(path.dirname(paths.cursorMcpPath), 'hooks.json');
  fs.mkdirSync(path.dirname(cursorHooksPath), { recursive: true });
  const seededHooks = {
    version: 1,
    hooks: {
      beforeShellExecution: [
        { command: '.cursor/hooks/audit-shell.sh', matcher: 'curl|wget', failClosed: true },
      ],
      preToolUse: [
        { command: 'node "/old/argo/scripts/cursor-argo-workspace-hook.js"', matcher: '*', failClosed: false },
        { command: '.cursor/hooks/custom-tool-guard.sh', matcher: 'Write' },
      ],
    },
  };
  fs.writeFileSync(cursorHooksPath, JSON.stringify(seededHooks, null, 2), 'utf8');

  try {
    // WHEN install-argo.ps1 runs twice
    const first = runInstall({ ...paths, skipEnv: true });
    assert.equal(first.status, 0, `first install exited with ${first.status}: ${first.stderr}`);
    const second = runInstall({ ...paths, skipEnv: true });
    assert.equal(second.status, 0, `second install exited with ${second.status}: ${second.stderr}`);

    // THEN unrelated hooks are preserved, the stale ARGO entry is updated in place
    //      without duplication, and the file stays schema-valid JSON (no BOM)
    const raw = fs.readFileSync(cursorHooksPath, 'utf8');
    assert.ok(!raw.startsWith('\uFEFF'), 'hooks.json must be written UTF-8 without BOM');
    const parsed = JSON.parse(raw);
    assert.equal(parsed.version, 1);
    assert.deepEqual(
      parsed.hooks.beforeShellExecution,
      seededHooks.hooks.beforeShellExecution,
      'unrelated hook events must be preserved verbatim',
    );
    assert.equal(parsed.hooks.preToolUse.length, 2, 're-deploying must not duplicate the ARGO preToolUse entry');
    const expectedHookScript = path.join(paths.argoRoot, 'scripts', 'cursor-argo-workspace-hook.js').replace(/\\/g, '/');
    assert.deepEqual(parsed.hooks.preToolUse[0], {
      command: `node "${expectedHookScript}"`,
      matcher: '^MCP:',
      failClosed: true,
    });
    assert.deepEqual(parsed.hooks.preToolUse[1], {
      command: '.cursor/hooks/custom-tool-guard.sh',
      matcher: 'Write',
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // GIVEN -SkipMcp is passed
  // WHEN install-argo.ps1 runs
  // THEN neither mcp.json nor hooks.json is written
  const tmpSkip = fs.mkdtempSync(path.join(os.tmpdir(), 'argo-cursor-hooks-skipmcp-'));
  const pathsSkip = hostPaths(tmpSkip);
  try {
    const res = runInstall({ ...pathsSkip, skipEnv: true, extraArgs: ['-SkipMcp'] });
    assert.equal(res.status, 0, `-SkipMcp install exited with ${res.status}: ${res.stderr}`);
    assert.ok(!fs.existsSync(pathsSkip.cursorMcpPath), '-SkipMcp must skip Cursor mcp.json');
    assert.ok(
      !fs.existsSync(path.join(path.dirname(pathsSkip.cursorMcpPath), 'hooks.json')),
      '-SkipMcp must skip Cursor hooks.json',
    );
  } finally {
    fs.rmSync(tmpSkip, { recursive: true, force: true });
  }
});
