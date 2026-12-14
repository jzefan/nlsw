import { useAxios } from '@/composables/use-axios'

const { axiosInstance } = useAxios()

export type AttendanceRequestView = 'mine' | 'inbox' | 'history' | 'team'
export type AttendanceRequestKind = 'leave' | 'overtime' | 'fieldwork' | 'outing' | 'appeal'

/** 请假修改的审批链：结构与原申请的审批链一致。 */
export type AttendanceApproval = { approverId?: string, approverName?: string, role?: string, status?: string, comment?: string, reviewedAt?: string }

/**
 * 已通过申请的取消：批准前申请仍是「已通过」，批准后才置为已取消。
 * 审批链与申请本身一致（直属经理 / 总经理）。
 */
export interface AttendanceRequestCancel {
  status?: 'pending' | 'approved' | 'rejected' | string
  reason?: string
  approvals?: AttendanceApproval[]
  currentApproverId?: string | null
  requestedAt?: string
  decidedAt?: string
  decidedById?: string
  decisionComment?: string
}

/**
 * 请假修改：新值先挂在这里，审批通过后后端才写回主文档。
 * `previous` 是提交时的原值快照，界面用它展示「原值 → 新值」。
 */
export interface AttendanceRequestEdit {
  status?: 'pending' | 'approved' | 'rejected' | string
  /** 请假 */
  leaveType?: string
  /** 加班 */
  compensation?: string
  startAt?: string
  endAt?: string
  durationMinutes?: number
  /** 加班 / 出差 */
  location?: string
  /** 出差 */
  contact?: string
  workContent?: string
  reason?: string
  /** 提交修改时的原值快照，界面用它展示「原值 → 新值」（批准后主字段已被覆盖） */
  previous?: {
    leaveType?: string
    compensation?: string
    startAt?: string
    endAt?: string
    durationMinutes?: number
    location?: string
    contact?: string
    workContent?: string
    reason?: string
  }
  approvals?: AttendanceApproval[]
  currentApproverId?: string | null
  requestedAt?: string
  decidedAt?: string
  decidedById?: string
  decisionComment?: string
}

// Keep the API shape permissive while the attendance service contract is being finalized.
export interface AttendanceRequest {
  id?: string
  _id?: string
  requestId?: string
  type?: AttendanceRequestKind | string
  kind?: AttendanceRequestKind | string
  status?: string
  applicantName?: string
  applicant?: string | Record<string, unknown>
  department?: string
  startAt?: string
  endAt?: string
  start_at?: string
  end_at?: string
  hours?: number
  durationMinutes?: number
  durationHours?: number
  leaveType?: string
  /** 考勤申述：申述的是哪一天的哪一类考勤异常（申述没有起止时段，这两个字段必填） */
  occurredOn?: string
  appealType?: string
  reason?: string
  location?: string
  contact?: string
  workContent?: string
  attachments?: { id: string, name: string, mimeType: string, size: number }[]
  compensation?: 'comp_time' | 'overtime_pay' | 'none' | string
  /** 审批链：approverName 由后端补上（审批链本身只存 approverId），详情时间线要显示「谁在审 / 谁审过了」。 */
  approvals?: { approverId?: string, approverName?: string, role?: string, status?: string, comment?: string, reviewedAt?: string }[]
  /** 最近一次请假修改（待审批 / 已通过 / 已驳回）；批准前主字段仍是原值。 */
  edit?: AttendanceRequestEdit | null
  /** 已通过申请的取消（待审批 / 已生效 / 被驳回）。 */
  cancel?: AttendanceRequestCancel | null
  cancelledAt?: string
  currentApproverId?: string | null
  createdAt?: string
  withdrawnAt?: string
  created_at?: string
  [key: string]: unknown
}

export interface AttendanceResponse<T = unknown> {
  ok?: boolean
  data?: T
  requests?: AttendanceRequest[]
  items?: AttendanceRequest[]
  message?: string
  pagination?: { page: number, limit: number, total: number }
  [key: string]: unknown
}

