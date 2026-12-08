/**
 * 车船价格金额口径（统计 / 报表 / 导出的唯一判据）
 *
 * 常规：vessel_price / veh_price 恒为「元/吨」单价，金额 = 单价 × 重量，
 *       price_mode 只记录录入方式，不参与换算。
 *
 * 特例（发运重量为 0）：没有吨数就换算不出单价，此时用户只能按「打包价」录入，
 *       而这个打包价本身就是这笔的总价 —— 原样存进 vessel_price / veh_price，
 *       并以 price_mode = 1 标记。这类记录的金额就是该值本身，不再乘重量。
 *
 * 判据必须同时满足「打包价」与「无重量」两个条件：
 *   - 只判无重量：会把「每吨单价 + 重量为 0」（金额本就是 0）误算成总价；
 *   - 只判打包价：会把正常按吨结算的打包价录入（存的仍是单价）误算成总价。
 */

const LUMP_SUM_MODE = 1;

// 是否为「无重量打包价（总价）」记录
function isLumpSumPrice(price, weight, priceMode) {
  return (
    Number(priceMode) === LUMP_SUM_MODE &&
    !(Number(weight) > 0) &&
    Number(price) > 0
  );
}

// 金额：单价×重量，或（无重量打包价时）该值本身。
// price <= 0（0 未录入 / -1 不需结算）一律返回 0，与既有 `price > 0 ? ... : 0` 口径一致。
function vesselAmount(price, weight, priceMode) {
  const p = Number(price) || 0;
  if (!(p > 0)) return 0;
  const w = Number(weight) || 0;
  return isLumpSumPrice(p, w, priceMode) ? p : p * w;
}

// 聚合表达式版：入参均为字段表达式（$ 开头的字符串或子表达式）
function vesselAmountExpr(priceExpr, weightExpr, modeExpr) {
  return {
    $cond: [
      {
        $and: [
          { $eq: [{ $ifNull: [modeExpr, 0] }, LUMP_SUM_MODE] },
          { $not: [{ $gt: [{ $ifNull: [weightExpr, 0] }, 0] }] },
          { $gt: [{ $ifNull: [priceExpr, 0] }, 0] },
        ],
      },
      priceExpr,
      { $multiply: [priceExpr, weightExpr] },
    ],
  };
}

// 单价表达式：无重量打包价没有单价可言，返回 0（保持「0 = 未录入单价」的既有语义）
function vesselSinglePriceExpr(priceExpr, weightExpr, modeExpr) {
  return {
    $cond: [
      {
        $and: [
          { $eq: [{ $ifNull: [modeExpr, 0] }, LUMP_SUM_MODE] },
          { $not: [{ $gt: [{ $ifNull: [weightExpr, 0] }, 0] }] },
        ],
      },
      0,
      priceExpr,
    ],
  };
}

module.exports = {
  LUMP_SUM_MODE,
  isLumpSumPrice,
  vesselAmount,
  vesselAmountExpr,
  vesselSinglePriceExpr,
};
