// The test cases. `node tests.mjs` moves finished results from PART into OUT and prints how many runs are left.
import fs from 'node:fs';
const { CORPUS, OUT, PART, START } = process.env, REPEAT = +process.env.REPEAT, HOME = `${OUT}.home`, parse = (l) => { try { return [JSON.parse(l)]; } catch { return []; } };
const lines = (f) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').flatMap(parse) : []), cost = (t) => (t ? (t.prompt * 0.10 - (t.completionDetails?.cacheReadInputTokens ?? 0) * 0.09 + t.completion * 0.50) / 1e6 : 0);

export default function tests() {
  const done = lines(OUT).filter((v) => v.repeat === REPEAT).map((v) => v.run_id);
  return fs.readdirSync(`${CORPUS}/runs`).map((f) => f.replace('.json', '')).filter((id) => !done.includes(id)).sort().map((run_id) => {
    const { messages, tools } = JSON.parse(fs.readFileSync(`${CORPUS}/openai/${run_id}.json`, 'utf8')), tools_file = `${HOME}/tools-${run_id}.json`;
    fs.mkdirSync(HOME, { recursive: true }); fs.writeFileSync(tools_file, JSON.stringify(tools));
    const goal = messages.filter((m) => !['assistant', 'tool'].includes(m.role)).map((m) => `${m.role === 'user' ? 'Customer' : 'Instructions of the agent'}: ${m.content}`).join('\n\n');
    const assert = [{ type: 'trace-error-spans' }, { type: 'trajectory:goal-success', value: '{{goal}}' }, { type: 'is-valid-openai-tools-call', transform: 'context.metadata.tool_calls' }];
    return { vars: { run_id, tools_file, goal }, assert: assert.slice(0, messages.some((m) => m.tool_calls) ? 3 : 2) }; }); }

if (process.argv[1].endsWith('tests.mjs')) {
  const rows = lines(PART), runtime_ms = Math.round(((Date.now() - START * 1000) * Math.min(4, rows.length)) / rows.length) || null;
  for (const r of rows) {
    const checks = r.gradingResult?.componentResults ?? [], bad = checks.filter((c) => !c.pass), broken = r.failureReason === 2 || checks.length < 2 || checks.some((c) => c.metadata?.graderError);
    const reason = bad.map((c) => `${c.assertion?.type}: ${c.reason}`).join('\n') || r.error || null, cost_usd = checks.reduce((s, c) => s + cost(c.tokensUsed), 0);
    fs.appendFileSync(OUT, `${JSON.stringify({ run_id: r.vars.run_id, repeat: REPEAT, verdict: broken ? 'error' : bad.length ? 'fail' : 'pass', failure_types: [], reason, runtime_ms, cost_usd })}\n`); }
  fs.rmSync(PART, { force: true }); console.log(tests().length); }
