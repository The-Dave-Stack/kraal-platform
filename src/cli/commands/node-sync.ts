import { Option } from 'commander';
import type { Command } from 'commander';

import { LIFECYCLE_SCHEMA_VERSION } from '../../node/lifecycle-types.js';
import type { CliRuntime, NodeSyncHandler } from '../types.js';
import { parseNodeNameArgument } from './node-check.js';

export const defaultNodeSyncHandler: NodeSyncHandler = async (options, { io }) => {
  const message = 'node sync is not yet implemented.';
  if (options.json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: false,
          schemaVersion: LIFECYCLE_SCHEMA_VERSION,
          command: 'node sync',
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

export function registerNodeSyncCommand(nodeCommand: Command, runtime: CliRuntime): Command {
  return nodeCommand
    .command('sync')
    .description(
      'Inspect drift or sync pinned versions and portable profiles to nodes (dry-run by default)',
    )
    .usage('[node] [--all] [--dry-run] [--apply] [--allow-idle-agents] [--json]')
    .allowExcessArguments(false)
    .argument('[node]', 'Optional target node name', parseNodeNameArgument)
    .option('--all', 'Target all registered Kraal nodes', false)
    .addOption(new Option('--dry-run', 'Preview planned sync without mutating (default)'))
    .addOption(
      new Option('--apply', 'Apply planned sync changes').default(false).conflicts('dryRun'),
    )
    .option(
      '--allow-idle-agents',
      'Allow syncing nodes with open idle agents (never overrides active/working agents)',
      false,
    )
    .option('--json', 'Emit machine-readable JSON output', false)
    .action(
      async (
        node: string | undefined,
        options: {
          all?: boolean;
          apply?: boolean;
          allowIdleAgents?: boolean;
          json?: boolean;
        },
      ) => {
        const code = await runtime.nodeSyncHandler(
          {
            ...(node !== undefined ? { node } : {}),
            all: Boolean(options.all),
            apply: Boolean(options.apply),
            allowIdleAgents: Boolean(options.allowIdleAgents),
            json: Boolean(options.json),
          },
          { hc: runtime.hc, io: runtime.io },
        );
        runtime.setExitCode(code);
      },
    );
}
