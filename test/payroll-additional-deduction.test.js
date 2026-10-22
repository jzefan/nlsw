const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const User = require('../models/User');
const PayrollStatement = require('../models/PayrollStatement');
const PayrollStandard = require('../models/PayrollStandard');
const AttendanceMonthLedger = require('../models/AttendanceMonthLedger');
const AttendanceRequest = require('../models/AttendanceRequest');
const payroll = require('../controllers/api/payroll');
const { validatePayrollComponents, validatePayrollStandard, COMPONENT_KEYS } = require('../utils/payroll-calculations');
const { validateAdditionalDeductionItems, sumAdditionalDeductionItems } = require('../utils/payroll-additional-deduction');
const { _coordination: monthCoordination } = require('../controllers/api/attendance-ledger');

function id() { return new mongoose.Types.ObjectId(); }
function response() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}
function query(value) {
  return {
    select() { return this; },
    sort() { return this; },
    lean: async () => value,
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
  };
}
function components(overrides = {}) {
  return { ...Object.fromEntries(COMPONENT_KEYS.map(key => [key, 0])), ...overrides };
}
function employee() {
  return { _id: id(), employeeNo: 'E-1', profile: { name: '员工' }, department: '物流', status: 'active' };
}
function standardInput(overrides = {}) {
  return {
    basicPayCents: 500_000,
    positionPayCents: 0,
    seniorityPayCents: 0,
    attendanceBonusCents: 0,
    companySocialInsuranceBaseCents: 0,
    personalSocialInsuranceBaseCents: 0,
    companyHousingFundBaseCents: 0,
    personalHousingFundBaseCents: 0,
    additionalDeductions: [],
    ...overrides,
  };
}
function finance(tenantId) {
  return { _id: id(), tenantId, status: 'active', mustChangePassword: false, payrollRoles: ['finance'] };
}
function stubPublishLocks(t, events = []) {
  t.mock.method(monthCoordination, 'acquireMonthMutationLock', async (_tenantId, month) => { events.push(`lock:${month}`); return { month }; });
  t.mock.method(monthCoordination, 'releaseMonthMutationLock', async () => {});
  t.mock.method(AttendanceMonthLedger, 'findOne', () => ({ select() { return this; }, lean: async () => ({ status: 'closed' }) }));
}

test('专项附加扣除分项：只认 6 个法定项目，金额允许负数，重复与未知项被拒', () => {
  // 顺序按法定清单归一（传反了也存成清单顺序），便于库里与界面一致
  const sorted = validateAdditionalDeductionItems([{ key: 'elderly_support', amountCents: 150_000 }, { key: 'child_education', amountCents: 200_000 }]);
  assert.equal(sorted.ok, true);
  assert.deepEqual(sorted.items, [{ key: 'child_education', amountCents: 200_000 }, { key: 'elderly_support', amountCents: 150_000 }]);
  assert.equal(sumAdditionalDeductionItems(sorted.items), 350_000);

  assert.equal(validateAdditionalDeductionItems([{ key: 'housing_rent', amountCents: -50_000 }]).ok, true, '负数表示当期冲回');
  assert.equal(validateAdditionalDeductionItems([{ key: 'housing_rent', amountCents: 1 }, { key: 'housing_rent', amountCents: 2 }]).ok, false);
  assert.match(validateAdditionalDeductionItems([{ key: 'housing_rent', amountCents: 1 }, { key: 'housing_rent', amountCents: 2 }]).error, /重复/);
  assert.match(validateAdditionalDeductionItems([{ key: 'not_a_item', amountCents: 1 }]).error, /项目无效/);
  assert.equal(validateAdditionalDeductionItems([{ key: 'infant_care', amountCents: 1.5 }]).ok, false);
  assert.equal(validateAdditionalDeductionItems([{ key: 'infant_care', amountCents: 10_000_000_001 }]).ok, false);
  assert.deepEqual(validateAdditionalDeductionItems(undefined), { ok: true, items: [] }, '没传明细当作没有');
});

