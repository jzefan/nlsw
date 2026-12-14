const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const os = require('os');
const User = require('../models/User');
const Tenant = require('../models/Tenant');
const AttendanceRequest = require('../models/AttendanceRequest');
const AttendanceMonthLedger = require('../models/AttendanceMonthLedger');
const AttendanceLedgerAudit = require('../models/AttendanceLedgerAudit');
const ledgerApi = require('../controllers/api/attendance-ledger');
const secrets = require('../config/secrets');
// 既有用例覆盖的是「确认状态」启用后的行为；开关默认关闭，这里先打开，专门的关闭用例里再临时关掉。
secrets.ledgerConfirmation = true;
const attendanceApi = require('../controllers/api/attendance');
const { calculateLeaveMinutes } = require('../utils/attendance-permissions');

const id = () => new mongoose.Types.ObjectId();
const query = value => ({ select() { return this; }, lean() { return Promise.resolve(value); }, then(resolve, reject) { return Promise.resolve(value).then(resolve, reject); } });
const response = () => ({ statusCode: 200, body: null, status(n) { this.statusCode = n; return this; }, json(v) { this.body = v; return this; } });
const calendarTenant = { settings: { attendanceCalendarYears: [2026], attendanceCalendarOverrides: {}, attendanceWorkPeriods: [{ start: '09:00', end: '12:00' }, { start: '13:00', end: '18:00' }] } };
const user = (tenantId, fields = {}) => ({ _id: id(), tenantId, employeeNo: 'E-1', userid: 'worker', profile: { name: '员工' }, department: '运营', status: 'active', ...fields });

test('imported records update confirmed auto time consistently through read, statistics, payroll and close', async t => {
  const tenantId = id(), employee = user(tenantId);
  const ledger = ledgerDoc({ tenantId, version: 5, closeAudit: [], rows: [{ employeeId: employee._id, expectedMinutes: 10560, actualMinutes: 10560, actualMinutesSource: 'auto', confirmationState: 'confirmed', note: '', version: 1 }] });
  mockLedgerStorage(t, ledger);
  t.mock.method(AttendanceMonthLedger, 'findOne', () => query(ledger));
  t.mock.method(User, 'find', () => query([employee]));
  t.mock.method(User, 'findOne', () => query(employee));
  t.mock.method(Tenant, 'findById', () => query(calendarTenant));
  t.mock.method(AttendanceRequest, 'find', () => query([]));
  t.mock.method(AttendanceLedgerAudit, 'create', async data => ({ _id: id(), at: data.at }));
  const req = importRequest(tenantId, { role: 'owner' }, {});
  const imported = response();
  await ledgerApi.importLedgerRecords({ ...req, body: { month: '2026-09', rows: [{ employeeId: String(employee._id), noClockRecord: 1 }] } }, imported);
  assert.equal(imported.statusCode, 200);
  assert.equal(ledger.version, 6, '导入必须使旧页面版本失效');
  const read = response();
  await ledgerApi.getLedger({ ...req, query: { month: '2026-09', scope: 'company' } }, read);
  assert.equal(read.body.data.rows[0].actualMinutes, 10080);
  assert.equal(read.body.data.totals.actualMinutes, 10080);
  assert.equal(ledger.rows[0].actualMinutes, 10560, '读取不可隐式写库');
  const statistics = response();
  await ledgerApi.getStatistics({ ...req, query: { period: 'month', value: '2026-09', scope: 'company' } }, statistics);
  assert.equal(statistics.body.data.totals.actualMinutes, 10080);
  const month = { ...ledgerApi._test.parseMonth('2026-09'), value: '2026-09' };
  assert.equal((await ledgerApi.getMonthlyAttendanceSummary(tenantId, month))[String(employee._id)].actualMinutes, 10080);
  const staleClose = response();
  await ledgerApi.closeMonth({ ...req, body: { month: '2026-09', version: 5 } }, staleClose);
  assert.equal(staleClose.statusCode, 409);
  const close = response();
  await ledgerApi.closeMonth({ ...req, body: { month: '2026-09', version: 6 } }, close);
  assert.equal(close.statusCode, 200);
  assert.equal(ledger.closedSnapshot.rows[0].actualMinutes, 10080);
  assert.equal(ledger.closedSnapshot.totals.actualMinutes, 10080);
  ledger.rows[0].noClockRecord = 2;
  assert.equal((await ledgerApi.getMonthlyAttendanceSummary(tenantId, month))[String(employee._id)].actualMinutes, 10080, '已结月工资摘要使用冻结快照');
});

test('adopting a suggestion after calendar changes stays auto and pending/no-basis time stays unknown', async t => {
  const tenantId = id(), employee = user(tenantId);
  const tenant = { settings: { ...calendarTenant.settings, attendanceSaturdayMorningWorkday: true } };
  const ledger = ledgerDoc({ tenantId, rows: [{ employeeId: employee._id, expectedMinutes: 10560, actualMinutes: 10560, actualMinutesSource: 'auto', confirmationState: 'confirmed', note: '', version: 1 }] });
  mockLedgerStorage(t, ledger);
  t.mock.method(AttendanceMonthLedger, 'findOne', () => query(ledger));
  t.mock.method(User, 'findOne', () => query(employee));
  t.mock.method(AttendanceRequest, 'find', () => query([]));
  const req = { ...importRequest(tenantId, { role: 'owner' }, {}), tenant, params: { employeeId: employee._id } };
  const saved = response();
  await ledgerApi.saveRow({ ...req, body: { month: '2026-09', version: 0, actualMinutes: 11100, actualMinutesSource: 'auto', confirmationState: 'confirmed' } }, saved);
  assert.equal(saved.statusCode, 200);
  assert.equal(ledger.rows[0].expectedMinutes, 11100);
  assert.equal(ledger.rows[0].actualMinutesSource, 'auto');
  const rows = [
    { expectedMinutes: 480, actualMinutes: null, confirmationState: 'pending' },
    { expectedMinutes: 480, actualMinutes: null, confirmationState: 'no_basis' },
    { expectedMinutes: 480, actualMinutes: 400, confirmationState: 'confirmed' },
    { expectedMinutes: 480, actualMinutes: 400, actualMinutesSource: 'manual', confirmationState: 'confirmed' },
  ];
  ledgerApi._test.attachActualSuggestions(rows, calendarTenant);
  assert.deepEqual(rows.map(row => row.actualMinutes), [null, null, 400, 400]);
});

test('payroll attendance keeps unconfigured auto time unknown and preserves historical manual time', async t => {
  const tenantId = id(), automaticId = id(), historicalId = id(), pendingId = id(), noBasisId = id();
  const rows = [
    { employeeId: automaticId, expectedMinutes: 10560, actualMinutes: 10560, actualMinutesSource: 'auto', confirmationState: 'confirmed' },
    { employeeId: historicalId, expectedMinutes: 10560, actualMinutes: 400, confirmationState: 'confirmed' },
    { employeeId: pendingId, expectedMinutes: 10560, actualMinutes: null, confirmationState: 'pending' },
    { employeeId: noBasisId, expectedMinutes: 10560, actualMinutes: null, confirmationState: 'no_basis' },
  ];
  t.mock.method(AttendanceMonthLedger, 'findOne', () => query({ status: 'open', rows }));
  t.mock.method(Tenant, 'findById', () => query({ settings: {} }));
  t.mock.method(AttendanceRequest, 'find', () => query([]));
  const month = { ...ledgerApi._test.parseMonth('2027-01'), value: '2027-01' };
  const summary = await ledgerApi.getMonthlyAttendanceSummary(tenantId, month);
  assert.equal(summary[String(automaticId)].actualMinutes, null);
  assert.equal(summary[String(historicalId)].actualMinutes, 400);
  assert.equal(summary[String(pendingId)].actualMinutes, null);
  assert.equal(summary[String(noBasisId)].actualMinutes, null);
  assert.equal(rows[0].actualMinutes, 10560, '摘要读取不写回台账');
});

test('ledger scope query excludes platform accounts and employees opted out of attendance', async t => {
  const tenantId = id(), viewerId = id();
  const filters = [];
  t.mock.method(User, 'find', filter => { filters.push(filter); return query([]); });
  await ledgerApi._test.getScopedUsers({ tenantId, user: { _id: viewerId, role: 'owner' } }, 'company');
  assert.equal(filters.length, 1);
  assert.deepEqual(filters[0].role, { $ne: 'platform' });
  assert.deepEqual(filters[0].attendanceTracked, { $ne: false });
  assert.equal(String(filters[0].tenantId), String(tenantId));
  // 团队范围同样带上这两个条件
  await ledgerApi._test.getScopedUsers({ tenantId, user: { _id: viewerId, role: 'member', attendanceRoles: ['manager'] } }, 'team');
  assert.deepEqual(filters[1].role, { $ne: 'platform' });
  assert.deepEqual(filters[1].attendanceTracked, { $ne: false });
  assert.equal(String(filters[1].managerId), String(viewerId));
});

test('calendar month uses Beijing-time half-open UTC boundaries', () => {
  const month = ledgerApi._test.parseMonth('2026-02');
  assert.equal(new Date(month.start).toISOString(), '2026-01-31T16:00:00.000Z');
  assert.equal(new Date(month.end).toISOString(), '2026-02-28T16:00:00.000Z');
  assert.equal(ledgerApi._test.parseMonth('2026-13'), null);
});

test('daily leave allocation splits across months and applies confirmed work calendar', () => {
  const result = calculateLeaveMinutes(new Date('2026-11-30T01:00:00Z'), new Date('2026-12-01T04:00:00Z'), calendarTenant);
  assert.deepEqual(result.allocations, [{ date: '2026-11-30', minutes: 480 }, { date: '2026-12-01', minutes: 180 }]);
  assert.equal(result.minutes, 660);
});

test('monthly expected minutes add the saturday morning half day', async () => {
  const month = ledgerApi._test.parseMonth('2026-09');
  // 2026-09：22 个完整工作日（含 9/20 调休上班、扣掉 9/25 中秋）
  assert.equal(await ledgerApi._test.expectedMinutesFor(month.start, month.end, calendarTenant), 22 * 480);
  // 开启周六上午后多出 9/5、9/12、9/19 三个上午（9/26 落在中秋假期里）
  const withSaturdayMorning = { settings: { ...calendarTenant.settings, attendanceSaturdayMorningWorkday: true } };
  assert.equal(await ledgerApi._test.expectedMinutesFor(month.start, month.end, withSaturdayMorning), 22 * 480 + 3 * 180);
});

test('annual attendance totals preserve unknown actual time instead of treating it as zero', () => {
  const complete = { expectedMinutes: 100, actualMinutes: 80, leaveMinutesByType: { personal: 20 }, overtimeApprovedMinutes: 30, confirmedCount: 1, pendingCount: 0, noBasisCount: 0 };
  const totals = ledgerApi._test.sumMonthlyStatistics([
    { month: '2026-01', totals: complete },
    { month: '2026-02', totals: { ...complete, actualMinutes: null, pendingCount: 1 } },
  ]);
  assert.equal(totals.expectedMinutes, 200);
  assert.equal(totals.actualMinutes, null);
  assert.equal(totals.leaveMinutesByType.personal, 40);
  assert.equal(totals.overtimeApprovedMinutes, 60);
  assert.equal(totals.pendingCount, 1);
});

