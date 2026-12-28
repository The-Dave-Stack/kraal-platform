import type { Command } from 'commander';

import type { CliRuntime } from '../types.js';
import { registerNodeCheckCommand } from './node-check.js';
import { registerNodeInitCommand } from './node-init.js';
import { registerNodeStatusCommand } from './node-status.js';
import { registerNodeSyncCommand } from './node-sync.js';

export function registerNodeCommand(program: Command, runtime: CliRuntime): Command {
  const nodeCommand = program
    .command('node')
    .description('Inspect, initialize, and sync Kraal nodes')
    .usage('<subcommand> [options]')
    .allowExcessArguments(true)
    .addHelpText(
      'after',
      '\nExamples:\n  kraalctl node check <node> [--json]\n  kraalctl node status [--json] [--timeout <ms>]\n  kraalctl node init <name> [--type <incus|native>] [--dry-run] [--apply] [--json]\n  kraalctl node sync [node] [--all] [--dry-run] [--apply] [--allow-idle-agents] [--json]\n',
    )
    .action((_options: unknown, command: Command) => {
      const unknownSub = command.args[0];
      if (unknownSub) {
        runtime.io.stderr(`Error: unknown subcommand "node ${unknownSub}".\n`);
      } else {
        runtime.io.stderr('Error: missing subcommand for "kraalctl node".\n');
      }
      runtime.io.stderr('Run "kraalctl node --help" for usage.\n');
      runtime.setExitCode(2);
    });

  registerNodeCheckCommand(nodeCommand, runtime);
  registerNodeStatusCommand(nodeCommand, runtime);
  registerNodeInitCommand(nodeCommand, runtime);
  registerNodeSyncCommand(nodeCommand, runtime);

  return nodeCommand;
}
