import { Option } from 'commander';
import type { Command } from 'commander';

import { LIFECYCLE_SCHEMA_VERSION } from '../../node/lifecycle-types.js';
import type { CliRuntime, HostPrepareHandler } from '../types.js';

export const defaultHostPrepareHandler: HostPrepareHandler = async (options, { io }) => {
  const message = 'host prepare is not yet implemented.';
  if (options.json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: false,
          schemaVersion: LIFECYCLE_SCHEMA_VERSION,
          command: 'host prepare',
          error: {
            code: 'NOT_IMPLEMENTED',
            message,
          },
        },
        null,
        2,
      )}\n`,
    );
  } else {
    io.stderr(`Error [NOT_IMPLEMENTED]: ${message}\n`);
  }
  return 1;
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
