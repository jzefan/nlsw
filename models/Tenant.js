var mongoose = require('mongoose');

var tenantSchema = new mongoose.Schema({
  // 基础信息
  code: {
    type: String,
    unique: true,
    required: true,
    uppercase: true,
    trim: true
  },
  name: {
    type: String,
    required: true,
    trim: true
  },
  fullName: {
    type: String,
    trim: true
  },

  // 联系信息
  contact: {
    name: String,
    phone: String,
    email: String,
    address: String
  },

  // 订阅计划
  plan: {
    type: String,
    enum: ['free', 'basic', 'pro', 'enterprise'],
    default: 'basic'
  },
  maxUsers: {
    type: Number,
    default: 5
  },

  // 状态
  status: {
    type: String,
    enum: ['active', 'suspended', 'deleted'],
    default: 'active'
  },

  // 配置
  settings: {
    logo: String,
    theme: String,
    companyName: String,  // 显示在界面上的公司名称
    attendanceEnabled: { type: Boolean, default: false }, // 考勤模块开关
    // 每天的工作时段（上午/下午各一段的起止时间）。不写默认值：未配置时由读取路径
    // （utils/attendance-permissions.js 的 DEFAULT_WORK_PERIODS）兜底成 09:00–12:00 + 13:00–18:00。
    // **必须在这里声明**，否则 strict 模式会静默丢弃写入，配置永远不生效。
    // _id: false —— 时段只是个 {start, end} 对，不需要也不该带子文档 _id（会污染存库数据与前端比较）
    attendanceWorkPeriods: { type: [{ start: String, end: String, _id: false }], default: undefined },
    // 考勤模块的起始月份（YYYY-MM）：早于它的月份不进统计。不写默认值，读取路径兜底成 2026-10。
    attendanceStartMonth: String,
    attendanceCalendarOverrides: { type: mongoose.Schema.Types.Mixed, default: {} }, // YYYY-MM-DD: holiday | workday
    attendanceCalendarYears: { type: [Number], default: [] }, // 管理员已确认日历的年份
    attendanceSaturdayMorningWorkday: { type: Boolean, default: false }, // 每周六按工作日计（法定节假日与调休上班日除外）
    // 周六的工作时段：开启上面的开关后，周六只按这一段计入工作。
    // 不写默认值 —— 未配置时由读取路径从工作时段里取第一段（旧行为），一旦手动设置就以这里为准。
    attendanceSaturdayMorningPeriods: { type: [{ start: String, end: String, _id: false }], default: undefined },
    attendanceGeneralManagerDelegateId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }, // 总经理本人长假代理审批人
    // 五险一金费率方案（全公司统一）：五险 + 公积金。这里只声明字段、不写默认值，
    // 默认值与补全逻辑统一在 utils/payroll-calculations.js 的
    // DEFAULT_CONTRIBUTION_SCHEME / normalizeContributionScheme，避免两处默认值漂移；
    // 未保存过的租户由读取路径兜底成默认口径。
    payrollContributionScheme: {
      pensionEmployerPercent: Number,
      pensionEmployeePercent: Number,
      medicalEmployerPercent: Number,
      medicalEmployeePercent: Number,
      medicalEmployeeFlatCents: Number,
      unemploymentEmployerPercent: Number,
      unemploymentEmployeePercent: Number,
      injuryEmployerPercent: Number,
      maternityEmployerPercent: Number,
      housingFundEmployerPercent: Number,
      housingFundEmployeePercent: Number,
    },
    sealEnabled: { type: Boolean, default: false }, // 用章模块开关
    sealCustodianId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null }, // 专职印章保管员（首位兼容）
    sealCustodianIds: { type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }], default: [] }, // 专职印章保管员（多选）
    sealOverdueRemindMinutes: { type: Number, default: 120 }, // 逾期催办主管阈值（分钟）
    sealOverdueEscalateMinutes: { type: Number, default: 1440 }, // 逾期升级总经理阈值（分钟）
    // 用章审批人（以人为中心）：一个人可负责多类印章，5 类不必对应 5 个人。
    // 未被任何审批人覆盖的印章类别 = 该类别走兜底链（总经理 → 总经理代理 → 公司主账号）。
    // 一个人只能出现一次；同一印章类别不允许同时挂两个人（否则会变成双人会签，语义要重新定义）。
    // 必须在这里声明，否则写入会被 strict 静默丢弃。
    sealApprovers: [{
      _id: false,
      userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
      sealTypes: { type: [String], default: [] }
    }],
    requireReceiptForSettle: { type: Boolean, default: false },  // 结算前是否必须有回执
    drayageRate: { type: Number, default: 0 },  // 车运到船应收单价（元/吨），0=使用原有计算逻辑
    ownVehicleDeductPayable: { type: Boolean, default: true },  // 自有车利润是否减去应付金额，true=减去（默认），false=不减
    receiptStorage: { type: String, enum: ['local', 'minio'], default: 'local' },  // 回执图片存储方式
    billImportCarrierRule: {
      type: String,
      enum: ['contains_company_name', 'unrestricted'],
      default: 'contains_company_name'
    }  // 提单导入时承运单位校验规则
  },

  // 时间
  createDate: {
    type: Date,
    default: Date.now
  },
  expireDate: Date,

  // 创建者
  creator: String
});

// 索引 (code index already created by unique: true)
tenantSchema.index({ status: 1 });
tenantSchema.index({ createDate: -1 });

module.exports = mongoose.model('Tenant', tenantSchema);
