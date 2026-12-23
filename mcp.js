#!/usr/bin/env node
'use strict';

// Conductor V2 MCP server — design and fire Claude Code swarms from any MCP-aware agent.
// Zero dependencies. Speaks MCP over stdio (newline-delimited JSON-RPC 2.0).
//
// Where V1's MCP (../conductor/mcp.js) WATCHES windows you already opened, V2 flips the
// order: you describe a fleet — a formation (topology) + a purpose + a crew size — and FIRE
// it as N coordinating Claude Code windows in the conductor2 tmux session. This server is the
// agent-facing front door to that, mirroring the CLI (`conductor2`) and the web launch pad.
//
// Safe / read tools:
//   list_formations  — the swarm shapes (hierarchical · pipeline · mesh): diagram + when to use
//   list_presets     — premade launch configs (deep-research, market-bots, web3-security)
//   plan_swarm       — DRY RUN: resolve a config into concrete agents + briefings, launch nothing
//   list_swarms      — live swarms grouped from the managed-window registry
// Action tools (spawn real processes — call deliberately):
//   fire_swarm       — launch the swarm: opens N tmux windows, each a Claude Code session that
//                      coordinates via files + `swarm-say`. Spends tokens. All-or-nothing.
//   stop_swarm       — kill every window of one swarm. Irreversible — confirm before calling.
//
// Coordination is two dumb, reliable channels: a shared swarm directory for artifacts and a
// per-swarm `swarm-say <window> "<line>"` helper (tmux send-keys) with a baked-in member
// allowlist. The formation decides who talks to whom and who starts; the purpose decides what.

const swarm = require('./swarm');
const topologies = require('./topologies');
const presets = require('./presets');
const pkg = require('./package.json');

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_INFO = { name: 'conductor2', version: pkg.version };

// Shared config schema for plan_swarm / fire_swarm — keep them identical so a plan you like
// fires with the exact same arguments.
const SWARM_CONFIG_PROPS = {
  purpose: { type: 'string', description: 'The mission — one paragraph of what this fleet is for. Required unless a preset supplies it. Templated placeholders like <TOPIC> are warned about, not blocked.' },
  preset: { type: 'string', description: 'Optional preset key (deep-research | market-bots | web3-security). Supplies topology, crew size, role hints, and a purpose template you can override.' },
  topology: { type: 'string', description: 'Formation: hierarchical | pipeline | mesh. Defaults to the preset\'s, else hierarchical.' },
  agents: { type: 'integer', description: 'Crew size (clamped to the formation min and 8). Defaults to the preset\'s, else 4.' },
  name: { type: 'string', description: 'Swarm name (sanitized; used for windows + the swarm dir). Defaults to the preset key or "swarm".' },
  roleHints: { type: 'array', items: { type: 'string' }, description: 'Per-worker role one-liners, in order. Defaults to the preset\'s.' },
  cwd: { type: 'string', description: 'Working directory the windows launch in. Defaults to $HOME. Must exist.' },
  model: { type: 'string', description: 'Model id for `claude --model`. Defaults to claude-fable-5.' },
  permissionMode: { type: 'string', description: 'acceptEdits (default) | default | plan | bypassPermissions.' },
};

const TOOLS = [
  {
    name: 'list_formations',
    description: 'The three swarm formations (topologies) with an ASCII diagram and when to use each. Read-only.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_presets',
    description: 'Premade swarm launch configs (deep-research, market-bots, web3-security): formation, crew size, role hints, and a purpose template. Read-only.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'plan_swarm',
    description: 'DRY RUN. Resolve a swarm config into concrete agents (window names, roles, launch order) and per-agent briefings — without launching anything. Use this to preview a fleet before fire_swarm.',
    inputSchema: {
      type: 'object',
      properties: { ...SWARM_CONFIG_PROPS, includeBriefings: { type: 'boolean', description: 'Include the full per-agent briefing text (large). Default false — paths only.' } },
    },
  },
  {
    name: 'fire_swarm',
    description: 'LAUNCH a swarm: opens N Claude Code windows in tmux, each kicked off with its role briefing, coordinating via files + swarm-say. Spawns real processes and spends tokens. All-or-nothing (refuses if a target window name is already live). Requires tmux and the claude CLI.',
    inputSchema: { type: 'object', properties: SWARM_CONFIG_PROPS, required: [] },
  },
  {
    name: 'list_swarms',
    description: 'Live swarms grouped from the managed-window registry: each swarm with its formation and member windows. Read-only.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'stop_swarm',
    description: 'Kill every window of one swarm. IRREVERSIBLE — reports honest per-window stopped[]/failed[]. Confirm with the human before calling unless they already authorized it.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string', description: 'The swarm name to stop.' } },
      required: ['name'],
    },
  },
];

