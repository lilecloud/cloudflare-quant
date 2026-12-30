// worker 侧适配层：实现已迁至 @quant/core 的统一数据基座（core/src/data + sources/csindex）。
// 保留本文件路径，原因有二：① 对拍脚本按路径替换桩（worker/test/parity/stubs/csindex.mjs）；
// ② worker 内各模块统一从 './csindex' 取数，不直接依赖 core 的内部文件结构。
export {
  loadPEHistory,
  getPEHistory,
  refreshAndGet,
  calcPercentile,
  scoreAndAction,
  fetchIndicator,
  mergePEData,
  getLastUpdated,
  setLastUpdated,
} from '@quant/core';
export type { PEItem, CloseItem } from '@quant/core';
