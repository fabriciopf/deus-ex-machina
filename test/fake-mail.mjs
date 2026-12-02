#!/usr/bin/env node
// Stand-in for `claude -p --output-format stream-json` reading Gmail (D146).
// FAKE_MAIL=none: no Gmail tool; FAKE_MAIL=threads: calls search_threads and gets FAKE_MAIL_RAW.
import fs from 'node:fs';

const mode = process.env.FAKE_MAIL ?? 'threads';
if (process.env.FAKE_MAIL_LOG) fs.appendFileSync(process.env.FAKE_MAIL_LOG, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }) + '\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const TOOL = 'mcp__claude_ai_Gmail__search_threads';
process.stdin.resume();
process.stdin.on('end', () => {
  out({ type: 'system', subtype: 'init', tools: ['ToolSearch', ...(mode === 'none' ? [] : [TOOL])], mcp_servers: [] });
  if (mode === 'none') {
    setTimeout(() => process.exit(0), 10_000);
    return;
  }
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'm1', name: TOOL, input: {} }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'm1', content: [{ type: 'text', text: process.env.FAKE_MAIL_RAW ?? '{}' }] }] } });
  // The model's text never counts: only the tool result does.
  out({ type: 'result', subtype: 'success', is_error: false, result: '{"threads":[]}' });
  process.exit(0);
});
