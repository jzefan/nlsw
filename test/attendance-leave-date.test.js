const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const frontend = path.resolve(__dirname, '../front_end');
const ts = require(path.join(frontend, 'node_modules/typescript'));
const vue = require(path.join(frontend, 'node_modules/vue'));

function evaluate(source, dependencies, extras = {}) {
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  const context = { exports, module: { exports }, require: name => dependencies[name] || {}, ...extras };
  vm.runInNewContext(output, context);
  return context.module.exports;
}

/** 跑 RequestList.vue 的 <script setup>，只替掉接口、store、设备判断与生命周期挂载。 */
function requestsView(viewName = 'mine') {
  const messages = [];
  const api = {
    calls: [],
    async getAttendanceRequests() { return { ok: true, data: [], pagination: { total: 0 } }; },
    async createAttendanceRequest() { throw new Error('本用例不应提交申请'); },
    async withdrawAttendanceRequest() { throw new Error('本用例不应撤回'); },
    async withdrawAttendanceRequestEdit() { throw new Error('本用例不应撤销修改'); },
    async updateAttendanceRequest() { throw new Error('本用例不应提交修改'); },
    async reviewAttendanceRequest() { throw new Error('本用例不应审批'); },
    async reviewAttendanceRequestEdit() { throw new Error('本用例不应审批修改'); },
    async downloadAttendanceRequestAttachment() { throw new Error('本用例不应下载'); },
    async getAttendanceCalendar() { return { ok: true, data: {} }; },
  };
  const script = fs.readFileSync(path.join(frontend, 'src/pages/attendance/components/RequestList.vue'), 'utf8')
    .split('<script setup lang="ts">')[1].split('</script>')[0];
  const state = evaluate(`${script}
module.exports = { form, calendarCache, existingLeaveDates, myLeaveWindows, editingId, isLeaveDateUnavailable, sameDayLeaveHint, loadExistingLeaveDates, canEdit, canWithdrawEdit, canCancel, canWithdrawCancel, reviewMode, actionBadge, displaySource, rowDisplay, outingHourOptions, updateOutingDate, updateOutingHour };`, {
    vue: { ...vue, onMounted() {}, onBeforeUnmount() {} },
    'vue-sonner': { toast: { error: value => messages.push(String(value)), success() {}, warning() {} } },
    'lucide-vue-next': {},
    '@/stores/approvals': { useApprovalStore: () => ({ refresh() {} }) },
    '@/stores/auth': { useAuthStore: () => ({ user: { id: 'me', attendanceRoles: [] }, isOwner: false }) },
    '@/composables/use-device': { useDevice: () => ({ isMobile: false }) },
    '@/utils/module-access': { isFullPrivilege: () => false },
    '@/constants/attendance-labels': {
      appealLabel: '考勤申述',
      appealTypeLabels: { lateWithin10: '迟到 10 分钟以内' },
      attendanceKindLabels: { leave: '请假', overtime: '加班', fieldwork: '出差', appeal: '考勤申述' },
    },
    '@/services/api/attendance.api': api,
    '@/utils/attendance-attachments': { canPreviewAttachment: () => false, formatFileSize: () => '' },
  }, {
    defineProps: () => ({ view: viewName, type: '' }),
    withDefaults: (props, defaults) => ({ ...defaults, ...props }),
  });
  return { ...state, api, messages };
}

function workdayCalendar() {
  return {
    confirmed: true,
    defaultDays: [],
    days: [],
    workPeriods: [{ start: '08:00', end: '12:00' }, { start: '13:00', end: '18:00' }],
    saturdayMorning: { enabled: false, periods: [] },
  };
}

test('已有请假的日期不再被禁用：同一天可以再请，只有休息日与未加载的年份才拦', () => {
  const view = requestsView();
  view.calendarCache.value[2026] = workdayCalendar();
  // 模拟 loadExistingLeaveDates 的结果：10-16 已经有一条请假
  view.existingLeaveDates.value = new Set(['2026-10-16']);

  assert.equal(view.isLeaveDateUnavailable(new Date(2026, 9, 16)), false, '当天已有请假也必须能再选（上午请了、下午回不来再补）');
  assert.equal(view.isLeaveDateUnavailable(new Date(2026, 9, 17)), true, '周六未开周六上午班，仍不可选');
  assert.equal(view.isLeaveDateUnavailable(new Date(2026, 9, 18)), true, '周日是休息日');
  assert.equal(view.isLeaveDateUnavailable(new Date(2026, 9, 19)), false, '下周一正常可选');

  // 年度日历还没加载时先别放开（否则会选到休息日）
  const blank = requestsView();
  assert.equal(blank.isLeaveDateUnavailable(new Date(2026, 9, 19)), true, '日历未加载时应保持禁用');
});

