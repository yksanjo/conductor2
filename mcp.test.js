'use strict';

// No-mock tests for the Conductor V2 MCP server. Exercises the in-process tool layer
// (callTool) for the safe/read tools + plan_swarm dry-run, plus a real stdio round-trip
// through the JSON-RPC loop. fire_swarm/stop_swarm are NOT exercised here — they spawn real
// tmux windows; they're covered by swarm.js's own tests via the cmd test seam.

const assert = require('assert');
const { spawn } = require('child_process');
const path = require('path');
const { TOOLS, callTool } = require('./mcp');

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); console.log('  ✓ ' + msg); passed++; }

function parse(res) {
  assert.ok(res && res.content && res.content[0] && res.content[0].type === 'text', 'tool returns text content');
  return JSON.parse(res.content[0].text);
}

(async () => {
  // ---- tool registry ----
  const names = TOOLS.map((t) => t.name);
  for (const n of ['list_formations', 'list_presets', 'plan_swarm', 'fire_swarm', 'list_swarms', 'stop_swarm']) {
    ok(names.includes(n), `tool registered: ${n}`);
  }
  ok(TOOLS.every((t) => t.inputSchema && t.inputSchema.type === 'object'), 'every tool has an object inputSchema');
  ok(TOOLS.find((t) => t.name === 'stop_swarm').inputSchema.required.includes('name'), 'stop_swarm requires name');

  // ---- list_formations ----
  const forms = parse(await callTool('list_formations', {}));
  const fkeys = forms.formations.map((f) => f.key).sort();
  assert.deepStrictEqual(fkeys, ['hierarchical', 'mesh', 'pipeline'], 'three formations present');
  ok(true, 'list_formations returns hierarchical, mesh, pipeline');
  ok(forms.formations.every((f) => f.diagram && f.whenToUse), 'each formation carries a diagram + when-to-use');

  // ---- list_presets ----
  const pre = parse(await callTool('list_presets', {}));
  const pkeys = pre.presets.map((p) => p.key).sort();
  assert.deepStrictEqual(pkeys, ['deep-research', 'market-bots', 'web3-security'], 'three presets present');
  ok(true, 'list_presets returns the three presets');
  ok(pre.presets.find((p) => p.key === 'deep-research').topology === 'hierarchical', 'deep-research preset is hierarchical');

  // ---- plan_swarm dry-run (launches nothing) ----
  const plan = parse(await callTool('plan_swarm', { name: 'mcp-test', purpose: 'Test the planner end to end.', topology: 'pipeline', agents: 3 }));
  ok(plan.dryRun === true, 'plan_swarm is a dry run');
  ok(plan.topology === 'pipeline' && plan.members.length === 3, 'plan honors topology + crew size (pipeline, 3)');
  ok(plan.agents.every((a) => a.window && a.role && a.briefingPath), 'planned agents have window, role, briefingPath');
  ok(plan.agents.every((a) => a.briefing === undefined), 'briefing bodies omitted by default (token-lean)');
  const planFull = parse(await callTool('plan_swarm', { name: 'mcp-test', purpose: 'x', includeBriefings: true }));
  ok(planFull.agents.every((a) => typeof a.briefing === 'string' && a.briefing.length > 0), 'includeBriefings returns full briefing text');

  // ---- plan_swarm from a preset ----
  const planPreset = parse(await callTool('plan_swarm', { preset: 'web3-security' }));
  ok(planPreset.topology === 'pipeline' && planPreset.members.length === 4, 'preset web3-security plans 4-agent pipeline');
  ok(Array.isArray(planPreset.warnings) && planPreset.warnings.some((w) => /placeholder/i.test(w)), 'unfilled <TARGET> placeholder surfaces as a warning');

  // ---- error paths throw cleanly (the loop turns these into isError content) ----
  // plan with neither purpose nor preset must throw
  let threw = false;
  try { await callTool('plan_swarm', { name: 'x' }); } catch (e) { threw = /purpose/.test(e.message); }
  ok(threw, 'plan_swarm with no purpose/preset throws a purpose error');

  let stopThrew = false;
  try { await callTool('stop_swarm', {}); } catch (e) { stopThrew = /name/.test(e.message); }
  ok(stopThrew, 'stop_swarm without a name throws');

  // ---- list_swarms is safe with no live swarms ----
  const live = parse(await callTool('list_swarms', {}));
  ok(typeof live.count === 'number' && Array.isArray(live.swarms), 'list_swarms returns a count + array');

  let unknownErr = false;
  try { await callTool('nope', {}); } catch (e) { unknownErr = /unknown tool/.test(e.message); }
  ok(unknownErr, 'unknown tool name throws');

  // ---- real stdio round-trip through the JSON-RPC loop ----
  await new Promise((resolve, reject) => {
    const child = spawn('node', [path.join(__dirname, 'mcp.js')], { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    const reqs = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_formations', arguments: {} } },
    ];
    child.stdin.write(reqs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    setTimeout(() => {
      child.stdin.end();
      const lines = out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const init = lines.find((l) => l.id === 1);
      const list = lines.find((l) => l.id === 2);
      const call = lines.find((l) => l.id === 3);
      try {
        ok(init && init.result.serverInfo.name === 'conductor2', 'stdio: initialize returns serverInfo conductor2');
        ok(list && list.result.tools.length === TOOLS.length, 'stdio: tools/list returns all tools');
        const body = JSON.parse(call.result.content[0].text);
        ok(body.formations && body.formations.length === 3, 'stdio: tools/call list_formations returns 3 formations');
        child.kill();
        resolve();
      } catch (e) { child.kill(); reject(e); }
    }, 1500);
  });

  console.log(`\n${passed} assertions passed.`);
})().catch((e) => { console.error('✗', e.message); process.exit(1); });
