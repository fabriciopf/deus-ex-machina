#!/usr/bin/env node
// Stand-in for `claude -p --output-format stream-json` reading Slack (D146).
// FAKE_SLACK=none: no Slack tool; FAKE_SLACK=items: searches and answers FAKE_SLACK_ANSWER;
// FAKE_SLACK=nosearch: answers without searching (the answer must not count).
import fs from 'node:fs';

const mode = process.env.FAKE_SLACK ?? 'items';
if (process.env.FAKE_SLACK_LOG) fs.appendFileSync(process.env.FAKE_SLACK_LOG, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + '\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const TOOL = 'mcp__claude_ai_Slack__slack_search_public_and_private';
let prompt = '';
process.stdin.on('data', (d) => (prompt += d));
process.stdin.on('end', () => {
  if (process.env.FAKE_SLACK_LOG) fs.appendFileSync(process.env.FAKE_SLACK_LOG, JSON.stringify({ prompt }) + '\n');
  out({ type: 'system', subtype: 'init', tools: ['ToolSearch', ...(mode === 'none' ? [] : [TOOL])], mcp_servers: [] });
  if (mode === 'none') {
    setTimeout(() => process.exit(0), 10_000);
    return;
  }
  out({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', utilization: 0.37, resetsAt: 1900000000 } });
  if (mode !== 'nosearch') {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 's1', name: TOOL, input: {} }] } });
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 's1', content: [{ type: 'text', text: '# Search Results' }] }] } });
  }
  out({ type: 'result', subtype: 'success', is_error: false, result: process.env.FAKE_SLACK_ANSWER ?? '{"items":[]}' });
  process.exit(0);
});