test('ledger uses persisted leave allocation and never infers actual minutes', async t => {
  const tenantId = id(), employee = user(tenantId);
  t.mock.method(User, 'find', () => query([employee]));
  t.mock.method(AttendanceRequest, 'find', () => query([{
    applicantId: employee._id, status: 'approved', type: 'leave', leaveType: 'sick', durationMinutes: 660, startAt: new Date('2026-09-30T01:00:00Z'), endAt: new Date('2026-10-01T04:00:00Z'),
    leaveAllocations: [{ date: '2026-09-30', minutes: 480 }, { date: '2026-10-01', minutes: 180 }]
  }]));
  const rows = await ledgerApi._test.buildRows({ tenantId, user: { _id: employee._id, role: 'owner' }, tenant: calendarTenant }, ledgerApi._test.parseMonth('2026-10'), 'company', { rows: [] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].leaveMinutesByType.sick, 180);
  assert.equal(rows[0].actualMinutes, null);
});

test('ledger shows legacy approved leave as reconciliation required rather than recalculating it', async t => {
  const tenantId = id(), employee = user(tenantId);
  t.mock.method(User, 'find', () => query([employee]));
  t.mock.method(AttendanceRequest, 'find', () => query([{
    applicantId: employee._id, status: 'approved', type: 'leave', leaveType: 'personal', startAt: new Date('2026-10-05T01:00:00Z'), endAt: new Date('2026-10-05T09:00:00Z')
  }]));
  const rows = await ledgerApi._test.buildRows({ tenantId, user: { _id: employee._id, role: 'owner' }, tenant: calendarTenant }, ledgerApi._test.parseMonth('2026-10'), 'company', { rows: [] });
  assert.equal(rows[0].requiresLeaveReconciliation, true);
  assert.equal(rows[0].leaveMinutesByType.personal, 0);
});

test('approved overtime and fieldwork split by Beijing month but remain labeled as approved', async t => {
  const tenantId = id(), employee = user(tenantId);
  t.mock.method(User, 'find', () => query([employee]));
  t.mock.method(AttendanceRequest, 'find', () => query([
    { applicantId: employee._id, status: 'approved', type: 'overtime', compensation: 'comp_time', startAt: new Date('2026-10-31T15:30:00Z'), endAt: new Date('2026-10-31T16:30:00Z') },
    { applicantId: employee._id, status: 'approved', type: 'fieldwork', startAt: new Date('2026-10-31T15:30:00Z'), endAt: new Date('2026-10-31T16:30:00Z') }
  ]));
  const rows = await ledgerApi._test.buildRows({ tenantId, user: { _id: employee._id, role: 'owner' }, tenant: calendarTenant }, ledgerApi._test.parseMonth('2026-10'), 'company', { rows: [] });
  assert.equal(rows[0].overtimeApprovedMinutes, 30);
  assert.equal(rows[0].overtimeCompTimeMinutes, 30);
  assert.equal(rows[0].fieldworkApprovedMinutes, 30);
  assert.equal(rows[0].actualMinutes, null);
});

test('overtime is split by compensation method including "no compensation"', async t => {
  const tenantId = id(), employee = user(tenantId);
  const at = (day, from, to) => ({ startAt: new Date(`2026-10-${day}T${from}:00Z`), endAt: new Date(`2026-10-${day}T${to}:00Z`) });
  t.mock.method(User, 'find', () => query([employee]));
  t.mock.method(AttendanceRequest, 'find', () => query([
    { applicantId: employee._id, status: 'approved', type: 'overtime', compensation: 'comp_time', ...at('05', '01', '03') },
    { applicantId: employee._id, status: 'approved', type: 'overtime', compensation: 'overtime_pay', ...at('06', '01', '02') },
    { applicantId: employee._id, status: 'approved', type: 'overtime', compensation: 'none', ...at('07', '01', '02') },
  ]));
  const rows = await ledgerApi._test.buildRows({ tenantId, user: { _id: employee._id, role: 'owner' }, tenant: calendarTenant }, ledgerApi._test.parseMonth('2026-10'), 'company', { rows: [] });
  const row = rows[0];
  assert.equal(row.overtimeApprovedMinutes, 240, '加班总时长与补偿方式无关');
  assert.equal(row.overtimeCompTimeMinutes, 120);
  assert.equal(row.overtimePayMinutes, 60);
  assert.equal(row.overtimeUncompensatedMinutes, 60, '无补偿也要单独计时长');
});

/** mongoose 的 findOne(...).select(...) 链：测试桩要能接住 select。 */
const findOne = value => ({ select() { return Promise.resolve(value) } });

/** 测试用的台账文档：只带导入要用的字段与一个可计数的 save。 */
function ledgerDoc(overrides = {}) {
  const doc = { tenantId: id(), month: '2026-09', status: 'open', version: 0, rows: [], ...overrides };
  doc.save = async () => { doc.saved = (doc.saved ?? 0) + 1; return doc };
  return doc;
}
function importRequest(tenantId, userFields, body) {
  return { tenantId, tenant: calendarTenant, user: { _id: id(), tenantId, status: 'active', ...userFields }, body };
}
function mockLedgerStorage(t, ledger) {
  t.mock.method(AttendanceMonthLedger, 'findOneAndUpdate', async () => ledger);
  t.mock.method(AttendanceMonthLedger, 'updateOne', async () => ({ modifiedCount: 1 }));
}

