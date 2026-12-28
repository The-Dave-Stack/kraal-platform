import type { Command } from 'commander';

import type { CliRuntime } from '../types.js';
import { registerHostPrepareCommand } from './host-prepare.js';

export function registerHostCommand(program: Command, runtime: CliRuntime): Command {
  const hostCommand = program
    .command('host')
    .description('Prepare and inspect the Kraal hypervisor host')
    .usage('<subcommand> [options]')
    .allowExcessArguments(true)
    .addHelpText('after', '\nExamples:\n  kraalctl host prepare [--dry-run] [--apply] [--json]\n')
    .action((_options: unknown, command: Command) => {
      const unknownSub = command.args[0];
      if (unknownSub) {
        runtime.io.stderr(`Error: unknown subcommand "host ${unknownSub}".\n`);
      } else {
        runtime.io.stderr('Error: missing subcommand for "kraalctl host".\n');
      }
      runtime.io.stderr('Run "kraalctl host --help" for usage.\n');
      runtime.setExitCode(2);
    });

  registerHostPrepareCommand(hostCommand, runtime);

  return hostCommand;
}