export interface AttendancePerson {
  userId: string
  name: string
  /** 登录名，在姓名及工号、手机号、部门仍无法消歧时用于区分，由后端拼进 displayName */
  userid?: string
  /** 人员显示名：姓名优先用工号、手机号、部门区分；仍重名时附登录名 */
  displayName?: string
  status?: 'active' | 'disabled' | string
  employeeNo?: string
  /** 登录手机号（跨租户唯一），缺失时为空串 */
  phone?: string
  department?: string
  managerId?: string
  managerName?: string
  attendanceRoles?: string[]
  /** 是否纳入考勤台账与统计；后端未设置时视为纳入 */
  attendanceTracked?: boolean
  /** 是否纳入薪资口径（工资表 / 薪资统计 / 薪资设置）；后端未设置时视为纳入 */
  payrollTracked?: boolean
  payrollRoles?: string[]
  mustChangePassword?: boolean
  [key: string]: unknown
}

export interface AttendanceSubmissionLock {
  applicantId: string
  employeeNo: string
  employeeName: string
  acquiredAt: string
  ageMinutes: number | null
  minimumRecoveryAgeMinutes: number
  submissionActive: boolean
  recoverable: boolean
}

export interface AttendanceCalendarDay {
  date: string
  type: 'holiday' | 'workday' | string
  name?: string
}

/** 该年度国务院安排的获取结果：cached 本地已有 / fetched 本次从线上取得并入库 / unpublished 官方尚未公布 / unavailable 没能连上 */
export interface AttendanceOfficialCalendar {
  status: 'cached' | 'fetched' | 'unpublished' | 'unavailable'
  from?: 'builtin' | 'db' | 'online'
  source?: string
  notice?: string
  fetchedAt?: string
}

export type AttendanceLedgerScope = 'mine' | 'team' | 'company'
export type AttendanceLedgerStatus = 'open' | 'closed'
export type AttendanceLedgerConfirmationState = 'pending' | 'confirmed' | 'no_basis'

export interface AttendanceLedgerRow {
  employeeId: string
  employeeNo: string
  phone?: string
  name: string
  displayName?: string
  department: string
  expectedMinutes: number
  leaveMinutesByType: Record<string, number>
  overtimeApprovedMinutes: number
  overtimeCompTimeMinutes: number
  overtimePayMinutes: number
  overtimeUncompensatedMinutes?: number
  fieldworkApprovedMinutes: number
  /** 外勤：只做统计展示（上班时间外出），不抵扣应出勤、也不影响实到与旷工 */
  outingApprovedMinutes: number
  /** 待审批（未批完）的申请时长：只作提示，不并入已批口径、不参与实到；已结账月份没有这几个字段。 */
  pendingOvertimeMinutes?: number
  pendingFieldworkMinutes?: number
  pendingOutingMinutes?: number
  pendingLeaveMinutes?: number
  /** 待审批的请假没有按天分摊，算不出时长，只能提示「有待审批请假」。 */
  pendingLeaveUnreconciled?: boolean
  /**
   * 已批「考勤申述」按类型核减台账违纪次数（旷工只留痕）；只影响建议值，不改库里导入的次数。
   * appealOffsetLabel 是核减说明，直接显示在备注里；已结账月份没有这几个字段。
   */
  appealApprovedCounts?: Record<string, number>
  appealOffsetLabel?: string
  appealPendingCount?: number
  actualMinutes: number | null
  /** 'auto' = 采用系统建议值（后续导入/日历变化会重算）；'manual' = 人工改过（不再被建议值覆盖）。 */
  actualMinutesSource?: 'auto' | 'manual' | null
  /** 按规则算出的实到建议值（只算不写库）；null 表示算不出来，原因见 suggestedActualNote。 */
  suggestedActualMinutes?: number | null
  suggestedActualNote?: string
  /** true = 这一行的实到由人工确定，前端显示实际值而不是建议值。 */
  actualMinutesIsManual?: boolean
  confirmationState: AttendanceLedgerConfirmationState
  note: string
  /** 导入的考勤记录（次数）；null 表示没导入过。作为「实到」自动计算的依据，本身不直接等于实到。 */
  lateWithin10: number | null
  lateOver10: number | null
  lateTotal: number | null
  earlyLeave: number | null
  noClockRecord: number | null
  /** 导入表里的请假（分钟）；null = 这份文件没有请假列。只作核对，实到与旷工仍按审批申请单。 */
  importLeaveMinutes?: number | null
  /** 导入表里的加班（分钟），按工作日 / 周六 / 周日分列；任一列有值时「加班」以导入为准。 */
  importOvertimeWeekdayMinutes?: number | null
  importOvertimeSaturdayMinutes?: number | null
  importOvertimeSundayMinutes?: number | null
  /** 明细列原文（「1+1+1+1」这类），只做核对展示 */
  importDetailTexts?: Partial<Record<AttendanceLedgerImportDetailKey, string>> | null
  importNote: string
  importedAt: string | null
  version: number
  requiresLeaveReconciliation?: boolean
}

