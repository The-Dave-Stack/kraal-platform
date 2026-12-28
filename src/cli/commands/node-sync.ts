import { Option } from 'commander';
import type { Command } from 'commander';

import { runNodeSync } from '../../node/node-sync.js';
import type { NodeSyncReport } from '../../node/node-sync.js';
import type { CliRuntime, NodeSyncHandler } from '../types.js';
import { parseNodeNameArgument } from './node-check.js';

export function formatNodeSyncHuman(report: NodeSyncReport): string {
  const lines: string[] = [];
  lines.push(
    `Kraal node sync (${report.mode}, updatePolicy=${report.updatePolicy}) — ${report.nodes.length} node(s)`,
  );

  for (const entry of report.nodes) {
    lines.push(`- ${entry.node}: ${entry.status}`);
    if (entry.error) {
      lines.push(`    error [${entry.error.code}]: ${entry.error.message}`);
    }
    for (const component of entry.components) {
      const current = component.currentVersion ?? 'unknown';
      const target = component.targetVersion ?? 'unknown';
      const detailSuffix = component.details ? ` (${component.details})` : '';
      lines.push(
        `    ${component.component}: ${component.status} (current=${current}, target=${target})${detailSuffix}`,
      );
    }
  }

  if (report.applyResults && report.applyResults.length > 0) {
    lines.push('Apply results:');
    for (const apply of report.applyResults) {
      lines.push(`- ${apply.node}: ${apply.ok ? 'ok' : 'failed'}`);
      if (apply.safety.acknowledgedIdleAgents && apply.safety.acknowledgedIdleAgents.length > 0) {
        lines.push(
          `    acknowledged idle agents (--allow-idle-agents): ${apply.safety.acknowledgedIdleAgents.join(', ')}`,
        );
      }
      if (apply.error) {
        lines.push(`    error [${apply.error.code}]: ${apply.error.message}`);
      }
      if (apply.rollback?.attempted) {
        lines.push(
          `    rollback: ${apply.rollback.succeeded ? 'succeeded' : 'FAILED (partial rollback)'}`,
        );
        if (apply.rollback.errors && apply.rollback.errors.length > 0) {
          for (const err of apply.rollback.errors) {
            lines.push(`      rollback error: ${err}`);
          }
        }
        if (apply.rollback.remediation && apply.rollback.remediation.length > 0) {
          lines.push('    remediation:');
          for (const step of apply.rollback.remediation) {
            lines.push(`      - ${step}`);
          }
        }
      }
    }
  }

  return `${lines.join('\n')}\n`;
}

export const defaultNodeSyncHandler: NodeSyncHandler = async (options, { hc, io }) => {
  const report = await runNodeSync(hc, options);
  const { exitCode, ...jsonPayload } = report;

  if (options.json) {
    io.stdout(`${JSON.stringify(jsonPayload, null, 2)}\n`);
    return exitCode;
  }

  if (!report.ok && report.nodes.length === 0 && report.error) {
    io.stderr(`Error [${report.error.code}]: ${report.error.message}\n`);
    return exitCode;
  }

  io.stdout(formatNodeSyncHuman(report));
  if (!report.ok && report.error) {
    io.stderr(`Error [${report.error.code}]: ${report.error.message}\n`);
  }
  return exitCode;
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