test('薪资标准可以带专项附加扣除：校验通过并按清单顺序下发', async t => {
  const tenantId = id();
  const target = employee();
  t.mock.method(User, 'findOne', () => query(target));
  t.mock.method(PayrollStandard, 'findOne', () => query(null));
  t.mock.method(PayrollStandard, 'create', async values => ({ ...values, updatedAt: new Date() }));

  const res = response();
  await payroll.saveStandard({
    user: finance(tenantId),
    tenantId,
    params: { employeeId: String(target._id) },
    body: {
      version: 0,
      standard: standardInput({ additionalDeductions: [{ key: 'housing_rent', amountCents: 150_000 }, { key: 'child_education', amountCents: 200_000 }] }),
    },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.data.additionalDeductions, [
    { key: 'child_education', amountCents: 200_000 },
    { key: 'housing_rent', amountCents: 150_000 },
  ]);

  // 标准校验也要挡住非法项目（否则工资条带出来的默认值会是脏的）
  assert.equal(validatePayrollStandard(standardInput({ additionalDeductions: [{ key: 'bad', amountCents: 1 }] })).ok, false);
  assert.equal(validatePayrollStandard(standardInput({ additionalDeductions: [{ key: 'child_education', amountCents: -200_000 }] })).ok, true, '标准里的默认金额同样允许负数');
});

test('保存工资条：有分项时合计以分项之和为准，不再信任前端传的合计', async t => {
  const tenantId = id();
  const target = employee();
  const created = [];
  t.mock.method(User, 'findOne', () => query(target));
  t.mock.method(User, 'find', () => query([]));
  t.mock.method(PayrollStatement, 'findOne', () => query(null));
  t.mock.method(PayrollStatement, 'create', async doc => { created.push(doc); return { ...doc, _id: id() }; });

  const res = response();
  await payroll.saveDraft({
    user: finance(tenantId),
    tenantId,
    params: { employeeId: String(target._id), month: '2026-09' },
    body: {
      version: 0,
      // 故意塞一个对不上的合计：后端要以分项合计覆盖它
      components: components({ basicPayCents: 800_000, specialAdditionalDeductionCents: 999 }),
      items: [{ key: 'child_education', amountCents: 200_000 }, { key: 'elderly_support', amountCents: 150_000 }],
    },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.equal(created.length, 1);
  assert.deepEqual(created[0].draft.additionalDeductionItems, [
    { key: 'child_education', amountCents: 200_000 },
    { key: 'elderly_support', amountCents: 150_000 },
  ]);
  assert.equal(created[0].draft.components.specialAdditionalDeductionCents, 350_000);
  // 专项附加扣除只影响个税，不进合计应发与实发
  assert.equal(created[0].draft.totals.netPayCents, 800_000);
});

test('保存工资条：没有分项（Excel 导入/只有合计的旧数据）时保留提交的合计', async t => {
  const tenantId = id();
  const target = employee();
  const created = [];
  t.mock.method(User, 'findOne', () => query(target));
  t.mock.method(User, 'find', () => query([]));
  t.mock.method(PayrollStatement, 'findOne', () => query(null));
  t.mock.method(PayrollStatement, 'create', async doc => { created.push(doc); return { ...doc, _id: id() }; });

  const res = response();
  await payroll.saveDraft({
    user: finance(tenantId),
    tenantId,
    params: { employeeId: String(target._id), month: '2026-09' },
    body: { version: 0, components: components({ basicPayCents: 800_000, specialAdditionalDeductionCents: 200_000 }), items: [] },
  }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(created[0].draft.additionalDeductionItems, []);
  assert.equal(created[0].draft.components.specialAdditionalDeductionCents, 200_000, '一个分项都没填时不能把已有合计清零');
});

test('保存工资条：分项里有非法项目时直接 400，不写库', async t => {
  const tenantId = id();
  const target = employee();
  t.mock.method(User, 'findOne', () => query(target));
  t.mock.method(PayrollStatement, 'findOne', () => query(null));
  t.mock.method(PayrollStatement, 'create', () => assert.fail('分项非法不应写库'));

  const res = response();
  await payroll.saveDraft({
    user: finance(tenantId),
    tenantId,
    params: { employeeId: String(target._id), month: '2026-09' },
    body: { version: 0, components: components({ basicPayCents: 800_000 }), items: [{ key: 'bad', amountCents: 1 }] },
  }, res);

  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /项目无效/);
});

test('发布工资条时把专项附加扣除分项一起冻结进版本里', async t => {
  const tenantId = id();
  const target = employee();
  const items = [{ key: 'child_education', amountCents: 200_000 }];
  const draftComponents = components({ basicPayCents: 800_000, specialAdditionalDeductionCents: 200_000 });
  const statement = {
    _id: id(),
    tenantId,
    employeeId: target._id,
    month: '2026-09',
    version: 1,
    currentPublishedRevision: null,
    employee: { name: '员工', department: '物流' },
    revisions: [],
    payments: [],
    draft: { components: draftComponents, totals: validatePayrollComponents(draftComponents).totals, welfareItems: [], additionalDeductionItems: items },
  };
  stubPublishLocks(t);
  t.mock.method(PayrollStatement, 'findOne', () => query(statement));
  let pushed;
  t.mock.method(PayrollStatement, 'findOneAndUpdate', async (_filter, update) => {
    pushed = update.$push.revisions;
    return { ...statement, currentPublishedRevision: 1 };
  });

  const res = response();
  await payroll.publish({ user: finance(tenantId), tenantId, params: { employeeId: String(target._id), month: '2026-09' }, body: { version: 1 } }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(pushed.additionalDeductionItems, items, '撤回/再发布要能还原当月分项');
  assert.equal(pushed.components.specialAdditionalDeductionCents, 200_000);
});

test('工资表下发专项附加扣除分项：有草稿用草稿，否则用发布版', async t => {
  const tenantId = id();
  const target = employee();
  const publishedItems = [{ key: 'housing_rent', amountCents: 150_000 }];
  const draftItems = [{ key: 'housing_rent', amountCents: 100_000 }, { key: 'infant_care', amountCents: 200_000 }];
  const publishedComponents = components({ basicPayCents: 800_000, specialAdditionalDeductionCents: 150_000 });
  const statement = {
    _id: id(),
    tenantId,
    employeeId: target._id,
    month: '2026-09',
    currentPublishedRevision: 1,
    version: 3,
    employee: { employeeNo: 'E-1', name: '员工', department: '物流' },
    revisions: [{ revision: 1, employee: { name: '员工' }, components: publishedComponents, totals: validatePayrollComponents(publishedComponents).totals, additionalDeductionItems: publishedItems, publishedAt: new Date('2026-10-01T00:00:00Z') }],
    payments: [],
    events: [],
    draft: { components: publishedComponents, totals: validatePayrollComponents(publishedComponents).totals, additionalDeductionItems: draftItems },
  };
  t.mock.method(User, 'find', () => query([target]));
  t.mock.method(PayrollStatement, 'find', () => query([statement]));
  // 工资表每行还要补薪资标准与当月考勤，这两项各自失败都不该影响读取，这里给空结果即可
  t.mock.method(PayrollStandard, 'find', () => query([]));
  t.mock.method(AttendanceRequest, 'find', () => query([]));
  t.mock.method(AttendanceMonthLedger, 'findOne', () => ({ select: () => ({ lean: async () => null }) }));

  const res = response();
  await payroll.listStatements({ user: finance(tenantId), tenantId, query: { month: '2026-09' } }, res);

  assert.equal(res.statusCode, 200);
  const row = res.body.data.rows.find(item => String(item.employeeId) === String(target._id));
  assert.deepEqual(row.additionalDeductionItems, draftItems, '有草稿时明细跟着草稿');
});