test('选中已有请假的同一天时列出时段，时段相交才算重叠', () => {
  const view = requestsView();
  view.form.value.type = 'leave';
  view.myLeaveWindows.value = [
    // 10-16 08:00–12:00（北京时间）= 00:00Z–04:00Z
    { id: 'r1', startAt: Date.parse('2026-10-16T00:00:00.000Z'), endAt: Date.parse('2026-10-16T04:00:00.000Z'), label: '10-16 08:00–12:00 事假（已通过）' },
  ];

  // 下午补请：同一天但时段不重叠 → 提醒但不算重叠
  view.form.value.startAt = '2026-10-16T12:00';
  view.form.value.endAt = '2026-10-16T18:00';
  assert.equal(view.sameDayLeaveHint.value?.overlaps, false);
  assert.match(view.sameDayLeaveHint.value.labels, /08:00–12:00 事假（已通过）/);

  // 全天重请：时段包住已批的那段 → 标出重叠
  view.form.value.startAt = '2026-10-16T08:00';
  view.form.value.endAt = '2026-10-16T18:00';
  assert.equal(view.sameDayLeaveHint.value?.overlaps, true, '与后端同一条判据：时段相交会被打回');

  // 换成没有请假的那天 → 不提示
  view.form.value.startAt = '2026-10-19T08:00';
  view.form.value.endAt = '2026-10-19T18:00';
  assert.equal(view.sameDayLeaveHint.value, null);

  // 加班/出差不参与请假重叠提醒
  view.form.value.type = 'overtime';
  view.form.value.startAt = '2026-10-16T08:00';
  view.form.value.endAt = '2026-10-16T18:00';
  assert.equal(view.sameDayLeaveHint.value, null);
});

test('一次拉取同时喂日历标记与提醒列表，只有审批中/已通过的请假算数', async () => {
  const view = requestsView();
  view.api.getAttendanceRequests = async () => ({
    ok: true,
    pagination: { total: 3 },
    data: [
      { id: 'r1', type: 'leave', status: 'approved', leaveType: 'personal', startAt: '2026-10-16T00:00:00.000Z', endAt: '2026-10-16T04:00:00.000Z' },
      { id: 'r2', type: 'leave', status: 'withdrawn', leaveType: 'sick', startAt: '2026-10-19T00:00:00.000Z', endAt: '2026-10-19T04:00:00.000Z' },
      { id: 'r3', type: 'overtime', status: 'approved', startAt: '2026-10-20T10:00:00.000Z', endAt: '2026-10-20T12:00:00.000Z' },
    ],
  });

  await view.loadExistingLeaveDates(true);

  assert.deepEqual([...view.existingLeaveDates.value], ['2026-10-16'], '日历标记只打待审批/已通过的请假');
  assert.equal(view.myLeaveWindows.value.length, 1, '撤回的请假与加班不进提醒列表');
  assert.match(view.myLeaveWindows.value[0].label, /10-16 08:00–12:00 事假（已通过）/);
});

test('修改中的原申请不再提醒自己重叠，撤销后恢复', () => {
  const view = requestsView();
  view.form.value.type = 'leave';
  view.myLeaveWindows.value = [
    { id: 'r1', startAt: Date.parse('2026-10-16T00:00:00.000Z'), endAt: Date.parse('2026-10-16T04:00:00.000Z'), label: '10-16 08:00–12:00 事假（已通过）' },
  ];
  view.form.value.startAt = '2026-10-16T08:00';
  view.form.value.endAt = '2026-10-16T12:00';
  assert.equal(view.sameDayLeaveHint.value?.overlaps, true, '新建时与原申请相同时段会提示重叠');

  // 正在修改 r1：它自己的时段不算「已有请假」
  view.editingId.value = 'r1';
  assert.equal(view.sameDayLeaveHint.value, null);
  view.editingId.value = '';
});

