<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Ban, ChevronLeft, ChevronRight, Clock3, Paperclip, PencilLine, Plus, RotateCcw, X } from 'lucide-vue-next'
import { toast } from 'vue-sonner'

import { useApprovalStore } from '@/stores/approvals'
import { useAuthStore } from '@/stores/auth'
import { isFullPrivilege } from '@/utils/module-access'
import { useDevice } from '@/composables/use-device'
import { appealLabel, appealTypeLabels, attendanceKindLabels } from '@/constants/attendance-labels'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { DatePicker, DateTimePicker } from '@/components/ui/date-picker'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import ApprovalPendingLinks from '@/components/approval/ApprovalPendingLinks.vue'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import AttachmentPreviewDialog from '@/pages/attendance/components/AttachmentPreviewDialog.vue'
import RequestDetailPanel from '@/pages/attendance/components/RequestDetailPanel.vue'
import {
  cancelAttendanceRequest,
  createAttendanceRequest,
  downloadAttendanceRequestAttachment,
  getAttendanceCalendar,
  getAttendanceRequests,
  reviewAttendanceRequest,
  reviewAttendanceRequestCancel,
  reviewAttendanceRequestEdit,
  updateAttendanceRequest,
  withdrawAttendanceRequest,
  withdrawAttendanceRequestCancel,
  withdrawAttendanceRequestEdit,
  type AttendanceRequest,
  type AttendanceRequestCancel,
  type AttendanceRequestEdit,
  type AttendanceRequestKind,
} from '@/services/api/attendance.api'
import { canPreviewAttachment, formatFileSize } from '@/utils/attendance-attachments'

const props = withDefaults(defineProps<{ view?: 'mine' | 'inbox' | 'history', type?: AttendanceRequestKind | '' }>(), { view: 'mine', type: '' })
const authStore = useAuthStore()
const approvalStore = useApprovalStore()
const { isMobile } = useDevice()

const rows = ref<AttendanceRequest[]>([])
const loading = ref(false)
const loadFailed = ref(false)
const page = ref(1)
const limit = 20
const total = ref(0)
const pendingApprovalCount = ref(0)
const dialogOpen = ref(false)
const saving = ref(false)
const downloadingAttachment = ref('')
/** 附件预览：PDF / 图片在弹窗里直接看，Word / Excel 仍走下载。 */
const previewOpen = ref(false)
const previewTarget = ref<{ requestId: string, attachment: NonNullable<AttendanceRequest['attachments']>[number] } | null>(null)
const attachmentInput = ref<HTMLInputElement>()
const attachmentFiles = ref<File[]>([])
const busyId = ref('')
const expandedId = ref('')
let listRequestId = 0
let approvalCountRequestId = 0
/** 加班补偿方式的展示名，表单与列表共用一份。 */
const compensationLabels: Record<string, string> = { comp_time: '调休', overtime_pay: '加班费', none: '无补偿' }

const form = ref({ type: 'leave' as AttendanceRequestKind, leaveType: 'personal', startAt: '', endAt: '', reason: '', location: '', contact: '', workContent: '', compensation: 'none', occurredOn: '', appealType: 'lateWithin10', outingDate: '', outingStartHour: '08', outingEndHour: '18' })
const calendarCache = ref<Record<number, { confirmed: boolean, defaultDays: { date: string, type: string }[], days: { date: string, type: string }[], workPeriods: { start: string, end: string }[], saturdayMorning: { enabled: boolean, periods: { start: string, end: string }[] } }>>({})
const calendarRequests = new Map<number, Promise<void>>()
const calendarGenerations = new Map<number, number>()
const existingLeaveDates = ref(new Set<string>())
let existingLeaveDatesLoaded = false
let existingLeaveDatesRequest: Promise<void> | undefined
/**
 * 我自己「审批中 / 已通过」的请假时段（与 existingLeaveDates 同一次拉取）。
 * 日历标记与「当天已有请假」提醒都读它 —— **只作提醒，不再用来禁用日期**：
 * 同一天可以再请（上午已请、下午回不来再补），时段是否重叠由后端判。
 */
const myLeaveWindows = ref<{ id: string, startAt: number, endAt: number, label: string }[]>([])
/** 正在修改的申请 id：弹窗据此切到「修改」模式（预填原值、提交到修改接口）。 */
const editingId = ref('')
const isEditing = computed(() => Boolean(editingId.value))
/** 取消弹窗：已通过的申请要填原因并等上级审批，所以单独一个小弹窗。 */
const cancelTarget = ref<AttendanceRequest | null>(null)
const cancelReason = ref('')
const cancelSaving = ref(false)
const cancelDialogOpen = computed({
  get: () => Boolean(cancelTarget.value),
  set: (open: boolean) => { if (!open) cancelTarget.value = null },
})

const isInbox = computed(() => props.view === 'inbox')
const isHistory = computed(() => props.view === 'history')
/**
 * 侧栏把「我的申请」「待我审批」都按类型拆成请假/加班/出差三个入口，用 ?type= 区分，未指定时展示全部。
 * 「审核记录」保持不分类型（它是「我审批过的全部记录」，没有类型入口）。
 */
const scopedType = computed<AttendanceRequestKind | ''>(() => (isHistory.value ? '' : props.type))
const attendanceRoles = computed(() => {
  const roles = authStore.user?.attendanceRoles
  return Array.isArray(roles) ? roles : roles ? [roles] : []
})
const canReview = computed(() => authStore.user?.canReviewAttendance === true
  || isFullPrivilege({ isOwner: authStore.isOwner, userid: authStore.user?.userid || '', title: authStore.user?.title || '' })
  || attendanceRoles.value.some(role => ['manager', 'general_manager', 'attendance_admin'].includes(role)))
const durationPreview = computed(() => {
  const { startAt, endAt, type } = form.value
  if (!startAt || !endAt) return ''
  const start = wallClockTimestamp(startAt)
  const end = wallClockTimestamp(endAt)
  if (start === null || end === null || end <= start) return ''

  const minutes = type === 'leave'
    ? calculateLeavePreviewMinutes(startAt, endAt, start, end)
    : Math.round((end - start) / 60000)
  return minutes === null ? '' : formatRequestDuration(minutes)
})
/** 与后端 controllers/api/attendance.js 的 generalManagerThresholdDays 保持一致。 */
const generalManagerThresholdDays = 3
const leaveNeedsGeneralManager = computed(() => {
  const { startAt, endAt, type } = form.value
  if (type !== 'leave' || !startAt || !endAt) return false
  const start = wallClockTimestamp(startAt)
  const end = wallClockTimestamp(endAt)
  if (start === null || end === null || end <= start) return false
  const minutes = calculateLeavePreviewMinutes(startAt, endAt, start, end)
  const minutesPerWorkday = calendarMinutesPerWorkday(selectedYear(startAt))
  if (minutes === null || !minutesPerWorkday) return false
  return minutes > generalManagerThresholdDays * minutesPerWorkday
})

/**
 * 当前选的时段与「我已有的请假」撞不撞：把同一天的已有请假时段列出来，让人自己错开。
 * 只提醒、不拦截 —— 同一天本来就允许再请（上午已请、下午回不来再补），
 * 真正判重叠的是后端（startAt < endAt 相交即 409）。
 */
const sameDayLeaveHint = computed(() => {
  const { startAt, endAt, type } = form.value
  if (type !== 'leave' || !startAt || !endAt) return null
  const start = Date.parse(getWallClockIso(startAt))
  const end = Date.parse(getWallClockIso(endAt))
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null
  const startKey = beijingDateKey(new Date(start).toISOString())
  const endKey = beijingDateKey(new Date(end - 60000).toISOString())
  const hits = myLeaveWindows.value.filter(item => {
    // 修改时原申请自己的时段不算「已有请假」，否则一打开弹窗就提示重叠
    if (editingId.value && String(item.id) === editingId.value) return false
    const itemStartKey = beijingDateKey(new Date(item.startAt).toISOString())
    const itemEndKey = beijingDateKey(new Date(item.endAt - 60000).toISOString())
    return itemStartKey <= endKey && itemEndKey >= startKey
  })
  if (!hits.length) return null
  return {
    labels: hits.map(item => item.label).join('、'),
    // 与后端同一条判据：时段相交就会被打回，先在界面上说清楚
    overlaps: hits.some(item => item.startAt < end && item.endAt > start),
  }
})
/** 类型名与面包屑共用 constants/attendance-labels 里那份，避免「请假/审批」两处对不上。 */
const kindOptions: { value: AttendanceRequestKind, label: string }[] = (Object.keys(attendanceKindLabels) as AttendanceRequestKind[])
  .map(value => ({ value, label: attendanceKindLabels[value] }))
/** 今天（北京时间），申述的发生日期不能晚于它。 */
const todayDateKey = computed(() => beijingDateKey(new Date().toISOString()))
const leaveTypes = [
  { value: 'personal', label: '事假' }, { value: 'sick', label: '病假' }, { value: 'annual', label: '年假' },
  { value: 'marriage', label: '婚假' }, { value: 'maternity', label: '产假' }, { value: 'paternity', label: '陪产假' },
  { value: 'bereavement', label: '丧假' }, { value: 'parental', label: '育儿假' }, { value: 'compensatory', label: '调休' }, { value: 'other', label: '其他' },
]
const statusLabels: Record<string, string> = {
  pending: '审批中', awaiting_review: '审批中', approved: '已通过', rejected: '已驳回', withdrawn: '已撤回', cancelled: '已取消', draft: '草稿',
}
const scopedTypeLabel = computed(() => kindOptions.find(item => item.value === scopedType.value)?.label ?? '')
/** 「考勤申述」本身就是完整的单子名，不再拼「申请」二字（否则会出现「考勤申述申请」）。 */
function requestTitle(label: string) {
  return scopedType.value === 'appeal' ? label : `${label}申请`
}
const dialogTitle = computed(() => {
  if (isEditing.value) return `修改${attendanceKindLabels[form.value.type as AttendanceRequestKind] ?? ''}申请`
  return scopedTypeLabel.value ? `新建${requestTitle(scopedTypeLabel.value)}` : '新建申请'
})
/** 「我的申请」的页面标题（审批视图只用顶部面包屑）。 */
const listTitle = computed(() => (scopedTypeLabel.value ? requestTitle(scopedTypeLabel.value) : '我的申请'))
/** 在「待我审批 / 审核记录」之间切换时保留当前类型，避免筛选条件被悄悄丢掉。 */
function listLink(path: string) {
  return scopedType.value ? { path, query: { type: scopedType.value } } : path
}
const emptyText = computed(() => {
  if (isHistory.value) return '暂无审核记录'
  if (isInbox.value) return '暂无待审批申请'
  if (!scopedTypeLabel.value) return '暂无申请'
  return `暂无${requestTitle(scopedTypeLabel.value)}`
})

