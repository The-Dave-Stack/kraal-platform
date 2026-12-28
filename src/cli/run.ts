import { Command, CommanderError, Option } from 'commander';

import { createHcRunner } from '../hc/runner.js';
import { startKraalMcpStdioServer } from '../mcp/server.js';
import { runNodeChecks } from '../node/checks.js';
import { DEFAULT_PER_NODE_TIMEOUT_MS } from '../node/fleet.js';
import { exitCodeForReport, formatNodeCheckJson, formatNodeCheckTable } from '../node/format.js';
import { LIFECYCLE_SCHEMA_VERSION } from '../node/lifecycle-types.js';
import { getNodesStatus } from '../node/status.js';
import {
  exitCodeForNodesStatus,
  formatNodesStatusJson,
  formatNodesStatusTable,
} from '../node/status-format.js';
import {
  exitCodeForAgentsStatus,
  formatAgentsStatusJson,
  formatAgentsStatusTable,
} from '../telemetry/agents-format.js';
import { getAgentsStatus } from '../telemetry/sources/agents.js';
import { TELEMETRY_DEFAULT_PER_NODE_TIMEOUT_MS } from '../telemetry/types.js';
import { registerAgentCommand } from './commands/agent.js';
import { registerHostCommand } from './commands/host.js';
import { registerMcpCommand } from './commands/mcp.js';
import { registerNodeCommand } from './commands/node.js';
import type {
  AgentStatusHandler,
  CliDeps,
  CliIo,
  CliRuntime,
  HostPrepareHandler,
  McpHandler,
  NodeCheckHandler,
  NodeInitHandler,
  NodeStatusHandler,
  NodeSyncHandler,
} from './types.js';
import { getPackageVersion } from './version.js';

const defaultIo: CliIo = {
  stdout: (text: string) => {
    process.stdout.write(text);
  },
  stderr: (text: string) => {
    process.stderr.write(text);
  },
};