test('本人审批中或已通过的请假 / 加班 / 出差可以修改，申述不行', () => {
  const view = requestsView();
  assert.equal(view.canEdit({ id: 'a', type: 'leave', status: 'approved', currentApproverId: null }), true, '已通过的请假也能改，改完重新审批');
  assert.equal(view.canEdit({ id: 'b', type: 'leave', status: 'pending' }), true, '审批中的请假也能改');
  assert.equal(view.canEdit({ id: 'c', type: 'leave', status: 'withdrawn' }), false);
  assert.equal(view.canEdit({ id: 'd', type: 'overtime', status: 'approved' }), true, '加班同样可改');
  assert.equal(view.canEdit({ id: 'd2', type: 'fieldwork', status: 'pending' }), true, '出差同样可改');
  assert.equal(view.canEdit({ id: 'd4', type: 'outing', status: 'approved' }), true, '外勤同样可改');
  assert.equal(view.canEdit({ id: 'd3', type: 'appeal', status: 'approved' }), false, '申述是对既有异常的一次性核减，不开放修改');
  assert.equal(view.canEdit({ id: 'e', type: 'leave', status: 'rejected' }), false);
  assert.equal(view.canEdit({ id: 'f', type: 'leave', status: 'approved', edit: { status: 'pending' } }), false, '已有修改待审批时不再叠加');
  assert.equal(view.canEdit({ id: 'g', type: 'leave', status: 'approved', edit: { status: 'rejected' } }), true, '修改被驳回后可以再改');
  assert.equal(view.canEdit({ id: 'h', type: 'leave', status: 'approved', cancel: { status: 'pending' } }), false, '取消待审批时不允许再改');

  assert.equal(view.canWithdrawEdit({ id: 'a', type: 'leave', edit: { status: 'pending' } }), true);
  assert.equal(view.canWithdrawEdit({ id: 'a', type: 'leave', edit: { status: 'rejected' } }), false);
  assert.equal(view.canWithdrawEdit({ id: 'a', type: 'leave' }), false);
  // 收件箱里申请人不是本人，不出现撤销/修改入口
  const inbox = requestsView('inbox');
  assert.equal(inbox.canEdit({ id: 'a', type: 'leave', status: 'approved' }), false);
  assert.equal(inbox.canWithdrawEdit({ id: 'a', type: 'leave', edit: { status: 'pending' } }), false);
});

test('收件箱里修改待审批的行由当前审批人处理，主列展示改后的值', () => {
  const inbox = requestsView('inbox');
  const pendingRow = {
    id: 'a', type: 'leave', status: 'approved', currentApproverId: null,
    leaveType: 'personal', startAt: '2026-10-16T00:00:00.000Z', endAt: '2026-10-16T04:00:00.000Z', durationMinutes: 240, reason: '家中有事',
    edit: {
      status: 'pending', currentApproverId: 'me', leaveType: 'sick',
      startAt: '2026-10-16T05:00:00.000Z', endAt: '2026-10-16T09:00:00.000Z', durationMinutes: 240, reason: '上午去医院',
    },
  };
  assert.equal(inbox.reviewMode(pendingRow), 'edit', '轮到本人审批修改');
  assert.equal(inbox.reviewMode({ ...pendingRow, edit: { ...pendingRow.edit, currentApproverId: 'other' } }), '', '别人的修改不出审核入口');
  assert.equal(inbox.reviewMode({ id: 'b', type: 'leave', status: 'pending', currentApproverId: 'me' }), 'request');
  assert.equal(inbox.reviewMode({ id: 'c', type: 'leave', status: 'approved', currentApproverId: null }), '');

  // 审批人看的是新内容，不是原申请
  const source = inbox.displaySource(pendingRow);
  assert.equal(source.startAt, pendingRow.edit.startAt);
  assert.equal(source.leaveType, 'sick');
  assert.equal(source.reason, '上午去医院');
  // 我的申请里仍显示当前生效的原值
  const mine = requestsView();
  assert.equal(mine.displaySource(pendingRow).startAt, pendingRow.startAt);

  assert.equal(inbox.actionBadge(pendingRow), '修改待审批');
  assert.equal(inbox.actionBadge({ edit: { status: 'rejected' } }), '修改被驳回');
  assert.equal(inbox.actionBadge({ edit: { status: 'approved' } }), '', '已通过的修改不再额外打标');
  assert.equal(inbox.actionBadge({}), '');
});

