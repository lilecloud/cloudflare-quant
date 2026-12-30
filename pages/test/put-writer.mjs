// Pages PUT 的「引擎进度字段单一写者」回归（miniflare 内存 KV，不碰生产）。
// 守的是 P1-14：lastSwitch / lastRebalance / spxGapSince 由 Worker 与「确认已成交」通道维护，
// 普通保存（含开着旧标签页带回来的旧值/null）一律不得覆盖。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Miniflare } from 'miniflare';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');

const out = mkdtempSync(join(tmpdir(), 'put-writer-'));
const bundle = join(out, 'api.mjs');
const dummy = join(out, 'w.mjs');
writeFileSync(dummy, 'export default { fetch() { return new Response("ok"); } };\n');

execFileSync('npx', ['esbuild', join(REPO_ROOT, 'pages/functions/api/five-etf.ts'),
  '--bundle', '--format=esm', '--platform=node', `--outfile=${bundle}`], { cwd: REPO_ROOT, stdio: 'pipe' });

const { onRequestPut } = await import(`${pathToFileURL(bundle).href}?t=${Date.now()}`);
const mf = new Miniflare({ modules: [{ type: 'ESModule', path: dummy }], modulesRoot: out, kvNamespaces: ['MONITOR_KV'] });
const kv = await mf.getKVNamespace('MONITOR_KV');
const env = { MONITOR_KV: kv };

const POS = { RED: 8300, A500: 4700, SPX: 100, GOLD: 100, BOND: 100, PARK: 100 };
const stored = { positions: POS, cash: 0, activeBand: 'S', lastSwitch: '2026-08', lastRebalance: '2026-06', spxGapSince: '2026-10' };

let failures = 0;
function check(name, condition, extra = '') {
  if (condition) console.log(`PASS  ${name}`);
  else { failures += 1; console.log(`FAIL  ${name}${extra ? '\n      ' + extra : ''}`); }
}
const put = (body) => onRequestPut({ env, request: { json: async () => body } });
const read = async () => JSON.parse(await kv.get('five_etf:portfolio'));
async function seed() {
  await kv.put('five_etf:portfolio', JSON.stringify(stored));
  await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: '2026-11', pendingBand: 'B', pendingSince: '2026-11' }));
}
const chinaMonth = () => new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit',
}).format(new Date()).slice(0, 7);

// A) 旧标签页普通保存：带着加载时的旧值/null，也不许覆盖引擎进度
await seed();
await put({ positions: POS, cash: 0, activeBand: 'S', lastSwitch: null, lastRebalance: null });
{
  const p = await read();
  const s = JSON.parse(await kv.get('five_etf:state'));
  check('P1-14 普通保存保留 lastSwitch', p.lastSwitch === '2026-08', JSON.stringify(p.lastSwitch));
  check('P1-14 普通保存保留 lastRebalance', p.lastRebalance === '2026-06', JSON.stringify(p.lastRebalance));
  check('P1-14 普通保存保留 spxGapSince', p.spxGapSince === '2026-10', JSON.stringify(p.spxGapSince));
  check('P1-10 普通保存不清 pendingBand', s.pendingBand === 'B', JSON.stringify(s.pendingBand));
}

// B) 确认已成交：采信传来的建议月份，并清待确认
await seed();
await put({ positions: POS, cash: 0, activeBand: 'B', lastSwitch: '2026-11', confirm: true });
{
  const p = await read();
  const s = JSON.parse(await kv.get('five_etf:state'));
  check('P1-13 确认写入建议月份', p.lastSwitch === '2026-11', JSON.stringify(p.lastSwitch));
  check('P1-13 确认后清 pendingBand', s.pendingBand === null, JSON.stringify(s.pendingBand));
  check('P1-14 确认保留 lastRebalance', p.lastRebalance === '2026-06', JSON.stringify(p.lastRebalance));
}

// C) 用户直接改档位（未点确认）：切换发生在当月
await seed();
await put({ positions: POS, cash: 0, activeBand: 'B' });
{
  const p = await read();
  const now = chinaMonth();
  check('P1-13 改档位记当月为切换月', p.lastSwitch === now, `${p.lastSwitch} vs ${now}`);
  check('P1-14 改档位保留 spxGapSince', p.spxGapSince === '2026-10', JSON.stringify(p.spxGapSince));
}

// D) 显式回填缺口起始月（页面不提交，API 仍接受）
await seed();
await put({ positions: POS, cash: 0, activeBand: 'S', spxGapSince: '2026-09' });
{
  const p = await read();
  check('P1-14 显式 spxGapSince 被采信', p.spxGapSince === '2026-09', JSON.stringify(p.spxGapSince));
  check('P1-14 回填不影响 lastSwitch', p.lastSwitch === '2026-08', JSON.stringify(p.lastSwitch));
}

await mf.dispose();
console.log(`\n${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
process.exit(failures ? 1 : 0);