function requestId(row: AttendanceRequest) {
  const id = row.id ?? row._id ?? row.requestId
  return id == null ? '' : String(id)
}
/** 详情里只显示申请人所在部门；工号与职务不再展示。 */
function applicantDepartment(row: AttendanceRequest) {
  if (!row.applicant || typeof row.applicant !== 'object') return ''
  return String((row.applicant as Record<string, unknown>).department ?? '')
}

function getKind(row: AttendanceRequest) {
  const key = String(row.type ?? row.kind ?? '')
  return kindOptions.find(item => item.value === key)?.label ?? key ?? '申请'
}
function getApplicant(row: AttendanceRequest) {
  if (typeof row.applicantName === 'string') return row.applicantName
  if (typeof row.applicant === 'string') return row.applicant
  if (row.applicant && typeof row.applicant === 'object') {
    const user = row.applicant as Record<string, unknown>
    return String(user.name ?? user.userid ?? '')
  }
  return ''
}
function getPeriod(row: AttendanceRequest) {
  // 申述针对「某一天」，没有起止时段
  if (String(row.type ?? row.kind ?? '') === 'appeal') {
    return typeof row.occurredOn === 'string' && row.occurredOn ? formatDate(`${row.occurredOn}T00:00:00.000Z`) : '—'
  }
  const start = row.startAt ?? row.start_at
  const end = row.endAt ?? row.end_at
  if (!start) return '—'
  return `${formatDate(start)}${end ? ` 至 ${formatDate(end)}` : ''}`
}
function requestMinutes(row: AttendanceRequest) {
  if (typeof row.durationMinutes === 'number') return row.durationMinutes
  if (typeof row.durationHours === 'number') return Math.round(row.durationHours * 60)
  return 0
}

/** 去掉多余小数位：1 / 0.5 / 1.25 这样，避免出现 1.00 天。 */
function trimNumber(value: number) {
  return String(Math.round(value * 100) / 100)
}