function emitNotImplemented(command: string, json: boolean, io: CliIo): number {
  const message = `${command} is not yet implemented.`;
  if (json) {
    io.stdout(
      `${JSON.stringify(
        {
          ok: false,
          schemaVersion: LIFECYCLE_SCHEMA_VERSION,
          command,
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
}

const defaultNodeCheckHandler: NodeCheckHandler = async (node, options, { hc, io }) => {
  const report = await runNodeChecks(node, hc);
  const output = options.json ? formatNodeCheckJson(report) : formatNodeCheckTable(report);
  io.stdout(output);
  return exitCodeForReport(report);
};

const defaultNodeStatusHandler: NodeStatusHandler = async (options, { hc, io }) => {
  const result = await getNodesStatus(hc, {
    ...(options.timeoutMs !== undefined
      ? {
          totalTimeoutMs: options.timeoutMs,
          perNodeTimeoutMs: Math.min(DEFAULT_PER_NODE_TIMEOUT_MS, options.timeoutMs),
        }
      : {}),
  });
  if (options.json) {
    io.stdout(formatNodesStatusJson(result));
  } else if (result.ok) {
    io.stdout(formatNodesStatusTable(result));
  } else {
    io.stderr(formatNodesStatusTable(result));
  }
  return exitCodeForNodesStatus(result);
};

const defaultAgentStatusHandler: AgentStatusHandler = async (options, { hc, io }) => {
  const result = await getAgentsStatus(hc, {
    local: options.local,
    ...(options.timeoutMs !== undefined
      ? {
          totalTimeoutMs: options.timeoutMs,
          perNodeTimeoutMs: Math.min(TELEMETRY_DEFAULT_PER_NODE_TIMEOUT_MS, options.timeoutMs),
        }
      : {}),
  });
  if (options.json) {
    io.stdout(formatAgentsStatusJson(result));
  } else if (result.ok) {
    io.stdout(formatAgentsStatusTable(result));
  } else {
    io.stderr(formatAgentsStatusTable(result));
  }
  return exitCodeForAgentsStatus(result);
};

const defaultHostPrepareHandler: HostPrepareHandler = async (options, { io }) =>
  emitNotImplemented('host prepare', options.json, io);

const defaultNodeInitHandler: NodeInitHandler = async (options, { io }) =>
  emitNotImplemented('node init', options.json, io);

const defaultNodeSyncHandler: NodeSyncHandler = async (options, { io }) =>
  emitNotImplemented('node sync', options.json, io);

const defaultMcpHandler: McpHandler = async ({ hc, version }) => {
  const handle = await startKraalMcpStdioServer({ hc, version });
  await handle.closed;
  return 0;
};

function configureCommandTree(command: Command, io: CliIo): void {
  command.exitOverride();
  command.configureOutput({
    writeOut: (text: string) => {
      io.stdout(text);
    },
    writeErr: (text: string) => {
      io.stderr(text);
    },
  });
  for (const sub of command.commands) {
    configureCommandTree(sub, io);
  }
}

export function createCliProgram(runtime: CliRuntime): Command {
  const program = new Command();

  program
    .name('kraalctl')
    .description('kraalctl (alias: krl) — Kraal platform CLI')
    .usage('<command> [options]')
    .version(runtime.version, '-v, --version', 'Show CLI version')
    .addOption(new Option('-V', 'Show CLI version').hideHelp())
    .helpOption('-h, --help', 'Show this help message')
    .addHelpCommand(false)
    .allowExcessArguments(false)
    .addHelpText(
      'after',
      '\nExamples:\n  kraalctl host prepare [--dry-run] [--apply] [--json]\n  kraalctl node check <node> [--json]\n  kraalctl node status [--json] [--timeout <ms>]\n  kraalctl node init <name> [--type <incus|native>] [--dry-run] [--apply] [--json]\n  kraalctl node sync [node] [--all] [--dry-run] [--apply] [--allow-idle-agents] [--json]\n  kraalctl agent status [--json] [--local] [--timeout <ms>]\n  kraalctl mcp\n',
    )
    .on('option:V', () => {
      runtime.io.stdout(`${runtime.version}\n`);
      throw new CommanderError(0, 'commander.version', runtime.version);
    });

  registerHostCommand(program, runtime);
  registerNodeCommand(program, runtime);
  registerAgentCommand(program, runtime);
  registerMcpCommand(program, runtime);
  configureCommandTree(program, runtime.io);

  return program;
}

export async function runCli(argv: readonly string[], deps: CliDeps = {}): Promise<number> {
  const io = deps.io ?? defaultIo;
  const version = deps.version ?? getPackageVersion();
  const hc = deps.hc ?? createHcRunner();
  const nodeCheckHandler = deps.nodeCheckHandler ?? defaultNodeCheckHandler;
  const nodeStatusHandler = deps.nodeStatusHandler ?? defaultNodeStatusHandler;
  const agentStatusHandler = deps.agentStatusHandler ?? defaultAgentStatusHandler;
  const hostPrepareHandler = deps.hostPrepareHandler ?? defaultHostPrepareHandler;
  const nodeInitHandler = deps.nodeInitHandler ?? defaultNodeInitHandler;
  const nodeSyncHandler = deps.nodeSyncHandler ?? defaultNodeSyncHandler;
  const mcpHandler = deps.mcpHandler ?? defaultMcpHandler;

  let exitCode = 0;
  const runtime: CliRuntime = {
    io,
    version,
    hc,
    nodeCheckHandler,
    nodeStatusHandler,
    agentStatusHandler,
    hostPrepareHandler,
    nodeInitHandler,
    nodeSyncHandler,
    mcpHandler,
    setExitCode: (code: number) => {
      exitCode = code;
    },
  };

  const program = createCliProgram(runtime);

  if (argv.length === 0) {
    program.outputHelp();
    return 0;
  }

  try {
    await program.parseAsync([...argv], { from: 'user' });
    return exitCode;
  } catch (err) {
    if (err instanceof CommanderError) {
      if (
        err.exitCode === 0 ||
        err.code === 'commander.helpDisplayed' ||
        err.code === 'commander.version'
      ) {
        return 0;
      }
      return 2;
    }
    throw err;
  }
}
