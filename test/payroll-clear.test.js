const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const PayrollStatement = require('../models/PayrollStatement');
const payroll = require('../controllers/api/payroll');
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
/** 只实现清除链路用到的链式方法：find().select().lean()。 */
function query(value) {
  return {
    select() { return this; },
    lean: async () => value,
    then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); },
  };
}
function stubLock(t, events) {
  t.mock.method(monthCoordination, 'acquireMonthMutationLock', async (_tenantId, month) => { events.push(`lock:${month}`); return { month, token: 'test-lock' }; });
  t.mock.method(monthCoordination, 'releaseMonthMutationLock', async (_tenantId, lock) => { events.push(`release:${lock.month}`); });
}

const financeUser = tenantId => ({ _id: id(), tenantId, status: 'active', mustChangePassword: false, payrollRoles: ['finance'] });

test('清除工资条是财务专属：总经理薪资角色 / 一把手职务 / 登录名 admin / 停用的财务都被拒，且不碰库', async t => {
  const tenantId = id();
  const doctors = [
    { status: 'active', payrollRoles: ['general_manager'] },
    { status: 'active', title: '总经理' },
    { status: 'active', userid: 'admin' },
    { status: 'disabled', payrollRoles: ['finance'] },
  ];
  t.mock.method(PayrollStatement, 'find', () => assert.fail('没有财务角色不应进入清除流程'));
  t.mock.method(PayrollStatement, 'deleteMany', () => assert.fail('没有财务角色不应删库'));
  t.mock.method(monthCoordination, 'acquireMonthMutationLock', () => assert.fail('没有财务角色不应抢锁'));

  for (const user of doctors) {
    const batch = response();
    await payroll.clearMonthStatements({ user: { _id: id(), tenantId, ...user }, tenantId, params: { month: '2026-09' } }, batch);
    assert.equal(batch.statusCode, 403, `${JSON.stringify(user)} 应被拒绝`);
    assert.match(batch.body.error, /财务/);

    const single = response();
    await payroll.clearEmployeeStatement({ user: { _id: id(), tenantId, ...user }, tenantId, params: { employeeId: String(id()), month: '2026-09' } }, single);
    assert.equal(single.statusCode, 403);
  }
});

test('清除工资条校验账号租户：财务角色但租户不一致也拒绝', async t => {
  t.mock.method(PayrollStatement, 'deleteMany', () => assert.fail('租户不一致不应删库'));

  const res = response();
  await payroll.clearMonthStatements({ user: financeUser(id()), tenantId: String(id()), params: { month: '2026-09' } }, res);

  assert.equal(res.statusCode, 403);
  assert.match(res.body.error, /租户/);
});

test('财务清除当月全部：抢锁后按租户 + 月份删除，并回报删掉的份数与发放记录条数', async t => {
  const tenantId = id();
  const events = [];
  stubLock(t, events);
  t.mock.method(PayrollStatement, 'find', () => query([
    { _id: id(), currentPublishedRevision: 2, payments: [{ amountCents: 100 }, { amountCents: 200 }] },
    { _id: id(), currentPublishedRevision: null, payments: [] },
    { _id: id(), currentPublishedRevision: 1, payments: [] },
  ]));
  const deletions = [];
  t.mock.method(PayrollStatement, 'deleteMany', async filter => { deletions.push(filter); return { deletedCount: 3 }; });

  const res = response();
  await payroll.clearMonthStatements({ user: financeUser(tenantId), tenantId, params: { month: '2026-09' } }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(deletions, [{ tenantId, month: '2026-09' }], '整月清除的条件只有租户与月份');
  assert.equal(res.body.data.deleted, 3);
  assert.equal(res.body.data.published, 2, '其中两份删掉的是已发布过的工资条');
  assert.equal(res.body.data.payments, 2, '连带删掉的发放/退款登记条数');
  assert.deepEqual(events, ['lock:2026-09', 'release:2026-09']);
});

test('财务清除单个员工：条件多加 employeeId，删完释放锁', async t => {
  const tenantId = id();
  const employeeId = id();
  const events = [];
  stubLock(t, events);
  t.mock.method(PayrollStatement, 'find', () => query([{ _id: id(), currentPublishedRevision: null, payments: [] }]));
  const deletions = [];
  t.mock.method(PayrollStatement, 'deleteMany', async filter => { deletions.push(filter); return { deletedCount: 1 }; });

  const res = response();
  await payroll.clearEmployeeStatement({ user: financeUser(tenantId), tenantId, params: { employeeId: String(employeeId), month: '2026-09' } }, res);

  assert.equal(res.statusCode, 200);
  assert.deepEqual(deletions, [{ tenantId, month: '2026-09', employeeId: String(employeeId) }]);
  assert.equal(res.body.data.employeeId, String(employeeId));
  assert.equal(res.body.data.deleted, 1);
  assert.deepEqual(events, ['lock:2026-09', 'release:2026-09']);
});

test('没有可清除的工资条：整月与单人都拒绝且不执行删除', async t => {
  const tenantId = id();
  const events = [];
  stubLock(t, events);
  t.mock.method(PayrollStatement, 'find', () => query([]));
  t.mock.method(PayrollStatement, 'deleteMany', () => assert.fail('查不到工资条不应删库'));

  const batch = response();
  await payroll.clearMonthStatements({ user: financeUser(tenantId), tenantId, params: { month: '2026-09' } }, batch);
  assert.equal(batch.statusCode, 409);

  const single = response();
  await payroll.clearEmployeeStatement({ user: financeUser(tenantId), tenantId, params: { employeeId: String(id()), month: '2026-09' } }, single);
  assert.equal(single.statusCode, 404);

  // 两次都抢了锁并释放，不留悬空锁
  assert.deepEqual(events, ['lock:2026-09', 'release:2026-09', 'lock:2026-09', 'release:2026-09']);
});

test('清除入参非法：月份格式错或员工 id 非法时直接 400，不抢锁不动库', async t => {
  const tenantId = id();
  t.mock.method(monthCoordination, 'acquireMonthMutationLock', () => assert.fail('非法入参不应抢锁'));
  t.mock.method(PayrollStatement, 'deleteMany', () => assert.fail('非法入参不应删库'));

  const badMonth = response();
  await payroll.clearMonthStatements({ user: financeUser(tenantId), tenantId, params: { month: '2026-13' } }, badMonth);
  assert.equal(badMonth.statusCode, 400);

  const badEmployee = response();
  await payroll.clearEmployeeStatement({ user: financeUser(tenantId), tenantId, params: { employeeId: 'not-an-object-id', month: '2026-09' } }, badEmployee);
  assert.equal(badEmployee.statusCode, 400);
});

test('isFinanceRole 只认 payrollRoles 里的 finance', () => {
  assert.equal(payroll._test.isFinanceRole({ status: 'active', payrollRoles: ['finance'] }), true);
  assert.equal(payroll._test.isFinanceRole({ status: 'active', payrollRoles: ['general_manager', 'finance'] }), true);
  assert.equal(payroll._test.isFinanceRole({ status: 'active', payrollRoles: ['general_manager'] }), false);
  assert.equal(payroll._test.isFinanceRole({ status: 'active', payrollRoles: 'finance' }), false, '老数据的字符串写法不算数组');
  assert.equal(payroll._test.isFinanceRole({ status: 'active', userid: 'admin' }), false);
  assert.equal(payroll._test.isFinanceRole({ status: 'disabled', payrollRoles: ['finance'] }), false);
});
