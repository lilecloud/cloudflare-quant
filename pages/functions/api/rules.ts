// 规则只读接口。阈值/文案唯一来源是 @quant/core（代码内置，C2）：
// 不提供 PUT/在线编辑；历史 KV `rules` key 已废弃，Worker 不再读取。
import { RULES, INDICATOR_DOCS } from '@quant/core';
import { json, corsHeaders } from './monitor-shared';

export async function onRequestOptions(): Promise<Response> {
  return new Response(null, { headers: corsHeaders });
}

export async function onRequestGet(): Promise<Response> {
  return json({ rules: RULES, docs: INDICATOR_DOCS });
}