test('修改通过 / 驳回 / 待审批三种状态在详情里的文案各不相同', () => {
  const view = requestsView('inbox');
  const row = {
    id: 'a', type: 'leave', status: 'approved',
    leaveType: 'personal', startAt: '2026-10-16T00:00:00.000Z', endAt: '2026-10-16T04:00:00.000Z',
    edit: {
      status: 'pending',
      leaveType: 'sick',
      startAt: '2026-10-16T05:00:00.000Z',
      endAt: '2026-10-16T09:00:00.000Z',
      reason: '上午去医院',
      previous: { leaveType: 'personal', startAt: '2026-10-16T00:00:00.000Z', endAt: '2026-10-16T04:00:00.000Z', reason: '家中有事' },
      approvals: [{ approverId: 'me', approverName: '张经理', status: 'pending' }],
      currentApproverId: 'me',
      requestedAt: '2026-10-15T02:00:00.000Z',
    },
  };
  // editDisplay 由 rowDisplay 组装，详情面板直接渲染这一份
  const edit = view.rowDisplay(row).edit;
  assert.equal(edit.statusLabel, '修改待审批');
  assert.equal(edit.changes.map(change => change.label).join(','), '时间,类型,事由');
  assert.match(edit.changes[0].to, /2026/);
  assert.equal(edit.waiting, '等待您审批', '轮到本人时不说自己的名字');

  const rejected = { ...row, edit: { ...row.edit, status: 'rejected', decisionComment: '时段不合适', approvals: [] } };
  assert.equal(view.rowDisplay(rejected).edit.statusLabel, '修改被驳回');
  assert.equal(view.rowDisplay(rejected).edit.comment, '时段不合适');
  assert.equal(view.rowDisplay(rejected).edit.waiting, '');

  const approved = { ...row, edit: { ...row.edit, status: 'approved', approvals: [] } };
  assert.equal(view.rowDisplay(approved).edit.statusLabel, '修改已通过');

  // 加班只差自己的字段：补偿方式 / 地点 / 工作内容 / 事由，不会冒出请假类型
  const overtime = {
    id: 'b', type: 'overtime', status: 'approved',
    compensation: 'none', location: '一号库', workContent: '日常盘点', reason: '盘点',
    startAt: '2026-10-16T10:00:00.000Z', endAt: '2026-10-16T12:00:00.000Z',
    edit: {
      status: 'pending', compensation: 'comp_time', location: '二号库', workContent: '月末盘点', reason: '月末盘点',
      startAt: '2026-10-16T10:00:00.000Z', endAt: '2026-10-16T13:00:00.000Z',
      previous: { compensation: 'none', location: '一号库', workContent: '日常盘点', reason: '盘点', startAt: '2026-10-16T10:00:00.000Z', endAt: '2026-10-16T12:00:00.000Z' },
      approvals: [{ approverId: 'me', approverName: '张经理', status: 'pending' }],
      currentApproverId: 'me',
    },
  };
  const overtimeDisplay = view.rowDisplay(overtime).edit;
  assert.equal(overtimeDisplay.changes.map(change => change.label).join(','), '时间,补偿方式,地点,工作内容,事由');
  assert.equal(overtimeDisplay.changes[1].from, '无补偿');
  assert.equal(overtimeDisplay.changes[1].to, '调休');

  // 外勤：当天外出，时长按小时；事由列带地点，没有工作内容这一项
  const outing = {
    id: 'c', type: 'outing', status: 'approved',
    startAt: '2026-10-16T00:00:00.000Z', endAt: '2026-10-16T04:00:00.000Z',
    durationMinutes: 240, location: '市民中心', contact: '李主任', reason: '去市民中心送材料',
  };
  const outingDisplay = view.rowDisplay(outing);
  assert.match(outingDisplay.duration, /^4 小时$/);
  assert.match(outingDisplay.detail, /地点：市民中心/);
  assert.equal(outingDisplay.detail.includes('工作内容'), false);

  // 收件箱里加班行也按改后的值展示
  const inbox = requestsView('inbox');
  const source = inbox.displaySource(overtime);
  assert.equal(source.location, '二号库');
  assert.equal(source.compensation, 'comp_time');
  assert.equal(source.workContent, '月末盘点');
});