/** 北京时间下的日期（YYYY-MM-DD），用来数出差跨了几天。 */
function beijingDateKey(value: unknown) {
  if (typeof value !== 'string' || !value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return ''
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(date)
}

/**
 * 列表与详情显示的时长口径：
 * - **请假** 看折算天数（时长 ÷ 每日工作分钟，8 小时 = 1 天，取得到工作日历时按租户工作时段算）
 * - **出差** 看日历天数（起止日期含首尾，跨几天就是几天）
 * - **加班** 看时长（小时）
 * - **考勤申述** 没有时长，显示申述类型
 */
function getDurationLabel(row: AttendanceRequest) {
  const type = String(row.type ?? row.kind ?? '')
  // 申述没有时长：这一格显示申述类型（迟到 / 早退 / 未打卡 / 旷工）
  if (type === 'appeal') return appealLabel(row.appealType)
  const minutes = requestMinutes(row)
  if (!minutes) return ''
  // 加班与外勤都是当天内的时长，按小时看
  if (type === 'overtime' || type === 'outing') return `${trimNumber(minutes / 60)} 小时`
  // 出差按日历天数（含首尾）看
  if (type === 'fieldwork') {
    const from = beijingDateKey(row.startAt ?? row.start_at)
    const to = beijingDateKey(row.endAt ?? row.end_at)
    if (!from || !to) return ''
    const span = Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86400000)
    return span >= 0 ? `${span + 1} 天` : ''
  }
  const year = Number(beijingDateKey(row.startAt ?? row.start_at).slice(0, 4))
  const perDay = (Number.isFinite(year) ? calendarMinutesPerWorkday(year) : 0) || 8 * 60
  return `${trimNumber(minutes / perDay)} 天`
}
function getLeaveType(row: AttendanceRequest) {
  return leaveTypes.find(item => item.value === row.leaveType)?.label ?? row.leaveType ?? ''
}
function getDetail(row: AttendanceRequest) {
  const details = [row.reason || row.workContent]
  if (row.type === 'leave' && getLeaveType(row)) details.unshift(getLeaveType(row))
  if (row.type === 'appeal' && appealLabel(row.appealType)) details.unshift(appealLabel(row.appealType))
  if (row.type === 'overtime' && row.compensation) details.unshift(compensationLabels[row.compensation] ?? row.compensation)
  if ((row.type === 'fieldwork' || row.type === 'outing') && row.location) details.push(`地点：${row.location}`)
  if (row.type === 'overtime' && row.location) details.push(`地点：${row.location}`)
  return details.filter(Boolean).join(' · ') || '—'
}
function getMyReviewStatus(row: AttendanceRequest) {
  const userId = authStore.user?.id
  const review = row.approvals?.find(item => String(item.approverId) === String(userId) && ['approved', 'rejected'].includes(String(item.status)))
  return review?.status === 'approved' ? '已通过' : review?.status === 'rejected' ? '已驳回' : '—'
}
function getWallClockIso(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value)
  if (!match) return ''
  const [, y, m, d, h, minute, second = '0'] = match
  return new Date(Date.UTC(Number(y), Number(m) - 1, Number(d), Number(h) - 8, Number(minute), Number(second))).toISOString()
}
function formatDate(value: unknown) {
  if (typeof value !== 'string' || !value) return ''
  const date = new Date(value)
  return Number.isNaN(date.valueOf()) ? value.replace('T', ' ') : new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
}
/** 北京时间下的 HH:mm，与 beijingDateKey 配套用于时段文案。 */
function beijingTimeKey(value: unknown) {
  if (typeof value !== 'string' || !value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return ''
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
}
/** 一条已有请假的展示文案：「10-16 08:00–12:00 事假（已通过）」，跨天时把结束日期也写出来。 */
function leaveWindowLabel(startMs: number, endMs: number, leaveType: unknown, status: unknown) {
  const startIso = new Date(startMs).toISOString()
  const endIso = new Date(endMs).toISOString()
  const sameDay = beijingDateKey(startIso) === beijingDateKey(new Date(endMs - 60000).toISOString())
  const span = sameDay
    ? `${beijingDateKey(startIso).slice(5)} ${beijingTimeKey(startIso)}–${beijingTimeKey(endIso)}`
    : `${beijingDateKey(startIso).slice(5)} ${beijingTimeKey(startIso)}–${beijingDateKey(endIso).slice(5)} ${beijingTimeKey(endIso)}`
  const typeLabel = leaveTypes.find(item => item.value === String(leaveType))?.label ?? '请假'
  return `${span} ${typeLabel}（${statusLabels[String(status)] ?? String(status ?? '')}）`
}
/** 绝对时间 → 表单与选择器用的北京时间墙上时钟（YYYY-MM-DDTHH:mm），与 getWallClockIso 互为反函数。 */
function toWallClockInput(value: unknown) {
  if (typeof value !== 'string' || !value) return ''
  const dateKey = beijingDateKey(value)
  const time = beijingTimeKey(value)
  return dateKey && time ? `${dateKey}T${time}` : ''
}
function getStatus(row: AttendanceRequest) {
  const status = String(row.status ?? 'pending')
  return statusLabels[status] ?? status
}
function isPending(row: AttendanceRequest) {
  return ['pending', 'awaiting_review'].includes(String(row.status ?? 'pending'))
}
/** 详情面板要用的展示文本，桌面展开行与移动端卡片共用同一份。 */
function rowDisplay(row: AttendanceRequest) {
  const source = displaySource(row)
  return {
    kind: getKind(source),
    applicant: getApplicant(source),
    period: getPeriod(source),
    duration: getDurationLabel(source),
    detail: getDetail(source),
    department: applicantDepartment(source),
    edit: editDisplay(row),
    cancel: cancelDisplay(row),
  }
}
/** 展开 / 收起某条申请的详情（桌面与移动端共用同一个状态）。 */
function toggleDetail(row: AttendanceRequest) {
  const id = requestId(row)
  expandedId.value = expandedId.value === id ? '' : id
}

/**
 * 收件箱里「修改待审批」的那一行，主列直接展示**改后**的时段、时长与事由 —— 审批人要批的就是这份新内容；
 * 「我的申请」仍显示当前生效的原值，改动差异写在详情里。
 */
function displaySource(row: AttendanceRequest) {
  const edit = row.edit
  if (!isInbox.value || String(edit?.status ?? '') !== 'pending') return row
  return {
    ...row,
    leaveType: edit?.leaveType ?? row.leaveType,
    compensation: edit?.compensation ?? row.compensation,
    startAt: edit?.startAt ?? row.startAt,
    endAt: edit?.endAt ?? row.endAt,
    durationMinutes: edit?.durationMinutes ?? row.durationMinutes,
    location: edit?.location ?? row.location,
    contact: edit?.contact ?? row.contact,
    workContent: edit?.workContent ?? row.workContent,
    reason: edit?.reason ?? row.reason,
  } as AttendanceRequest
}

/** 可修改的类型：请假 / 加班 / 出差（申述是对既有异常的一次性核减，不开放修改）。 */
const editableKinds = new Set<AttendanceRequestKind>(['leave', 'overtime', 'fieldwork', 'outing'])
/** 「我的申请」里可修改的：本人已提交的请假 / 加班 / 出差 / 外勤，还在审批中或已通过。 */
function canEdit(row: AttendanceRequest) {
  if (isInbox.value || isHistory.value) return false
  if (!editableKinds.has(String(row.type ?? row.kind ?? '') as AttendanceRequestKind)) return false
  if (String(row.edit?.status ?? '') === 'pending') return false
  if (String(row.cancel?.status ?? '') === 'pending') return false
  return isPending(row) || String(row.status ?? '') === 'approved'
}
/** 有修改待审批时，本人可以撤销这次修改，回到原申请。 */
function canWithdrawEdit(row: AttendanceRequest) {
  return !isInbox.value && !isHistory.value && String(row.edit?.status ?? '') === 'pending'
}
/**
 * 已通过的申请可以「取消」，但要上级审批通过才生效。审批中的单据走「撤回」，不出现这个入口。
 * 与「修改」互斥：一边有待审批时另一边先藏起来，避免同一张单两条并行审批链。
 */
function canCancel(row: AttendanceRequest) {
  if (isInbox.value || isHistory.value) return false
  if (String(row.status ?? '') !== 'approved') return false
  if (String(row.edit?.status ?? '') === 'pending') return false
  return String(row.cancel?.status ?? '') !== 'pending'
}
/** 取消还在审批中时，本人可以撤销这次取消。 */
function canWithdrawCancel(row: AttendanceRequest) {
  return !isInbox.value && !isHistory.value && String(row.cancel?.status ?? '') === 'pending'
}
/** 状态旁的待审批标记：通过的修改 / 取消不再额外打标（列表里的值已经就是最终值）。 */
function actionBadge(row: AttendanceRequest) {
  if (String(row.cancel?.status ?? '') === 'pending') return '取消待审批'
  if (String(row.edit?.status ?? '') === 'pending') return '修改待审批'
  if (String(row.cancel?.status ?? '') === 'rejected') return '取消被驳回'
  if (String(row.edit?.status ?? '') === 'rejected') return '修改被驳回'
  return ''
}
/** 这一行轮到我审的是「修改」「取消」还是「原申请」；都不是就返回空。 */
function reviewMode(row: AttendanceRequest): 'edit' | 'cancel' | 'request' | '' {
  if (!isInbox.value) return ''
  const userId = String(authStore.user?.id ?? '')
  const cancel = row.cancel
  if (String(cancel?.status ?? '') === 'pending') {
    return String(cancel?.currentApproverId ?? '') === userId ? 'cancel' : ''
  }
  const edit = row.edit
  if (String(edit?.status ?? '') === 'pending') {
    return String(edit?.currentApproverId ?? '') === userId ? 'edit' : ''
  }
  return isPending(row) && String(row.currentApproverId ?? '') === userId ? 'request' : ''
}

/** 取消块的展示数据：状态、原因、在等谁审、驳回意见。 */
function cancelDisplay(row: AttendanceRequest) {
  const cancel = row.cancel
  if (!cancel) return null
  const status = String(cancel.status ?? '')
  const waiting = (cancel.approvals ?? []).find(step => String(step.status ?? '') === 'pending')
  const waitingLabel = waiting
    ? (String(waiting.approverId ?? '') === String(authStore.user?.id ?? '') ? '等待您审批' : `等待 ${waiting.approverName || '审批人'} 审批`)
    : ''
  return {
    statusLabel: status === 'pending' ? '取消待审批' : status === 'approved' ? '已取消' : '取消被驳回',
    requestedAt: formatDate(cancel.requestedAt),
    reason: String(cancel.reason ?? ''),
    waiting: status === 'pending' ? waitingLabel : '',
    comment: String(cancel.decisionComment ?? ''),
  }
}

/** 修改块的展示数据：改了什么（原值 → 新值）、现在等谁审、驳回意见。 */
function editDisplay(row: AttendanceRequest) {
  const edit = row.edit
  if (!edit) return null
  const previous = edit.previous ?? {}
  const leaveTypeLabel = (value: unknown) => leaveTypes.find(item => item.value === String(value))?.label ?? ''
  const windowText = (start: unknown, end: unknown) => {
    const from = formatDate(start)
    const to = formatDate(end)
    return from && to ? `${from} 至 ${to}` : ''
  }
  const changes: { label: string, from: string, to: string }[] = []
  const change = (label: string, before: unknown, after: unknown, format?: (value: string) => string) => {
    const from = String(before ?? '')
    const to = String(after ?? '')
    if (from === to) return
    changes.push({ label, from: format ? format(from) : from, to: format ? format(to) : to })
  }
  const oldWindow = windowText(previous.startAt, previous.endAt)
  const newWindow = windowText(edit.startAt, edit.endAt)
  if (oldWindow && newWindow && oldWindow !== newWindow) changes.push({ label: '时间', from: oldWindow, to: newWindow })
  // 各类型只比自己的字段：请假看类型，加班看补偿方式，出差看对接对象
  change('类型', previous.leaveType, edit.leaveType, leaveTypeLabel)
  change('补偿方式', previous.compensation, edit.compensation, value => compensationLabels[value] ?? value)
  change('地点', previous.location, edit.location)
  change('对接对象', previous.contact, edit.contact)
  change('工作内容', previous.workContent, edit.workContent)
  change('事由', previous.reason, edit.reason)
  const waiting = (edit.approvals ?? []).find(step => String(step.status ?? '') === 'pending')
  const waitingLabel = waiting
    ? (String(waiting.approverId ?? '') === String(authStore.user?.id ?? '') ? '等待您审批' : `等待 ${waiting.approverName || '审批人'} 审批`)
    : ''
  const status = String(edit.status ?? '')
  return {
    statusLabel: status === 'pending' ? '修改待审批' : status === 'approved' ? '修改已通过' : '修改被驳回',
    requestedAt: formatDate(edit.requestedAt),
    changes,
    waiting: status === 'pending' ? waitingLabel : '',
    comment: String(edit.decisionComment ?? ''),
  }
}
function extractRows(result: Record<string, unknown>) {
  const candidates = [result.requests, result.items, result.data]
  return candidates.find(Array.isArray) as AttendanceRequest[] | undefined
}

function shanghaiDateKey(value: unknown) {
  if (typeof value !== 'string' || !value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return ''
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date)
  const part = (type: string) => parts.find(item => item.type === type)?.value ?? ''
  return `${part('year')}-${part('month')}-${part('day')}`
}

async function loadExistingLeaveDates(refresh = false) {
  if (existingLeaveDatesLoaded && !refresh) return
  if (existingLeaveDatesRequest) return existingLeaveDatesRequest
  const request = (async () => {
    try {
      const firstPage = await getAttendanceRequests('mine', 1, 100)
      const records = [...(extractRows(firstPage as Record<string, unknown>) ?? [])]
      const totalPages = Math.ceil((firstPage.pagination?.total ?? records.length) / 100)
      for (let currentPage = 2; currentPage <= totalPages; currentPage++) {
        const response = await getAttendanceRequests('mine', currentPage, 100)
        records.push(...(extractRows(response as Record<string, unknown>) ?? []))
      }

      const dates = new Set<string>()
      const windows: { id: string, startAt: number, endAt: number, label: string }[] = []
      for (const record of records) {
        if (record.type !== 'leave' || !['pending', 'awaiting_review', 'approved'].includes(String(record.status))) continue
        const rawStart = record.startAt ?? record.start_at
        const rawEnd = record.endAt ?? record.end_at
        const startMs = typeof rawStart === 'string' ? Date.parse(rawStart) : NaN
        const endMs = typeof rawEnd === 'string' ? Date.parse(rawEnd) : NaN
        if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) {
          windows.push({
            id: String(record.id ?? record._id ?? ''),
            startAt: startMs,
            endAt: endMs,
            label: leaveWindowLabel(startMs, endMs, record.leaveType, record.status),
          })
        }
        const start = shanghaiDateKey(rawStart)
        const end = shanghaiDateKey(rawEnd)
        if (!start || !end || end < start) continue
        const cursor = new Date(`${start}T00:00:00.000Z`)
        const last = new Date(`${end}T00:00:00.000Z`)
        while (cursor <= last) {
          dates.add(cursor.toISOString().slice(0, 10))
          cursor.setUTCDate(cursor.getUTCDate() + 1)
        }
      }
      windows.sort((first, second) => first.startAt - second.startAt)
      myLeaveWindows.value = windows
      existingLeaveDates.value = dates
      existingLeaveDatesLoaded = true
    }
    finally {
      existingLeaveDatesRequest = undefined
    }
  })()
  existingLeaveDatesRequest = request
  return request
}

function leaveDateIndicator(date: Date) {
  const dateText = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  return existingLeaveDates.value.has(dateText) ? '已有待审批或已通过的请假' : undefined
}

function showError(error: unknown) {
  const value = error as { response?: { data?: { message?: string, error?: string } }, message?: string }
  toast.error(value?.response?.data?.message || value?.response?.data?.error || value?.message || '操作失败')
}

async function load() {
  const currentRequest = ++listRequestId
  const requestedView = props.view
  // 收件箱的总数就是角标；进入此视图时让旧的单独计数请求失效。
  const countRequest = requestedView === 'inbox' ? ++approvalCountRequestId : null
  loading.value = true
  loadFailed.value = false
  rows.value = []
  total.value = 0
  if (countRequest !== null) pendingApprovalCount.value = 0
  try {
    const response = await getAttendanceRequests(requestedView, page.value, limit, scopedType.value)
    if (currentRequest !== listRequestId) return
    rows.value = extractRows(response as Record<string, unknown>) ?? []
    total.value = response.pagination?.total ?? rows.value.length
    if (countRequest !== null && countRequest === approvalCountRequestId) pendingApprovalCount.value = total.value
    loadFailed.value = false
  }
  catch (error) {
    if (currentRequest !== listRequestId) return
    rows.value = []
    total.value = 0
    loadFailed.value = true
    showError(error)
  }
  finally { if (currentRequest === listRequestId) loading.value = false }
}

