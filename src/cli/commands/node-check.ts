import { InvalidArgumentError } from 'commander';
import type { Command } from 'commander';

import { isValidNodeName } from '../../hc/runner.js';
import type { CliRuntime } from '../types.js';

export function parseNodeNameArgument(value: string): string {
  if (!isValidNodeName(value)) {
    throw new InvalidArgumentError(
      `Invalid node name "${value}": must match [A-Za-z0-9][A-Za-z0-9._-]* (no whitespace, leading "-", "@", or shell metacharacters).`,
    );
  }
  return value;
}

export function registerNodeCheckCommand(nodeCommand: Command, runtime: CliRuntime): Command {
  return nodeCommand
    .command('check')
    .description('Run read-only diagnostics against a node')
    .usage('<node> [--json]')
    .allowExcessArguments(false)
    .argument('<node>', 'Target node name', parseNodeNameArgument)
    .option('--json', 'Emit machine-readable JSON output', false)
    .action(async (node: string, options: { json?: boolean }) => {
      const code = await runtime.nodeCheckHandler(
        node,
        { json: Boolean(options.json) },
        { hc: runtime.hc, io: runtime.io },
      );
      runtime.setExitCode(code);
    });
}