function textResult(obj) {
  const text = typeof obj === 'string' ? obj : JSON.stringify(obj, null, 2);
  return { content: [{ type: 'text', text }] };
}

// Pull the swarm-config fields out of MCP args (shared by plan_swarm / fire_swarm).
function configFromArgs(args) {
  const cfg = {};
  for (const k of ['purpose', 'preset', 'topology', 'name', 'cwd', 'model', 'permissionMode']) {
    if (args[k] !== undefined) cfg[k] = args[k];
  }
  if (args.agents !== undefined) cfg.agents = args.agents;
  if (Array.isArray(args.roleHints)) cfg.roleHints = args.roleHints;
  return cfg;
}

async function callTool(name, args) {
  args = args || {};

  if (name === 'list_formations') {
    return textResult({
      formations: topologies.list().map((t) => ({
        key: t.key, name: t.name, shape: t.sub, emoji: t.emoji, minAgents: t.minAgents,
        diagram: t.diagram, whenToUse: t.desc,
      })),
    });
  }

  if (name === 'list_presets') {
    return textResult({
      presets: presets.list().map((p) => ({
        key: p.key, title: p.title, emoji: p.emoji, topology: p.topology, agents: p.agents,
        desc: p.desc, roleHints: p.roleHints,
      })),
    });
  }

  if (name === 'plan_swarm') {
    const p = swarm.plan(configFromArgs(args));
    return textResult({
      dryRun: true,
      swarm: p.swarm, topology: p.topology, model: p.model, cwd: p.cwd, dir: p.dir,
      permissionMode: p.permissionMode, members: p.members, launchOrder: p.launchOrder,
      agents: p.agents.map((a) => ({
        window: a.window, role: a.role, slot: a.slot, initiator: !!a.initiator,
        briefingPath: a.briefingPath,
        ...(args.includeBriefings ? { briefing: a.briefing } : {}),
      })),
      warnings: p.warnings,
      next: 'Call fire_swarm with the same arguments to launch it.',
    });
  }

  if (name === 'fire_swarm') {
    const r = swarm.fire(configFromArgs(args));
    if (!r.ok) {
      return textResult({
        ok: false, error: r.error,
        plan: r.plan ? { swarm: r.plan.swarm, topology: r.plan.topology, members: r.plan.members } : undefined,
      });
    }
    return textResult({
      ok: true, swarm: r.swarm, topology: r.topology, model: r.model, cwd: r.cwd, dir: r.dir,
      agents: r.agents.map((a) => ({ window: a.window, role: a.role, initiator: a.initiator, ok: a.ok, error: a.error })),
      attach: r.attach, warnings: r.warnings,
      note: 'Swarm fired. Watch it with list_swarms, or the V1 conductor cockpit (adapter claude-code). Stop it with stop_swarm.',
    });
  }

  if (name === 'list_swarms') {
    const live = swarm.listSwarms();
    return textResult({ count: live.length, swarms: live });
  }

  if (name === 'stop_swarm') {
    if (!args.name) throw new Error('stop_swarm needs a "name"');
    return textResult(swarm.stopSwarm(args.name));
  }

  throw new Error(`unknown tool: ${name}`);
}

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

async function handle(msg) {
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  switch (method) {
    case 'initialize':
      reply(id, {
        protocolVersion: (params && params.protocolVersion) || PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
      return;
    case 'notifications/initialized':
    case 'initialized':
      return;
    case 'ping':
      if (!isNotification) reply(id, {});
      return;
    case 'tools/list':
      reply(id, { tools: TOOLS });
      return;
    case 'tools/call': {
      const tname = params && params.name;
      try {
        const result = await callTool(tname, params && params.arguments);
        reply(id, result);
      } catch (e) {
        reply(id, { content: [{ type: 'text', text: 'Error: ' + e.message }], isError: true });
      }
      return;
    }
    default:
      if (!isNotification) fail(id, -32601, `method not found: ${method}`);
  }
}

function main() {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      handle(msg).catch((e) => process.stderr.write('conductor2-mcp error: ' + e.message + '\n'));
    }
  });
  process.stdin.on('end', () => process.exit(0));
  process.stderr.write('conductor2-mcp ready (stdio)\n');
}

if (require.main === module) main();
module.exports = { TOOLS, callTool };