/**
 * 明细原文能挂在哪些字段上（「1+1+1+1」这类写法）。
 * 只做核对展示，**不参与计算**：数字口径永远是「合计列优先，合计列缺失时才用明细临时求和」。
 */
export type AttendanceLedgerImportDetailKey =
  | 'lateWithin10' | 'lateOver10' | 'lateTotal' | 'earlyLeave' | 'noClockRecord'
  | 'importLeaveMinutes' | 'importOvertimeWeekdayMinutes' | 'importOvertimeSaturdayMinutes' | 'importOvertimeSundayMinutes'

/**
 * 一行要导入的考勤记录。
 * 导入按整月快照替换：请求里的行就是本月导入数据的全量，没传的次数字段按「未知」清空。
 */
export interface AttendanceLedgerImportEntry {
  employeeId: string
  name?: string
  lateWithin10?: number | null
  lateOver10?: number | null
  lateTotal?: number | null
  earlyLeave?: number | null
  noClockRecord?: number | null
  /** 请假 / 加班：单位都是分钟，前端把「天 / 时 / 小时」折算好再传；不传即视为文件里没这一列。 */
  importLeaveMinutes?: number | null
  importOvertimeWeekdayMinutes?: number | null
  importOvertimeSaturdayMinutes?: number | null
  importOvertimeSundayMinutes?: number | null
  /** 明细列原文，例如 { lateOver10: '1+1+1+1' }；只存文本，不参与计算 */
  importDetailTexts?: Partial<Record<AttendanceLedgerImportDetailKey, string>> | null
  importNote?: string
}

export interface AttendanceLedgerImportResult {
  employeeId: string
  name: string
  status: 'created' | 'updated' | 'failed'
  fields?: string[]
  error?: string
}

/** 文件里没有、被整月替换清空掉导入记录的员工。 */
export interface AttendanceLedgerImportClearedEntry {
  employeeId: string
  name: string
}

export interface AttendanceLedgerImportPayload {
  month: string
  results: AttendanceLedgerImportResult[]
  cleared: AttendanceLedgerImportClearedEntry[]
  version?: number
}

export interface AttendanceLedgerTotals {
  expectedMinutes?: number
  leaveMinutesByType?: Record<string, number>
  overtimeApprovedMinutes?: number
  overtimeCompTimeMinutes?: number
  overtimePayMinutes?: number
  fieldworkApprovedMinutes?: number
  outingApprovedMinutes?: number
  actualMinutes?: number | null
  pendingCount?: number
  confirmedCount?: number
  noBasisCount?: number
  [key: string]: unknown
}

