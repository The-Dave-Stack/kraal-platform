import { InvalidArgumentError, Option } from 'commander';
import type { Command } from 'commander';

import type { NodeInitType } from '../../node/lifecycle-types.js';
import {
  exitCodeForNodeInit,
  formatNodeInitHuman,
  formatNodeInitJson,
  runNodeInit,
} from '../../node/node-init.js';
import type { CliRuntime, NodeInitHandler } from '../types.js';
import { parseNodeNameArgument } from './node-check.js';

export const defaultNodeInitHandler: NodeInitHandler = async (options, { hc, io }) => {
  const result = await runNodeInit({
    node: options.node,
    type: options.type,
    apply: options.apply,
    ...(options.nodesFile !== undefined ? { nodesFile: options.nodesFile } : {}),
    ...(options.target !== undefined ? { target: options.target } : {}),
    ...(options.via !== undefined ? { via: options.via } : {}),
    ...(options.sshPubkey !== undefined ? { sshPubkey: options.sshPubkey } : {}),
    hc,
  });
  if (options.json) {
    io.stdout(formatNodeInitJson(result));
  } else if (result.ok) {
    io.stdout(formatNodeInitHuman(result));
  } else {
    io.stderr(formatNodeInitHuman(result));
  }
  return exitCodeForNodeInit(result);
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
    .usage(
      '<name> [--type <incus|native>] [--target <ssh-target>] [--via <command>] [--ssh-pubkey <path>] [--dry-run] [--apply] [--json]',
    )
    .allowExcessArguments(false)
    .argument('<name>', 'Target node name', parseNodeNameArgument)
    .option('--type <type>', 'Node provisioning type (incus or native)', parseNodeInitType, 'incus')
    .addOption(
      new Option(
        '--target <ssh-target>',
        'SSH target for hc machine add (e.g. kraal@<host-or-ip> or SSH host alias)',
      ).conflicts('via'),
    )
    .addOption(
      new Option(
        '--via <command>',
        'Custom transport command for hc machine add --via (cannot be combined with --target)',
      ).conflicts('target'),
    )
    .option(
      '--ssh-pubkey <path>',
      'Path to SSH public key (.pub) to inject into cloud-init for kraal and kraal-admin',
    )
    .addOption(new Option('--dry-run', 'Preview planned changes without mutating (default)'))
    .addOption(
      new Option('--apply', 'Apply planned node initialization').default(false).conflicts('dryRun'),
    )
    .option('--json', 'Emit machine-readable JSON output', false)
    .action(
      async (
        node: string,
        options: {
          type: NodeInitType;
          target?: string;
          via?: string;
          sshPubkey?: string;
          apply?: boolean;
          json?: boolean;
        },
      ) => {
        const code = await runtime.nodeInitHandler(
          {
            node,
            type: options.type,
            apply: Boolean(options.apply),
            json: Boolean(options.json),
            ...(options.target !== undefined ? { target: options.target } : {}),
            ...(options.via !== undefined ? { via: options.via } : {}),
            ...(options.sshPubkey !== undefined ? { sshPubkey: options.sshPubkey } : {}),
          },
          { hc: runtime.hc, io: runtime.io },
        );
        runtime.setExitCode(code);
      },
    );
}
