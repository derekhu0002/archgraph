#!/usr/bin/env node
'use strict';

// Unified `archgraph-argo` CLI. The existing `argo-deploy` and `argo-init`
// binaries stay unchanged; this dispatcher adds the `modeler` subcommand.

const path = require('node:path');
const { spawnSync } = require('node:child_process');

const args = process.argv.slice(2);
const command = args[0];

function usage() {
  return [
    'Usage: archgraph-argo <command> [options]',
    '',
    'Commands:',
    '  modeler   Start the local .qea-backed modeler web service',
    '  deploy    Run the ArchGraph ARGO deployer (same as argo-deploy)',
    '  init      Run workspace initialization (same as argo-init)',
    '',
    'Run `archgraph-argo modeler --help` for modeler options.',
  ].join('\n');
}

async function main() {
  if (!command || command === '--help' || command === '-h') {
    process.stdout.write(usage() + '\n');
    return;
  }
  if (command === 'modeler') {
    const { runModeler } = require('../scripts/modeler-cli.js');
    await runModeler(args.slice(1));
    return;
  }
  if (command === 'deploy' || command === 'init') {
    const script = path.join(__dirname, command === 'deploy' ? 'argo-deploy.js' : 'argo-init.js');
    const result = spawnSync(process.execPath, [script, ...args.slice(1)], { stdio: 'inherit' });
    if (result.error) throw result.error;
    process.exitCode = result.status === null ? 1 : result.status;
    return;
  }
  process.stderr.write(`unknown command: ${command}\n\n${usage()}\n`);
  process.exitCode = 1;
}

main().catch((error) => {
  process.stderr.write(`archgraph-argo failed: ${error && error.message ? error.message : error}\n`);
  process.exitCode = 1;
});