export interface AttendanceLedger {
  month: string
  status: AttendanceLedgerStatus
  version: number
  /** 1 个工作日 = 多少分钟；用来把实到拆成「天 + 小时」。老数据或异常配置下可能缺失，前端按 480 兜底。 */
  dayMinutes?: number
  rows: AttendanceLedgerRow[]
  totals: AttendanceLedgerTotals
}

/** 单人当月明细里的一条申请（请假/加班/出差/外勤/申述）。 */
export interface AttendancePersonDetailRequest {
  id?: string
  type: string
  status: string
  leaveType?: string
  compensation?: string
  occurredOn?: string
  appealType?: string
  startAt?: string | null
  endAt?: string | null
  durationMinutes?: number | null
  reason?: string
  location?: string
  contact?: string
}

/** 单人当月明细：申请明细 + 导入的违纪次数 + 汇总口径。 */
export interface AttendancePersonDetail {
  month: string
  dayMinutes: number
  employee: { employeeId: string, name: string, department: string }
  stats: AttendancePersonStats
  note: string
  suggestedActualNote: string
  counts: {
    lateWithin10: number | null
    lateOver10: number | null
    lateTotal: number | null
    earlyLeave: number | null
    noClockRecord: number | null
    importLeaveMinutes: number | null
    importOvertimeWeekdayMinutes: number | null
    importOvertimeSaturdayMinutes: number | null
    importOvertimeSundayMinutes: number | null
    /** 明细列原文（「1+1+1+1」这类），只做核对展示；null 表示这次导入没存原文 */
    importDetailTexts: Partial<Record<AttendanceLedgerImportDetailKey, string>> | null
    importNote: string
    importedAt: string | null
  }
  requests: AttendancePersonDetailRequest[]
}

/** 考勤日志的一条记录：申请单或一次导入。 */
export interface AttendanceLogEntry {
  kind: 'request' | 'import'
  id: string
  at: string | null
  employeeId: string
  name: string
  department: string
  // 申请单
  type?: string
  status?: string
  /** 审核通过时间：审批链最后一步通过的时刻；审批中 / 驳回 / 撤回为 null */
  approvedAt?: string | null
  leaveType?: string
  compensation?: string
  appealType?: string
  occurredOn?: string
  startAt?: string | null
  endAt?: string | null
  durationMinutes?: number | null
  reason?: string
  location?: string
  contact?: string
  // 导入记录（只有当月次数，没有具体日期）
  counts?: {
    lateWithin10: number | null
    lateOver10: number | null
    lateTotal: number | null
    earlyLeave: number | null
    noClockRecord: number | null
    importLeaveMinutes: number | null
    importOvertimeWeekdayMinutes: number | null
    importOvertimeSaturdayMinutes: number | null
    importOvertimeSundayMinutes: number | null
    /** 明细列原文（「1+1+1+1」这类），只做核对展示 */
    importDetailTexts?: Partial<Record<AttendanceLedgerImportDetailKey, string>> | null
  }
  importNote?: string
}

export interface AttendanceLog {
  month: string
  scope: AttendanceLedgerScope
  entries: AttendanceLogEntry[]
}

/** 按人统计的一列数据；null 表示「未知」（还没导入 / 还没确认），展示成「—」而不是 0。 */
export interface AttendancePersonStats {
  expectedMinutes: number | null
  actualMinutes: number | null
  lateCount: number | null
  earlyLeaveCount: number | null
  absenceMinutes: number | null
  /** 加班：有导入值以导入为准，否则用已批申请单时长。 */
  overtimeMinutes: number
  /** 已批申请单口径的加班；与 importedOvertimeMinutes 不一致时界面标黄。 */
  overtimeApprovedMinutes?: number
  /** 导入口径的加班合计；null = 没导入过加班列。 */
  importedOvertimeMinutes?: number | null
  fieldworkDays: number
  outingMinutes: number
  /** 已批申请单口径的请假（实到与旷工按它算）。 */
  leaveMinutes: number
  /** 导入表里的请假；null = 没导入过请假列。与 leaveMinutes 不一致时界面标黄。 */
  importedLeaveMinutes?: number | null
  /** 工作比率（%）：实到 ÷ 应出勤；未知时为 null */
  workRatio: number | null
  /** 全勤：无请假、无旷工、无迟到早退，且实际出勤不少于应出勤 */
  fullAttendance: boolean
}

