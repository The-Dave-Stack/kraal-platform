import { Option } from 'commander';
import type { Command } from 'commander';

import {
  exitCodeForHostPrepare,
  formatHostPrepareHuman,
  formatHostPrepareJson,
  runHostPrepare,
} from '../../node/host-prepare.js';
import type { CliRuntime, HostPrepareHandler } from '../types.js';

export const defaultHostPrepareHandler: HostPrepareHandler = async (options, { io }) => {
  const result = await runHostPrepare({ apply: options.apply });
  if (options.json) {
    io.stdout(formatHostPrepareJson(result));
  } else if (result.ok) {
    io.stdout(formatHostPrepareHuman(result));
  } else {
    io.stderr(formatHostPrepareHuman(result));
  }
  return exitCodeForHostPrepare(result);
};

export function registerHostPrepareCommand(hostCommand: Command, runtime: CliRuntime): Command {
  return hostCommand
    .command('prepare')
    .description('Plan or apply host prerequisites for running Kraal nodes (dry-run by default)')
    .usage('[--dry-run] [--apply] [--json]')
    .allowExcessArguments(false)
    .addOption(new Option('--dry-run', 'Preview planned changes without mutating (default)'))
    .addOption(
      new Option('--apply', 'Apply planned host changes').default(false).conflicts('dryRun'),
    )
    .option('--json', 'Emit machine-readable JSON output', false)
    .action(async (options: { apply?: boolean; json?: boolean }) => {
      const code = await runtime.hostPrepareHandler(
        { apply: Boolean(options.apply), json: Boolean(options.json) },
        { hc: runtime.hc, io: runtime.io },
      );
      runtime.setExitCode(code);
    });
}