async function loadPendingApprovalCount() {
  const currentRequest = ++approvalCountRequestId
  if (!canReview.value) {
    pendingApprovalCount.value = 0
    return
  }
  try {
    // 角标和列表是同一批单子，也要按当前类型统计
    const response = await getAttendanceRequests('inbox', 1, 1, scopedType.value)
    if (currentRequest !== approvalCountRequestId) return
    pendingApprovalCount.value = response.pagination?.total ?? extractRows(response as Record<string, unknown>)?.length ?? 0
  }
  catch {
    if (currentRequest === approvalCountRequestId) pendingApprovalCount.value = 0
  }
}

function changePage(nextPage: number) {
  const pageCount = Math.max(1, Math.ceil(total.value / limit))
  if (nextPage < 1 || nextPage > pageCount || nextPage === page.value) return
  page.value = nextPage
  load()
}

async function ensureCalendar(year: number) {
  if (calendarCache.value[year]) return
  const pending = calendarRequests.get(year)
  if (pending) return pending
  const request = (async () => {
    const generation = calendarGenerations.get(year) ?? 0
    try {
      const response = await getAttendanceCalendar(year)
      if (response.ok === false) throw new Error(String(response.error || '读取工作日历失败'))
      const data = response.data as {
        confirmed?: boolean
        defaultDays?: { date: string, type: string }[]
        days?: { date: string, type: string }[]
        workPeriods?: { start: string, end: string }[]
        saturdayMorning?: { enabled: boolean, periods: { start: string, end: string }[] }
      } | undefined
      if (generation === (calendarGenerations.get(year) ?? 0)) {
        calendarCache.value[year] = {
          confirmed: data?.confirmed === true,
          defaultDays: data?.defaultDays ?? [],
          days: data?.days ?? [],
          workPeriods: data?.workPeriods ?? [{ start: '09:00', end: '12:00' }, { start: '13:00', end: '18:00' }],
          saturdayMorning: data?.saturdayMorning ?? { enabled: false, periods: [] },
        }
      }
    }
    finally { calendarRequests.delete(year) }
  })()
  calendarRequests.set(year, request)
  return request
}

function invalidateCalendar(event: Event) {
  const year = (event as CustomEvent<{ year?: number }>).detail?.year
  // 不带年度的是租户级设置（如周六上午上班），影响所有年度，整表失效
  const targets = typeof year === 'number' ? [year] : Object.keys(calendarCache.value).map(Number)
  for (const target of targets) {
    calendarGenerations.set(target, (calendarGenerations.get(target) ?? 0) + 1)
    delete calendarCache.value[target]
  }
}

function selectedYear(value: string) {
  const year = Number(value.slice(0, 4))
  return Number.isInteger(year) ? year : 0
}

function wallClockTimestamp(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value)
  if (!match) return null
  const [, year, month, day, hour, minute] = match
  return Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute))
}

function calculateLeavePreviewMinutes(startAt: string, endAt: string, start: number, end: number) {
  if (end - start > 366 * 24 * 60 * 60 * 1000) return null
  const firstDate = startAt.slice(0, 10)
  const lastDate = endAt.slice(0, 10)
  if (!calendarCache.value[selectedYear(startAt)] || !calendarCache.value[selectedYear(endAt)]) return null

  let totalMinutes = 0
  const date = new Date(`${firstDate}T00:00:00.000Z`)
  const last = new Date(`${lastDate}T00:00:00.000Z`)
  while (date <= last) {
    const dateText = date.toISOString().slice(0, 10)
    const year = selectedYear(dateText)
    const calendar = calendarCache.value[year]
    if (!calendar) return null
    const workPeriods = calendarWorkdayIntervals(year, dateText)
    if (workPeriods) {
      for (const interval of workPeriods) {
        const from = wallClockTimestamp(`${dateText}T${interval.start}`)
        const to = wallClockTimestamp(`${dateText}T${interval.end}`)
        if (from !== null && to !== null && to > from) {
          totalMinutes += Math.max(0, Math.min(end, to) - Math.max(start, from)) / 60000
        }
      }
    }
    date.setUTCDate(date.getUTCDate() + 1)
  }
  return Math.round(totalMinutes)
}

/**
 * 外勤只选一天：日期 + 当天起止小时，拼成 startAt/endAt 后，时长预览、整点校验与提交都复用同一套逻辑。
 * 小时选项取当天上班时段的头尾（默认 08:00–12:00 / 14:00–18:00 → 08 到 18），跨午休也允许。
 */
const outingHourOptions = computed(() => {
  const date = form.value.outingDate
  const year = date ? selectedYear(date) : new Date().getFullYear()
  // 还没选日期时也给出可选小时（按租户的工作时段；日历没加载完就先用 08–18），否则下拉是空的
  const intervals = date
    ? calendarWorkdayIntervals(year, date)
    : (calendarCache.value[year]?.workPeriods?.length ? calendarCache.value[year].workPeriods : [{ start: '08:00', end: '18:00' }])
  if (!intervals?.length) return [] as string[]
  const first = Math.min(...intervals.map(item => Number(item.start.slice(0, 2))))
  const last = Math.max(...intervals.map(item => Number(item.end.slice(0, 2))))
  const hours = new Set<string>()
  for (let hour = first; hour <= last; hour++) hours.add(String(hour).padStart(2, '0'))
  // 修改老单子时可能落在当前上班时段之外，别把已选的小时从下拉里弄丢
  if (form.value.outingStartHour) hours.add(form.value.outingStartHour)
  if (form.value.outingEndHour) hours.add(form.value.outingEndHour)
  return [...hours].sort()
})

function syncOutingWindow() {
  const { outingDate, outingStartHour, outingEndHour } = form.value
  form.value.startAt = outingDate ? `${outingDate}T${outingStartHour}:00` : ''
  form.value.endAt = outingDate ? `${outingDate}T${outingEndHour}:00` : ''
}

/** 选完外勤日期：确认是工作日，并把起止小时收进当天上班时间的头尾。 */
async function updateOutingDate(value: string) {
  form.value.outingDate = value
  syncOutingWindow()
  const year = selectedYear(value)
  if (!year) return
  try {
    await ensureCalendar(year)
    if (form.value.type !== 'outing' || form.value.outingDate !== value) return
    if (!isCalendarWorkday(year, value)) {
      form.value.outingDate = ''
      syncOutingWindow()
      toast.error('外勤日期必须是工作日')
      return
    }
    const intervals = calendarWorkdayIntervals(year, value)
    if (intervals?.length) {
      const first = String(Math.min(...intervals.map(item => Number(item.start.slice(0, 2))))).padStart(2, '0')
      const last = String(Math.max(...intervals.map(item => Number(item.end.slice(0, 2))))).padStart(2, '0')
      if (form.value.outingStartHour < first) form.value.outingStartHour = first
      if (form.value.outingEndHour > last) form.value.outingEndHour = last
      if (form.value.outingStartHour >= form.value.outingEndHour) {
        form.value.outingStartHour = first
        form.value.outingEndHour = last
      }
    }
    syncOutingWindow()
  }
  catch (error) { showError(error) }
}

function updateOutingHour(field: 'outingStartHour' | 'outingEndHour', value: string) {
  form.value[field] = value
  syncOutingWindow()
}

/** 一个工作日的上班分钟数（等于当日工作时段之和），用于判断是否触发总经理终审。 */
function calendarMinutesPerWorkday(year: number) {
  const calendar = calendarCache.value[year]
  if (!calendar) return 0
  let minutes = 0
  for (const interval of calendar.workPeriods) {
    const from = wallClockTimestamp(`2000-01-01T${interval.start}`)
    const to = wallClockTimestamp(`2000-01-01T${interval.end}`)
    if (from !== null && to !== null && to > from) minutes += (to - from) / 60000
  }
  return minutes
}

function formatRequestDuration(minutes: number) {
  const fullDayMinutes = 8 * 60
  const halfDayMinutes = 4 * 60
  const fullDays = Math.floor(minutes / fullDayMinutes)
  const remainder = minutes % fullDayMinutes
  if (remainder === halfDayMinutes) return `${fullDays + 0.5} 天`

  const parts: string[] = []
  if (fullDays) parts.push(`${fullDays} 天`)
  const hours = Math.floor(remainder / 60)
  const remainingMinutes = remainder % 60
  if (hours) parts.push(`${hours} 小时`)
  if (remainingMinutes) parts.push(`${remainingMinutes} 分钟`)
  return parts.join('') || (fullDays ? `${fullDays} 天` : '0 小时')
}

/** 一天实际计入工作的时段：null 表示休息日；周六上午上班时只返回上午那几个时段，与后端口径一致。 */
function calendarWorkdayIntervals(year: number, date: string) {
  const calendar = calendarCache.value[year]
  const fallbackPeriods = [{ start: '09:00', end: '12:00' }, { start: '13:00', end: '18:00' }]
  const periods = calendar?.workPeriods?.length ? calendar.workPeriods : fallbackPeriods
  const type = calendar?.days.find(item => item.date === date)?.type
    ?? calendar?.defaultDays.find(item => item.date === date)?.type
  if (type === 'workday') return periods
  if (type === 'holiday') return null
  const weekday = new Date(`${date}T00:00:00.000Z`).getUTCDay()
  if (weekday === 0) return null
  if (weekday === 6) {
    if (calendar?.saturdayMorning?.enabled !== true) return null
    return calendar.saturdayMorning.periods?.length ? calendar.saturdayMorning.periods : periods.slice(0, 1)
  }
  return periods
}

function isCalendarWorkday(year: number, date: string) {
  return calendarWorkdayIntervals(year, date) !== null
}

