// Pages PUT 的「引擎字段单一写者」回归（miniflare 内存 KV，不碰生产）。
// v3.15 起：档位 activeBand 与进度字段 lastSwitch / lastRebalance / spxGapSince 全部由
// Worker 月检维护，页面 PUT 只接受 positions + cash，其余字段一律不采信。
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

// A) 旧标签页普通保存：body 里带回的旧档位/进度字段一律不采信（只认份额与现金）
await seed();
await put({ positions: POS, cash: 0, activeBand: 'S', lastSwitch: null, lastRebalance: null, spxGapSince: null });
{
  const p = await read();
  check('v3.15 普通保存保留 lastSwitch', p.lastSwitch === '2026-08', JSON.stringify(p.lastSwitch));
  check('v3.15 普通保存保留 lastRebalance', p.lastRebalance === '2026-06', JSON.stringify(p.lastRebalance));
  check('v3.15 普通保存保留 spxGapSince', p.spxGapSince === '2026-10', JSON.stringify(p.spxGapSince));
  check('v3.15 普通保存保留 activeBand', p.activeBand === 'S', JSON.stringify(p.activeBand));
}

// B) 页面传了别的档位（含 confirm 通道）→ 不采信，档位只由 Worker 月检写
await seed();
await put({ positions: POS, cash: 0, activeBand: 'B', lastSwitch: '2026-11', confirm: true });
{
  const p = await read();
  check('v3.15 PUT 不采信 activeBand', p.activeBand === 'S', JSON.stringify(p.activeBand));
  check('v3.15 PUT 不采信 lastSwitch', p.lastSwitch === '2026-08', JSON.stringify(p.lastSwitch));
}

// C) 显式回填缺口起始月也不再被采信（引擎单一写者）
await seed();
await put({ positions: POS, cash: 0, activeBand: 'S', spxGapSince: '2026-09' });
{
  const p = await read();
  check('v3.15 PUT 不采信 spxGapSince', p.spxGapSince === '2026-10', JSON.stringify(p.spxGapSince));
}

// D) 份额与现金照常写入（用户唯一要维护的输入）
await seed();
const newPos = { ...POS, PARK: 900, GOLD: 700 };
await put({ positions: newPos, cash: 0 });
{
  const p = await read();
  check('v3.15 份额正常写入', p.positions.PARK === 900 && p.positions.GOLD === 700, JSON.stringify(p.positions));
  check('v3.15 现金正常写入', p.cash === 0, JSON.stringify(p.cash));
}

// F) v3.16 核心：份额变了 + 有待执行建议 → 确认调仓（档位落地、冷却起算、建议清空）
await seed();
const executed = { ...POS, A500: 0, RED: 10600, GOLD: 300 };
{
  const res = await put({ positions: executed, cash: 0 });
  const body = await res.json();
  const p = await read();
  const st = JSON.parse(await kv.get('five_etf:state'));
  check('v3.16 份额变化确认换档：activeBand 落到建议档', p.activeBand === 'B', JSON.stringify(p.activeBand));
  check('v3.16 份额变化记 lastSwitch=当月', p.lastSwitch === chinaMonth(), `${p.lastSwitch} vs ${chinaMonth()}`);
  check('v3.16 确认后清空待执行建议', (st.pendingBand ?? null) === null, JSON.stringify(st.pendingBand));
  check('v3.16 返回 execution.diffs 供页面提示', body.execution?.diffs?.length === 3, JSON.stringify(body.execution?.diffs));
  check('v3.16 返回 execution.bandApplied', body.execution?.bandApplied === 'B', JSON.stringify(body.execution?.bandApplied));
}

// G) 份额不变（只改现金）→ 视为未调仓：档位、lastSwitch、建议全部原样
await seed();
{
  const res = await put({ positions: POS, cash: 500 });
  const body = await res.json();
  const p = await read();
  const st = JSON.parse(await kv.get('five_etf:state'));
  check('v3.16 份额不变不动档位', p.activeBand === 'S', JSON.stringify(p.activeBand));
  check('v3.16 份额不变不写 lastSwitch', p.lastSwitch === '2026-08', JSON.stringify(p.lastSwitch));
  check('v3.16 份额不变保留待执行建议', st.pendingBand === 'B', JSON.stringify(st.pendingBand));
  check('v3.16 份额不变 execution.diffs 为空', (body.execution?.diffs?.length ?? 0) === 0, JSON.stringify(body.execution));
}

// H) 份额变了但没有待执行建议 → 只更新份额，不碰档位
await seed();
await kv.put('five_etf:state', JSON.stringify({ lastReviewMonth: '2026-11', pendingBand: null, pendingSince: null }));
{
  const res = await put({ positions: { ...POS, PARK: 500 }, cash: 0 });
  const body = await res.json();
  const p = await read();
  check('v3.16 无建议时改份额不动档位', p.activeBand === 'S', JSON.stringify(p.activeBand));
  check('v3.16 无建议时不动 lastSwitch', p.lastSwitch === '2026-08', JSON.stringify(p.lastSwitch));
  check('v3.16 无建议时 bandApplied 为空', body.execution?.bandApplied === null, JSON.stringify(body.execution?.bandApplied));
}

// E) 非法份额被拒（负数）
await seed();
{
  const res = await put({ positions: { ...POS, RED: -1 }, cash: 0 });
  check('v3.15 非法份额返回 400', res.status === 400, String(res.status));
}

await mf.dispose();
console.log(`\n${failures === 0 ? '全部通过 ✅' : `${failures} 项失败 ❌`}`);
process.exit(failures ? 1 : 0);