test('已通过的申请可以取消，取消要等上级审批，审批中的仍只走撤回', () => {
  const view = requestsView();
  assert.equal(view.canCancel({ id: 'a', type: 'leave', status: 'approved' }), true, '已通过的单据可以取消');
  assert.equal(view.canCancel({ id: 'b', type: 'overtime', status: 'approved' }), true, '所有类型都能取消');
  assert.equal(view.canCancel({ id: 'c', type: 'leave', status: 'pending' }), false, '审批中的走撤回，不出现取消');
  assert.equal(view.canCancel({ id: 'd', type: 'leave', status: 'cancelled' }), false);
  assert.equal(view.canCancel({ id: 'e', type: 'leave', status: 'approved', edit: { status: 'pending' } }), false, '修改待审批时先处理修改');
  assert.equal(view.canCancel({ id: 'f', type: 'leave', status: 'approved', cancel: { status: 'pending' } }), false, '取消待审批时不重复提交');
  assert.equal(view.canCancel({ id: 'g', type: 'leave', status: 'approved', cancel: { status: 'rejected' } }), true, '取消被驳回后可以再提');

  assert.equal(view.canWithdrawCancel({ id: 'a', type: 'leave', status: 'approved', cancel: { status: 'pending' } }), true);
  assert.equal(view.canWithdrawCancel({ id: 'b', type: 'leave', status: 'approved', cancel: { status: 'approved' } }), false);

  // 收件箱里取消待审批由当前审批人处理
  const inbox = requestsView('inbox');
  const cancelRow = {
    id: 'r', type: 'leave', status: 'approved', currentApproverId: null,
    edit: null,
    cancel: { status: 'pending', currentApproverId: 'me', reason: '行程取消', approvals: [{ approverId: 'me', approverName: '张经理', status: 'pending' }] },
  };
  assert.equal(inbox.reviewMode(cancelRow), 'cancel', '轮到本人审批取消');
  assert.equal(inbox.reviewMode({ ...cancelRow, cancel: { ...cancelRow.cancel, currentApproverId: 'other' } }), '', '别人的取消不出审核入口');
  assert.equal(inbox.canCancel(cancelRow), false, '收件箱不出现申请人的取消入口');
  assert.equal(inbox.canWithdrawCancel(cancelRow), false);

  assert.equal(inbox.actionBadge(cancelRow), '取消待审批');
  assert.equal(inbox.actionBadge({ cancel: { status: 'rejected' } }), '取消被驳回');
  assert.equal(inbox.actionBadge({ cancel: { status: 'approved' }, edit: { status: 'rejected' } }), '修改被驳回', '取消生效后只剩修改的历史结果');

  // 详情里的取消块：状态、原因、等谁审、驳回意见
  const cancelDisplay = view.rowDisplay(cancelRow).cancel;
  assert.equal(cancelDisplay.statusLabel, '取消待审批');
  assert.equal(cancelDisplay.reason, '行程取消');
  assert.equal(cancelDisplay.waiting, '等待您审批');
  assert.equal(view.rowDisplay({ ...cancelRow, cancel: { ...cancelRow.cancel, status: 'rejected', decisionComment: '请先确认行程', approvals: [] } }).cancel.statusLabel, '取消被驳回');
});


test('外勤只选一天：日期 + 当天起止小时，合成为 startAt/endAt，休息日不能选', async () => {
  const view = requestsView();
  view.calendarCache.value[2026] = workdayCalendar();
  view.form.value.type = 'outing';
  view.form.value.outingStartHour = '08';
  view.form.value.outingEndHour = '12';

  // 还没选日期时也给出可选小时（按工作时段，8–18），但不会合成时段
  assert.equal(view.outingHourOptions.value[0], '08');
  assert.equal(view.outingHourOptions.value[view.outingHourOptions.value.length - 1], '18');
  assert.equal(view.form.value.startAt, '');

  await view.updateOutingDate('2026-10-16');
  assert.equal(view.form.value.outingDate, '2026-10-16');
  assert.equal(view.form.value.startAt, '2026-10-16T08:00', '日期 + 开始小时合成 startAt');
  assert.equal(view.form.value.endAt, '2026-10-16T12:00');
  assert.equal(view.outingHourOptions.value[0], '08');
  assert.equal(view.outingHourOptions.value[view.outingHourOptions.value.length - 1], '18', '小时选项取当天上班时段的头尾');

  // 改小时只改当天时段
  view.updateOutingHour('outingEndHour', '15');
  assert.equal(view.form.value.endAt, '2026-10-16T15:00');
  assert.equal(view.form.value.startAt, '2026-10-16T08:00');

  // 周末不能选：清空日期，避免提交出休息日的外勤
  await view.updateOutingDate('2026-10-17');
  assert.equal(view.form.value.outingDate, '');
  assert.equal(view.form.value.startAt, '');
  assert.match(view.messages.join(' '), /外勤日期必须是工作日/);
});
