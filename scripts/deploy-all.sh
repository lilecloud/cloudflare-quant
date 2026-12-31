#!/usr/bin/env bash
# 一条命令把当前工作区部署到 Cloudflare：先对拍 → Worker → Pages，任一失败不影响其余、最后统一报错。
#
# 用法：scripts/deploy-all.sh [tag名]
# 环境变量：
#   SKIP_PARITY=1   跳过 npm run parity（不建议）
#
# 为什么必须清代理：wrangler 的 API 请求走系统代理会 fetch failed，部署必须直连。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
TAG="${1:-—}"

unset https_proxy http_proxy all_proxy HTTPS_PROXY HTTP_PROXY ALL_PROXY

fail=0

echo "=== 0/3 对拍 npm run parity（tag: ${TAG}）==="
if [ "${SKIP_PARITY:-0}" = "1" ]; then
  echo "SKIP_PARITY=1，跳过对拍"
elif npm run parity > /tmp/quant-parity.log 2>&1; then
  tail -1 /tmp/quant-parity.log
else
  echo "对拍未通过 —— 中止部署（日志 /tmp/quant-parity.log）" >&2
  tail -20 /tmp/quant-parity.log >&2
  exit 1
fi

echo "=== 1/3 部署 Worker（cron）==="
worker_out="$(cd "$ROOT/worker" && npx wrangler deploy 2>&1)"
worker_rc=$?
printf '%s\n' "$worker_out" | tail -8
if [ $worker_rc -ne 0 ]; then
  echo "Worker 部署失败（exit $worker_rc）" >&2
  fail=1
fi

echo "=== 2/3 部署 Pages（页面 + API + 口令门）==="
# 必须在 pages/ 目录执行，否则 wrangler 不会编译上传 functions/
pages_out="$(cd "$ROOT/pages" && npx wrangler pages deploy public --project-name quant --commit-dirty=true 2>&1)"
pages_rc=$?
printf '%s\n' "$pages_out" | tail -8
if [ $pages_rc -ne 0 ]; then
  echo "Pages 部署失败（exit $pages_rc）" >&2
  fail=1
fi

echo "=== 3/3 结果 ==="
if [ $fail -ne 0 ]; then
  echo "部署未全部成功（tag: ${TAG}）。修好后重跑：scripts/deploy-all.sh ${TAG}" >&2
  exit 1
fi
echo "部署完成：Worker + Pages（tag: ${TAG}）"