function isLeaveDateUnavailable(date: Date) {
  const year = date.getFullYear()
  const dateText = `${year}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  if (!calendarCache.value[year]) return true
  // 只按工作日拦。**已有请假的日期不再禁用**：上午请了假、下午回不来还要补请，是同一天的两个时段，
  // 时段是否重叠交给后端判（后端按 startAt/endAt 相交即拒），这里只把已有请假列出来提醒（sameDayLeaveHint）。
  return !isCalendarWorkday(year, dateText)
}

function handleCalendarYearChange(year: number) {
  // 请假与外勤都依赖工作日历（休息日不能选、外勤的小时选项也来自当天上班时段）
  if (form.value.type !== 'leave' && form.value.type !== 'outing') return
  void ensureCalendar(year).catch(showError)
}

async function validateLeaveDate(field: 'startAt' | 'endAt') {
  if (form.value.type !== 'leave') return
  const value = form.value[field]
  if (!value) return
  const year = selectedYear(value)
  if (!year) return
  try {
    await ensureCalendar(year)
    if (form.value.type !== 'leave' || form.value[field] !== value) return
    const date = value.slice(0, 10)
    const isWorkday = isCalendarWorkday(year, date)
    if (!isWorkday && form.value.type === 'leave') {
      form.value[field] = ''
      toast.error('请假起止日不能是休息日或节假日')
    }
  }
  catch (error) { showError(error) }
}

function openCreate() {
  editingId.value = ''
  form.value = {
    type: scopedType.value || 'leave',
    leaveType: 'personal',
    startAt: '',
    endAt: '',
    reason: '',
    location: '',
    contact: '',
    workContent: '',
    compensation: 'none',
    // 申述默认发生在今天（多数情况是当天的迟到/未打卡），申述类型默认最轻的一档
    occurredOn: beijingDateKey(new Date().toISOString()),
    appealType: 'lateWithin10',
    // 外勤：只选一天 + 当天起止小时
    outingDate: '',
    outingStartHour: '08',
    outingEndHour: '18',
  }
  attachmentFiles.value = []
  handleCalendarYearChange(new Date().getFullYear())
  dialogOpen.value = true
  void loadExistingLeaveDates(true).catch(showError)
}

/**
 * 修改一条已提交的申请（请假 / 加班 / 出差）：用原值预填，提交后走一遍完整审批。
 * 审批通过前列表、台账、工资都仍按原值；被驳回也保持原样。
 */
function openEdit(row: AttendanceRequest) {
  const id = requestId(row)
  const kind = String(row.type ?? row.kind ?? '') as AttendanceRequestKind
  const startAt = toWallClockInput(row.startAt ?? row.start_at)
  const endAt = toWallClockInput(row.endAt ?? row.end_at)
  if (!id || !startAt || !endAt) {
    toast.error('这条申请的时段读不出来，请稍后重试')
    return
  }
  editingId.value = id
  form.value = {
    type: kind,
    leaveType: row.leaveType || 'personal',
    startAt,
    endAt,
    reason: row.reason ?? '',
    location: row.location ?? '',
    contact: row.contact ?? '',
    workContent: row.workContent ?? '',
    compensation: row.compensation || 'none',
    occurredOn: beijingDateKey(new Date().toISOString()),
    appealType: 'lateWithin10',
    // 外勤只有一天：起止小时取自原时段，日期取开始那天
    outingDate: kind === 'outing' ? startAt.slice(0, 10) : '',
    outingStartHour: kind === 'outing' ? startAt.slice(11, 13) : '08',
    outingEndHour: kind === 'outing' ? endAt.slice(11, 13) : '18',
  }
  attachmentFiles.value = []
  handleCalendarYearChange(selectedYear(startAt))
  dialogOpen.value = true
  void loadExistingLeaveDates(true).catch(showError)
}

const acceptedAttachmentExtensions = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'pdf', 'doc', 'docx', 'xls', 'xlsx'])
const maxAttachmentCount = 5
const maxAttachmentSize = 10 * 1024 * 1024

function addAttachmentFiles(event: Event) {
  const input = event.target as HTMLInputElement
  const selected = Array.from(input.files ?? [])
  const remaining = maxAttachmentCount - attachmentFiles.value.length
  if (selected.length > remaining) toast.warning(`最多上传 ${maxAttachmentCount} 个附件`)
  for (const file of selected.slice(0, remaining)) {
    const extension = file.name.split('.').pop()?.toLowerCase() ?? ''
    if (!acceptedAttachmentExtensions.has(extension)) {
      toast.warning(`${file.name} 格式不支持`)
      continue
    }
    if (file.size > maxAttachmentSize) {
      toast.warning(`${file.name} 超过 10MB`)
      continue
    }
    if (file.size === 0) {
      toast.warning(`${file.name} 内容为空`)
      continue
    }
    attachmentFiles.value.push(file)
  }
  input.value = ''
}

function removeAttachment(index: number) {
  attachmentFiles.value.splice(index, 1)
}

function updateStartTime(value: string) {
  form.value.startAt = value
  void validateLeaveDate('startAt')
}

function updateEndTime(value: string) {
  form.value.endAt = value
  void validateLeaveDate('endAt')
}

watch(() => form.value.type, (type) => {
  if (type === 'leave') {
    handleCalendarYearChange(form.value.startAt ? selectedYear(form.value.startAt) : new Date().getFullYear())
    if (form.value.startAt) void validateLeaveDate('startAt')
    if (form.value.endAt) void validateLeaveDate('endAt')
  }
  // 外勤的日期选择也要先有工作日历（不选日期时先加载当年，否则日期全部是禁用的）
  if (type === 'outing') handleCalendarYearChange(form.value.outingDate ? selectedYear(form.value.outingDate) : new Date().getFullYear())
})

/** 可预览的（PDF / 图片）打开预览弹窗，其余（Word / Excel）直接下载。 */
function openAttachment(row: AttendanceRequest, attachment: NonNullable<AttendanceRequest['attachments']>[number]) {
  const rowId = requestId(row)
  if (!rowId) return
  if (!canPreviewAttachment(attachment.mimeType)) { void downloadAttachment(row, attachment); return }
  previewTarget.value = { requestId: rowId, attachment }
  previewOpen.value = true
}

async function downloadAttachment(row: AttendanceRequest, attachment: NonNullable<AttendanceRequest['attachments']>[number]) {
  const rowId = requestId(row)
  if (!rowId) return
  const key = `${rowId}:${attachment.id}`
  downloadingAttachment.value = key
  try {
    const blob = await downloadAttendanceRequestAttachment(rowId, attachment.id)
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = attachment.name
    document.body.appendChild(link)
    link.click()
    link.remove()
    window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  catch (error) { showError(error) }
  finally { downloadingAttachment.value = '' }
}

async function submit() {
  const submittedForm = { ...form.value }
  const isAppeal = submittedForm.type === 'appeal'
  if (!submittedForm.reason.trim()) {
    toast.error('请填写事由')
    return
  }
  if (isAppeal) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(submittedForm.occurredOn)) {
      toast.error('请选择发生日期')
      return
    }
  } else if (submittedForm.type === 'outing' && !submittedForm.outingDate) {
    toast.error('请选择外勤日期')
    return
  } else if (!submittedForm.startAt || !submittedForm.endAt) {
    toast.error('请填写时间和事由')
    return
  }
  if (submittedForm.type === 'overtime' && (!submittedForm.location.trim() || !submittedForm.workContent.trim())) {
    toast.error('请填写加班地点和工作内容')
    return
  }
  if (submittedForm.type === 'fieldwork' && (!submittedForm.location.trim() || !submittedForm.contact.trim() || !submittedForm.workContent.trim())) {
    toast.error('请填写出差地点、对接对象和工作内容')
    return
  }
  if (submittedForm.type === 'outing' && (!submittedForm.location.trim() || !submittedForm.contact.trim())) {
    toast.error('请填写外勤地点和对接对象')
    return
  }
  if (submittedForm.type === 'outing') {
    const year = selectedYear(submittedForm.outingDate)
    try {
      if (year) await ensureCalendar(year)
    }
    catch (error) { showError(error); return }
    if (!year || !calendarCache.value[year]?.confirmed) {
      toast.error('该年度工作日历尚未确认，暂不能提交外勤')
      return
    }
    if (!isCalendarWorkday(year, submittedForm.outingDate)) {
      toast.error('外勤日期必须是工作日')
      return
    }
    if (submittedForm.outingStartHour >= submittedForm.outingEndHour) {
      toast.error('结束时间须晚于开始时间')
      return
    }
  }
  // 申述没有时段，整点与先后顺序这两条只对有时段的类型生效
  if (!isAppeal) {
    if ([submittedForm.startAt, submittedForm.endAt].some(value => !/^\d{4}-\d{2}-\d{2}T\d{2}:00$/.test(value))) {
      toast.error('申请时间按整点填写')
      return
    }
    if (submittedForm.endAt <= submittedForm.startAt) {
      toast.error('结束时间须晚于开始时间')
      return
    }
  }
  if (submittedForm.type === 'leave') {
    const years = [...new Set([selectedYear(submittedForm.startAt), selectedYear(submittedForm.endAt)])]
    try {
      await Promise.all(years.map(ensureCalendar))
    }
    catch (error) { showError(error); return }
    if (JSON.stringify(form.value) !== JSON.stringify(submittedForm)) {
      toast.error('申请内容已变更，请重新提交')
      return
    }
    if (years.some(year => !calendarCache.value[year]?.confirmed)) {
      toast.error('该年度工作日历尚未确认，暂不能提交请假')
      return
    }
    for (const field of ['startAt', 'endAt'] as const) {
      const date = submittedForm[field].slice(0, 10)
      const isWorkday = isCalendarWorkday(selectedYear(submittedForm[field]), date)
      if (!isWorkday) {
        toast.error('请假起止日不能是休息日或节假日')
        return
      }
    }
  }
  saving.value = true
  try {
    if (isEditing.value) {
      await updateAttendanceRequest(editingId.value, {
        startAt: getWallClockIso(submittedForm.startAt),
        endAt: getWallClockIso(submittedForm.endAt),
        reason: submittedForm.reason.trim(),
        // 各类型只报自己的字段，和后端的校验口径一一对应
        ...(submittedForm.type === 'leave' ? { leaveType: submittedForm.leaveType } : {}),
        ...(submittedForm.type === 'overtime' ? { compensation: submittedForm.compensation, location: submittedForm.location.trim(), workContent: submittedForm.workContent.trim() } : {}),
        ...(submittedForm.type === 'fieldwork' ? { location: submittedForm.location.trim(), contact: submittedForm.contact.trim(), workContent: submittedForm.workContent.trim() } : {}),
        ...(submittedForm.type === 'outing' ? { location: submittedForm.location.trim(), contact: submittedForm.contact.trim() } : {}),
      })
      existingLeaveDatesLoaded = false
      toast.success('修改已提交，审批通过后生效')
    }
    else {
      await createAttendanceRequest({
        type: submittedForm.type,
        reason: submittedForm.reason.trim(),
        // 申述报「发生日期 + 申述类型」，其余类型报起止时间
        ...(isAppeal
          ? { occurredOn: submittedForm.occurredOn, appealType: submittedForm.appealType }
          : { startAt: getWallClockIso(submittedForm.startAt), endAt: getWallClockIso(submittedForm.endAt) }),
        ...(submittedForm.type === 'leave' ? { leaveType: submittedForm.leaveType } : {}),
        ...(submittedForm.type === 'fieldwork' ? { location: submittedForm.location.trim(), contact: submittedForm.contact.trim(), workContent: submittedForm.workContent.trim() } : {}),
        ...(submittedForm.type === 'outing' ? { location: submittedForm.location.trim(), contact: submittedForm.contact.trim() } : {}),
        ...(submittedForm.type === 'overtime' ? { location: submittedForm.location.trim(), workContent: submittedForm.workContent.trim(), compensation: submittedForm.compensation } : {}),
      }, attachmentFiles.value)
      if (submittedForm.type === 'leave') existingLeaveDatesLoaded = false
      toast.success('申请已提交')
    }
    dialogOpen.value = false
    editingId.value = ''
    attachmentFiles.value = []
    page.value = 1
    await load()
  }
  catch (error) { showError(error) }
  finally { saving.value = false }
}

async function withdraw(row: AttendanceRequest) {
  const id = requestId(row)
  if (!id) return
  busyId.value = id
  try {
    await withdrawAttendanceRequest(id)
    toast.success('已撤回')
    await load()
  }
  catch (error) { showError(error) }
  finally { busyId.value = '' }
}

async function withdrawEdit(row: AttendanceRequest) {
  const id = requestId(row)
  if (!id) return
  busyId.value = id
  try {
    await withdrawAttendanceRequestEdit(id)
    toast.success('已撤销修改')
    await load()
  }
  catch (error) { showError(error) }
  finally { busyId.value = '' }
}

/** 打开取消弹窗：取消要上级审批，先让本人写清原因。 */
function openCancel(row: AttendanceRequest) {
  cancelTarget.value = row
  cancelReason.value = ''
}

async function submitCancel() {
  const row = cancelTarget.value
  const id = row ? requestId(row) : ''
  const reason = cancelReason.value.trim()
  if (!id) return
  if (!reason) {
    toast.error('请填写取消原因')
    return
  }
  cancelSaving.value = true
  try {
    await cancelAttendanceRequest(id, reason)
    toast.success('取消已提交，上级审批通过后生效')
    cancelTarget.value = null
    cancelReason.value = ''
    await load()
  }
  catch (error) { showError(error) }
  finally { cancelSaving.value = false }
}

async function withdrawCancel(row: AttendanceRequest) {
  const id = requestId(row)
  if (!id) return
  busyId.value = id
  try {
    await withdrawAttendanceRequestCancel(id)
    toast.success('已撤销取消')
    await load()
  }
  catch (error) { showError(error) }
  finally { busyId.value = '' }
}

async function review(row: AttendanceRequest, decision: 'approve' | 'reject', comment = '') {
  const id = requestId(row)
  if (!id) return
  const mode = reviewMode(row)
  busyId.value = id
  try {
    if (mode === 'edit') await reviewAttendanceRequestEdit(id, decision, comment.trim())
    else if (mode === 'cancel') await reviewAttendanceRequestCancel(id, decision, comment.trim())
    else await reviewAttendanceRequest(id, decision, comment.trim())
    toast.success(decision === 'approve' ? '已通过' : '已驳回')
    // 刚审完一条：侧栏角标与页面待办链接立刻跟着减，不用等下一次轮询
    void approvalStore.refresh()
    expandedId.value = ''
    await load()
  }
  catch (error) { showError(error) }
  finally { busyId.value = '' }
}

// 侧栏切换视图或申请类型时复用组件；两项同时变化只发一轮请求。
watch([() => props.view, scopedType], () => {
  page.value = 1
  void load()
  if (!isInbox.value) void loadPendingApprovalCount()
})
watch(canReview, (allowed) => {
  if (allowed && !isInbox.value) void loadPendingApprovalCount()
  else if (!allowed) {
    approvalCountRequestId++
    pendingApprovalCount.value = 0
  }
})
onMounted(() => {
  load()
  if (!isInbox.value) void loadPendingApprovalCount()
  window.addEventListener('attendance-calendar-updated', invalidateCalendar)
})
onBeforeUnmount(() => {
  listRequestId++
  approvalCountRequestId++
  window.removeEventListener('attendance-calendar-updated', invalidateCalendar)
})
</script>

<template>
  <main class="space-y-4 p-4 md:p-0">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <!-- 标题在顶部面包屑里；「我的申请」页内再给一次大标题，审批视图只出下面这条切换 -->
      <h1 v-if="!isInbox && !isHistory" class="text-lg font-semibold">{{ listTitle }}</h1>
      <!-- 页签行最右是待办直达链接：按类型列出当前有待审批的入口，点一下跳到那个页面 -->
      <div v-if="canReview && (isInbox || isHistory)" class="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b pb-2">
        <nav class="flex items-center gap-1 text-xs">
          <router-link :to="listLink('/attendance/approvals')" class="flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition-colors" :class="isInbox ? 'bg-primary/10 text-primary font-semibold' : 'text-muted-foreground hover:bg-muted'">
            待我审批
            <Badge v-if="pendingApprovalCount > 0" variant="destructive" class="h-4 rounded-full px-1.5 text-[10px]" :aria-label="`${pendingApprovalCount} 条待审批`">{{ pendingApprovalCount }}</Badge>
          </router-link>
          <router-link to="/attendance/approval-history" class="flex items-center gap-1.5 rounded-md px-3 py-1.5 font-medium transition-colors" :class="isHistory ? 'bg-primary/10 text-primary font-semibold' : 'text-muted-foreground hover:bg-muted'">审核记录</router-link>
        </nav>
        <ApprovalPendingLinks />
      </div>
      <div v-if="!isInbox && !isHistory" class="flex items-center gap-2">
        <Button variant="outline" size="sm" :disabled="loading" @click="load"><RotateCcw class="mr-1.5 size-4" :class="loading ? 'animate-spin' : ''" />刷新</Button>
        <Button size="sm" @click="openCreate"><Plus class="mr-1.5 size-4" />新建申请</Button>
      </div>
    </div>

    <div v-if="loadFailed" class="rounded-md border bg-background py-10 text-center">
      <p class="text-sm text-muted-foreground">申请列表读取失败，请稍后重试。</p>
      <Button class="mt-3" size="sm" variant="outline" @click="load">重试</Button>
    </div>

    <!-- 移动端：卡片列表，展开详情与桌面端共用同一个面板 -->
    <div v-else-if="isMobile" class="space-y-2">
      <p v-if="loading" class="rounded-xl border bg-background py-10 text-center text-sm text-muted-foreground">加载中…</p>
      <p v-else-if="!rows.length" class="rounded-xl border bg-background py-10 text-center text-sm text-muted-foreground">{{ emptyText }}</p>
      <template v-else>
        <div
          v-for="row in rows"
          :key="requestId(row) || String(row.createdAt ?? row.created_at)"
          class="overflow-hidden rounded-xl border bg-background"
        >
          <button
            type="button"
            class="w-full px-3 py-2.5 text-left"
            :aria-expanded="expandedId === requestId(row)"
            @click="toggleDetail(row)"
          >
            <div class="flex items-center gap-2">
              <span class="shrink-0 text-sm font-medium">{{ getKind(row) }}</span>
              <span v-if="isInbox || isHistory" class="min-w-0 truncate text-xs text-muted-foreground">{{ getApplicant(row) || '—' }}</span>
              <span class="flex-1" />
              <Badge v-if="actionBadge(row)" variant="outline" class="shrink-0 text-muted-foreground">{{ actionBadge(row) }}</Badge>
              <Badge variant="outline" class="shrink-0" :class="isPending(row) ? 'text-amber-700 dark:text-amber-400' : ''">{{ getStatus(row) }}</Badge>
            </div>
            <p class="mt-1 text-xs text-muted-foreground">
              {{ getPeriod(displaySource(row)) }}<span v-if="getDurationLabel(displaySource(row))"> · {{ getDurationLabel(displaySource(row)) }}</span>
            </p>
            <p class="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{{ getDetail(displaySource(row)) }}</p>
            <p v-if="isHistory" class="mt-1 text-xs text-muted-foreground">
              我的审核：<span :class="getMyReviewStatus(row) === '已驳回' ? 'text-destructive' : 'text-emerald-700 dark:text-emerald-400'">{{ getMyReviewStatus(row) }}</span>
            </p>
          </button>
          <div class="flex items-center justify-end gap-2 border-t px-3 py-2">
            <Button
              v-if="reviewMode(row)"
              variant="outline"
              size="sm"
              :aria-expanded="expandedId === requestId(row)"
              @click="toggleDetail(row)"
            >
              审核
            </Button>
            <Button
              v-else
              variant="ghost"
              size="sm"
              class="text-muted-foreground"
              :aria-expanded="expandedId === requestId(row)"
              @click="toggleDetail(row)"
            >
              {{ expandedId === requestId(row) ? '收起' : '详情' }}
            </Button>
            <Button
              v-if="canWithdrawEdit(row)"
              variant="ghost"
              size="sm"
              class="text-muted-foreground"
              :disabled="busyId === requestId(row)"
              @click="withdrawEdit(row)"
            >
              撤销修改
            </Button>
            <Button
              v-if="canEdit(row)"
              variant="ghost"
              size="sm"
              class="text-muted-foreground"
              :aria-label="`修改：${getKind(row)}`"
              @click="openEdit(row)"
            >
              <PencilLine class="mr-1 size-3.5" />修改
            </Button>
            <Button
              v-if="canWithdrawCancel(row)"
              variant="ghost"
              size="sm"
              class="text-muted-foreground"
              :disabled="busyId === requestId(row)"
              @click="withdrawCancel(row)"
            >
              撤销取消
            </Button>
            <Button
              v-if="canCancel(row)"
              variant="ghost"
              size="sm"
              class="text-muted-foreground"
              :aria-label="`取消：${getKind(row)}`"
              @click="openCancel(row)"
            >
              <Ban class="mr-1 size-3.5" />取消
            </Button>
            <Button
              v-if="!isInbox && isPending(row)"
              variant="ghost"
              size="sm"
              class="text-muted-foreground"
              :disabled="busyId === requestId(row)"
              @click="withdraw(row)"
            >
              <RotateCcw class="mr-1 size-3.5" />撤回
            </Button>
          </div>
          <div v-if="expandedId === requestId(row)" class="border-t bg-muted/30 px-3 py-2">
            <RequestDetailPanel
              :row="displaySource(row)"
              :row-id="requestId(row)"
              :display="rowDisplay(row)"
              :can-review="Boolean(reviewMode(row))"
              :busy="busyId === requestId(row)"
              :downloading-attachment="downloadingAttachment"
              :comment-id="`review-comment-${requestId(row)}`"
              @open-attachment="openAttachment"
              @review="(decision, comment) => review(row, decision, comment)"
            />
          </div>
        </div>
      </template>
      <div v-if="total > limit" class="flex items-center justify-between px-1 py-1 text-xs text-muted-foreground">
        <span>{{ (page - 1) * limit + 1 }}–{{ Math.min(page * limit, total) }} / {{ total }}</span>
        <div class="flex items-center gap-1">
          <Button variant="ghost" size="icon" class="size-7" aria-label="上一页" :disabled="page <= 1 || loading" @click="changePage(page - 1)"><ChevronLeft class="size-4" /></Button>
          <span class="flex items-center px-1">{{ page }} / {{ Math.max(1, Math.ceil(total / limit)) }}</span>
          <Button variant="ghost" size="icon" class="size-7" aria-label="下一页" :disabled="page >= Math.ceil(total / limit) || loading" @click="changePage(page + 1)"><ChevronRight class="size-4" /></Button>
        </div>
      </div>
    </div>

    <div v-else class="rounded-md border bg-background">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead v-if="isInbox || isHistory" class="w-28">申请人</TableHead>
            <TableHead class="w-20">类型</TableHead>
            <TableHead>时间</TableHead>
            <TableHead>事由</TableHead>
            <TableHead class="w-24">状态</TableHead>
            <TableHead v-if="isHistory" class="w-24">我的审核</TableHead>
            <TableHead class="w-36 text-right">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow v-if="loading"><TableCell :colspan="isHistory ? 7 : isInbox ? 6 : 5" class="h-20 text-center text-muted-foreground">加载中…</TableCell></TableRow>
          <TableRow v-else-if="!rows.length"><TableCell :colspan="isHistory ? 7 : isInbox ? 6 : 5" class="h-20 text-center text-muted-foreground">{{ emptyText }}</TableCell></TableRow>
          <template v-for="row in rows" :key="requestId(row) || String(row.createdAt ?? row.created_at)">
            <TableRow>
              <TableCell v-if="isInbox || isHistory" class="font-medium">{{ getApplicant(row) || '—' }}</TableCell>
              <TableCell>{{ getKind(row) }}</TableCell>
              <TableCell class="whitespace-nowrap text-muted-foreground">{{ getPeriod(displaySource(row)) }}<span v-if="getDurationLabel(displaySource(row))" class="ml-2">{{ getDurationLabel(displaySource(row)) }}</span></TableCell>
              <TableCell class="max-w-[28rem] truncate">{{ getDetail(displaySource(row)) }}</TableCell>
              <TableCell>
                <div class="flex flex-wrap items-center gap-1">
                  <Badge variant="outline" :class="isPending(row) ? 'text-amber-700 dark:text-amber-400' : ''">{{ getStatus(row) }}</Badge>
                  <Badge v-if="actionBadge(row)" variant="outline" class="text-muted-foreground">{{ actionBadge(row) }}</Badge>
                </div>
              </TableCell>
              <TableCell v-if="isHistory"><Badge variant="outline" :class="getMyReviewStatus(row) === '已驳回' ? 'text-destructive' : 'text-emerald-700 dark:text-emerald-400'">{{ getMyReviewStatus(row) }}</Badge></TableCell>
              <TableCell class="text-right">
                <div class="flex justify-end gap-1">
                  <Button v-if="reviewMode(row)" variant="outline" size="sm" class="cursor-pointer transition-colors hover:border-primary/40 hover:bg-accent hover:text-accent-foreground" :aria-expanded="expandedId === requestId(row)" @click="toggleDetail(row)">审核</Button>
                  <Button v-else variant="ghost" size="sm" class="h-7 px-2 text-muted-foreground" :aria-expanded="expandedId === requestId(row)" @click="toggleDetail(row)">{{ expandedId === requestId(row) ? '收起' : '详情' }}</Button>
                  <Button v-if="canWithdrawEdit(row)" variant="ghost" size="sm" class="h-7 px-2 text-muted-foreground" :disabled="busyId === requestId(row)" @click="withdrawEdit(row)">撤销修改</Button>
                  <Button v-if="canEdit(row)" variant="ghost" size="sm" class="h-7 px-2 text-muted-foreground" :aria-label="`修改：${getKind(row)}`" @click="openEdit(row)">
                    <PencilLine class="mr-1 size-3.5" />修改
                  </Button>
                  <Button v-if="canWithdrawCancel(row)" variant="ghost" size="sm" class="h-7 px-2 text-muted-foreground" :disabled="busyId === requestId(row)" @click="withdrawCancel(row)">撤销取消</Button>
                  <Button v-if="canCancel(row)" variant="ghost" size="sm" class="h-7 px-2 text-muted-foreground" :aria-label="`取消：${getKind(row)}`" @click="openCancel(row)">
                    <Ban class="mr-1 size-3.5" />取消
                  </Button>
                  <Button v-if="!isInbox && isPending(row)" variant="ghost" size="sm" class="h-7 px-2 text-muted-foreground" :disabled="busyId === requestId(row)" @click="withdraw(row)">
                    <RotateCcw class="mr-1 size-3.5" />撤回
                  </Button>
                </div>
              </TableCell>
            </TableRow>
            <TableRow v-if="expandedId === requestId(row)">
              <TableCell :colspan="isHistory ? 7 : isInbox ? 6 : 5" class="bg-muted/30">
                <RequestDetailPanel
                  :row="displaySource(row)"
                  :row-id="requestId(row)"
                  :display="rowDisplay(row)"
                  :can-review="Boolean(reviewMode(row))"
                  :busy="busyId === requestId(row)"
                  :downloading-attachment="downloadingAttachment"
                  :comment-id="`review-comment-${requestId(row)}`"
                  @open-attachment="openAttachment"
                  @review="(decision, comment) => review(row, decision, comment)"
                />
              </TableCell>
            </TableRow>
          </template>
        </TableBody>
      </Table>
      <div v-if="total > limit" class="flex items-center justify-between border-t px-3 py-2 text-xs text-muted-foreground">
        <span>{{ (page - 1) * limit + 1 }}–{{ Math.min(page * limit, total) }} / {{ total }}</span>
        <div class="flex gap-1">
          <Button variant="ghost" size="icon" class="size-7" aria-label="上一页" :disabled="page <= 1 || loading" @click="changePage(page - 1)"><ChevronLeft class="size-4" /></Button>
          <span class="flex items-center px-1">{{ page }} / {{ Math.max(1, Math.ceil(total / limit)) }}</span>
          <Button variant="ghost" size="icon" class="size-7" aria-label="下一页" :disabled="page >= Math.ceil(total / limit) || loading" @click="changePage(page + 1)"><ChevronRight class="size-4" /></Button>
        </div>
      </div>
    </div>

    <Dialog v-model:open="dialogOpen">
      <DialogContent class="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader
          ><DialogTitle>{{ dialogTitle }}</DialogTitle
          ><p v-if="isEditing" class="text-xs text-muted-foreground">
            提交后需重新审批；<span class="font-medium">通过前仍按原申请生效</span>，被驳回则保持原样。
          </p></DialogHeader
        >
        <form class="space-y-4" @submit.prevent="submit">
          <div class="grid gap-3 sm:grid-cols-3">
            <!-- 侧栏按类型分开入口后，弹窗类型固定为该入口的类型，避免新建出列表里看不到的申请 -->
            <div v-if="!scopedTypeLabel && !isEditing" class="space-y-1.5 text-sm sm:col-span-3"><span>申请类型</span>
              <Select v-model="form.type">
                <SelectTrigger class="w-full" aria-label="申请类型"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem v-for="option in kindOptions" :key="option.value" :value="option.value">{{ option.label }}</SelectItem></SelectContent>
              </Select>
            </div>
            <div v-if="form.type === 'leave'" class="space-y-1.5 text-sm sm:col-span-3"><span>请假类型</span>
              <Select v-model="form.leaveType">
                <SelectTrigger class="w-full" aria-label="请假类型"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem v-for="option in leaveTypes" :key="option.value" :value="option.value">{{ option.label }}</SelectItem></SelectContent>
              </Select>
            </div>
            <template v-if="form.type === 'appeal'">
              <div class="space-y-1.5 text-sm"><span>发生日期</span><DatePicker v-model="form.occurredOn" :max-date="todayDateKey" placeholder="选择发生日期" /></div>
              <div class="space-y-1.5 text-sm"><span>申述类型</span>
                <Select v-model="form.appealType">
                  <SelectTrigger class="w-full" aria-label="申述类型"><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem v-for="(label, value) in appealTypeLabels" :key="value" :value="String(value)">{{ label }}</SelectItem></SelectContent>
                </Select>
              </div>
            </template>
            <!-- 外勤只发生在当天：先选日期，再选当天的起止小时（跨午休也允许） -->
            <template v-if="form.type === 'outing'">
              <div class="space-y-1.5 text-sm sm:col-span-3"><span>日期</span>
                <DatePicker
                  :model-value="form.outingDate"
                  :disabled-date="isLeaveDateUnavailable"
                  disabled-hint="外勤日期只能是工作日"
                  placeholder="选择日期"
                  @update:model-value="updateOutingDate"
                  @visible-year-change="handleCalendarYearChange"
                />
              </div>
              <div class="space-y-1.5 text-sm"><span>开始时间</span>
                <Select :model-value="form.outingStartHour" @update:model-value="value => updateOutingHour('outingStartHour', String(value))">
                  <SelectTrigger class="w-full" aria-label="外勤开始时间"><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem v-for="hour in outingHourOptions" :key="hour" :value="hour">{{ hour }} 时</SelectItem></SelectContent>
                </Select>
              </div>
              <div class="space-y-1.5 text-sm"><span>结束时间</span>
                <Select :model-value="form.outingEndHour" @update:model-value="value => updateOutingHour('outingEndHour', String(value))">
                  <SelectTrigger class="w-full" aria-label="外勤结束时间"><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem v-for="hour in outingHourOptions" :key="hour" :value="hour">{{ hour }} 时</SelectItem></SelectContent>
                </Select>
              </div>
            </template>
            <div v-else-if="form.type !== 'appeal'" class="space-y-1.5 text-sm sm:col-span-3"><span>开始时间</span><DateTimePicker :model-value="form.startAt" :minute-step="60" :max-value="form.endAt" :default-hour="form.type === 'leave' ? '08' : undefined" :disabled-date="form.type === 'leave' ? isLeaveDateUnavailable : undefined" :disabled-hint="form.type === 'leave' ? '请假起止日只能选工作日' : undefined" :date-indicator="form.type === 'leave' ? leaveDateIndicator : undefined" label="开始时间" @update:model-value="updateStartTime" @visible-year-change="handleCalendarYearChange" /></div>
            <div v-if="form.type !== 'appeal' && form.type !== 'outing'" class="space-y-1.5 text-sm sm:col-span-3"><span>结束时间</span><DateTimePicker :model-value="form.endAt" :minute-step="60" :min-value="form.startAt" :default-hour="form.type === 'leave' ? '18' : undefined" :disabled-date="form.type === 'leave' ? isLeaveDateUnavailable : undefined" :disabled-hint="form.type === 'leave' ? '请假起止日只能选工作日' : undefined" :date-indicator="form.type === 'leave' ? leaveDateIndicator : undefined" label="结束时间" @update:model-value="updateEndTime" @visible-year-change="handleCalendarYearChange" /></div>
            <div v-if="sameDayLeaveHint" class="space-y-0.5 text-xs sm:col-span-3">
              <p :class="sameDayLeaveHint.overlaps ? 'text-destructive' : 'text-muted-foreground'">
                当天已有请假：{{ sameDayLeaveHint.labels }}
              </p>
              <p v-if="sameDayLeaveHint.overlaps" class="text-destructive">与上面的时段重叠，请把时间错开后再提交。</p>
              <p v-else class="text-muted-foreground">同一天可以再请，只要时段不重叠。</p>
            </div>
            <div v-if="durationPreview" class="text-sm text-muted-foreground sm:col-span-3">
              预计时长：<span class="font-medium text-foreground">{{ durationPreview }}</span>
              <span v-if="leaveNeedsGeneralManager" class="ml-2 text-amber-700 dark:text-amber-400">超过 {{ generalManagerThresholdDays }} 个工作日，提交后需总经理终审</span>
            </div>
            <div v-if="form.type === 'overtime'" class="space-y-1.5 text-sm"><span>补偿方式</span>
              <Select v-model="form.compensation">
                <SelectTrigger class="w-full" aria-label="加班补偿方式"><SelectValue /></SelectTrigger>
                <SelectContent><SelectItem value="comp_time">调休</SelectItem><SelectItem value="overtime_pay">加班费</SelectItem><SelectItem value="none">无补偿</SelectItem></SelectContent>
              </Select>
            </div>
            <template v-if="form.type === 'overtime'">
              <label class="space-y-1.5 text-sm"><span>地点</span><Input v-model="form.location" aria-label="加班地点" required /></label>
              <label class="space-y-1.5 text-sm sm:col-span-2"><span>工作内容</span><Textarea v-model="form.workContent" rows="2" aria-label="加班工作内容" required /></label>
            </template>
            <template v-if="form.type === 'fieldwork'">
              <label class="space-y-1.5 text-sm"><span>地点</span><Input v-model="form.location" aria-label="出差地点" required /></label>
              <label class="space-y-1.5 text-sm"><span>对接对象</span><Input v-model="form.contact" aria-label="出差对接对象" required /></label>
              <label class="space-y-1.5 text-sm sm:col-span-3"><span>工作内容</span><Textarea v-model="form.workContent" rows="2" aria-label="出差工作内容" required /></label>
            </template>
            <!-- 外勤与出差同一套审批，只是不要求填写工作内容 -->
            <template v-if="form.type === 'outing'">
              <label class="space-y-1.5 text-sm"><span>地点</span><Input v-model="form.location" aria-label="外勤地点" required /></label>
              <label class="space-y-1.5 text-sm"><span>对接对象</span><Input v-model="form.contact" aria-label="外勤对接对象" required /></label>
            </template>
            <label class="space-y-1.5 text-sm sm:col-span-3"><span>事由</span><Textarea v-model="form.reason" rows="3" required /></label>
            <div v-if="!isEditing" class="space-y-2 text-sm sm:col-span-3">
              <div class="flex flex-wrap items-center gap-2">
                <input
                  ref="attachmentInput"
                  type="file"
                  multiple
                  class="hidden"
                  accept="image/jpeg,image/png,image/gif,image/webp,application/pdf,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                  :disabled="saving"
                  @change="addAttachmentFiles"
                >
                <Button type="button" variant="outline" size="sm" :disabled="saving || attachmentFiles.length >= maxAttachmentCount" @click="attachmentInput?.click()">
                  <Paperclip class="mr-1.5 size-4" />添加附件
                </Button>
                <span class="text-xs text-muted-foreground">选填，最多 {{ maxAttachmentCount }} 个，每个不超过 10MB；支持图片、PDF、Word、Excel</span>
              </div>
              <ul v-if="attachmentFiles.length" class="space-y-1">
                <li v-for="(file, index) in attachmentFiles" :key="`${file.name}-${file.size}-${index}`" class="flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs">
                  <span class="flex min-w-0 items-center gap-2"><Paperclip class="size-3.5 shrink-0 text-muted-foreground" /><span class="truncate">{{ file.name }}</span><span class="shrink-0 text-muted-foreground">{{ formatFileSize(file.size) }}</span></span>
                  <Button type="button" variant="ghost" size="icon" class="size-7 shrink-0" :disabled="saving" :aria-label="`移除附件 ${file.name}`" @click="removeAttachment(index)"><X class="size-4" /></Button>
                </li>
              </ul>
            </div>
          </div>
      <p v-if="form.type === 'outing'" class="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground"><Clock3 class="size-3.5" />只填一天：选日期后填当天的起止时间，须在该日上班时间内。</p>
      <p v-if="form.type === 'leave'" class="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground"><Clock3 class="size-3.5" />请假按小时填写；起止日须为工作日，跨休息日不计时。<span class="size-1.5 rounded-full bg-amber-600" aria-hidden="true" />日历中的标记表示那天已有待审批或已通过的请假；同一天可以再请（例：上午请了、下午回不来再补），只要时段不重叠。</p>
      <p v-else-if="form.type === 'appeal'" class="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground"><Clock3 class="size-3.5" />选发生异常的那一天与类型，说明当时情况并附上依据；批准后会在当月考勤台账核减对应次数。</p>
          <DialogFooter>
            <Button type="button" variant="outline" :disabled="saving" @click="dialogOpen = false">取消</Button>
            <Button type="submit" :disabled="saving">{{ saving ? '提交中…' : isEditing ? '提交修改' : '提交申请' }}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>

    <Dialog v-model:open="cancelDialogOpen">
      <DialogContent class="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>取消{{ cancelTarget ? requestTitle(getKind(cancelTarget)) : '申请' }}</DialogTitle>
          <p class="text-xs text-muted-foreground">提交后需上级审批，通过后该申请才会失效。</p>
        </DialogHeader>
        <form class="space-y-3" @submit.prevent="submitCancel">
          <label class="space-y-1.5 text-sm"><span>取消原因</span><Textarea v-model="cancelReason" rows="3" placeholder="例如：行程取消 / 时间有变" required /></label>
          <DialogFooter>
            <Button type="button" variant="outline" :disabled="cancelSaving" @click="cancelDialogOpen = false">返回</Button>
            <Button type="submit" :disabled="cancelSaving">{{ cancelSaving ? '提交中…' : '提交取消' }}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>

    <AttachmentPreviewDialog
      v-model:open="previewOpen"
      :request-id="previewTarget?.requestId ?? ''"
      :attachment="previewTarget?.attachment ?? null"
    />
  </main>
</template>
