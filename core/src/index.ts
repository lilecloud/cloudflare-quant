// @quant/core：Cloudflare 量化项目的统一共享层。
// 分层（架构方案 §3.3）：
//   time/cache/instruments/types/keys —— 无业务逻辑的基础内核；
//   data/*      —— 多源采集（sources）、统一存储（store）、统一读取（read）与持久化（five-etf-store）；
//   rules.ts    —— 代码内置规则（信号监控阈值与指标文案）；
//   notify/*    —— 统一消息发送（send）、模板（templates）、outbox 与信号邮件组合（signal）；
//   strategy/*  —— 纯决策函数（五腿组合）。
// 策略层禁止自行 fetch / 直读 KV / 读 env（硬约束 C6）。

export * from './time';
export * from './cache';
export * from './instruments';
export * from './types';
export * from './keys';
export * from './rules';

// 数据基座
export * from './data/store';
export * from './data/read';
export * from './data/five-etf-store';
export * from './data/sources/quotes';

// 消息推送
export * from './notify/send';
export * from './notify/templates';
export * from './notify/signal';
export * from './notify/outbox';

// 策略（纯决策）
export * from './strategy/five-etf';
