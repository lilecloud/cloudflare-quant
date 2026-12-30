// @quant/core：Cloudflare 量化项目的统一共享层。
// 分层（架构方案 §3.3）：
//   time/cache/instruments/types/keys —— 无业务逻辑的基础内核；
//   data/*   —— 多源采集、归一、存储与统一读取（Phase 1）；
//   rules/*  —— 代码内置规则（Phase 2）；
//   notify/* —— 统一消息发送（Phase 3）；
//   strategy/* —— 纯决策函数（Phase 4）。
// 策略层禁止自行 fetch / 直读 KV / 读 env（硬约束 C6）。

export * from './time';
export * from './cache';
export * from './instruments';
export * from './types';
export * from './keys';
export * from './rules';