export interface AttendancePersonStatsMonth extends AttendancePersonStats {
  month: string
}

export interface AttendancePersonStatsPerson extends AttendancePersonStats {
  employeeId: string
  name: string
  department: string
  /** 年统计时是逐月明细；月统计时只有一项 */
  months: AttendancePersonStatsMonth[]
}

export interface AttendancePersonStatistics {
  period: 'month' | 'year'
  value: string
  scope: AttendanceLedgerScope
  /** 1 个工作日 = 多少分钟，用来把旷工分钟换算成天 */
  dayMinutes: number
  people: AttendancePersonStatsPerson[]
}

export interface AttendanceLedgerStatistics {
  period: 'month' | 'year'
  value: string
  scope: AttendanceLedgerScope
  byMonth: { month: string, status: AttendanceLedgerStatus | 'not_started', totals: AttendanceLedgerTotals }[]
  totals: AttendanceLedgerTotals
}

// 工资项名称与顺序与工资条（components/payslip-table.vue）保持一致
export const payrollComponentFields = [
  ['basicPayCents', '基本工资'],
  ['performancePayCents', '绩效工资'],
  ['positionPayCents', '岗位工资'],
  ['seniorityPayCents', '工龄工资'],
  ['attendanceBonusCents', '满勤奖'],
  ['transportAllowanceCents', '交通补贴'],
  ['lunchAllowanceCents', '午餐补贴'],
  ['overtimeAllowanceCents', '加班补贴'],
  ['welfareCents', '福利'],
  ['employerSocialInsuranceCents', '社保公司承担'],
  ['employerHousingFundCents', '公积金公司承担'],
  ['employeeSocialInsuranceCents', '社保个人承担'],
  ['employeeHousingFundCents', '公积金个人承担'],
  ['sickLeaveDeductionCents', '病假'],
  ['personalLeaveDeductionCents', '事假'],
  ['absenceDeductionCents', '旷工'],
  ['specialAdditionalDeductionCents', '专项附加扣除'],
  ['incomeTaxCents', '个人所得税扣款'],
] as const

export async function getAttendanceRequests(view: AttendanceRequestView, page = 1, limit = 20, type: AttendanceRequestKind | '' = '') {
  const response = await axiosInstance.get<AttendanceResponse<AttendanceRequest[]>>('/attendance/requests', { params: { view, page, limit, ...(type ? { type } : {}) } })
  return response.data
}

export async function createAttendanceRequest(data: Record<string, unknown>, files: File[] = []) {
  const formData = new FormData()
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined && value !== null) formData.append(key, String(value))
  }
  for (const file of files) formData.append('attachments', file, file.name)
  const response = await axiosInstance.post<AttendanceResponse<AttendanceRequest>>('/attendance/requests', formData)
  return response.data
}

export async function downloadAttendanceRequestAttachment(requestId: string, attachmentId: string) {
  const response = await axiosInstance.get<Blob>(`/attendance/requests/${encodeURIComponent(requestId)}/attachments/${encodeURIComponent(attachmentId)}`, { responseType: 'blob' })
  return response.data
}

export async function withdrawAttendanceRequest(id: string) {
  const response = await axiosInstance.post<AttendanceResponse>(`/attendance/requests/${encodeURIComponent(id)}/withdraw`)
  return response.data
}

export async function reviewAttendanceRequest(id: string, decision: 'approve' | 'reject', comment = '') {
  const response = await axiosInstance.post<AttendanceResponse>(`/attendance/requests/${encodeURIComponent(id)}/review`, { decision, comment })
  return response.data
}

