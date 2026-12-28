import { InvalidArgumentError, Option } from 'commander';
import type { Command } from 'commander';

import { LIFECYCLE_SCHEMA_VERSION } from '../../node/lifecycle-types.js';
import type { NodeInitType } from '../../node/lifecycle-types.js';
import type { CliRuntime, NodeInitHandler } from '../types.js';
import { parseNodeNameArgument } from './node-check.js';

export const defaultNodeInitHandler: NodeInitHandler = async (options, { io }) => {
  const message = 'node init is not yet implemented.';
  if (options.json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: false,
          schemaVersion: LIFECYCLE_SCHEMA_VERSION,
          command: 'node init',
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

function parseNodeInitType(value: string): NodeInitType {
  if (value === 'incus' || value === 'native') {
    return value;
  }
  throw new InvalidArgumentError(`Invalid --type "${value}": expected "incus" or "native".`);
}

export function registerNodeInitCommand(nodeCommand: Command, runtime: CliRuntime): Command {
  return nodeCommand
    .command('init')
    .description('Plan or initialize a Kraal node (dry-run by default)')
    .usage('<name> [--type <incus|native>] [--dry-run] [--apply] [--json]')
    .allowExcessArguments(false)
    .argument('<name>', 'Target node name', parseNodeNameArgument)
    .option('--type <type>', 'Node provisioning type (incus or native)', parseNodeInitType, 'incus')
    .addOption(new Option('--dry-run', 'Preview planned changes without mutating (default)'))
    .addOption(
      new Option('--apply', 'Apply planned node initialization').default(false).conflicts('dryRun'),
    )
    .option('--json', 'Emit machine-readable JSON output', false)
    .action(
      async (node: string, options: { type: NodeInitType; apply?: boolean; json?: boolean }) => {
        const code = await runtime.nodeInitHandler(
          {
            node,
            type: options.type,
            apply: Boolean(options.apply),
            json: Boolean(options.json),
          },
          { hc: runtime.hc, io: runtime.io },
        );
        runtime.setExitCode(code);
      },
    );
}
