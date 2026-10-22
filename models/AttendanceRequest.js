const mongoose = require('mongoose');

const approvalSchema = new mongoose.Schema({
  approverId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  role: { type: String, enum: ['manager', 'general_manager', 'general_manager_delegate'], required: true },
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  comment: { type: String, trim: true, maxlength: 2000, default: '' },
  reviewedAt: Date
}, { _id: false });

const attachmentSchema = new mongoose.Schema({
  id: { type: String, required: true },
  name: { type: String, required: true, maxlength: 180 },
  mimeType: { type: String, required: true, maxlength: 120 },
  size: { type: Number, required: true, min: 1, max: 10 * 1024 * 1024 }
}, { _id: false });

/**
 * 申请修改：本人改已提交的申请（请假 / 加班 / 出差，待审批或已通过）时，新内容先存在这里。
 * 未批准前**不动主文档**，台账、工资与列表口径一律仍按原值；批准后才把新值写回主文档，
 * 驳回则原样保留（用户 2026-10-19 要求：「审核通过后按最新的更新，否则还是之前的」；
 * 2026-10-20 扩到出差与加班，逻辑相同）。
 * 只保留最近一次修改，批准 / 驳回结果留在 status + decidedAt 上供界面展示。
 * 请假用 leaveType / leaveAllocations，加班用 compensation，出差用 contact；不用的字段为空。
 */
const editSchema = new mongoose.Schema({
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  leaveType: { type: String, enum: ['personal', 'sick', 'annual', 'marriage', 'maternity', 'paternity', 'bereavement', 'parental', 'compensatory', 'other'] },
  compensation: { type: String, enum: ['comp_time', 'overtime_pay', 'none'] },
  startAt: Date,
  endAt: Date,
  durationMinutes: { type: Number, min: 1 },
  leaveAllocations: [{
    date: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
    minutes: { type: Number, min: 0 }
  }],
  location: { type: String, trim: true, maxlength: 500 },
  contact: { type: String, trim: true, maxlength: 500 },
  workContent: { type: String, trim: true, maxlength: 2000 },
  reason: { type: String, trim: true, maxlength: 4000 },
  /** 提交修改时原值快照：批准后主文档被覆盖，靠它仍能展示「原值 → 新值」。 */
  previous: {
    leaveType: String,
    compensation: String,
    startAt: Date,
    endAt: Date,
    durationMinutes: Number,
    location: String,
    contact: String,
    workContent: String,
    reason: String
  },
  approvals: { type: [approvalSchema], default: [] },
  currentApproverId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  requestedAt: { type: Date, default: Date.now },
  decidedAt: Date,
  decidedById: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  decisionComment: { type: String, trim: true, maxlength: 2000, default: '' }
}, { _id: false });

/**
 * 已通过申请的「取消」：通过后仍然生效，要等上级审批通过才把申请置为已取消。
 * 与 editSchema 同一套思路：主文档 status 在批准前不动，台账/工资仍按「已通过」统计。
 */
const cancelSchema = new mongoose.Schema({
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  /** 取消原因：审批人要知道为什么取消，必填 */
  reason: { type: String, trim: true, maxlength: 500 },
  approvals: { type: [approvalSchema], default: [] },
  currentApproverId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  requestedAt: { type: Date, default: Date.now },
  decidedAt: Date,
  decidedById: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  decisionComment: { type: String, trim: true, maxlength: 2000, default: '' }
}, { _id: false });

const attendanceRequestSchema = new mongoose.Schema({
  tenantId: { type: mongoose.Schema.Types.ObjectId, ref: 'Tenant', required: true, index: true },
  applicantId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  applicant: {
    employeeNo: { type: String, default: '' },
    name: { type: String, default: '' },
    department: { type: String, default: '' },
    title: { type: String, default: '' }
  },
  type: { type: String, enum: ['leave', 'overtime', 'fieldwork', 'outing', 'appeal'], required: true },
  leaveType: { type: String, enum: ['personal', 'sick', 'annual', 'marriage', 'maternity', 'paternity', 'bereavement', 'parental', 'compensatory', 'other'] },
  /** 加班补偿方式：调休 / 加班费 / 无补偿（申请时默认无补偿） */
  compensation: { type: String, enum: ['comp_time', 'overtime_pay', 'none'] },
  /**
   * 考勤申述专属：申述的是**哪一天**的哪一类考勤异常。
   * 申述没有时间区间概念，所以 startAt / endAt / durationMinutes 对申述不必填（见下面的条件 required）。
   * appealType 取值与台账「导入考勤记录」的次数口径一一对应，另有 absence（旷工，台账无对应计数、只留痕）。
   */
  occurredOn: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
  appealType: { type: String, enum: ['lateWithin10', 'lateOver10', 'earlyLeave', 'noClockRecord', 'absence'] },
  startAt: { type: Date, required: function () { return this.type !== 'appeal' } },
  endAt: { type: Date, required: function () { return this.type !== 'appeal' } },
  durationMinutes: { type: Number, required: function () { return this.type !== 'appeal' }, min: 1 },
  // Persist calculated per-business-day leave values so later calendar edits do not rewrite history.
  leaveAllocations: [{
    date: { type: String, match: /^\d{4}-\d{2}-\d{2}$/ },
    minutes: { type: Number, min: 0 }
  }],
  reason: { type: String, trim: true, required: true, maxlength: 4000 },
  location: { type: String, trim: true, default: '', maxlength: 500 },
  contact: { type: String, trim: true, default: '', maxlength: 500 },
  workContent: { type: String, trim: true, default: '', maxlength: 2000 },
  attachments: { type: [attachmentSchema], default: [] },
  attachmentUrls: { type: [String], default: [] },
  status: { type: String, enum: ['pending', 'approved', 'rejected', 'withdrawn', 'cancelled'], default: 'pending', index: true },
  approvals: { type: [approvalSchema], default: [] },
  currentApproverId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null, index: true },
  /** 最近一次申请修改（待审批 / 已通过 / 已驳回），见 editSchema。 */
  edit: { type: editSchema, default: null },
  /** 已通过申请的取消（待审批 / 已生效 / 被驳回），见 cancelSchema。 */
  cancel: { type: cancelSchema, default: null },
  createdAt: { type: Date, default: Date.now },
  updatedAt: { type: Date, default: Date.now },
  withdrawnAt: Date,
  cancelledAt: Date
});

attendanceRequestSchema.index({ tenantId: 1, applicantId: 1, createdAt: -1 });
attendanceRequestSchema.index({ tenantId: 1, currentApproverId: 1, status: 1, createdAt: -1 });
attendanceRequestSchema.index({ tenantId: 1, 'applicantId': 1, startAt: 1, endAt: 1 });

module.exports = mongoose.model('AttendanceRequest', attendanceRequestSchema);
