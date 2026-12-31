// 本地验证 cron 异常告警：模拟 runMonitor / runFiveEtf 抛错，看是否发告警、恢复是否发「已恢复」。
// 零副作用：Miniflare 内存 KV（持久化到临时目录以便跨实例串场景）+ 桩模块，不发真邮件。
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { Miniflare } from 'miniflare';

const HERE = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const outDir = mkdtempSync(join(tmpdir(), 'cron-alert-'));
const persist = mkdtempSync(join(tmpdir(), 'cron-alert-kv-'));
const outFile = join(outDir, 'worker.mjs');

writeFileSync(join(outDir, 'monitoring.mjs'), `
export async function runMonitor(env) {
  if (env.__FAIL === 'monitor' || env.__FAIL === 'both') throw new Error('PE_HISTORY 读取超时');
  return { items: [], changedEvents: [] };
}
`);
writeFileSync(join(outDir, 'five-etf.mjs'), `
export async function runFiveEtf(env) {
  if (env.__FAIL === 'five' || env.__FAIL === 'both') throw new Error('腾讯行情 502');
  return { status: 'ready', activeBand: 'S', mode: null, orders: [] };
}
export async function probeTencent() { return { ok: true }; }
`);
writeFileSync(join(outDir, 'notify.mjs'), `
export async function sendOpsEmail(subject, text, env) {
  const n = Number((await env.MONITOR_KV.get('test:seq')) || '0') + 1;
  await env.MONITOR_KV.put('test:seq', String(n));
  await env.MONITOR_KV.put('test:mail:' + String(n).padStart(3, '0'), JSON.stringify({ subject, text }));
  return true;
}
export async function sendAlertEmail() {}
export async function sendFiveEtfEmail() { return true; }
`);

await esbuild.build({
  entryPoints: [join(HERE, 'worker/src/index.ts')],
  bundle: true, format: 'esm', platform: 'neutral', outfile: outFile,
  plugins: [{
    name: 'stubs',
    setup(build) {
      build.onResolve({ filter: /^\.\/lib\/(monitoring|five-etf|notify)$/ }, (a) => ({
        path: join(outDir, `${a.path.split('/').pop()}.mjs`),
      }));
    },
  }],
});

async function scheduled(fail) {
  const mf = new Miniflare({
    modules: [{ type: 'ESModule', path: outFile }],
    modulesRoot: outDir,
    kvNamespaces: ['MONITOR_KV', 'PE_HISTORY'],
    kvPersist: persist,
    bindings: { __FAIL: fail },
  });
  const w = await mf.getWorker();
  await w.scheduled({ cron: '0 12 * * *', scheduledTime: Date.now() });
  const kv = await mf.getKVNamespace('MONITOR_KV');
  const list = await kv.list({ prefix: 'test:mail:' });
  const ms = [];
  for (const k of list.keys) ms.push(JSON.parse(await kv.get(k.name)));
  const alert = await kv.get('cron:alert');
  await mf.dispose();
  return { ms, alert };
}

console.log('== 1) 两段都失败 → 期望 1 封「监控异常」 ==');
{
  const { ms, alert } = await scheduled('both');
  console.log('邮件数:', ms.length, '| 主题:', ms.map((x) => x.subject).join(' / '));
  if (ms[0]) console.log('--- 正文 ---\n' + ms[0].text);
  console.log('cron:alert =', alert);
}

console.log('\n== 2) 再失败一次（同一天）→ 期望不重复发 ==');
{
  const { ms, alert } = await scheduled('monitor');
  console.log('累计邮件数:', ms.length, '（仍应为 1）');
  console.log('cron:alert =', alert);
}

console.log('\n== 3) 恢复正常 → 期望 1 封「已恢复」且清空告警状态 ==');
{
  const { ms, alert } = await scheduled('');
  console.log('累计邮件数:', ms.length, '| 主题:', ms.map((x) => x.subject).join(' / '));
  const last = ms[ms.length - 1];
  if (last) console.log('--- 正文 ---\n' + last.text);
  console.log('cron:alert =', alert);
}

console.log('\n== 4) 恢复后再正常跑一次 → 期望不再发信 ==');
{
  const { ms } = await scheduled('');
  console.log('累计邮件数:', ms.length, '（应仍为 2）');
}
