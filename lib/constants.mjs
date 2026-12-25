/**
 * 共享常量。
 *
 * v6 之后这里只剩注入标记：`KINDS` / `REWARDS` / `isValidKind` / `isValidReward`
 * 原本是给 `extract`（校验模型输出）和 `process-store`（校验落盘条目）用的，
 * 那两个模块已随外部 LLM 提炼链路一起删除，这些常量成了零引用。
 *
 * 依赖：无。任何模块都可以安全 import 它，不会形成循环依赖。
 */

/** 插件自己产生的 user/message 标记前缀。 */
export const BRAIN_KIND_PREFIX = 'brain:';

/** 注入消息的 source.kind。 */
export const INJECT_KIND = 'brain:memory-inject';
