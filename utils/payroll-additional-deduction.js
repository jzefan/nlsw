/**
 * 工资条「专项附加扣除」的明细口径。
 *
 * 不是一个总数，而是 6 个法定项目（个税法里的专项附加扣除）。
 * 「适用哪几项 + 每项常用金额」存在**薪资标准**里（`PayrollStandard.additionalDeductions`），
 * 每月实际金额在**工资条**里按项填写（`draft.additionalDeductionItems`），合计写进
 * `components.specialAdditionalDeductionCents` —— 个税只认这个合计（见 front_end/src/utils/income-tax.ts）。
 *
 * 金额按分存整数，**允许负数**（当期冲回多计的扣除），与 components 里那一项的校验口径一致。
 * 清单顺序即界面展示顺序，前端 `constants/payroll-fields.ts` 里有一份同序副本，改这里要一起改。
 */
const ADDITIONAL_DEDUCTION_KEYS = Object.freeze([
  'child_education',
  'continuing_education',
  'housing_loan_interest',
  'housing_rent',
  'elderly_support',
  'infant_care',
]);

const ADDITIONAL_DEDUCTION_LABELS = Object.freeze({
  child_education: '子女教育',
  continuing_education: '继续教育',
  housing_loan_interest: '住房贷款利息',
  housing_rent: '住房租金',
  elderly_support: '赡养老人',
  infant_care: '3岁以下婴幼儿照护',
});

const ADDITIONAL_DEDUCTION_OPTIONS = Object.freeze(
  ADDITIONAL_DEDUCTION_KEYS.map(key => ({ key, label: ADDITIONAL_DEDUCTION_LABELS[key] })),
);

const ADDITIONAL_DEDUCTION_MAX_AMOUNT_CENTS = 10_000_000_000;

/**
 * 校验一组专项附加扣除明细。
 * - 未传（undefined/null）当成「没有明细」，返回空数组；传了但不是数组算格式错误。
 * - 项目必须是上面 6 个 key 之一，同一项不能出现两次（否则无法判断以哪条为准）。
 * - 金额是整数分，允许负数，量级 ±1 亿元。
 * - 输出固定按清单顺序排，界面与库里的顺序一致。
 * @returns {{ok: true, items: Array<{key: string, amountCents: number}>} | {ok: false, error: string}}
 */
function validateAdditionalDeductionItems(input) {
  if (input === undefined || input === null) return { ok: true, items: [] };
  if (!Array.isArray(input)) return { ok: false, error: '专项附加扣除明细格式无效' };
  if (input.length > ADDITIONAL_DEDUCTION_KEYS.length) return { ok: false, error: '专项附加扣除项目数超出范围' };
  const seen = new Set();
  const items = [];
  for (const raw of input) {
    const key = String(raw?.key ?? '');
    const label = ADDITIONAL_DEDUCTION_LABELS[key];
    if (!label) return { ok: false, error: '专项附加扣除项目无效' };
    if (seen.has(key)) return { ok: false, error: `${label} 重复录入` };
    const amountCents = raw?.amountCents ?? 0;
    if (!Number.isSafeInteger(amountCents) || Math.abs(amountCents) > ADDITIONAL_DEDUCTION_MAX_AMOUNT_CENTS) {
      return { ok: false, error: `${label} 必须是 ±1 亿元之间的整数分金额` };
    }
    seen.add(key);
    items.push({ key, amountCents });
  }
  items.sort((first, second) => ADDITIONAL_DEDUCTION_KEYS.indexOf(first.key) - ADDITIONAL_DEDUCTION_KEYS.indexOf(second.key));
  return { ok: true, items };
}

/** 明细合计（分），写进 components.specialAdditionalDeductionCents 与个税累计。 */
function sumAdditionalDeductionItems(items) {
  return (Array.isArray(items) ? items : []).reduce((sum, item) => sum + (Number.isSafeInteger(item?.amountCents) ? item.amountCents : 0), 0);
}

module.exports = {
  ADDITIONAL_DEDUCTION_KEYS,
  ADDITIONAL_DEDUCTION_LABELS,
  ADDITIONAL_DEDUCTION_OPTIONS,
  ADDITIONAL_DEDUCTION_MAX_AMOUNT_CENTS,
  validateAdditionalDeductionItems,
  sumAdditionalDeductionItems,
};