test('import stores clock-in records but never touches actual minutes or confirmation', async t => {
  const tenantId = id(), employee = user(tenantId);
  const ledger = ledgerDoc({ tenantId, rows: [] });
  mockLedgerStorage(t, ledger);
  t.mock.method(User, 'findOne', condition => findOne(String(condition._id) === String(employee._id) ? employee : null));
  const res = response();
  await ledgerApi.importLedgerRecords(importRequest(tenantId, { role: 'owner' }, {
    month: '2026-09',
    rows: [{ employeeId: String(employee._id), lateWithin10: 1, lateOver10: 3, lateTotal: 4, noClockRecord: 2, importNote: '10-11号出差' }],
  }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.results[0].status, 'created');
  const row = ledger.rows[0];
  assert.equal(row.lateTotal, 4);
  assert.equal(row.noClockRecord, 2);
  assert.equal(row.importNote, '10-11号出差');
  assert.ok(row.importedAt);
  // 导入只登记次数：实到与确认状态必须原样，等管理员按建议值确认
  assert.equal(row.actualMinutes, null);
  assert.equal(row.confirmationState, 'pending');
  assert.equal(ledger.saved, 1);
});

test('import replaces the month snapshot: columns missing from the file are cleared', async t => {
  const tenantId = id(), employee = user(tenantId), other = user(tenantId, { profile: { name: '同事' } });
  const ledger = ledgerDoc({ tenantId, rows: [
    {
      employeeId: employee._id, name: '员工', expectedMinutes: 0, actualMinutes: 480,
      confirmationState: 'confirmed', note: '已核对', lateWithin10: 0, lateOver10: 0, lateTotal: 9,
      earlyLeave: 4, noClockRecord: 5, importNote: '旧备注', importedAt: new Date('2026-09-10T00:00:00Z'), version: 1,
    },
    {
      employeeId: other._id, name: '同事', expectedMinutes: 0, actualMinutes: null,
      confirmationState: 'pending', note: '', lateTotal: 2, earlyLeave: 1, importNote: '同事的备注',
      importedAt: new Date('2026-09-11T00:00:00Z'), version: 3,
    },
  ] });
  mockLedgerStorage(t, ledger);
  t.mock.method(User, 'findOne', condition => findOne(String(condition._id) === String(employee._id) ? employee : null));
  const res = response();
  await ledgerApi.importLedgerRecords(importRequest(tenantId, { role: 'owner' }, {
    month: '2026-09',
    rows: [{ employeeId: String(employee._id), lateTotal: 2 }], // 文件只覆盖了迟到合计
  }), res);
  assert.equal(res.statusCode, 200);
  const row = ledger.rows[0];
  assert.equal(row.lateTotal, 2);
  assert.equal(row.earlyLeave, null, '文件里没有的列要清空，不能沿用旧值');
  assert.equal(row.noClockRecord, null);
  assert.equal(row.importNote, '', '备注留空按清空处理');
  assert.equal(row.actualMinutes, 480, '已确认的实到不受导入影响');
  assert.equal(row.confirmationState, 'confirmed');
  assert.equal(row.note, '已核对', '确认说明与导入备注分开存，导入不动它');

  // 文件里没出现的人：本月导入的次数、备注、导入时间一并清空
  const clearedRow = ledger.rows[1];
  assert.equal(clearedRow.lateTotal, null);
  assert.equal(clearedRow.earlyLeave, null);
  assert.equal(clearedRow.importNote, '');
  assert.equal(clearedRow.importedAt, null);
  assert.equal(clearedRow.version, 4);
  assert.deepEqual(res.body.data.cleared.map(item => item.employeeId), [String(other._id)]);
  assert.equal(ledger.saved, 1);
});

test('import stores leave and overtime minutes and overtime overrides approved requests', async t => {
  const tenantId = id(), employee = user(tenantId);
  const ledger = ledgerDoc({ tenantId, rows: [] });
  mockLedgerStorage(t, ledger);
  t.mock.method(User, 'findOne', condition => findOne(String(condition._id) === String(employee._id) ? employee : null));
  const res = response();
  await ledgerApi.importLedgerRecords(importRequest(tenantId, { role: 'owner' }, {
    month: '2026-09',
    rows: [{
      employeeId: String(employee._id),
      lateTotal: 4, noClockRecord: 10,
      importLeaveMinutes: 240,
      importOvertimeWeekdayMinutes: 300, importOvertimeSaturdayMinutes: 120, importOvertimeSundayMinutes: 60,
      importDetailTexts: { lateOver10: '1+1+1+1', importLeaveMinutes: '0.5天，年假抵扣', importOvertimeWeekdayMinutes: '1+2+1+2' },
      importNote: '湛江出差2天（4次未打卡）',
    }],
  }), res);
  assert.equal(res.statusCode, 200);
  const row = ledger.rows[0];
  assert.equal(row.importLeaveMinutes, 240);
  assert.equal(row.importOvertimeWeekdayMinutes, 300);
  assert.equal(row.importOvertimeSaturdayMinutes, 120);
  assert.equal(row.importOvertimeSundayMinutes, 60);
  // 明细原文照原样落库：台账上要能对上那张 Excel，不是只剩算出来的总和
  assert.deepEqual(row.importDetailTexts, {
    lateOver10: '1+1+1+1',
    importLeaveMinutes: '0.5天，年假抵扣',
    importOvertimeWeekdayMinutes: '1+2+1+2',
  });

  const stats = ledgerApi._test.buildPersonMonthStats({
    row: { ...row, overtimeApprovedMinutes: 90, leaveMinutesByType: { personal: 480 } },
    fieldworkDays: 0,
    outingMinutes: 0,
  });
  // 加班以导入为准（三列合计），已批口径另返回，供界面标黄
  assert.equal(stats.overtimeMinutes, 480);
  assert.equal(stats.overtimeApprovedMinutes, 90);
  assert.equal(stats.importedOvertimeMinutes, 480);
  // 请假口径不变：实到与旷工仍按已批申请单，导入值只作核对
  assert.equal(stats.leaveMinutes, 480);
  assert.equal(stats.importedLeaveMinutes, 240);
});

test('import falls back to approved overtime when the file has no overtime columns', () => {
  const stats = ledgerApi._test.buildPersonMonthStats({
    row: { expectedMinutes: 9600, overtimeApprovedMinutes: 90, lateTotal: 1 },
    fieldworkDays: 0,
    outingMinutes: 0,
  });
  assert.equal(stats.overtimeMinutes, 90);
  assert.equal(stats.importedOvertimeMinutes, null);
  assert.equal(stats.importedLeaveMinutes, null);
  // 只导入了一列加班也算导入过：另一列按 0 计，不能退回已批口径
  const partial = ledgerApi._test.buildPersonMonthStats({
    row: { expectedMinutes: 9600, overtimeApprovedMinutes: 90, importOvertimeWeekdayMinutes: 0 },
    fieldworkDays: 0,
    outingMinutes: 0,
  });
  assert.equal(partial.overtimeMinutes, 0);
  assert.equal(partial.importedOvertimeMinutes, 0);
});

test('import clears leave and overtime minutes when the file has no such columns', async t => {
  const tenantId = id(), employee = user(tenantId);
  const ledger = ledgerDoc({ tenantId, rows: [{
    employeeId: employee._id, name: '员工', expectedMinutes: 0, actualMinutes: null,
    confirmationState: 'pending', note: '', lateTotal: 2,
    importLeaveMinutes: 240, importOvertimeWeekdayMinutes: 300, importOvertimeSaturdayMinutes: 120, importOvertimeSundayMinutes: 60,
    importDetailTexts: { lateOver10: '1+1+1+1', importLeaveMinutes: '0.5天' },
    importNote: '旧备注', importedAt: new Date('2026-09-10T00:00:00Z'), version: 1,
  }] });
  mockLedgerStorage(t, ledger);
  t.mock.method(User, 'findOne', condition => findOne(String(condition._id) === String(employee._id) ? employee : null));
  const res = response();
  await ledgerApi.importLedgerRecords(importRequest(tenantId, { role: 'owner' }, {
    month: '2026-09',
    rows: [{ employeeId: String(employee._id), lateTotal: 2 }], // 旧模板：没有请假 / 加班列
  }), res);
  assert.equal(res.statusCode, 200);
  const row = ledger.rows[0];
  assert.equal(row.importLeaveMinutes, null, '文件里没有的时长列要清空');
  assert.equal(row.importOvertimeWeekdayMinutes, null);
  assert.equal(row.importOvertimeSaturdayMinutes, null);
  assert.equal(row.importOvertimeSundayMinutes, null);
  assert.equal(row.importDetailTexts, null, '旧模板没有明细原文，上一次的原文一并清掉');
});

test('import rejects malformed leave and overtime minutes', () => {
  const negative = ledgerApi._test.normalizeImportEntry({ importLeaveMinutes: -1 });
  assert.equal(negative.ok, false);
  assert.match(negative.error, /请假.*整数/);
  const fractional = ledgerApi._test.normalizeImportEntry({ importOvertimeWeekdayMinutes: 1.5 });
  assert.equal(fractional.ok, false);
  assert.match(fractional.error, /工作日加班.*整数/);
  const tooLarge = ledgerApi._test.normalizeImportEntry({ importOvertimeSundayMinutes: 31 * 24 * 60 + 1 });
  assert.equal(tooLarge.ok, false);
  const valid = ledgerApi._test.normalizeImportEntry({ importOvertimeSaturdayMinutes: 0 });
  assert.equal(valid.ok, true);
  assert.equal(valid.patch.importOvertimeSaturdayMinutes, 0, '0 是有意义的值，不能被当成没填');
  assert.equal(valid.patch.importLeaveMinutes, null, '没提供的列清空');
});

test('import keeps detail expressions as raw text instead of only the summed number', () => {
  // 明细原文「1+1+1+1」原样存下来；数字口径照旧（合计列优先），两者互不影响
  const withDetails = ledgerApi._test.normalizeImportEntry({
    lateOver10: 4,
    lateTotal: 4,
    importOvertimeWeekdayMinutes: 300,
    importDetailTexts: { lateOver10: '1+1+1+1', importOvertimeWeekdayMinutes: '1+2+1+2', lateTotal: '  ' },
  });
  assert.equal(withDetails.ok, true);
  assert.equal(withDetails.patch.lateOver10, 4, '参与计算的口径仍是数字');
  assert.deepEqual(withDetails.patch.importDetailTexts, {
    lateOver10: '1+1+1+1',
    importOvertimeWeekdayMinutes: '1+2+1+2',
  }, '空白明细不占位');

  // 整月快照语义：这次没传原文就清空，不保留上一次的
  const withoutDetails = ledgerApi._test.normalizeImportEntry({ lateOver10: 1, importDetailTexts: {} });
  assert.equal(withoutDetails.ok, true);
  assert.equal(withoutDetails.patch.importDetailTexts, null);
  const absent = ledgerApi._test.normalizeImportEntry({ lateOver10: 1 });
  assert.equal(absent.patch.importDetailTexts, null);

  // 认不出的键不落库，避免把备注之类的文本塞进明细
  const unknownKey = ledgerApi._test.normalizeImportEntry({ lateOver10: 1, importDetailTexts: { importNote: '随手写的' } });
  assert.equal(unknownKey.patch.importDetailTexts, null);

  // 格式与长度校验
  const array = ledgerApi._test.normalizeImportEntry({ lateOver10: 1, importDetailTexts: ['1+1'] });
  assert.equal(array.ok, false);
  const tooLong = ledgerApi._test.normalizeImportEntry({ lateOver10: 1, importDetailTexts: { lateOver10: '1+'.repeat(120) } });
  assert.equal(tooLong.ok, false);
  assert.match(tooLong.error, /明细原文过长/);
});

test('import rejects non-admins, closed months and malformed rows', async t => {
  const tenantId = id(), employee = user(tenantId), stale = user(tenantId);
  const openLedger = ledgerDoc({ tenantId, rows: [] });
  mockLedgerStorage(t, openLedger);
  t.mock.method(User, 'findOne', condition => findOne(String(condition._id) === String(employee._id) ? employee : null));

  const forbidden = response();
  await ledgerApi.importLedgerRecords(importRequest(tenantId, { role: 'member', attendanceRoles: [] }, { month: '2026-09', rows: [{ employeeId: String(employee._id), lateTotal: 1 }] }), forbidden);
  assert.equal(forbidden.statusCode, 403);

  const closedLedger = ledgerDoc({ tenantId, status: 'closed', rows: [] });
  mockLedgerStorage(t, closedLedger);
  const closed = response();
  await ledgerApi.importLedgerRecords(importRequest(tenantId, { role: 'owner' }, { month: '2026-09', rows: [{ employeeId: String(employee._id), lateTotal: 1 }] }), closed);
  assert.equal(closed.statusCode, 409);
  assert.match(closed.body.error, /已结账/);
  assert.equal(closedLedger.rows.length, 0);

  // 一行数据非法只作废这一行，其他行照常写入
  const mixed = ledgerDoc({ tenantId, rows: [{
    employeeId: stale._id, name: '文件外的人', expectedMinutes: 0, lateTotal: 4,
    importNote: '旧导入', importedAt: new Date('2026-09-12T00:00:00Z'), version: 1,
  }] });
  mockLedgerStorage(t, mixed);
  const mixedRes = response();
  await ledgerApi.importLedgerRecords(importRequest(tenantId, { role: 'owner' }, { month: '2026-09', rows: [
    { employeeId: String(employee._id), lateTotal: -1 },          // 负数 → 失败
    { employeeId: String(employee._id), noClockRecord: 3 },        // 合法 → 成功
    { employeeId: String(id()), lateTotal: 1 },                    // 员工不存在 → 失败
    { employeeId: String(employee._id) },                          // 什么都没填 → 失败
  ] }), mixedRes);
  assert.equal(mixedRes.statusCode, 200);
  const results = mixedRes.body.data.results;
  assert.deepEqual(results.map(item => item.status), ['failed', 'created', 'failed', 'failed']);
  assert.match(results[0].error, /迟到合计.*整数/);
  assert.equal(results[2].error, '员工不存在或不属于本公司');
  assert.equal(mixed.rows.length, 2);
  assert.equal(mixed.rows[0].lateTotal, null, '文件外的人照样清空');
  assert.equal(mixed.rows[0].importedAt, null);
  assert.equal(mixed.rows[1].noClockRecord, 3);
});

test('import writes nothing when every row fails', async t => {
  const tenantId = id(), employee = user(tenantId), stale = user(tenantId);
  const ledger = ledgerDoc({ tenantId, rows: [{
    employeeId: stale._id, name: '文件外的人', expectedMinutes: 0, lateTotal: 4,
    importNote: '旧导入', importedAt: new Date('2026-09-12T00:00:00Z'), version: 1,
  }] });
  mockLedgerStorage(t, ledger);
  t.mock.method(User, 'findOne', () => findOne(null));
  const res = response();
  await ledgerApi.importLedgerRecords(importRequest(tenantId, { role: 'owner' }, {
    month: '2026-09',
    rows: [{ employeeId: String(employee._id), lateTotal: 10000 }],
  }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.data.results[0].status, 'failed');
  assert.equal(ledger.rows[0].lateTotal, 4, '整批失败时不清空旧记录');
  assert.equal(ledger.rows[0].importedAt instanceof Date, true);
  assert.equal(ledger.saved, undefined);
});

test('manager team queries are restricted to direct reports', async t => {
  const tenantId = id(), managerId = id();
  let seen;
  t.mock.method(User, 'find', condition => { seen = condition; return query([]); });
  await ledgerApi._test.getScopedUsers({ tenantId, user: { _id: managerId, attendanceRoles: ['manager'] } }, 'team');
  assert.equal(String(seen.tenantId), String(tenantId));
  assert.equal(String(seen.managerId), String(managerId));
});

test('ledger and statistics require a confirmed calendar without returning an opaque 500', async t => {
  const tenantId = id(), employee = user(tenantId);
  // 2026 由内置全国节假日表兜底视为已确认，未确认分支要用表外年份才有意义
  const ledger = { tenantId, month: '2027-09', status: 'open', version: 0, rows: [] };
  const tenant = { settings: { ...calendarTenant.settings, attendanceCalendarYears: [] } };
  const req = { tenantId, tenant, user: { _id: id(), tenantId, role: 'owner', status: 'active' }, query: { month: '2027-09', scope: 'company' } };
  t.mock.method(AttendanceMonthLedger, 'findOneAndUpdate', async () => ledger);
  t.mock.method(AttendanceMonthLedger, 'findOne', async () => ledger);
  t.mock.method(User, 'find', () => query([employee]));
  t.mock.method(AttendanceRequest, 'find', () => query([]));

  const ledgerResponse = response();
  await ledgerApi.getLedger(req, ledgerResponse);
  assert.equal(ledgerResponse.statusCode, 409);
  assert.equal(ledgerResponse.body.code, 'ATTENDANCE_CALENDAR_UNCONFIRMED');
  assert.match(ledgerResponse.body.error, /2027.*工作日历/);

  const statisticsResponse = response();
  await ledgerApi.getStatistics({ ...req, query: { period: 'month', value: '2027-09', scope: 'company' } }, statisticsResponse);
  assert.equal(statisticsResponse.statusCode, 409);
  assert.equal(statisticsResponse.body.code, 'ATTENDANCE_CALENDAR_UNCONFIRMED');

  tenant.settings.attendanceCalendarYears = [2027];
  const readyLedgerResponse = response();
  await ledgerApi.getLedger(req, readyLedgerResponse);
  assert.equal(readyLedgerResponse.statusCode, 200);
  assert.equal(readyLedgerResponse.body.data.rows.length, 1);
  const readyStatisticsResponse = response();
  await ledgerApi.getStatistics({ ...req, query: { period: 'month', value: '2027-09', scope: 'company' } }, readyStatisticsResponse);
  assert.equal(readyStatisticsResponse.statusCode, 200);
});

test('close rejects incomplete staff, freezes a complete snapshot, and reopen requires audited reason', async t => {
  const tenantId = id(), employee = user(tenantId);
  const ledger = { _id: id(), tenantId, month: '2026-10', status: 'open', version: 3, rows: [{ employeeId: employee._id, employeeNo: employee.employeeNo, name: '员工', department: '运营', expectedMinutes: 0, actualMinutes: null, confirmationState: 'pending', note: '', version: 0 }], closeAudit: [], async save() {} };
  t.mock.method(AttendanceMonthLedger, 'findOne', async () => ledger);
  t.mock.method(AttendanceMonthLedger, 'findOneAndUpdate', async () => ledger);
  t.mock.method(AttendanceMonthLedger, 'updateOne', async () => ({ modifiedCount: 1 }));
  let auditSnapshots = [];
  t.mock.method(AttendanceLedgerAudit, 'create', async data => { auditSnapshots.push(data); return { _id: id(), at: data.at }; });
  t.mock.method(User, 'find', () => query([employee]));
  t.mock.method(AttendanceRequest, 'find', () => query([]));

  const req = { tenantId, user: { _id: id(), tenantId, status: 'active', mustChangePassword: false, role: 'owner' }, body: { month: '2026-10', version: 3 }, tenant: calendarTenant };
  const incomplete = response();
  await ledgerApi.closeMonth(req, incomplete);
  assert.equal(incomplete.statusCode, 409);

  ledger.rows[0].confirmationState = 'no_basis';
  ledger.rows[0].note = '没有考勤依据';
  const complete = response();
  await ledgerApi.closeMonth(req, complete);
  assert.equal(complete.statusCode, 200);
  assert.equal(ledger.status, 'closed');
  assert.ok(ledger.closedSnapshot.rows[0]);
  assert.equal(ledger.closedSnapshot.rows[0].actualMinutes, null);
  assert.equal(auditSnapshots[0].action, 'closed');
  assert.ok(auditSnapshots[0].snapshot.rows.length);

  const noReason = response();
  await ledgerApi.reopenMonth({ ...req, body: { month: '2026-10', version: ledger.version, reason: '  ' } }, noReason);
  assert.equal(noReason.statusCode, 400);
  const reopened = response();
  await ledgerApi.reopenMonth({ ...req, body: { month: '2026-10', version: ledger.version, reason: '更正数据' } }, reopened);
  assert.equal(reopened.statusCode, 200);
  assert.equal(ledger.status, 'open');
  assert.equal(ledger.closeAudit.at(-1).action, 'reopened');
  assert.equal(ledger.closeAudit.at(-1).reason, '更正数据');
  assert.equal(auditSnapshots[1].action, 'reopened');
});

test('closed month snapshot also drops platform accounts and opted-out employees', async t => {
  const tenantId = id(), employee = user(tenantId);
  const platformRow = { employeeId: id(), employeeNo: '012', name: '平台管理员', department: '平台', expectedMinutes: 0, actualMinutes: null, confirmationState: 'pending', note: '', version: 0 };
  const ledger = {
    _id: id(), tenantId, month: '2026-10', status: 'closed', version: 5,
    rows: [], closeAudit: [], async save() {},
    closedSnapshot: { rows: [{ employeeId: employee._id, employeeNo: employee.employeeNo, name: '员工', department: '运营', expectedMinutes: 480, actualMinutes: 480, confirmationState: 'confirmed', note: '', version: 1, displayName: '员工（E-1）' }, platformRow] }
  };
  t.mock.method(AttendanceMonthLedger, 'findOneAndUpdate', async () => ledger);
  t.mock.method(AttendanceMonthLedger, 'findOne', async () => ledger);
  // getScopedUsers 只返回纳入统计的员工；平台账号已被查询条件排除
  t.mock.method(User, 'find', () => query([employee]));

  const res = response();
  await ledgerApi.getLedger({ tenantId, tenant: calendarTenant, user: { _id: id(), tenantId, status: 'active', mustChangePassword: false, role: 'owner' }, query: { month: '2026-10', scope: 'company' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.data.rows.map(row => String(row.employeeId)), [String(employee._id)]);
  assert.equal(res.body.data.totals.expectedMinutes, 480);
  // 姓名列只给姓名，历史快照里存过的「姓名（工号）」要清掉
  assert.equal(res.body.data.rows[0].name, '员工');
  assert.equal(res.body.data.rows[0].displayName, undefined);
});

test('month close lock prevents an approval from succeeding after its snapshot starts', async t => {
  const tenantId = id(), employee = user(tenantId), manager = user(tenantId, { attendanceRoles: ['manager'] });
  const ledger = { _id: id(), tenantId, month: '2026-10', status: 'open', version: 4,
    rows: [{ employeeId: employee._id, employeeNo: employee.employeeNo, name: '员工', department: '运营', expectedMinutes: 100, actualMinutes: 100, confirmationState: 'confirmed', note: '', version: 1 }],
    closeAudit: [], async save() {} };
  let locked = false, token;
  t.mock.method(AttendanceMonthLedger, 'findOneAndUpdate', async () => ledger);
  t.mock.method(AttendanceMonthLedger, 'findOne', async () => ledger);
  t.mock.method(AttendanceMonthLedger, 'updateOne', async (filter, update) => {
    if (update.$set?.mutationToken) {
      if (locked) return { modifiedCount: 0 };
      locked = true; token = update.$set.mutationToken; return { modifiedCount: 1 };
    }
    if (update.$unset?.mutationToken && locked && filter.mutationToken === token) { locked = false; return { modifiedCount: 1 }; }
    return { modifiedCount: 0 };
  });
  t.mock.method(User, 'find', () => query([employee]));
  t.mock.method(AttendanceRequest, 'find', () => query([]));
  const pendingRequest = {
    _id: id(), tenantId, applicantId: employee._id, type: 'leave', durationMinutes: 60,
    startAt: new Date('2026-10-05T01:00:00Z'), endAt: new Date('2026-10-05T02:00:00Z'),
    leaveAllocations: [{ date: '2026-10-05', minutes: 60 }], status: 'pending', currentApproverId: manager._id,
    approvals: [{ approverId: manager._id, role: 'manager', status: 'pending' }]
  };
  t.mock.method(AttendanceRequest, 'findOne', () => query(pendingRequest));
  let approvalWrites = 0;
  t.mock.method(AttendanceRequest, 'findOneAndUpdate', async () => { approvalWrites++; return pendingRequest; });
  let continueAudit;
  let auditStartedResolve;
  const auditStarted = new Promise(resolve => { auditStartedResolve = resolve; });
  t.mock.method(AttendanceLedgerAudit, 'create', async data => {
    auditStartedResolve();
    await new Promise(resolve => { continueAudit = resolve; });
    return { _id: id(), at: data.at };
  });

  const closeResponse = response();
  const closePromise = ledgerApi.closeMonth({ tenantId, user: { _id: id(), tenantId, status: 'active', mustChangePassword: false, role: 'owner' }, body: { month: '2026-10', version: 4 }, tenant: calendarTenant }, closeResponse);
  await auditStarted;
  const reviewResponse = response();
  await attendanceApi.reviewRequest({ tenantId, user: manager, params: { id: pendingRequest._id }, body: { decision: 'approve' } }, reviewResponse);
  assert.equal(reviewResponse.statusCode, 409);
  assert.equal(approvalWrites, 0);
  continueAudit();
  await closePromise;
  assert.equal(closeResponse.statusCode, 200);
  assert.equal(locked, false);
});

test('owner month-lock recovery rejects a fresh lock and atomically releases a stale dead-process lock', async t => {
  const tenantId = id();
  const owner = { _id: id(), tenantId, role: 'owner', status: 'active', mustChangePassword: false };
  let lock = { month: '2026-10', mutationToken: 'fresh-token', mutationAcquiredAt: new Date(), mutationOwnerPid: 99999999, mutationOwnerHost: os.hostname() };
  t.mock.method(AttendanceMonthLedger, 'find', () => query([lock]));
  t.mock.method(AttendanceMonthLedger, 'findOne', () => query(lock));
  let updateFilter;
  t.mock.method(AttendanceMonthLedger, 'updateOne', async (filter, update) => {
    updateFilter = filter;
    for (const key of Object.keys(update.$unset || {})) delete lock[key === 'mutationToken' ? 'mutationToken' : key];
    return { modifiedCount: 1 };
  });
  const fresh = response();
  await ledgerApi.releaseStaleMonthLock({ tenantId, user: owner, params: { month: '2026-10' }, body: { confirmNoLiveMutation: true } }, fresh);
  assert.equal(fresh.statusCode, 409);

  lock.mutationAcquiredAt = new Date(Date.now() - 11 * 60 * 1000);
  const listed = response();
  await ledgerApi.listMonthLocks({ tenantId, user: owner }, listed);
  assert.equal(listed.statusCode, 200);
  assert.equal(listed.body.data[0].recoverable, true);
  const expectedAcquiredAt = lock.mutationAcquiredAt;
  const recovered = response();
  await ledgerApi.releaseStaleMonthLock({ tenantId, user: owner, params: { month: '2026-10' }, body: { confirmNoLiveMutation: true } }, recovered);
  assert.equal(recovered.statusCode, 200);
  assert.equal(updateFilter.mutationToken, 'fresh-token');
  assert.equal(updateFilter.mutationAcquiredAt, expectedAcquiredAt);
});

test('stale month lock cannot be recovered while its token is active in this process', async t => {
  const tenantId = id();
  const token = 'active-test-token';
  const owner = { _id: id(), tenantId, role: 'owner', status: 'active', mustChangePassword: false };
  const lock = { month: '2026-10', mutationToken: token, mutationAcquiredAt: new Date(Date.now() - 11 * 60 * 1000), mutationOwnerPid: 99999999, mutationOwnerHost: os.hostname() };
  t.mock.method(AttendanceMonthLedger, 'findOne', () => query(lock));
  const active = ledgerApi._coordination.activeMutationTokens;
  active.add(token);
  t.after(() => active.delete(token));
  t.mock.method(AttendanceMonthLedger, 'updateOne', async () => { assert.fail('active lock must not be released'); });
  const res = response();
  await ledgerApi.releaseStaleMonthLock({ tenantId, user: owner, params: { month: '2026-10' }, body: { confirmNoLiveMutation: true } }, res);
  assert.equal(res.statusCode, 409);
});

test('stale row version and closed-month edits return conflicts', async t => {
  const tenantId = id(), employee = user(tenantId);
  const ledger = { tenantId, month: '2026-10', status: 'open', version: 6, rows: [], async save() {} };
  t.mock.method(AttendanceMonthLedger, 'findOne', async () => ledger);
  t.mock.method(AttendanceMonthLedger, 'findOneAndUpdate', async () => ledger);
  t.mock.method(AttendanceMonthLedger, 'updateOne', async () => ({ modifiedCount: 1 }));
  t.mock.method(User, 'findOne', () => query(employee));
  const stale = response();
  const owner = { _id: id(), tenantId, status: 'active', mustChangePassword: false, role: 'owner' };
  await ledgerApi.saveRow({ tenantId, user: owner, params: { employeeId: employee._id }, body: { month: '2026-10', version: 5, actualMinutes: 420, confirmationState: 'confirmed' }, tenant: calendarTenant }, stale);
  assert.equal(stale.statusCode, 409);
  const invalidConfirmed = response();
  await ledgerApi.saveRow({ tenantId, user: owner, params: { employeeId: employee._id }, body: { month: '2026-10', version: 6, actualMinutes: null, confirmationState: 'confirmed' }, tenant: calendarTenant }, invalidConfirmed);
  assert.equal(invalidConfirmed.statusCode, 400);
  const invalidNoBasis = response();
  await ledgerApi.saveRow({ tenantId, user: owner, params: { employeeId: employee._id }, body: { month: '2026-10', version: 6, actualMinutes: 100, confirmationState: 'no_basis', note: '缺记录' }, tenant: calendarTenant }, invalidNoBasis);
  assert.equal(invalidNoBasis.statusCode, 400);
  ledger.status = 'closed';
  const closed = response();
  await ledgerApi.saveRow({ tenantId, user: owner, params: { employeeId: employee._id }, body: { month: '2026-10', version: 6, actualMinutes: 420, confirmationState: 'confirmed' }, tenant: calendarTenant }, closed);
  assert.equal(closed.statusCode, 409);
});

test('suggested actual minutes deduct leave and imported records from expected minutes', () => {
  const rows = [{
    employeeId: id(), expectedMinutes: 22 * 480, leaveMinutesByType: { personal: 480 },
    lateWithin10: 2, lateOver10: 1, earlyLeave: 1, noClockRecord: 1, lateTotal: 3,
  }];
  ledgerApi._test.attachActualSuggestions(rows, calendarTenant);
  // 迟到≤10 2×0.5h + 迟到>10 1×1h + 早退 1×1h + 无打卡 1×8h = 11 小时
  assert.equal(rows[0].suggestedActualMinutes, 22 * 480 - 480 - 11 * 60);
  assert.equal(rows[0].actualMinutesIsManual, false);
  assert.match(rows[0].suggestedActualNote, /应出勤 176 小时/);
  assert.match(rows[0].suggestedActualNote, /请假 8 小时/);
  assert.match(rows[0].suggestedActualNote, /= 157 小时/);
  // 建议值只算不写库：actualMinutes 仍为空，等管理员确认
  assert.equal(rows[0].actualMinutes, undefined);
});

test('suggested actual minutes are withheld until leave is allocated per day', () => {
  const rows = [{ employeeId: id(), expectedMinutes: 480, leaveMinutesByType: {}, requiresLeaveReconciliation: true }];
  ledgerApi._test.attachActualSuggestions(rows, calendarTenant);
  assert.equal(rows[0].suggestedActualMinutes, null);
  assert.match(rows[0].suggestedActualNote, /请假未按天分摊/);
  // 没有本月员工行（应出勤算不出来）时同样不给建议值
  const noExpected = [{ employeeId: id(), expectedMinutes: 0, leaveMinutesByType: {} }];
  ledgerApi._test.attachActualSuggestions(noExpected, calendarTenant);
  assert.equal(noExpected[0].suggestedActualMinutes, null);
  assert.match(noExpected[0].suggestedActualNote, /本月无应出勤/);
});

test('suggested actual minutes never go below zero and report the shortfall', () => {
  const rows = [{ employeeId: id(), expectedMinutes: 480, leaveMinutesByType: { personal: 480 }, noClockRecord: 3 }];
  ledgerApi._test.attachActualSuggestions(rows, calendarTenant);
  assert.equal(rows[0].suggestedActualMinutes, 0);
  assert.match(rows[0].suggestedActualNote, /按 0 计/);
});

test('suggested actual minutes never replace a value a human already set', () => {
  const base = { expectedMinutes: 480, leaveMinutesByType: {}, noClockRecord: 1 };
  const rows = [
    { ...base, employeeId: id(), actualMinutes: 400, actualMinutesSource: 'manual' },
    { ...base, employeeId: id(), actualMinutes: 0, actualMinutesSource: 'auto' },
    { ...base, employeeId: id(), actualMinutes: 400 },
    { ...base, employeeId: id(), actualMinutes: null },
  ];
  ledgerApi._test.attachActualSuggestions(rows, calendarTenant);
  assert.equal(rows[0].actualMinutesIsManual, true);
  assert.equal(rows[1].actualMinutesIsManual, false, 'auto 的行跟着导入/日历重算');
  assert.equal(rows[2].actualMinutesIsManual, true, '旧行没有来源标记，有值即视为人工，免迁移也不能被覆盖');
  assert.equal(rows[3].actualMinutesIsManual, false, '没值的行可以自动填');
  // 建议值照算（人工只是不被覆盖，不影响建议值本身）
  assert.equal(rows[0].suggestedActualMinutes, 0);
});

test('saving a row records whether the actual value came from the suggestion', async t => {
  const tenantId = id(), employee = user(tenantId);
  const owner = { _id: id(), tenantId, status: 'active', role: 'owner' };
  const ledger = ledgerDoc({ tenantId, month: '2026-09', rows: [{ employeeId: employee._id, name: '员工', expectedMinutes: 10560, actualMinutes: null, confirmationState: 'pending', note: '', version: 0 }] });
  mockLedgerStorage(t, ledger);
  t.mock.method(AttendanceMonthLedger, 'findOne', async () => ledger);
  t.mock.method(User, 'findOne', () => query(employee));
  // 保存时后端会重算一次建议值来核对 auto 是否成立，必须打桩，否则白等 mongoose 缓冲超时
  t.mock.method(AttendanceRequest, 'find', () => query([]));
  const request = body => ({ tenantId, user: owner, params: { employeeId: employee._id }, body: { month: '2026-09', ...body }, tenant: calendarTenant });

  const kept = response();
  await ledgerApi.saveRow(request({ version: 0, actualMinutes: 10560, confirmationState: 'confirmed', actualMinutesSource: 'auto' }), kept);
  assert.equal(kept.statusCode, 200);
  assert.equal(ledger.rows[0].actualMinutesSource, 'auto');

  ledger.version = 1;
  const edited = response();
  await ledgerApi.saveRow(request({ version: 1, actualMinutes: 9000, confirmationState: 'confirmed', actualMinutesSource: 'auto' }), edited);
  assert.equal(edited.statusCode, 200);
  assert.equal(ledger.rows[0].actualMinutesSource, 'manual');

  ledger.version = 2;
  const noBasis = response();
  await ledgerApi.saveRow(request({ version: 2, actualMinutes: null, confirmationState: 'no_basis', note: '缺记录', actualMinutesSource: 'auto' }), noBasis);
  assert.equal(noBasis.statusCode, 200);
  assert.equal(ledger.rows[0].actualMinutesSource, 'manual', '无依据的行不会被建议值覆盖');

  ledger.version = 3;
  const omitted = response();
  await ledgerApi.saveRow(request({ version: 3, actualMinutes: 9000, confirmationState: 'confirmed' }), omitted);
  assert.equal(omitted.statusCode, 200);
  assert.equal(ledger.rows[0].actualMinutesSource, 'manual', '没传来源时按人工兜底');

  ledger.version = 4;
  const bad = response();
  await ledgerApi.saveRow(request({ version: 4, actualMinutes: 9000, confirmationState: 'confirmed', actualMinutesSource: 'robot' }), bad);
  assert.equal(bad.statusCode, 400);
});

test('actual rule falls back to defaults, rejects non-admins and bad numbers', async t => {
  const tenantId = id();
  const owner = { _id: id(), tenantId, status: 'active', role: 'owner' };
  const member = { _id: id(), tenantId, status: 'active', role: 'member' };
  const rule = { lateWithin10Hours: 1, lateOver10Hours: 1, earlyLeaveHours: 1, noClockFullDays: 1 };

  const read = response();
  await ledgerApi.getActualRule({ tenantId, user: owner, tenant: calendarTenant }, read);
  assert.equal(read.statusCode, 200);
  assert.deepEqual(read.body.data.rule, { lateWithin10Hours: 0.5, lateOver10Hours: 1, earlyLeaveHours: 1, noClockFullDays: 1 });
  assert.equal(read.body.data.dayMinutes, 480);
  assert.equal(read.body.data.fields.length, 4);

  const denied = response();
  await ledgerApi.saveActualRule({ tenantId, user: member, tenant: { settings: {} }, body: { rule } }, denied);
  assert.equal(denied.statusCode, 403);

  const tenant = { settings: {}, markModified() {}, async save() {} };
  const invalid = response();
  await ledgerApi.saveActualRule({ tenantId, user: owner, tenant, body: { rule: { ...rule, lateWithin10Hours: -1 } } }, invalid);
  assert.equal(invalid.statusCode, 400);
  assert.match(invalid.body.error, /迟到（10分钟以内）/);
  assert.ok(!invalid.body.error.includes('lateWithin10Hours'), '报错文案不能漏出字段 key');
  assert.equal(tenant.settings.attendanceLedgerActualRule, undefined, '校验失败不应写入');

  const saved = response();
  await ledgerApi.saveActualRule({ tenantId, user: owner, tenant, body: { rule: { ...rule, noClockFullDays: 0.5 } } }, saved);
  assert.equal(saved.statusCode, 200);
  assert.equal(tenant.settings.attendanceLedgerActualRule.noClockFullDays, 0.5);
});

test('pending requests are surfaced separately and never counted as approved', async t => {
  const tenantId = id(), employee = user(tenantId);
  const at = (day, from, to) => ({ startAt: new Date(`2026-10-${day}T${from}:00Z`), endAt: new Date(`2026-10-${day}T${to}:00Z`) });
  t.mock.method(User, 'find', () => query([employee]));
  t.mock.method(AttendanceRequest, 'find', () => query([
    { applicantId: employee._id, status: 'approved', type: 'overtime', ...at('05', '01', '02') },
    { applicantId: employee._id, status: 'pending', type: 'overtime', ...at('06', '01', '03') },
    { applicantId: employee._id, status: 'pending', type: 'fieldwork', ...at('07', '01', '02') },
    { applicantId: employee._id, status: 'pending', type: 'leave', leaveType: 'personal', durationMinutes: 480, ...at('08', '01', '09'), leaveAllocations: [{ date: '2026-10-08', minutes: 480 }] },
    { applicantId: employee._id, status: 'rejected', type: 'overtime', ...at('09', '01', '05') },
  ]));
  const rows = await ledgerApi._test.buildRows({ tenantId, user: { _id: employee._id, role: 'owner' }, tenant: calendarTenant }, ledgerApi._test.parseMonth('2026-10'), 'company', { rows: [] });
  const row = rows[0];
  assert.equal(row.overtimeApprovedMinutes, 60, '已批加班只算 approved');
  assert.equal(row.pendingOvertimeMinutes, 120, '待审批加班单独给');
  assert.equal(row.pendingFieldworkMinutes, 60);
  assert.equal(row.pendingLeaveMinutes, 480);
  assert.equal(row.pendingLeaveUnreconciled, false);
  assert.equal(row.leaveMinutesByType.personal, 0, '待审批的请假不算已批请假');
  assert.equal(row.fieldworkApprovedMinutes, 0, '待审批的出差不算已批出差（上面那条 rejected 也不该出现）');
});

test('pending leave without per-day allocation is only flagged, not given hours', async t => {
  const tenantId = id(), employee = user(tenantId);
  t.mock.method(User, 'find', () => query([employee]));
  t.mock.method(AttendanceRequest, 'find', () => query([
    { applicantId: employee._id, status: 'pending', type: 'leave', leaveType: 'personal', startAt: new Date('2026-10-05T01:00:00Z'), endAt: new Date('2026-10-05T09:00:00Z') },
  ]));
  const rows = await ledgerApi._test.buildRows({ tenantId, user: { _id: employee._id, role: 'owner' }, tenant: calendarTenant }, ledgerApi._test.parseMonth('2026-10'), 'company', { rows: [] });
  assert.equal(rows[0].pendingLeaveMinutes, 0);
  assert.equal(rows[0].pendingLeaveUnreconciled, true, '算不出时长也要让界面能提示「有待审批请假」');
});

test('appeals belong to the month of their occurrence date and only approved ones offset counts', async t => {
  const tenantId = id(), employee = user(tenantId);
  const filters = [];
  const appeals = [
    { applicantId: employee._id, status: 'approved', type: 'appeal', occurredOn: '2026-10-06', appealType: 'lateWithin10' },
    { applicantId: employee._id, status: 'approved', type: 'appeal', occurredOn: '2026-10-07', appealType: 'lateWithin10' },
    { applicantId: employee._id, status: 'approved', type: 'appeal', occurredOn: '2026-10-08', appealType: 'noClockRecord' },
    { applicantId: employee._id, status: 'approved', type: 'appeal', occurredOn: '2026-10-09', appealType: 'absence' },
    { applicantId: employee._id, status: 'pending', type: 'appeal', occurredOn: '2026-10-10', appealType: 'earlyLeave' },
    { applicantId: employee._id, status: 'approved', type: 'appeal', occurredOn: '2026-09-30', appealType: 'lateWithin10' }
  ];
  t.mock.method(User, 'find', () => query([employee]));
  t.mock.method(AttendanceRequest, 'find', filter => {
    filters.push(filter);
    // 申述没有起止时间，只能靠这条分支按发生日期捞；这里顺带验证边界
    const range = filter.$or.find(item => item.type === 'appeal').occurredOn;
    return query(appeals.filter(item => item.occurredOn >= range.$gte && item.occurredOn < range.$lt));
  });

  const rows = await ledgerApi._test.buildRows({ tenantId, user: { _id: employee._id, role: 'owner' }, tenant: calendarTenant }, ledgerApi._test.parseMonth('2026-10'), 'company', { rows: [] });
  const row = rows[0];

  assert.deepEqual(filters[0].$or[1].occurredOn, { $gte: '2026-10-01', $lt: '2026-11-01' }, '申述按发生日期归属月份');
  assert.equal(row.appealApprovedCounts.lateWithin10, 2, '上个月的申述不能算进本月');
  assert.equal(row.appealApprovedCounts.absence, 1);
  assert.equal(row.appealOffsetLabel, '已批申述核减：迟到（10分钟以内） ×2、无打卡记录 ×1');
  assert.equal(row.appealPendingCount, 1, '待审批的申述只作提示，不参与核减');
  assert.equal(row.overtimeApprovedMinutes, 0, '申述没有时长，不进任何时长口径');
  assert.equal(row.actualMinutes, null);
});

test('approved appeals offset the violation counts before the suggestion is computed', () => {
  const rows = [{
    employeeId: id(), expectedMinutes: 10560, leaveMinutesByType: {}, actualMinutes: null,
    lateWithin10: 3, noClockRecord: 1,
    appealApprovedCounts: { lateWithin10: 2, lateOver10: 0, earlyLeave: 0, noClockRecord: 1, absence: 1 }
  }];
  ledgerApi._test.attachActualSuggestions(rows, calendarTenant);
  // 迟到≤10 剩 1 次 ×0.5 小时；无打卡 1−1=0 不再扣；旷工没有计数列，不参与核减
  assert.equal(rows[0].suggestedActualMinutes, 10560 - 30);
  assert.match(rows[0].suggestedActualNote, /扣减 0.5 小时/);
  assert.match(rows[0].suggestedActualNote, /已批申述核减：迟到（10分钟以内） ×2、无打卡记录 ×1/);
  assert.doesNotMatch(rows[0].suggestedActualNote, /旷工/);
  assert.equal(rows[0].actualMinutes, null, '核减只改读时的建议值，实到仍然留空等人工确认');
});

test('按人统计的月度口径：实到未知不当 0，迟到早退扣除已批申述，旷工按建议值与实到的差额', () => {
  const { buildPersonMonthStats, summarizePersonMonths } = ledgerApi._test;
  const row = {
    expectedMinutes: 10560,
    actualMinutes: 9600,
    confirmationState: 'confirmed',
    suggestedActualMinutes: 10080,
    leaveMinutesByType: { personal: 480, sick: 0 },
    overtimeApprovedMinutes: 600,
    lateTotal: 3,
    earlyLeave: 2,
    importedAt: new Date('2026-10-01T00:00:00Z'),
    appealApprovedCounts: { lateWithin10: 1, lateOver10: 0, earlyLeave: 0, noClockRecord: 0 },
  };
  const stats = buildPersonMonthStats({ row, fieldworkDays: 2, outingMinutes: 180 });
  assert.equal(stats.expectedMinutes, 10560);
  assert.equal(stats.actualMinutes, 9600);
  assert.equal(stats.lateCount, 2, '3 次迟到 − 1 次已批申述');
  assert.equal(stats.earlyLeaveCount, 2);
  assert.equal(stats.absenceMinutes, 480, '建议值 10080 − 实到 9600');
  assert.equal(stats.overtimeMinutes, 600);
  assert.equal(stats.fieldworkDays, 2);
  assert.equal(stats.outingMinutes, 180);
  assert.equal(stats.leaveMinutes, 480);
  assert.equal(stats.workRatio, 90.9, '9600 / 10560');

  // 还没确认：实际出勤取系统建议值（当前最新值），次数没导入就按 0
  const pending = buildPersonMonthStats({
    row: { expectedMinutes: 10560, actualMinutes: null, confirmationState: 'pending', suggestedActualMinutes: 10080, leaveMinutesByType: {}, overtimeApprovedMinutes: 0 },
    fieldworkDays: 0,
    outingMinutes: 0,
  });
  assert.equal(pending.actualMinutes, 10080, '未确认时用建议值');
  assert.equal(pending.absenceMinutes, 0);
  assert.equal(pending.workRatio, 95.5);
  assert.equal(pending.lateCount, 0, '没导入过迟到按 0（当前最新值）');

  // 连建议值都算不出来（例如请假无法按天分摊）才给空
  const unknown = buildPersonMonthStats({
    row: { expectedMinutes: 10560, actualMinutes: null, confirmationState: 'pending', leaveMinutesByType: {}, overtimeApprovedMinutes: 0 },
    fieldworkDays: 0,
    outingMinutes: 0,
  });
  assert.equal(unknown.actualMinutes, null);
  assert.equal(unknown.workRatio, null);

  // 请假无法按天分摊时不给旷工（与工资统计口径一致）
  const unreconciled = buildPersonMonthStats({
    row: { expectedMinutes: 10560, actualMinutes: 9600, confirmationState: 'confirmed', suggestedActualMinutes: 10080, requiresLeaveReconciliation: true, leaveMinutesByType: {} },
    fieldworkDays: 0,
    outingMinutes: 0,
  });
  assert.equal(unreconciled.absenceMinutes, null);

  // 年统计：各月合计（未确认的月份按建议值算）；只有连建议值都算不出来的月份才让整年实到未知
  const summary = summarizePersonMonths([
    { ...stats, month: '2026-09' },
    { ...pending, month: '2026-10' },
  ]);
  assert.equal(summary.expectedMinutes, 21120);
  assert.equal(summary.actualMinutes, 19680);
  assert.equal(summary.workRatio, 93.2);
  assert.equal(summary.absenceMinutes, 480);
  assert.equal(summary.lateCount, 2);
  assert.equal(summary.overtimeMinutes, 600);
  assert.equal(summary.outingMinutes, 180);

  const withUnknownMonth = summarizePersonMonths([
    { ...stats, month: '2026-09' },
    { ...unknown, month: '2026-10' },
  ]);
  assert.equal(withUnknownMonth.actualMinutes, null);
  assert.equal(withUnknownMonth.workRatio, null);

  const allKnown = summarizePersonMonths([{ ...stats, month: '2026-09' }, { ...stats, month: '2026-10' }]);
  assert.equal(allKnown.actualMinutes, 19200);
  assert.equal(allKnown.workRatio, 90.9);
  assert.equal(allKnown.fieldworkDays, 4);
});

test('按人统计接口：月统计按人给数，年统计带逐月明细', async t => {
  t.mock.method(Date, 'now', () => new Date('2026-10-20T00:00:00Z').getTime());
  const tenantId = id();
  const first = user(tenantId, { profile: { name: '甲' }, department: '操作部' });
  const second = user(tenantId, { profile: { name: '乙' }, department: '操作部' });
  const ledger = ledgerDoc({
    tenantId,
    month: '2026-10',
    rows: [
      { employeeId: first._id, expectedMinutes: 10560, actualMinutes: 9600, confirmationState: 'confirmed', actualMinutesSource: 'manual', note: '', lateTotal: 2, earlyLeave: 1, importedAt: new Date('2026-10-01T00:00:00Z'), version: 1 },
      { employeeId: second._id, expectedMinutes: 10560, actualMinutes: null, confirmationState: 'pending', note: '', version: 1 },
    ],
  });
  const fieldwork = {
    type: 'fieldwork',
    status: 'approved',
    applicantId: first._id,
    startAt: new Date('2026-10-10T08:00:00+08:00'),
    endAt: new Date('2026-10-11T18:00:00+08:00'),
    durationMinutes: 0,
    compensation: 'none',
  };
  const outing = {
    type: 'outing',
    status: 'approved',
    applicantId: first._id,
    startAt: new Date('2026-10-15T09:00:00+08:00'),
    endAt: new Date('2026-10-15T12:00:00+08:00'),
    durationMinutes: 180,
  };
  t.mock.method(AttendanceMonthLedger, 'findOne', () => query(ledger));
  t.mock.method(User, 'find', () => query([first, second]));
  t.mock.method(Tenant, 'findById', () => query(calendarTenant));
  t.mock.method(AttendanceRequest, 'find', () => query([fieldwork, outing]));
  const req = { tenantId, tenant: calendarTenant, user: { _id: id(), tenantId, status: 'active', role: 'owner' } };

  const monthly = response();
  await ledgerApi.getPersonStatistics({ ...req, query: { period: 'month', value: '2026-10', scope: 'company' } }, monthly);
  assert.equal(monthly.statusCode, 200);
  const people = monthly.body.data.people;
  assert.equal(people.length, 2);
  const firstPerson = people.find(person => String(person.employeeId) === String(first._id));
  const secondPerson = people.find(person => String(person.employeeId) === String(second._id));
  assert.equal(firstPerson.name, '甲');
  assert.equal(firstPerson.department, '操作部');
  assert.equal(firstPerson.actualMinutes, 9600);
  assert.equal(firstPerson.lateCount, 2);
  assert.equal(firstPerson.earlyLeaveCount, 1);
  assert.equal(firstPerson.fieldworkDays, 2, '10/10–10/11 两天出差');
  assert.equal(firstPerson.outingMinutes, 180, '10/15 上午外勤 3 小时');
  assert.equal(firstPerson.workRatio, Math.round((9600 / firstPerson.expectedMinutes) * 1000) / 10);
  assert.equal(firstPerson.fullAttendance, false, '实到少于应出勤，不是全勤');
  assert.equal(firstPerson.months[0].fullAttendance, false);
  assert.equal(typeof secondPerson.actualMinutes, 'number', '待确认也按当前建议值给数');
  assert.equal(typeof secondPerson.workRatio, 'number');
  assert.equal(secondPerson.lateCount, 0, '没导入迟到按 0');

  const yearly = response();
  await ledgerApi.getPersonStatistics({ ...req, query: { period: 'year', value: '2026', scope: 'company' } }, yearly);
  assert.equal(yearly.statusCode, 200);
  const yearlyFirst = yearly.body.data.people.find(person => String(person.employeeId) === String(first._id));
  assert.deepEqual(yearlyFirst.months.map(item => item.month), ['2026-10'], '2026 年从 10 月开始（11、12 月还没到）');
  assert.equal(yearlyFirst.months[0].fieldworkDays, 2);
  const yearlySecond = yearly.body.data.people.find(person => String(person.employeeId) === String(second._id));
  assert.equal(typeof yearlySecond.actualMinutes, 'number', '未确认月份也计入年度实到（取当前建议值）');
});

test('确认状态可以从已确认退回待确认：实到清空且不再带来源', async t => {
  const tenantId = id(), employee = user(tenantId);
  const ledger = ledgerDoc({
    tenantId,
    version: 3,
    rows: [{ employeeId: employee._id, expectedMinutes: 10560, actualMinutes: 9600, actualMinutesSource: 'auto', confirmationState: 'confirmed', note: '已核对', version: 1 }],
  });
  t.mock.method(AttendanceMonthLedger, 'findOne', () => query(ledger));
  t.mock.method(User, 'findOne', () => query(employee));
  t.mock.method(Tenant, 'findById', () => query(calendarTenant));
  t.mock.method(AttendanceRequest, 'find', () => query([]));
  const req = importRequest(tenantId, { role: 'owner' }, {});

  const res = response();
  await ledgerApi.saveRow({ ...req, params: { employeeId: String(employee._id) }, body: { month: '2026-09', version: 3, confirmationState: 'pending', actualMinutes: null, note: '' } }, res);
  assert.equal(res.statusCode, 200);
  assert.equal(ledger.rows[0].confirmationState, 'pending');
  assert.equal(ledger.rows[0].actualMinutes, null, '退回待确认要清空实到');
  assert.equal(ledger.rows[0].actualMinutesSource, undefined, '不再保留 auto 来源');
  assert.equal(ledger.rows[0].note, '');

  // 待确认还带着实到数字 → 400（避免状态与数字自相矛盾）
  const invalid = response();
  await ledgerApi.saveRow({ ...req, params: { employeeId: String(employee._id) }, body: { month: '2026-09', version: 3, confirmationState: 'pending', actualMinutes: 480, note: '' } }, invalid);
  assert.equal(invalid.statusCode, 400);
  assert.match(invalid.body.error, /实到分钟数必须为空/);
});

test('全勤标识：当月无请假无旷工无迟到早退且实际出勤不少于应出勤，年统计要求每个月都全勤', () => {
  const { buildPersonMonthStats, summarizePersonMonths } = ledgerApi._test;
  const baseRow = {
    expectedMinutes: 10560,
    actualMinutes: 10560,
    confirmationState: 'confirmed',
    suggestedActualMinutes: 10560,
    leaveMinutesByType: {},
    overtimeApprovedMinutes: 0,
    lateTotal: 0,
    earlyLeave: 0,
    importedAt: new Date('2026-10-01T00:00:00Z'),
    appealApprovedCounts: { lateWithin10: 0, lateOver10: 0, earlyLeave: 0, noClockRecord: 0 },
  };
  const full = buildPersonMonthStats({ row: baseRow, fieldworkDays: 0, outingMinutes: 0 });
  assert.equal(full.fullAttendance, true, '满勤无违纪就是全勤');

  // 没导入迟到记录：不能因为「未知」就判成不是全勤（实到 = 应出勤已经说明没扣减）
  const noImport = buildPersonMonthStats({ row: { ...baseRow, importedAt: null, lateTotal: null, earlyLeave: null }, fieldworkDays: 0, outingMinutes: 0 });
  assert.equal(noImport.fullAttendance, true);

  // 任何一项不满足都不是全勤
  assert.equal(buildPersonMonthStats({ row: { ...baseRow, leaveMinutesByType: { personal: 480 } }, fieldworkDays: 0, outingMinutes: 0 }).fullAttendance, false, '有请假');
  assert.equal(buildPersonMonthStats({ row: { ...baseRow, actualMinutes: 10080 }, fieldworkDays: 0, outingMinutes: 0 }).fullAttendance, false, '实到少于应出勤');
  assert.equal(buildPersonMonthStats({ row: { ...baseRow, actualMinutes: null, confirmationState: 'pending' }, fieldworkDays: 0, outingMinutes: 0 }).fullAttendance, true, '还没确认但建议值满勤，按当前值算全勤');
  assert.equal(buildPersonMonthStats({ row: { ...baseRow, actualMinutes: null, confirmationState: 'pending', suggestedActualMinutes: null }, fieldworkDays: 0, outingMinutes: 0 }).fullAttendance, false, '建议值都算不出来不给全勤');
  assert.equal(buildPersonMonthStats({ row: { ...baseRow, lateTotal: 1 }, fieldworkDays: 0, outingMinutes: 0 }).fullAttendance, false, '迟到 1 次');
  assert.equal(buildPersonMonthStats({ row: { ...baseRow, earlyLeave: 1 }, fieldworkDays: 0, outingMinutes: 0 }).fullAttendance, false, '早退 1 次');
  assert.equal(buildPersonMonthStats({ row: { ...baseRow, lateTotal: 1, appealApprovedCounts: { lateWithin10: 1 } }, fieldworkDays: 0, outingMinutes: 0 }).fullAttendance, true, '迟到被已批申述核减后仍算全勤');

  // 年统计：每个月都全勤才算全年全勤
  const september = { ...full, month: '2026-09' };
  const october = { ...full, month: '2026-10' };
  assert.equal(summarizePersonMonths([september, october]).fullAttendance, true);
  assert.equal(summarizePersonMonths([september, { ...october, fullAttendance: false }]).fullAttendance, false);
  assert.equal(summarizePersonMonths([]).fullAttendance, false);
});

test('统计只列考勤启用（2026-10）之后的月份，之后年份按完整 12 个月展示', async t => {
  t.mock.method(Date, 'now', () => new Date('2026-10-20T00:00:00Z').getTime());
  const tenantId = id();
  const employee = user(tenantId, { profile: { name: '成道峥' }, department: '操作部' });
  const octoberLedger = ledgerDoc({
    tenantId,
    month: '2026-10',
    rows: [{ employeeId: employee._id, expectedMinutes: 10560, actualMinutes: 10560, confirmationState: 'confirmed', note: '', version: 1 }],
  });
  const outing = {
    type: 'outing',
    status: 'approved',
    applicantId: employee._id,
    startAt: new Date('2026-10-15T09:00:00+08:00'),
    endAt: new Date('2026-10-15T12:00:00+08:00'),
    durationMinutes: 180,
    createdAt: new Date('2026-10-14T02:00:00Z'),
  };
  t.mock.method(AttendanceMonthLedger, 'findOne', ({ month }) => query(month === '2026-10' ? octoberLedger : null));
  t.mock.method(User, 'find', () => query([employee]));
  t.mock.method(Tenant, 'findById', () => query(calendarTenant));
  t.mock.method(AttendanceRequest, 'find', () => query([outing]));
  const req = { tenantId, tenant: calendarTenant, user: { _id: id(), tenantId, status: 'active', role: 'owner' } };

  // 2026 年：只从 10 月开始，未来的 11、12 月还没数据不列出来
  const yearly = response();
  await ledgerApi.getPersonStatistics({ ...req, query: { period: 'year', value: '2026', scope: 'company' } }, yearly);
  assert.equal(yearly.statusCode, 200);
  const person = yearly.body.data.people.find(item => String(item.employeeId) === String(employee._id));
  assert.deepEqual(person.months.map(item => item.month), ['2026-10']);
  assert.equal(person.months[0].actualMinutes, 10560);
  assert.equal(person.months[0].outingMinutes, 180);
  assert.equal(person.actualMinutes, 10560, '年度合计只算展示出来的月份');

  // 月统计同样不给「考勤启用之前」的月份
  const march = response();
  await ledgerApi.getPersonStatistics({ ...req, query: { period: 'month', value: '2026-03', scope: 'company' } }, march);
  assert.equal(march.statusCode, 200);
  assert.equal(march.body.data.people.length, 0);

  // 还没到的年份（2027）没有可展示的月份
  const nextYearTenant = { settings: { ...calendarTenant.settings, attendanceCalendarYears: [2026, 2027] } };
  const nextYear = response();
  await ledgerApi.getPersonStatistics({ ...req, tenant: nextYearTenant, query: { period: 'year', value: '2027', scope: 'company' } }, nextYear);
  assert.equal(nextYear.statusCode, 200);
  assert.equal(nextYear.body.data.people.length, 0, '明年的统计现在还没有数据');

  // 已经过去的年份是完整 12 个月，起始月份限制只作用于启用当年
  const pastYearTenant = { settings: { ...calendarTenant.settings, attendanceCalendarYears: [2025, 2026] } };
  const pastYear = response();
  await ledgerApi.getPersonStatistics({ ...req, tenant: pastYearTenant, query: { period: 'year', value: '2025', scope: 'company' } }, pastYear);
  assert.equal(pastYear.statusCode, 200);
  assert.equal(pastYear.body.data.people.length, 0, '2025 在考勤启用之前，整年都不展示');

  // 租户可以覆盖起始月份
  const overridden = { settings: { ...calendarTenant.settings, attendanceStartMonth: '2026-09' } };
  const withSeptember = response();
  await ledgerApi.getPersonStatistics({ ...req, tenant: overridden, query: { period: 'year', value: '2026', scope: 'company' } }, withSeptember);
  assert.deepEqual(withSeptember.body.data.people[0].months.map(item => item.month), ['2026-09', '2026-10']);
});

test('未启用「确认状态」时：仍可改实到与说明（按已确认/待确认保存），结账不再要求先确认', async t => {
  const tenantId = id(), employee = user(tenantId);
  const previous = secrets.ledgerConfirmation;
  secrets.ledgerConfirmation = false;
  try {
    const ledger = {
      _id: id(), tenantId, month: '2026-10', status: 'open', version: 2, closeAudit: [],
      rows: [{ employeeId: employee._id, employeeNo: employee.employeeNo, name: '员工', department: '运营', expectedMinutes: 0, actualMinutes: null, confirmationState: 'pending', note: '', version: 0 }],
      async save() {}
    };
    t.mock.method(AttendanceMonthLedger, 'findOne', async () => ledger);
    t.mock.method(AttendanceMonthLedger, 'findOneAndUpdate', async () => ledger);
    t.mock.method(AttendanceMonthLedger, 'updateOne', async () => ({ modifiedCount: 1 }));
    t.mock.method(AttendanceLedgerAudit, 'create', async data => ({ _id: id(), at: data.at }));
    t.mock.method(User, 'find', () => query([employee]));
    t.mock.method(User, 'findOne', () => query(employee));
    t.mock.method(AttendanceRequest, 'find', () => query([]));

    const saveReq = {
      tenantId, tenant: calendarTenant,
      user: { _id: id(), tenantId, status: 'active', role: 'owner' },
      params: { employeeId: String(employee._id) },
      body: { month: '2026-10', version: 2, confirmationState: 'confirmed', actualMinutes: 10080, note: '手工核对' }
    };
    const saveRes = response();
    await ledgerApi.saveRow(saveReq, saveRes);
    assert.equal(saveRes.statusCode, 200);
    assert.equal(saveRes.body.data.row.actualMinutes, 10080, '改实到的操作要保留');
    assert.equal(saveRes.body.data.row.confirmationState, 'confirmed');
    assert.equal(saveRes.body.data.row.note, '手工核对');

    // 「无依据」是确认状态专属：未启用时不接受
    const noBasisRes = response();
    await ledgerApi.saveRow({ ...saveReq, body: { ...saveReq.body, version: ledger.version, confirmationState: 'no_basis', actualMinutes: null, note: '缺记录' } }, noBasisRes);
    assert.equal(noBasisRes.statusCode, 400);
    assert.match(noBasisRes.body.error, /只能填写实到与说明/);

    // 有待确认的行也能结账：只冻结快照
    const closeRes = response();
    await ledgerApi.closeMonth({ tenantId, tenant: calendarTenant, user: saveReq.user, body: { month: '2026-10', version: ledger.version } }, closeRes);
    assert.equal(closeRes.statusCode, 200);
    assert.equal(ledger.status, 'closed');
    assert.ok(ledger.closedSnapshot.rows.length);
  }
  finally {
    secrets.ledgerConfirmation = previous;
  }
});

test('单人明细：申请明细（带日期）+ 导入的违纪次数 + 汇总口径', async t => {
  const tenantId = id();
  const employee = user(tenantId, { profile: { name: '成道峥' }, department: '操作部' });
  const ledger = ledgerDoc({
    tenantId,
    month: '2026-10',
    rows: [{
      employeeId: employee._id, expectedMinutes: 8730, actualMinutes: null, confirmationState: 'pending',
      note: '已核对', lateWithin10: 1, lateOver10: 0, lateTotal: 1, earlyLeave: 2, noClockRecord: 0,
      importNote: '来自考勤机导出', importedAt: new Date('2026-10-20T02:00:00Z'), version: 1
    }]
  });
  const leave = {
    type: 'leave', status: 'approved', applicantId: employee._id, leaveType: 'personal',
    startAt: new Date('2026-10-12T01:00:00Z'), endAt: new Date('2026-10-12T05:00:00Z'),
    durationMinutes: 240, leaveAllocations: [{ date: '2026-10-12', minutes: 240 }],
    reason: '家中有事', createdAt: new Date('2026-10-11T02:00:00Z')
  };
  const outing = {
    type: 'outing', status: 'approved', applicantId: employee._id,
    startAt: new Date('2026-10-15T01:00:00Z'), endAt: new Date('2026-10-15T04:00:00Z'),
    durationMinutes: 180, reason: '送材料', location: '市民中心', contact: '李主任',
    createdAt: new Date('2026-10-14T02:00:00Z')
  };
  t.mock.method(AttendanceMonthLedger, 'findOne', () => query(ledger));
  t.mock.method(User, 'find', () => query([employee]));
  t.mock.method(Tenant, 'findById', () => query(calendarTenant));
  t.mock.method(AttendanceRequest, 'find', () => query([leave, outing]));
  const req = { tenantId, tenant: calendarTenant, user: { _id: id(), tenantId, status: 'active', role: 'owner' } };

  const res = response();
  await ledgerApi.getPersonDetail({ ...req, query: { month: '2026-10', employeeId: String(employee._id), scope: 'company' } }, res);
  assert.equal(res.statusCode, 200);
  const data = res.body.data;
  assert.equal(data.employee.name, '成道峥');
  assert.equal(data.dayMinutes, 480);
  assert.equal(data.stats.leaveMinutes, 240);
  assert.equal(data.stats.outingMinutes, 180);
  assert.equal(data.stats.lateCount, 1);
  assert.equal(data.stats.earlyLeaveCount, 2);
  assert.equal(data.stats.actualMinutes !== null, true, '未确认时也有当前建议值');
  assert.equal(data.counts.lateTotal, 1);
  assert.equal(data.counts.importNote, '来自考勤机导出');
  assert.equal(data.note, '已核对');
  assert.deepEqual(data.requests.map(item => item.type), ['leave', 'outing'], '申请按时间排序');
  assert.equal(data.requests[0].leaveType, 'personal');
  assert.equal(data.requests[1].location, '市民中心');

  // 不在台账范围里的人不给看
  const otherTenant = id();
  const denied = response();
  await ledgerApi.getPersonDetail({ ...req, query: { month: '2026-10', employeeId: String(user(otherTenant)._id), scope: 'company' } }, denied);
  assert.equal(denied.statusCode, 403);

  // 考勤启用之前没有明细
  const beforeStart = response();
  await ledgerApi.getPersonDetail({ ...req, query: { month: '2026-03', employeeId: String(employee._id), scope: 'company' } }, beforeStart);
  assert.equal(beforeStart.statusCode, 404);
});

test('外勤只进统计口径：算出已批/待审批时长，但不影响实到与旷工', async t => {
  const tenantId = id(), employee = user(tenantId);
  const approved = {
    applicantId: employee._id, status: 'approved', type: 'outing',
    startAt: new Date('2026-10-15T01:00:00Z'), endAt: new Date('2026-10-15T04:00:00Z'), durationMinutes: 180
  };
  const pending = {
    applicantId: employee._id, status: 'pending', type: 'outing',
    startAt: new Date('2026-10-16T01:00:00Z'), endAt: new Date('2026-10-16T03:00:00Z'), durationMinutes: 120
  };
  t.mock.method(User, 'find', () => query([employee]));
  t.mock.method(AttendanceRequest, 'find', () => query([approved, pending]));
  const rows = await ledgerApi._test.buildRows(
    { tenantId, user: { _id: id(), role: 'owner' }, tenant: calendarTenant },
    ledgerApi._test.parseMonth('2026-10'), 'company', { rows: [] }
  );
  assert.equal(rows[0].outingApprovedMinutes, 180, '已批外勤进统计');
  assert.equal(rows[0].pendingOutingMinutes, 120, '待审批外勤单独提示');
  assert.equal(rows[0].suggestedActualMinutes, rows[0].expectedMinutes, '外勤不抵扣应出勤');
  assert.equal(rows[0].actualMinutes, null, '外勤不会把实到算出来');
  const totals = ledgerApi._test.sumRows(rows);
  assert.equal(totals.outingApprovedMinutes, 180, '合计带上外勤');
});

test('考勤日志：本月所有申请 + 导入的违纪次数，按时间倒序', async t => {
  const tenantId = id();
  const first = user(tenantId, { profile: { name: '成道峥' }, department: '操作部' });
  const second = user(tenantId, { profile: { name: '张慧慧' }, department: '联运部' });
  const ledger = ledgerDoc({
    tenantId,
    month: '2026-10',
    rows: [{
      employeeId: first._id, expectedMinutes: 8730, actualMinutes: null, confirmationState: 'pending',
      lateWithin10: 1, lateOver10: 0, lateTotal: 1, earlyLeave: 2, noClockRecord: 0,
      importNote: '来自考勤机', importedAt: new Date('2026-10-20T02:00:00Z'), version: 1
    }]
  });
  const leave = {
    _id: id(), type: 'leave', status: 'approved', applicantId: first._id, leaveType: 'personal',
    startAt: new Date('2026-10-12T01:00:00Z'), endAt: new Date('2026-10-12T05:00:00Z'), durationMinutes: 240, reason: '家中有事',
    // 两级审批：审核通过时间取最后一步
    approvals: [
      { role: 'manager', status: 'approved', reviewedAt: new Date('2026-10-11T02:00:00Z') },
      { role: 'general_manager', status: 'approved', reviewedAt: new Date('2026-10-12T06:00:00Z') },
    ]
  };
  const outing = {
    _id: id(), type: 'outing', status: 'pending', applicantId: second._id,
    startAt: new Date('2026-10-15T01:00:00Z'), endAt: new Date('2026-10-15T04:00:00Z'), durationMinutes: 180, reason: '送材料', location: '市民中心'
  };
  const appeal = {
    _id: id(), type: 'appeal', status: 'approved', applicantId: first._id, appealType: 'lateWithin10',
    occurredOn: '2026-10-08', reason: '打卡机故障',
    approvals: [{ role: 'general_manager', status: 'approved', reviewedAt: new Date('2026-10-08T03:00:00Z') }]
  };
  t.mock.method(AttendanceMonthLedger, 'findOne', () => query(ledger));
  t.mock.method(User, 'find', () => query([first, second]));
  t.mock.method(Tenant, 'findById', () => query(calendarTenant));
  t.mock.method(AttendanceRequest, 'find', () => query([leave, outing, appeal]));
  const req = { tenantId, tenant: calendarTenant, user: { _id: id(), tenantId, status: 'active', role: 'owner' } };

  const res = response();
  await ledgerApi.getAttendanceLog({ ...req, query: { month: '2026-10', scope: 'company' } }, res);
  assert.equal(res.statusCode, 200);
  const entries = res.body.data.entries;
  assert.equal(entries.length, 4, '三条申请 + 一条导入');
  assert.equal(entries[0].kind, 'import', '导入时间 10-20 最新');
  assert.equal(entries[0].counts.lateTotal, 1);
  assert.equal(entries[0].importNote, '来自考勤机');
  assert.deepEqual(entries.slice(1).map(item => item.type).sort(), ['appeal', 'leave', 'outing']);
  // 审核通过时间：取审批链最后一步；审批中的申请与导入记录没有这个时间
  const request = type => entries.find(item => item.type === type);
  assert.equal(request('leave').approvedAt, '2026-10-12T06:00:00.000Z', '两级审批取最后一步通过时间');
  assert.equal(request('appeal').approvedAt, '2026-10-08T03:00:00.000Z');
  assert.equal(request('outing').approvedAt, null, '审批中还没有通过时间');
  assert.equal(entries.find(item => item.kind === 'import').approvedAt, undefined, '导入记录没有审批');
  assert.equal(entries[1].kind, 'request');
  assert.equal(entries[1].name, '张慧慧', '10-15 的外勤排在 10-12 与 10-08 之前');
  // 时间倒序：导入 10-20 > 外勤 10-15 > 请假 10-12 > 申述 10-08
  assert.deepEqual(entries.map(item => (item.kind === 'import' ? 'import' : item.type)), ['import', 'outing', 'leave', 'appeal']);

  // 只看本人时只剩自己的记录
  t.mock.method(User, 'find', () => query([first]));
  const mineReq = { ...req, user: { _id: first._id, tenantId, status: 'active', role: 'member' } };
  const mine = response();
  await ledgerApi.getAttendanceLog({ ...mineReq, query: { month: '2026-10', scope: 'mine' } }, mine);
  assert.equal(mine.statusCode, 200);
  assert.equal(mine.body.data.entries.length, 3, '导入 + 请假 + 申述');
  assert.ok(mine.body.data.entries.every(item => String(item.employeeId) === String(first._id)));

  // 考勤启用之前的月份没有日志
  const before = response();
  await ledgerApi.getAttendanceLog({ ...req, query: { month: '2026-03', scope: 'company' } }, before);
  assert.equal(before.statusCode, 200);
  assert.equal(before.body.data.entries.length, 0);
});