/**
 * 提交申请修改（请假 / 加班 / 出差）：新值先进入待审批，通过后才写回原申请。
 * 各类型只带自己的字段：请假 leaveType；加班 compensation/location/workContent；出差 location/contact/workContent。
 */
export async function updateAttendanceRequest(id: string, data: { startAt: string, endAt: string, reason: string, leaveType?: string, compensation?: string, location?: string, contact?: string, workContent?: string }) {
  const response = await axiosInstance.post<AttendanceResponse<AttendanceRequest>>(`/attendance/requests/${encodeURIComponent(id)}/edit`, data)
  return response.data
}

export async function withdrawAttendanceRequestEdit(id: string) {
  const response = await axiosInstance.post<AttendanceResponse<AttendanceRequest>>(`/attendance/requests/${encodeURIComponent(id)}/edit/withdraw`)
  return response.data
}

export async function reviewAttendanceRequestEdit(id: string, decision: 'approve' | 'reject', comment = '') {
  const response = await axiosInstance.post<AttendanceResponse<AttendanceRequest>>(`/attendance/requests/${encodeURIComponent(id)}/edit/review`, { decision, comment })
  return response.data
}

/** 申请取消（仅已通过的单据）：提交后等上级审批，批准才生效。 */
export async function cancelAttendanceRequest(id: string, reason: string) {
  const response = await axiosInstance.post<AttendanceResponse<AttendanceRequest>>(`/attendance/requests/${encodeURIComponent(id)}/cancel`, { reason })
  return response.data
}

export async function withdrawAttendanceRequestCancel(id: string) {
  const response = await axiosInstance.post<AttendanceResponse<AttendanceRequest>>(`/attendance/requests/${encodeURIComponent(id)}/cancel/withdraw`)
  return response.data
}

export async function reviewAttendanceRequestCancel(id: string, decision: 'approve' | 'reject', comment = '') {
  const response = await axiosInstance.post<AttendanceResponse<AttendanceRequest>>(`/attendance/requests/${encodeURIComponent(id)}/cancel/review`, { decision, comment })
  return response.data
}

export async function getAttendancePeople() {
  const response = await axiosInstance.get<AttendanceResponse<AttendancePerson[]>>('/attendance/users/people')
  return response.data
}

export async function saveAttendanceProfile(profile: Pick<AttendancePerson, 'userId' | 'employeeNo' | 'phone' | 'department' | 'managerId' | 'attendanceRoles' | 'attendanceTracked' | 'payrollTracked'>) {
  const response = await axiosInstance.post<AttendanceResponse>('/attendance/users/profile', profile)
  return response.data
}

export async function getAttendanceCalendar(year: number) {
  const response = await axiosInstance.get<AttendanceResponse<{ year: number, confirmed: boolean, defaultDays: AttendanceCalendarDay[], days: AttendanceCalendarDay[], workPeriods?: { start: string, end: string }[], saturdayMorning?: AttendanceSaturdayMorning, official?: AttendanceOfficialCalendar }>>('/attendance/calendar', { params: { year } })
  return response.data
}

export async function saveAttendanceCalendarDay(year: number, date: string, type: AttendanceCalendarDay['type']) {
  const response = await axiosInstance.post<AttendanceResponse>('/attendance/calendar/day', { year, date, type })
  return response.data
}

/** 每周六上午按工作日计：periods 是周六当天计入工作的时段（默认 09:00–12:00）。 */
export interface AttendanceSaturdayMorning {
  enabled: boolean
  periods: { start: string, end: string }[]
}

/**
 * 周六按工作日计 + 周六的工作时段（可单独设置，不传则沿用「从工作日时段里取第一段」）。
 */
