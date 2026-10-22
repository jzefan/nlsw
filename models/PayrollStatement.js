const mongoose = require('mongoose');

const moneyFields = {
  basicPayCents: { type: Number, default: 0, min: 0 },
  performancePayCents: { type: Number, default: 0, min: 0 },
  positionPayCents: { type: Number, default: 0, min: 0 },
  seniorityPayCents: { type: Number, default: 0, min: 0 },
  attendanceBonusCents: { type: Number, default: 0, min: 0 },
  transportAllowanceCents: { type: Number, default: 0, min: 0 },
  lunchAllowanceCents: { type: Number, default: 0, min: 0 },
  overtimeAllowanceCents: { type: Number, default: 0, min: 0 },
  welfareCents: { type: Number, default: 0, min: 0 },
  employerSocialInsuranceCents: { type: Number, default: 0, min: 0 },
  employerHousingFundCents: { type: Number, default: 0, min: 0 },
  employeeSocialInsuranceCents: { type: Number, default: 0, min: 0 },
  employeeHousingFundCents: { type: Number, default: 0, min: 0 },
  sickLeaveDeductionCents: { type: Number, default: 0, min: 0 },
  personalLeaveDeductionCents: { type: Number, default: 0, min: 0 },
  absenceDeductionCents: { type: Number, default: 0, min: 0 },
  incomeTaxCents: { type: Number, default: 0, min: 0 },
};

/**
 * 节日福利明细：一个节日一条，金额合计等于 components.welfareCents。
 * 单独存明细是为了「同一节日改金额」时能覆盖而不是累加，也为了让工资条能显示
 * 「国庆节 ¥300.00」这样的来源。holidayLabel 对「其他」存财务自填的名称。
 */
const welfareItemSchema = new mongoose.Schema({
  holiday: { type: String, required: true, maxlength: 20 },
  holidayLabel: { type: String, required: true, maxlength: 20 },
  amountCents: { type: Number, required: true, min: 0 },
}, { _id: false });

const componentsSchema = new mongoose.Schema({
  ...moneyFields,
  /**
   * 专项附加扣除：只减个税应纳税所得额，不从实发工资里扣。
   * **刻意不给 min: 0** —— 填负数表示当期冲回多计的扣除（校验上限在 validatePayrollComponents）。
   * 这里存的是 6 个项目的**合计**，分项见 draft/publishedRevision 的 additionalDeductionItems。
   */
  specialAdditionalDeductionCents: { type: Number, default: 0 },
}, { _id: false, id: false });

/**
 * 专项附加扣除的分项：一个法定项目一条（子女教育 / 继续教育 / 住房贷款利息 / 住房租金 /
 * 赡养老人 / 3岁以下婴幼儿照护），金额合计必须等于 components.specialAdditionalDeductionCents。
 * 与节日福利明细同构（明细 + 合计），区别是金额允许负数（当期冲回）。
 */
const additionalDeductionItemSchema = new mongoose.Schema({
  key: { type: String, required: true, maxlength: 40 },
  amountCents: { type: Number, required: true },
}, { _id: false });
const totalsSchema = new mongoose.Schema({
  incomeSubtotalCents: { type: Number, required: true, min: 0 },
  employerContributionCents: { type: Number, required: true, min: 0 },
  totalCompensationCents: { type: Number, required: true, min: 0 },
  attendanceDeductionCents: { type: Number, required: true, min: 0 },
  payableBeforePersonalDeductionsCents: { type: Number, required: true, min: 0 },
  netPayCents: { type: Number, required: true, min: 0 },
}, { _id: false });

const employeeSnapshotSchema = new mongoose.Schema({
  employeeNo: { type: String, default: '' },
  phone: { type: String, default: '' },
  name: { type: String, default: '' },
  department: { type: String, default: '' },
}, { _id: false });

const publishedRevisionSchema = new mongoose.Schema({
  revision: { type: Number, required: true, min: 1 },
  employee: { type: employeeSnapshotSchema, required: true },
  components: { type: componentsSchema, required: true },
  totals: { type: totalsSchema, required: true },
  // 与 components.welfareCents 配套的节日明细，随版本一起冻结，撤回后仍能看到当时发了哪些节日。
  welfareItems: { type: [welfareItemSchema], default: [] },
  // 与 components.specialAdditionalDeductionCents 配套的分项，同样随版本冻结
  additionalDeductionItems: { type: [additionalDeductionItemSchema], default: [] },
  publishedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  publishedAt: { type: Date, required: true },
}, { _id: false });

const paymentSchema = new mongoose.Schema({
  direction: { type: String, enum: ['payment', 'refund'], required: true },
  amountCents: { type: Number, required: true, min: 1 },
  paidAt: { type: Date, required: true },
  proofUrl: { type: String, trim: true, default: '', maxlength: 1000 },
  note: { type: String, trim: true, default: '', maxlength: 2000 },
  statementRevision: { type: Number, required: true, min: 1 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  createdAt: { type: Date, default: Date.now },
}, { _id: true });

const eventSchema = new mongoose.Schema({
  // withdrawn 撤回；forced_publish 在当月考勤未结账时强制发布（财务显式跳过结账前置条件）。
  action: { type: String, enum: ['withdrawn', 'forced_publish'], required: true },
  revision: { type: Number, required: true, min: 1 },
  actorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  // 只有撤回需要填原因；强制发布不要求财务填写，按当时台账状态留痕即可。
  reason: { type: String, trim: true, maxlength: 2000, required: function () { return this.action === 'withdrawn'; } },
  // 强制发布那一刻的考勤台账状态快照（open 未结账 / missing 未建台账），不随后续结账变化。
  ledgerStatus: { type: String, enum: ['open', 'missing'] },
  at: { type: Date, default: Date.now },
}, { _id: false });

const schema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true },
  employeeId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  month: { type: String, required: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
  employee: { type: employeeSnapshotSchema, required: true },
  draft: {
    components: { type: componentsSchema, default: undefined },
    totals: { type: totalsSchema, default: undefined },
    // 草稿阶段的节日福利明细；金额合计必须等于 draft.components.welfareCents。
    welfareItems: { type: [welfareItemSchema], default: [] },
    // 草稿阶段的专项附加扣除分项；金额合计必须等于 draft.components.specialAdditionalDeductionCents。
    additionalDeductionItems: { type: [additionalDeductionItemSchema], default: [] },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    updatedAt: Date,
  },
  revisions: { type: [publishedRevisionSchema], default: [] },
  currentPublishedRevision: { type: Number, default: null },
  events: { type: [eventSchema], default: [] },
  payments: { type: [paymentSchema], default: [] },
  version: { type: Number, default: 0 },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
}, { optimisticConcurrency: true });

schema.index({ tenantId: 1, employeeId: 1, month: 1 }, { unique: true });
schema.index({ tenantId: 1, month: 1, 'employee.department': 1, 'employee.employeeNo': 1 });
schema.index({ tenantId: 1, 'payments.paidAt': 1 });

module.exports = mongoose.model('PayrollStatement', schema);
