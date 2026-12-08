import type { PriceMode } from './types'

// 车船价格输入方式在库里的表示：0 = 每吨单价，1 = 打包价
// 注意：vessel_price / vehicles[].veh_price 恒存「元/吨」单价，price_mode 只表示录入方式，
// 不参与金额换算（金额一律 = 单价 × 重量）。

export function priceModeFromDb(mode: unknown): PriceMode {
  return Number(mode) === 1 ? 'bale' : 'unit'
}

export function priceModeToDb(mode: PriceMode): number {
  return mode === 'bale' ? 1 : 0
}

// 显示用取整（去尾零）：15.273238231969941 → "15.273"，500 → "500"
function trimTo(value: number, decimals: number): string {
  return Number(value.toFixed(decimals)).toString()
}

// 单价（精确值）→ 当前输入方式下输入框里显示的值。
// **只在显示层取整**，精确值本身不变（入库的是精确值）。
export function unitPriceToInput(unitPrice: number, weight: number, mode: PriceMode): string {
  if (!(unitPrice > 0)) {
    return ''
  }
  return mode === 'bale' && weight > 0
    ? trimTo(unitPrice * weight, 2)
    : trimTo(unitPrice, 3)
}

// 输入框里的值 → 单价精确值（保存用）：打包价 ÷ 重量，每吨单价原样。
// 重量为 0 时没有吨数可换算，输入值本身就是这笔的总价，原样返回（落库后由 price_mode=1 标记）。
export function inputToUnitPrice(value: number | string, weight: number, mode: PriceMode): number {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(value)
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return 0
  }
  return mode === 'bale' && weight > 0 ? parsed / weight : parsed
}

// 是否「无重量打包价」：发运重量为 0、只能按打包价录入，此时存的是总价而不是单价。
// 判据必须同时满足「打包价」与「无重量」——只判无重量会把每吨单价（金额本就为 0）误当总价，
// 只判打包价会把正常按吨结算的打包价录入（存的仍是单价）误当总价。
// 与后端 utils/vessel-price.js 的 isLumpSumPrice 保持一致。
export function isLumpSumPrice(price: number, weight: number, mode: PriceMode): boolean {
  return mode === 'bale' && !(weight > 0) && price > 0
}

// 金额口径：常规 = 单价 × 重量；无重量打包价 = 该值本身即总价。
// price <= 0（0 未录入 / -1 不需结算）一律 0，与既有 `price > 0 ? ... : 0` 一致。
export function priceAmount(price: number, weight: number, mode: PriceMode): number {
  const p = Number(price) || 0
  if (!(p > 0)) {
    return 0
  }
  const w = Number(weight) || 0
  return isLumpSumPrice(p, w, mode) ? p : p * w
}