export async function saveAttendanceCalendarSaturdayMorning(enabled: boolean, period?: { start: string, end: string }) {
  const response = await axiosInstance.post<AttendanceResponse<AttendanceSaturdayMorning>>('/attendance/calendar/saturday-morning', {
    enabled,
    ...(period ? { start: period.start, end: period.end } : {}),
  })
  return response.data
}

/** 每天的工作时段（上午/下午各一段的起止时间），租户级设置。 */
export interface AttendanceWorkPeriodsResult {
  periods: { start: string, end: string }[]
  /** 每天合计小时数：时段一改它就变，台账实到扣减按小时口径走。 */
  hoursPerDay: number
  saturdayMorning: AttendanceSaturdayMorning
}

export async function saveAttendanceWorkPeriods(periods: { start: string, end: string }[]) {
  const response = await axiosInstance.post<AttendanceResponse<AttendanceWorkPeriodsResult>>('/attendance/calendar/work-periods', { periods })
  return response.data
}

export async function saveAttendanceCalendar(year: number, days: AttendanceCalendarDay[]) {
  const response = await axiosInstance.post<AttendanceResponse>('/attendance/calendar', { year, confirmed: true, days })
  return response.data
}

export async function getGeneralManagerDelegate() {
  const response = await axiosInstance.get<AttendanceResponse<{ generalManagerDelegateId: string | null, generalManagerDelegateName: string }>>('/attendance/settings/approval-delegate')
  return response.data
}

export async function saveGeneralManagerDelegate(generalManagerDelegateId: string | null) {
  const response = await axiosInstance.post<AttendanceResponse>('/attendance/settings/approval-delegate', { generalManagerDelegateId })
  return response.data
}

export async function getAttendanceSubmissionLocks() {
  const response = await axiosInstance.get<AttendanceResponse<AttendanceSubmissionLock[]>>('/attendance/settings/submission-locks')
  return response.data
}

export async function releaseAttendanceSubmissionLock(applicantId: string) {
  const response = await axiosInstance.post<AttendanceResponse>(`/attendance/settings/submission-locks/${encodeURIComponent(applicantId)}/release`, { confirmNoLiveSubmission: true })
  return response.data
}

export async function getAttendanceLedger(month: string, scope: AttendanceLedgerScope) {
  const response = await axiosInstance.get<AttendanceResponse<AttendanceLedger>>('/attendance/ledger', { params: { month, scope } })
  return response.data
}

export async function getAttendanceLedgerStatistics(period: 'month' | 'year', value: string, scope: AttendanceLedgerScope) {
  const response = await axiosInstance.get<AttendanceResponse<AttendanceLedgerStatistics>>('/attendance/ledger/statistics', { params: { period, value, scope } })
  return response.data
}

/** 考勤日志：本月所有人的申请与导入记录（统计下拉里的「考勤日志」）。 */
export async function getAttendanceLog(month: string, scope: AttendanceLedgerScope) {
  const response = await axiosInstance.get<AttendanceResponse<AttendanceLog>>('/attendance/ledger/attendance-log', { params: { month, scope } })
  return response.data
}

/** 单人当月明细：台账页每个人「明细」弹窗用。 */
export async function getAttendancePersonDetail(month: string, employeeId: string, scope: AttendanceLedgerScope) {
  const response = await axiosInstance.get<AttendanceResponse<AttendancePersonDetail>>('/attendance/ledger/person-detail', { params: { month, employeeId, scope } })
  return response.data
}

/** 按人统计（月 / 年）：台账页「统计」下拉里的月统计 / 年统计。 */
export async function getAttendancePersonStatistics(period: 'month' | 'year', value: string, scope: AttendanceLedgerScope) {
  const response = await axiosInstance.get<AttendanceResponse<AttendancePersonStatistics>>('/attendance/ledger/person-stats', { params: { period, value, scope } })
  return response.data
}

export interface AttendanceLedgerLock {
  month: string
  acquiredAt: string
  ageMinutes: number | null
  minimumRecoveryAgeMinutes: number
  mutationActive: boolean
  recoverable: boolean
}

export async function getAttendanceLedgerLocks() {
  const response = await axiosInstance.get<AttendanceResponse<AttendanceLedgerLock[]>>('/attendance/ledger/locks')
  return response.data
}

export async function releaseAttendanceLedgerLock(month: string) {
  const response = await axiosInstance.post<AttendanceResponse<{ month: string, released: boolean }>>(`/attendance/ledger/locks/${encodeURIComponent(month)}/release`, { confirmNoLiveMutation: true })
  return response.data
}

export async function saveAttendanceLedgerEntry(employeeId: string, month: string, entry: {
  actualMinutes: number | null
  confirmationState: AttendanceLedgerConfirmationState
  note: string
  version: number
  /** 没改动建议值时传 'auto'（以后跟着重算），其余传 'manual'（不再被覆盖）。 */
  actualMinutesSource?: 'auto' | 'manual'
}) {
  const response = await axiosInstance.post<AttendanceResponse<{ month: string, version: number, row: AttendanceLedgerRow }>>(`/attendance/ledger/rows/${encodeURIComponent(employeeId)}`, { ...entry, month })
  return response.data
}

/** 实到计算规则：实到 = 应出勤 − 请假 − 迟到/早退/无打卡扣减。数值按小时（无打卡按工作日）。 */
export interface AttendanceLedgerActualRule {
  lateWithin10Hours: number
  lateOver10Hours: number
  earlyLeaveHours: number
  noClockFullDays: number
}

/** 规则字段的标签与单位由后端给出，前端只负责渲染，避免两处口径写法漂移。 */
export interface AttendanceLedgerActualRuleField {
  key: keyof AttendanceLedgerActualRule
  label: string
  unit: 'hour' | 'day'
  max: number
}

export interface AttendanceLedgerActualRulePayload {
  rule: AttendanceLedgerActualRule
  /** 一个工作日的有效时长（分钟），用于说明「1 个工作日 = 几小时」。 */
  dayMinutes: number
  fields: AttendanceLedgerActualRuleField[]
}

export async function getAttendanceLedgerActualRule() {
  const response = await axiosInstance.get<AttendanceResponse<AttendanceLedgerActualRulePayload>>('/attendance/ledger/actual-rule')
  return response.data
}

export async function saveAttendanceLedgerActualRule(rule: AttendanceLedgerActualRule) {
  const response = await axiosInstance.post<AttendanceResponse<AttendanceLedgerActualRulePayload>>('/attendance/ledger/actual-rule', { rule })
  return response.data
}

export async function importAttendanceLedgerRecords(month: string, rows: AttendanceLedgerImportEntry[]) {
  const response = await axiosInstance.post<AttendanceResponse<AttendanceLedgerImportPayload>>('/attendance/ledger/import', { month, rows })
  return response.data
}

export async function closeAttendanceLedger(month: string, version: number) {
  const response = await axiosInstance.post<AttendanceResponse<AttendanceLedger>>('/attendance/ledger/close', { month, version })
  return response.data
}

export async function reopenAttendanceLedger(month: string, version: number, reason: string) {
  const response = await axiosInstance.post<AttendanceResponse<AttendanceLedger>>('/attendance/ledger/reopen', { month, version, reason })
  return response.data
}

/**
 * 侧栏「待我审批」角标与页面待办链接用的计数。
 * 口径与 listRequests(view=inbox) 一致：只统计**轮到我审**的（currentApproverId + pending），
 * 否则角标数字会和点进去看到的条数对不上。
 */
export interface AttendanceApprovalCounts {
  leave: number
  overtime: number
  fieldwork: number
  outing: number
  appeal: number
  total: number
}

export async function getAttendanceApprovalCounts() {
  const response = await axiosInstance.get<AttendanceResponse<AttendanceApprovalCounts>>('/attendance/approvals/pending-counts')
  return response.data
}
