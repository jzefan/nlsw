<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { BarChart3, Check, ChevronDown, List, LockKeyhole, Pencil, RefreshCw, UnlockKeyhole, Upload, X } from 'lucide-vue-next'
import { toast } from 'vue-sonner'

import { useDevice } from '@/composables/use-device'
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { MonthPicker } from '@/components/ui/date-picker'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import LedgerImportDialog from '@/pages/attendance/components/LedgerImportDialog.vue'
import LedgerAttendanceLogDialog from '@/pages/attendance/components/LedgerAttendanceLogDialog.vue'
import LedgerPersonDetailDialog from '@/pages/attendance/components/LedgerPersonDetailDialog.vue'
import LedgerPersonStatsDialog from '@/pages/attendance/components/LedgerPersonStatsDialog.vue'
import LedgerStatistics from '@/pages/attendance/components/LedgerStatistics.vue'
import {
  closeAttendanceLedger,
  getAttendanceLedger,
  reopenAttendanceLedger,
  saveAttendanceLedgerEntry,
  type AttendanceLedger,
  type AttendanceLedgerConfirmationState,
  type AttendanceLedgerScope,
  type AttendanceLedgerTotals,
} from '@/services/api/attendance.api'
import { useAuthStore } from '@/stores/auth'
import { unconfirmedCalendarMessage } from '@/utils/attendance-error'
import { leaveTypeLabels } from '@/constants/attendance-labels'
import { formatMinutes } from '@/utils/payroll'

interface LedgerDraft {
  /** 实到按「天 + 小时」两个框录入；这里存的是换算回分钟后的字符串，空串表示未填。 */
  actualMinutes: string
  confirmationState: '' | Exclude<AttendanceLedgerConfirmationState, 'pending'>
  note: string
}

const authStore = useAuthStore()
const { isMobile } = useDevice()
const attendanceRoles = computed(() => {
  const roles = authStore.user?.attendanceRoles
  return Array.isArray(roles) ? roles : roles ? [roles] : []
})
const isOwner = computed(() => authStore.isOwner)
const isAttendanceAdmin = computed(() => attendanceRoles.value.includes('attendance_admin'))
const canManage = computed(() => isOwner.value || isAttendanceAdmin.value)
const defaultScope = computed<AttendanceLedgerScope>(() => {
  if (isOwner.value || isAttendanceAdmin.value || attendanceRoles.value.includes('general_manager')) return 'company'
  if (attendanceRoles.value.includes('manager')) return 'team'
  return 'mine'
})
const scopeOptions = computed((): AttendanceLedgerScope[] => {
  if (isOwner.value || isAttendanceAdmin.value || attendanceRoles.value.includes('general_manager')) {
    return attendanceRoles.value.includes('manager') ? ['company', 'team', 'mine'] : ['company', 'mine']
  }
  if (attendanceRoles.value.includes('manager')) return ['team', 'mine']
  return ['mine']
})
const scope = ref<AttendanceLedgerScope>(defaultScope.value)
const scopeLabel = computed(() => ({ mine: '本人', team: '团队', company: '全公司' })[scope.value])

/** 明细台账与统计汇总是同一份月度考勤数据的两个视图；入口已合并，用页签切换，统计视图首次进入才挂载。 */
const activeView = ref<'detail' | 'stats'>(useRoute().query.view === 'stats' ? 'stats' : 'detail')
const statsMounted = ref(activeView.value === 'stats')

function selectView(view: 'detail' | 'stats') {
  activeView.value = view
  if (view === 'stats') statsMounted.value = true
  else if (!ledger.value) void loadLedger()
}

const month = ref(getBeijingMonth())
const ledger = ref<AttendanceLedger | null>(null)
const drafts = reactive<Record<string, LedgerDraft>>({})
const loading = ref(false)
const loadError = ref(false)
const calendarError = ref('')
const savingEmployeeIds = ref(new Set<string>())
const hasSavingEmployees = computed(() => savingEmployeeIds.value.size > 0)
const editingEmployeeId = ref<string | null>(null)
const ledgerAction = ref<'' | 'close' | 'reopen'>('')
const actionDialogOpen = ref(false)
const actionReason = ref('')
const actionBusy = ref(false)
let loadRequestId = 0

const rows = computed(() => ledger.value?.rows ?? [])
const totals = computed<AttendanceLedgerTotals>(() => ledger.value?.totals ?? {})
const isClosed = computed(() => ledger.value?.status === 'closed')
/** 「确认状态」由 .env 控制，默认关闭：关掉时整页不出现确认状态与确认实到的操作。 */
const confirmationEnabled = computed(() => authStore.features.ledgerConfirmation === true)
/** 明细弹窗：看某个人当月做了哪些申请、导入的违纪次数。 */
const detailOpen = ref(false)
const detailTarget = ref<{ employeeId: string, name: string }>({ employeeId: '', name: '' })
function openDetail(row: AttendanceLedger['rows'][number]) {
  detailTarget.value = { employeeId: row.employeeId, name: row.name || row.displayName || '' }
  detailOpen.value = true
}
const allResolved = computed(() => rows.value.length > 0 && rows.value.every(row => row.confirmationState === 'confirmed' || row.confirmationState === 'no_basis'))
/** 未启用确认时不要求所有行已确认才能结账。 */
const closeReady = computed(() => !confirmationEnabled.value || allResolved.value)
const hasUnsavedChanges = computed(() => rows.value.some(isRowDirty))
const pendingCount = computed(() => rows.value.filter(row => row.confirmationState === 'pending').length)
const importOpen = ref(false)
/** 「统计」下拉：月统计 / 年统计都开这个弹窗，period 决定看一个月还是一年。 */
const statsOpen = ref(false)
const statsPeriod = ref<'month' | 'year'>('month')
function openStats(period: 'month' | 'year') {
  statsPeriod.value = period
  statsOpen.value = true
}
/** 考勤日志：本月所有人的申请与导入记录（统计下拉里的第三项）。 */
const logOpen = ref(false)
/** 导入的考勤记录：null 表示没导入过，显示「—」而不是 0（不要把没数据当成 0 次）。 */
function countLabel(value: number | null | undefined) {
  return value === null || value === undefined ? '—' : String(value)
}

/**
 * 结账按钮被禁用时的说明，只保留「有未保存修改」这一条：
 * 「还有 N 人待确认」在汇总卡里已经显示了，按钮旁边不再重复。
 */
const closeHint = computed(() => {
  if (isClosed.value || !canManage.value) return ''
  if (hasUnsavedChanges.value) return '请先保存未提交的修改'
  return ''
})

function getBeijingMonth() {
  const parts = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' }).formatToParts(new Date())
  const year = parts.find(part => part.type === 'year')?.value ?? String(new Date().getUTCFullYear())
  const month = parts.find(part => part.type === 'month')?.value ?? '01'
  return `${year}-${month}`
}

/** 后端统一提供当前生效实到；建议值只用于待确认行的编辑预填。 */
function effectiveActualMinutes(row: AttendanceLedger['rows'][number]) {
  return row.actualMinutes ?? null
}

/**
 * 1 个工作日 = 多少分钟。台账内部仍按分钟存，这里只用于「天 ↔ 小时」换算；读不到按 8 小时兜底。
 * 与后端 `dailyWorkMinutes` 同一个口径（DEFAULT_DAY_MINUTES = 480）。
 */
const DEFAULT_DAY_MINUTES = 480
const dayMinutes = computed(() => {
  const value = ledger.value?.dayMinutes
  return typeof value === 'number' && value > 0 ? value : DEFAULT_DAY_MINUTES
})
const dayHours = computed(() => dayMinutes.value / 60)

/**
 * 下拉选项：天 0–50（**必须含 0** —— 不足一个工作日的实到天数就是 0，缺了它下拉会显示空白）；
 * 小时 0–15，**步进 0.5**（必须含 0.5 —— 迟到扣减默认 0.5 小时，只给整数会让「迟到 1 次」
 * 这类建议值在下拉里匹配不到）。值用字符串，与 Select 保持一致。
 */
const dayOptions = Array.from({ length: 51 }, (_, index) => String(index))
const hourOptions = Array.from({ length: 31 }, (_, index) => String(index / 2))

/** 分钟 → 「天 / 小时」两个下拉的选中值。小时吸附到 0.5 网格，保证一定能命中 hourOptions。 */
function splitActual(minutes: number | null | undefined): { days: string, hours: string } {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0) return { days: '', hours: '' }
  const perDay = dayMinutes.value
  const days = Math.floor(minutes / perDay)
  // 半小时为一格：0.5 小时 = 30 分钟。规则扣减本身就是 0.5 小时粒度，吸附后不丢信息。
  const restHours = Math.round(((minutes - days * perDay) / 60) * 2) / 2
  // 余数吸附后刚好满一天（如 479 分钟 → 8 小时），进位一天，避免出现「19 天 8 小时」
  if (restHours >= dayHours.value) return { days: String(days + 1), hours: '0' }
  return { days: String(days), hours: String(restHours) }
}

/** 「天 / 小时」两个下拉 → 分钟。任一为空且另一个也为空时返回 null（0 是有效值）。 */
function joinActual(days: string, hours: string): number | null {
  const dayPart = String(days ?? '').trim()
  const hourPart = String(hours ?? '').trim()
  if (!dayPart && !hourPart) return null
  const dayNumber = dayPart ? Number(dayPart) : 0
  const hourNumber = hourPart ? Number(hourPart) : 0
  if (!Number.isInteger(dayNumber) || dayNumber < 0) return null
  if (!Number.isFinite(hourNumber) || hourNumber < 0) return null
  return Math.round(dayNumber * dayMinutes.value + hourNumber * 60)
}

/** 只读展示：「19 天 4 小时」，整天时省略小时部分。 */
function formatActual(minutes: number | null | undefined) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes < 0) return '—'
  const { days, hours } = splitActual(minutes)
  if (Number(hours) === 0) return `${days} 天`
  return `${days} 天 ${hours} 小时`
}

function makeDraft(row: AttendanceLedger['rows'][number]): LedgerDraft {
  // 待确认行用系统建议值预填：用户点开就能看到自动算出来的结果，改不改都行。
  const actual = row.confirmationState === 'pending' ? row.suggestedActualMinutes ?? null : effectiveActualMinutes(row)
  return {
    actualMinutes: actual === null ? '' : String(actual),
    confirmationState: row.confirmationState === 'pending' ? '' : row.confirmationState,
    note: row.note ?? '',
  }
}

function isRowDirty(row: AttendanceLedger['rows'][number]) {
  const draft = drafts[row.employeeId]
  if (!draft) return false
  const expectedState = row.confirmationState === 'pending' ? '' : row.confirmationState
  // 与「生效值」比较：预填的系统建议值不算修改，否则一进页面就显示成有未保存修改
  const expectedMinutes = row.confirmationState === 'pending' ? row.suggestedActualMinutes ?? '' : effectiveActualMinutes(row) ?? ''
  return draft.confirmationState !== expectedState || Number(draft.actualMinutes || 0) !== Number(expectedMinutes || 0) || draft.note.trim() !== (row.note ?? '').trim()
}

function sumRecordMinutes(values: Record<string, number> | undefined) {
  return Object.values(values ?? {}).reduce((sum, minutes) => sum + (Number(minutes) || 0), 0)
}

function totalMinutes(
  field: 'expectedMinutes' | 'overtimeApprovedMinutes' | 'fieldworkApprovedMinutes' | 'outingApprovedMinutes',
) {
  const summaryValue = totals.value[field]
  if (typeof summaryValue === 'number') return summaryValue
  return rows.value.reduce((sum, row) => sum + (row[field] ?? 0), 0)
}

const totalLeaveMinutes = computed(() => {
  if (totals.value.leaveMinutesByType) return sumRecordMinutes(totals.value.leaveMinutesByType)
  return rows.value.reduce((sum, row) => sum + sumRecordMinutes(row.leaveMinutesByType), 0)
})
/** 加班合计逐行取「导入优先」：不能直接用 totals 里的已批口径，否则与行内展示对不上。 */
const totalOvertimeMinutes = computed(() => rows.value.reduce((sum, row) => sum + overtimeMinutesOf(row), 0))
const confirmedActualMinutes = computed(() => {
  const confirmedRows = rows.value.filter(row => row.confirmationState === 'confirmed' && row.actualMinutes !== null)
  if (!confirmedRows.length) return null
  return confirmedRows.reduce((sum, row) => sum + (row.actualMinutes ?? 0), 0)
})

function leaveBreakdown(values: Record<string, number>) {
  const details = Object.entries(values ?? {}).filter(([, minutes]) => minutes > 0)
  if (!details.length) return '—'
  return details.map(([type, minutes]) => `${leaveTypeLabels[type] ?? type} ${formatMinutes(minutes)}`).join(' · ')
}

/** 请假 / 已批加班 / 已批出差三列各一种颜色，进页面扫一眼就知道谁真有这几项。 */
const metricColors = {
  leave: 'font-medium text-rose-600 dark:text-rose-400',
  overtime: 'font-medium text-violet-600 dark:text-violet-400',
  fieldwork: 'font-medium text-sky-600 dark:text-sky-400',
  outing: 'font-medium text-teal-600 dark:text-teal-400',
} as const

/**
 * 有值时上色，0 与「—」保持灰色 —— 大部分行这三列都是 0，全部上色等于没上色，
 * 只有真有时长的那几行变彩色才一眼看得出来。
 */
function metricClass(kind: keyof typeof metricColors, minutes: number | null | undefined) {
  return Number(minutes) > 0 ? metricColors[kind] : 'text-muted-foreground'
}

/**
 * 已批加班的补偿方式（调休 / 加班费 / 无补偿）：**只列真有时长的项**，没有的项不出现，
 * 免得又回到「调休 0 小时 · 加班费 0 小时」那种每行都写着零的样子。
 */
function overtimeMethodLabel(row: AttendanceLedger['rows'][number]) {
  return [
    ['调休', row.overtimeCompTimeMinutes],
    ['加班费', row.overtimePayMinutes],
    ['无补偿', row.overtimeUncompensatedMinutes],
  ].filter(([, minutes]) => Number(minutes) > 0)
    .map(([label, minutes]) => `${label} ${formatMinutes(Number(minutes))}`)
    .join(' · ')
}

/**
 * 导入的加班合计（分钟）：三列都没导入过才是 null —— 那时沿用已批申请单。
 * 只要导入过，加班就以导入值为准（用户 2026-12-09 要求）。
 */
function importedOvertimeMinutes(row: AttendanceLedger['rows'][number]) {
  const parts = [row.importOvertimeWeekdayMinutes, row.importOvertimeSaturdayMinutes, row.importOvertimeSundayMinutes]
    .map(value => (typeof value === 'number' ? value : null))
  if (parts.every(value => value === null)) return null
  return parts.reduce<number>((sum, value) => sum + (value ?? 0), 0)
}

/** 这一行加班展示哪个值：有导入用导入，否则用已批申请单。 */
function overtimeMinutesOf(row: AttendanceLedger['rows'][number]) {
  return importedOvertimeMinutes(row) ?? row.overtimeApprovedMinutes ?? 0
}

/** 导入的加班与已批申请单不一致：把审批口径标黄摆出来，由人判断。 */
function overtimeConflict(row: AttendanceLedger['rows'][number]) {
  const imported = importedOvertimeMinutes(row)
  return imported !== null && imported !== (row.overtimeApprovedMinutes ?? 0)
}

/** 导入的请假与已批申请单不一致：只提示，实到与旷工仍按申请单算。 */
function leaveConflict(row: AttendanceLedger['rows'][number]) {
  return typeof row.importLeaveMinutes === 'number' && row.importLeaveMinutes !== sumRecordMinutes(row.leaveMinutesByType)
}

/**
 * 还没批完的请假提示一句：能算出时长就带时长；算不出来（未按天分摊）只说有事没批完。
 * 没有待审批请假时返回空串，界面上不多一行字。
 */
function pendingLeaveLabel(row: AttendanceLedger['rows'][number]) {
  if (row.pendingLeaveMinutes) return `待审批 ${formatMinutes(row.pendingLeaveMinutes)}`
  return row.pendingLeaveUnreconciled ? '待审批请假（未按天分摊）' : ''
}

function showError(error: unknown) {
  const value = error as { response?: { data?: { message?: string, error?: string } }, message?: string }
  toast.error(value?.response?.data?.message || value?.response?.data?.error || value?.message || '操作失败')
}

function checkResponse<T>(response: { ok?: boolean, error?: string, data?: T }, fallback: string) {
  if (response.ok === false) throw new Error(response.error || fallback)
  if (response.data === undefined) throw new Error(fallback)
  return response.data
}

async function loadLedger() {
  if (!/^\d{4}-\d{2}$/.test(month.value)) return
  const requestId = ++loadRequestId
  loading.value = true
  ledger.value = null
  loadError.value = false
  calendarError.value = ''
  try {
    const response = await getAttendanceLedger(month.value, scope.value)
    const data = checkResponse(response, '读取考勤台账失败')
    if (requestId !== loadRequestId) return
    ledger.value = data
    editingEmployeeId.value = null
    for (const key of Object.keys(drafts)) delete drafts[key]
    for (const row of data.rows) drafts[row.employeeId] = makeDraft(row)
  }
  catch (error) {
    if (requestId !== loadRequestId) return
    calendarError.value = unconfirmedCalendarMessage(error)
    if (!calendarError.value) { loadError.value = true; showError(error) }
  }
  finally { if (requestId === loadRequestId) loading.value = false }
}

function onConfirmationChange(employeeId: string) {
  if (drafts[employeeId]?.confirmationState === 'no_basis') drafts[employeeId].actualMinutes = ''
}

function isRowEditing(row: AttendanceLedger['rows'][number]) {
  return canManage.value && !isClosed.value && editingEmployeeId.value === row.employeeId
}

/** 「天」「小时」任一下拉变化 → 换算成分钟写回 draft。 */
function onActualPartChange(row: AttendanceLedger['rows'][number], part: 'days' | 'hours', value: unknown) {
  const draft = drafts[row.employeeId]
  if (!draft) return
  const current = splitActual(draft.actualMinutes === '' ? null : Number(draft.actualMinutes))
  const minutes = joinActual(part === 'days' ? String(value ?? '') : current.days, part === 'hours' ? String(value ?? '') : current.hours)
  // 两个都空才清空；只选了一个也保留（0 是有效值）
  draft.actualMinutes = minutes === null ? '' : String(minutes)
}

function startEditRow(row: AttendanceLedger['rows'][number]) {
  if (editingEmployeeId.value === row.employeeId) return
  if (hasUnsavedChanges.value) {
    toast.error('请先保存当前修改')
    return
  }
  drafts[row.employeeId] = makeDraft(row)
  editingEmployeeId.value = row.employeeId
}

function stopEditRow() {
  editingEmployeeId.value = null
}

function cancelEditRow(row: AttendanceLedger['rows'][number]) {
  drafts[row.employeeId] = makeDraft(row)
  stopEditRow()
}

async function confirmRow(row: AttendanceLedger['rows'][number]) {
  if (!isRowDirty(row)) { stopEditRow(); return }
  if (await saveRow(row)) stopEditRow()
}

async function saveRow(row: AttendanceLedger['rows'][number]) {
  const draft = drafts[row.employeeId]
  if (!draft || hasSavingEmployees.value) return false
  const submittedDraft = { ...draft }
  // 未启用「确认状态」时没有状态下拉：填了实到按已确认保存，清空则回到待确认
  if (!confirmationEnabled.value) {
    submittedDraft.confirmationState = submittedDraft.actualMinutes === '' ? '' : 'confirmed'
  }
  const minutes = Number(submittedDraft.actualMinutes)
  let actualMinutes: number | null = null
  if (submittedDraft.confirmationState === 'confirmed') {
    if (submittedDraft.actualMinutes === '' || !Number.isInteger(minutes) || minutes < 0) {
      toast.error(`请填写有效的实到天数与小时（1 天 = ${dayHours.value} 小时）`)
      return false
    }
    actualMinutes = minutes
  }
  else if (submittedDraft.confirmationState === 'no_basis') {
    if (!submittedDraft.note.trim()) {
      toast.error('无考勤依据时请填写原因')
      return false
    }
  }
  // 退回「待确认」是合法操作：清空实到，等重新确认（不能当成「没选状态」打回）
  else if (submittedDraft.confirmationState !== '') {
    toast.error('请选择确认状态')
    return false
  }

  savingEmployeeIds.value.add(row.employeeId)
  try {
    // 直接采用系统建议值 → 记 auto（以后导入/日历变化会跟着重算）；改成别的值 → 记 manual，不再被覆盖
    const suggested = row.suggestedActualMinutes ?? null
    const keepSuggestion = submittedDraft.confirmationState === 'confirmed' && !row.actualMinutesIsManual && suggested !== null && actualMinutes === suggested
    const response = await saveAttendanceLedgerEntry(row.employeeId, month.value, {
      actualMinutes,
      // 空串 = 用户选了「待确认」，按 pending 提交
      confirmationState: submittedDraft.confirmationState || 'pending',
      note: submittedDraft.note.trim(),
      version: ledger.value?.version ?? 0,
      actualMinutesSource: keepSuggestion ? 'auto' : 'manual',
    })
    if (response.ok === false) throw new Error(typeof response.error === 'string' ? response.error : '保存考勤失败')
    const saved = response.data
    if (!saved?.row || typeof saved.version !== 'number') throw new Error('保存结果不完整，请刷新台账后重试')
    Object.assign(row, saved.row)
    // 保存接口回的是库里的原始行，这里补上建议值与「是否人工」，否则本行会立刻显示成有未保存修改
    row.actualMinutesIsManual = saved.row.actualMinutesSource !== 'auto'
    if (saved.row.actualMinutesSource === 'auto') row.suggestedActualMinutes = saved.row.actualMinutes
    if (ledger.value) ledger.value.version = saved.version
    toast.success('已保存')
    return true
  }
  catch (error) { showError(error); return false }
  finally { savingEmployeeIds.value.delete(row.employeeId) }
}

function openLedgerAction(action: 'close' | 'reopen') {
  ledgerAction.value = action
  actionReason.value = ''
  actionDialogOpen.value = true
}

async function submitLedgerAction() {
  const reason = actionReason.value.trim()
  if (ledgerAction.value === 'reopen' && !reason) {
    toast.error('请填写重新开启原因')
    return
  }
  actionBusy.value = true
  try {
    const response = ledgerAction.value === 'close'
      ? await closeAttendanceLedger(month.value, ledger.value?.version ?? 0)
      : await reopenAttendanceLedger(month.value, ledger.value?.version ?? 0, reason)
    if (response.ok === false) throw new Error(typeof response.error === 'string' ? response.error : (ledgerAction.value === 'close' ? '结账失败' : '重新开启失败'))
    toast.success(ledgerAction.value === 'close' ? '本月台账已结账' : '本月台账已重新开启')
    actionDialogOpen.value = false
    await loadLedger()
  }
  catch (error) { showError(error) }
  finally { actionBusy.value = false }
}

watch(month, (nextMonth, previousMonth) => {
  if (ledger.value?.month === nextMonth) return
  if (hasUnsavedChanges.value) {
    month.value = previousMonth
    toast.error('请先保存当前修改')
    return
  }
  void loadLedger()
})
watch(scope, (nextScope, previousScope) => {
  if (hasUnsavedChanges.value) {
    scope.value = previousScope
    toast.error('请先保存当前修改')
    return
  }
  void loadLedger()
})
onMounted(() => { if (activeView.value === 'detail') void loadLedger() })
</script>

<template>
  <main class="space-y-4 p-4 md:p-0">
    <!-- 标题在顶部面包屑里；这一行只放视图切换与台账操作 -->
    <div class="flex flex-wrap items-center justify-between gap-3 border-b pb-2">
      <div class="flex flex-wrap items-center gap-2">
        <nav class="flex items-center gap-1 text-xs">
          <button type="button" class="rounded-md px-3 py-1.5 font-medium transition-colors" :class="activeView === 'detail' ? 'bg-primary/10 text-primary font-semibold' : 'text-muted-foreground hover:bg-muted'" :aria-pressed="activeView === 'detail'" @click="selectView('detail')">明细台账</button>
          <button type="button" class="rounded-md px-3 py-1.5 font-medium transition-colors" :class="activeView === 'stats' ? 'bg-primary/10 text-primary font-semibold' : 'text-muted-foreground hover:bg-muted'" :aria-pressed="activeView === 'stats'" @click="selectView('stats')">统计汇总</button>
        </nav>
        <Badge v-if="ledger" variant="outline" :class="isClosed ? '' : 'text-amber-700 dark:text-amber-400'">{{ isClosed ? '已结账' : '开放中' }}</Badge>
      </div>
      <div v-if="!isMobile" v-show="activeView === 'detail'" class="flex flex-wrap items-center gap-2">
        <!-- 只有单一范围时才需要这行文字，可选范围时下拉框本身就写着当前范围 -->
        <span v-if="scopeOptions.length <= 1" class="text-xs text-muted-foreground">{{ scopeLabel }}范围</span>
        <label v-if="scopeOptions.length > 1" class="sr-only" for="ledger-scope">台账范围</label>
        <Select v-if="scopeOptions.length > 1" v-model="scope" :disabled="loading || hasSavingEmployees || actionBusy">
          <SelectTrigger id="ledger-scope" aria-label="台账范围"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem v-for="option in scopeOptions" :key="option" :value="option">{{ ({ mine: '本人', team: '团队', company: '全公司' } as Record<string, string>)[option] }}</SelectItem></SelectContent>
        </Select>
        <div class="w-40"><MonthPicker v-model="month" placeholder="选择考勤月份" class="h-9" :disabled="loading || hasSavingEmployees || actionBusy" /></div>
        <Button variant="ghost" size="icon" class="size-8" aria-label="刷新台账" :disabled="loading || hasUnsavedChanges" title="刷新会放弃未保存修改" @click="loadLedger"><RefreshCw class="size-4" /></Button>
        <!-- 「统计」是一个下拉：月统计看当月，年统计看同一年并按人展开逐月明细 -->
        <DropdownMenu>
          <DropdownMenuTrigger as-child>
            <Button variant="outline" size="sm"><BarChart3 class="mr-1.5 size-4" />统计<ChevronDown class="ml-1 size-3.5" /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem @select="openStats('month')">月统计</DropdownMenuItem>
            <DropdownMenuItem @select="openStats('year')">年统计</DropdownMenuItem>
            <DropdownMenuItem @select="logOpen = true">考勤日志</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button v-if="canManage && !isClosed" variant="outline" size="sm" :disabled="loading || hasUnsavedChanges" title="按整月替换导入迟到、早退、无打卡记录与备注；实到分钟仍需人工确认" @click="importOpen = true"><Upload class="mr-1.5 size-4" />导入考勤</Button>
        <span v-if="closeHint" class="text-xs text-muted-foreground">{{ closeHint }}</span>
        <Button v-if="canManage && isClosed" variant="outline" size="sm" @click="openLedgerAction('reopen')"><UnlockKeyhole class="mr-1.5 size-4" />重新开启</Button>
        <Button v-else-if="canManage" size="sm" :disabled="!ledger || isClosed || !closeReady || hasUnsavedChanges || loading" @click="openLedgerAction('close')"><LockKeyhole class="mr-1.5 size-4" />结账</Button>
      </div>
    </div>

    <!-- 移动端：粘顶一行（月份 / 范围 / 刷新），台账操作另起一行；桌面端工具栏标记不动 -->
    <template v-if="isMobile && activeView === 'detail'">
      <div class="sticky top-0 z-10 -mx-4 flex items-center gap-2 bg-background px-4 py-2">
        <div class="min-w-0 flex-1"><MonthPicker v-model="month" placeholder="选择考勤月份" class="h-9" :disabled="loading || hasSavingEmployees || actionBusy" /></div>
        <Select v-if="scopeOptions.length > 1" v-model="scope" :disabled="loading || hasSavingEmployees || actionBusy">
          <SelectTrigger class="w-24 shrink-0" aria-label="台账范围"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem v-for="option in scopeOptions" :key="option" :value="option">{{ ({ mine: '本人', team: '团队', company: '全公司' } as Record<string, string>)[option] }}</SelectItem></SelectContent>
        </Select>
        <span v-else class="shrink-0 text-xs text-muted-foreground">{{ scopeLabel }}</span>
        <Button variant="ghost" size="icon" class="size-8 shrink-0" aria-label="刷新台账" :disabled="loading || hasUnsavedChanges" title="刷新会放弃未保存修改" @click="loadLedger"><RefreshCw class="size-4" /></Button>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <DropdownMenu>
          <DropdownMenuTrigger as-child>
            <Button variant="outline" size="sm"><BarChart3 class="mr-1.5 size-4" />统计<ChevronDown class="ml-1 size-3.5" /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuItem @select="openStats('month')">月统计</DropdownMenuItem>
            <DropdownMenuItem @select="openStats('year')">年统计</DropdownMenuItem>
            <DropdownMenuItem @select="logOpen = true">考勤日志</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <template v-if="canManage">
        <Button v-if="!isClosed" variant="outline" size="sm" :disabled="loading || hasUnsavedChanges" title="按整月替换导入迟到、早退、无打卡记录与备注" @click="importOpen = true"><Upload class="mr-1.5 size-4" />导入考勤</Button>
        <Button v-if="isClosed" variant="outline" size="sm" @click="openLedgerAction('reopen')"><UnlockKeyhole class="mr-1.5 size-4" />重新开启</Button>
        <Button v-else size="sm" :disabled="!ledger || !closeReady || hasUnsavedChanges || loading" @click="openLedgerAction('close')"><LockKeyhole class="mr-1.5 size-4" />结账</Button>
        <span v-if="closeHint" class="min-w-0 truncate text-xs text-muted-foreground">{{ closeHint }}</span>
        </template>
      </div>
    </template>

    <LedgerStatistics v-if="statsMounted" v-show="activeView === 'stats'" />

    <div v-show="activeView === 'detail'" class="space-y-4">

    <div v-if="loading && !ledger" class="rounded-md border py-16 text-center text-sm text-muted-foreground">加载中…</div>
    <div v-else-if="calendarError" class="rounded-md border px-4 py-12 text-center">
      <p class="text-sm font-medium">{{ calendarError }}</p>
      <p class="mt-2 text-xs text-muted-foreground">确认日历后，才能准确计算本月应出勤时长。</p>
      <Button v-if="canManage" as-child size="sm" variant="outline" class="mt-4"><router-link to="/attendance/settings?tab=calendar">去确认工作日历</router-link></Button>
      <p v-else class="mt-3 text-xs text-muted-foreground">请联系考勤管理员处理。</p>
    </div>
    <div v-else-if="loadError" class="rounded-md border py-12 text-center"><p class="text-sm text-destructive">台账读取失败，请稍后重试。</p><Button class="mt-3" size="sm" variant="outline" @click="loadLedger">重试</Button></div>
    <div v-else-if="!ledger" class="rounded-md border py-16 text-center text-sm text-muted-foreground">暂无台账</div>
    <template v-else>
      <section class="grid grid-cols-2 gap-x-5 gap-y-3 border-y py-3 sm:grid-cols-3" :class="confirmationEnabled ? 'lg:grid-cols-7' : 'lg:grid-cols-5'">
        <div><div class="text-xs text-muted-foreground">应出勤</div><div class="mt-1 text-sm font-medium tabular-nums">{{ formatMinutes(totalMinutes('expectedMinutes')) }}</div></div>
        <div><div class="text-xs text-muted-foreground">请假</div><div class="mt-1 text-sm tabular-nums" :class="metricClass('leave', totalLeaveMinutes)">{{ formatMinutes(totalLeaveMinutes) }}</div></div>
        <div><div class="text-xs text-muted-foreground">加班时长</div><div class="mt-1 text-sm tabular-nums" :class="metricClass('overtime', totalOvertimeMinutes)">{{ formatMinutes(totalOvertimeMinutes) }}</div></div>
        <div><div class="text-xs text-muted-foreground">已批出差时长</div><div class="mt-1 text-sm tabular-nums" :class="metricClass('fieldwork', totalMinutes('fieldworkApprovedMinutes'))">{{ formatMinutes(totalMinutes('fieldworkApprovedMinutes')) }}</div></div>
        <div><div class="text-xs text-muted-foreground">已批外勤时长</div><div class="mt-1 text-sm tabular-nums" :class="metricClass('outing', totalMinutes('outingApprovedMinutes'))">{{ formatMinutes(totalMinutes('outingApprovedMinutes')) }}</div></div>
        <template v-if="confirmationEnabled">
          <div><div class="text-xs text-muted-foreground">已确认实到</div><div class="mt-1 text-sm font-medium tabular-nums">{{ formatMinutes(confirmedActualMinutes) }}</div></div>
          <div><div class="text-xs text-muted-foreground">待确认</div><div class="mt-1 text-sm font-medium tabular-nums">{{ pendingCount }} 人</div></div>
        </template>
      </section>

      <div v-if="!isMobile" class="overflow-x-auto rounded-md border bg-background">
        <Table class="min-w-[1080px]">
          <TableHeader>
            <TableRow>
              <TableHead class="sticky left-0 z-10 w-48 bg-muted">员工</TableHead>
              <TableHead class="w-24 text-right">应出勤</TableHead>
              <TableHead class="min-w-36">请假</TableHead>
              <TableHead class="w-40">已批加班</TableHead>
              <TableHead class="w-32">已批出差</TableHead>
              <TableHead class="w-32">已批外勤</TableHead>
              <TableHead class="min-w-36">考勤记录（导入）</TableHead>
              <TableHead class="w-40">实到（天/小时）</TableHead>
              <TableHead v-if="confirmationEnabled" class="w-28">确认状态</TableHead>
              <TableHead class="min-w-40">说明</TableHead>
              <TableHead class="w-24 text-right">操作</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow v-if="loading"><TableCell :colspan="confirmationEnabled ? 11 : 10" class="h-20 text-center text-muted-foreground">加载中…</TableCell></TableRow>
            <TableRow v-else-if="!rows.length"><TableCell :colspan="confirmationEnabled ? 11 : 10" class="h-20 text-center text-muted-foreground">本月暂无考勤记录</TableCell></TableRow>
            <TableRow v-for="row in rows" :key="row.employeeId">
              <TableCell class="sticky left-0 z-[1] bg-background">
                <div class="font-medium">{{ row.name }}</div>
                <div v-if="row.department" class="text-xs text-muted-foreground">{{ row.department }}</div>
              </TableCell>
              <TableCell class="text-right tabular-nums">{{ formatMinutes(row.expectedMinutes) }}</TableCell>
              <TableCell class="whitespace-normal text-xs text-muted-foreground"><span v-if="row.requiresLeaveReconciliation" class="mb-1 block text-amber-700 dark:text-amber-400">请假分配待核对</span><span :class="metricClass('leave', sumRecordMinutes(row.leaveMinutesByType))">{{ leaveBreakdown(row.leaveMinutesByType) }}</span><div v-if="typeof row.importLeaveMinutes === 'number'" class="tabular-nums" :class="leaveConflict(row) ? 'text-amber-700 dark:text-amber-400' : ''">导入 {{ formatMinutes(row.importLeaveMinutes) }}</div><div v-if="pendingLeaveLabel(row)" class="tabular-nums">{{ pendingLeaveLabel(row) }}</div></TableCell>
              <TableCell class="whitespace-normal text-xs tabular-nums">
                <div :class="metricClass('overtime', overtimeMinutesOf(row))">{{ importedOvertimeMinutes(row) === null ? '已批' : '导入' }} {{ formatMinutes(overtimeMinutesOf(row)) }}</div>
                <div v-if="importedOvertimeMinutes(row) !== null" :class="overtimeConflict(row) ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'">已批 {{ formatMinutes(row.overtimeApprovedMinutes) }}</div>
                <div v-if="overtimeMethodLabel(row)" class="text-muted-foreground">{{ overtimeMethodLabel(row) }}</div>
                <div v-if="row.pendingOvertimeMinutes" class="text-muted-foreground">待审批 {{ formatMinutes(row.pendingOvertimeMinutes) }}</div>
              </TableCell>
              <TableCell class="text-xs tabular-nums">
                <div :class="metricClass('fieldwork', row.fieldworkApprovedMinutes)">已批 {{ formatMinutes(row.fieldworkApprovedMinutes) }}</div>
                <div v-if="row.pendingFieldworkMinutes" class="text-muted-foreground">待审批 {{ formatMinutes(row.pendingFieldworkMinutes) }}</div>
              </TableCell>
              <TableCell class="text-xs tabular-nums">
                <div :class="metricClass('outing', row.outingApprovedMinutes)">已批 {{ formatMinutes(row.outingApprovedMinutes) }}</div>
                <div v-if="row.pendingOutingMinutes" class="text-muted-foreground">待审批 {{ formatMinutes(row.pendingOutingMinutes) }}</div>
              </TableCell>
              <TableCell class="whitespace-normal text-xs">
                <template v-if="row.importedAt">
                  <div class="tabular-nums">
                    迟到 {{ countLabel(row.lateTotal) }}<span class="text-muted-foreground">（≤10 {{ countLabel(row.lateWithin10) }} · >10 {{ countLabel(row.lateOver10) }}）</span>
                  </div>
                  <div class="tabular-nums">早退 {{ countLabel(row.earlyLeave) }}</div>
                  <div class="tabular-nums">无打卡 {{ countLabel(row.noClockRecord) }}</div>
                  <div v-if="row.importNote" class="text-muted-foreground">{{ row.importNote }}</div>
                </template>
                <span v-else class="text-muted-foreground">—</span>
              </TableCell>
              <TableCell class="tabular-nums">
                <!--
                  编辑态是「天 / 小时」两行：两个下拉 + 单位原来并排要占 ~194px，超过本列 160px 的宽度，
                  整行会被撑宽，横向滚动条一出来保存/取消图标就被挤出可视区。分两行后最宽只有 ~100px，
                  编辑与只读两种状态宽度一致，不再出现滚动条。
                -->
                <div v-if="isRowEditing(row)" class="space-y-1">
                  <div class="flex items-center gap-1">
                    <Select
                      :model-value="splitActual(drafts[row.employeeId].actualMinutes === '' ? null : Number(drafts[row.employeeId].actualMinutes)).days"
                      :disabled="drafts[row.employeeId].confirmationState === 'no_basis'"
                      @update:model-value="value => onActualPartChange(row, 'days', value)"
                    >
                      <SelectTrigger size="sm" class="h-8 w-[4.5rem] text-xs tabular-nums" :aria-label="`${row.name}实到天数`" :title="row.actualMinutesIsManual ? '' : row.suggestedActualNote">
                        <SelectValue placeholder="天" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem v-for="option in dayOptions" :key="option" :value="option">{{ option }}</SelectItem>
                      </SelectContent>
                    </Select>
                    <span class="text-xs text-muted-foreground">天</span>
                  </div>
                  <div class="flex items-center gap-1">
                    <Select
                      :model-value="splitActual(drafts[row.employeeId].actualMinutes === '' ? null : Number(drafts[row.employeeId].actualMinutes)).hours"
                      :disabled="drafts[row.employeeId].confirmationState === 'no_basis'"
                      @update:model-value="value => onActualPartChange(row, 'hours', value)"
                    >
                      <SelectTrigger size="sm" class="h-8 w-[4.5rem] text-xs tabular-nums" :aria-label="`${row.name}实到小时`" :title="row.actualMinutesIsManual ? '' : row.suggestedActualNote">
                        <SelectValue placeholder="小时" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem v-for="option in hourOptions" :key="option" :value="option">{{ option }}</SelectItem>
                      </SelectContent>
                    </Select>
                    <span class="text-xs text-muted-foreground">小时</span>
                  </div>
                </div>
                <span v-else>{{ formatActual(effectiveActualMinutes(row)) }}</span>
                <!-- 建议值只算不写库：把算出来的数直接显示出来，并标明是本月自动算的；完整计算过程在提示里 -->
                <div v-if="!isRowEditing(row) && !row.actualMinutesIsManual && row.suggestedActualMinutes !== null && row.suggestedActualMinutes !== undefined" class="text-[11px] text-muted-foreground" :title="row.suggestedActualNote">本月 {{ formatActual(row.suggestedActualMinutes) }}</div>
                <div v-else-if="!isRowEditing(row) && !row.actualMinutesIsManual && row.suggestedActualNote" class="text-[11px] text-muted-foreground" :title="row.suggestedActualNote">本月</div>
              </TableCell>
              <TableCell v-if="confirmationEnabled">
                <Select v-if="isRowEditing(row)" :model-value="drafts[row.employeeId].confirmationState || '__pending__'" @update:model-value="value => { drafts[row.employeeId].confirmationState = value == null || value === '__pending__' ? '' : String(value) as LedgerDraft['confirmationState']; onConfirmationChange(row.employeeId) }">
                  <SelectTrigger size="sm" class="w-full text-xs" :aria-label="`${row.name}确认状态`"><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem value="__pending__">待确认</SelectItem><SelectItem value="confirmed">已确认</SelectItem><SelectItem value="no_basis">无依据</SelectItem></SelectContent>
                </Select>
                <Badge v-else variant="outline" :class="row.confirmationState === 'pending' ? 'text-amber-700 dark:text-amber-400' : ''">{{ row.confirmationState === 'confirmed' ? '已确认' : row.confirmationState === 'no_basis' ? '无依据' : '待确认' }}</Badge>
              </TableCell>
              <TableCell>
                <Textarea v-if="isRowEditing(row)" v-model="drafts[row.employeeId].note" rows="1" class="min-h-8 resize-y text-xs" :aria-label="`${row.name}考勤说明`" :placeholder="drafts[row.employeeId].confirmationState === 'no_basis' ? '填写无依据原因' : '说明（选填）'" />
                <span v-else class="whitespace-normal break-words text-xs text-muted-foreground">{{ row.note || '—' }}</span>
                <!-- 申述的核减与待审说明放在备注里：只读派生说明，不写进备注字段 -->
                <span v-if="row.appealOffsetLabel" class="mt-1 block whitespace-normal break-words text-[11px] text-muted-foreground">{{ row.appealOffsetLabel }}</span>
                <span v-if="row.appealPendingCount" class="mt-1 block text-[11px] text-muted-foreground">有 {{ row.appealPendingCount }} 条考勤申述待审批</span>
              </TableCell>
              <TableCell class="text-right">
                <template v-if="isRowEditing(row)">
                  <Button size="sm" variant="ghost" class="h-8 w-7 px-0" :disabled="hasSavingEmployees" :aria-label="`取消编辑${row.name}考勤`" title="放弃修改" @click="cancelEditRow(row)"><X class="size-4" /></Button>
                  <Button size="sm" variant="ghost" class="h-8 w-7 px-0" :disabled="hasSavingEmployees" :aria-label="`保存${row.name}考勤`" title="保存本行" @click="confirmRow(row)"><Check class="size-4" /></Button>
                </template>
                <template v-else>
                  <Button size="sm" variant="ghost" class="h-8 w-7 px-0" :aria-label="`查看${row.name}考勤明细`" title="申请与导入记录明细" @click="openDetail(row)"><List class="size-4" /></Button>
                  <Button v-if="canManage && !isClosed" size="sm" variant="ghost" class="h-8 w-7 px-0" :aria-label="`编辑${row.name}考勤`" title="编辑实到与说明" @click="startEditRow(row)"><Pencil class="size-4" /></Button>
                </template>
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>

      <!-- 移动端：每人一张卡，编辑沿用同一份 draft -->
      <div v-else class="space-y-2">
        <p v-if="loading" class="rounded-md border py-10 text-center text-sm text-muted-foreground">加载中…</p>
        <p v-else-if="!rows.length" class="rounded-md border py-10 text-center text-sm text-muted-foreground">本月暂无考勤记录</p>
        <template v-else>
          <div v-for="row in rows" :key="row.employeeId" class="rounded-md border bg-background">
            <div class="flex items-start justify-between gap-2 px-3 pt-2.5">
              <div class="min-w-0">
                <div class="truncate text-sm font-medium">{{ row.name }}</div>
                <div v-if="row.department" class="mt-0.5 truncate text-xs text-muted-foreground">{{ row.department }}</div>
              </div>
              <Badge v-if="confirmationEnabled" variant="outline" class="shrink-0" :class="row.confirmationState === 'pending' ? 'text-amber-700 dark:text-amber-400' : ''">{{ row.confirmationState === 'confirmed' ? '已确认' : row.confirmationState === 'no_basis' ? '无依据' : '待确认' }}</Badge>
            </div>

            <div class="mt-2 grid grid-cols-2 gap-x-4 gap-y-2 border-t px-3 py-2.5">
              <div><div class="text-xs text-muted-foreground">应出勤</div><div class="mt-0.5 text-sm font-medium tabular-nums">{{ formatMinutes(row.expectedMinutes) }}</div></div>
              <div>
                <div class="text-xs text-muted-foreground">实到</div>
                <div v-if="isRowEditing(row)" class="mt-0.5 flex items-center gap-1">
                  <Select
                    :model-value="splitActual(drafts[row.employeeId].actualMinutes === '' ? null : Number(drafts[row.employeeId].actualMinutes)).days"
                    :disabled="drafts[row.employeeId].confirmationState === 'no_basis'"
                    @update:model-value="value => onActualPartChange(row, 'days', value)"
                  >
                    <SelectTrigger size="sm" class="h-8 w-full text-xs tabular-nums" :aria-label="`${row.name}实到天数`" :title="row.actualMinutesIsManual ? '' : row.suggestedActualNote">
                      <SelectValue placeholder="天" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem v-for="option in dayOptions" :key="option" :value="option">{{ option }}</SelectItem>
                    </SelectContent>
                  </Select>
                  <span class="shrink-0 text-xs text-muted-foreground">天</span>
                  <Select
                    :model-value="splitActual(drafts[row.employeeId].actualMinutes === '' ? null : Number(drafts[row.employeeId].actualMinutes)).hours"
                    :disabled="drafts[row.employeeId].confirmationState === 'no_basis'"
                    @update:model-value="value => onActualPartChange(row, 'hours', value)"
                  >
                    <SelectTrigger size="sm" class="h-8 w-full text-xs tabular-nums" :aria-label="`${row.name}实到小时`" :title="row.actualMinutesIsManual ? '' : row.suggestedActualNote">
                      <SelectValue placeholder="小时" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem v-for="option in hourOptions" :key="option" :value="option">{{ option }}</SelectItem>
                    </SelectContent>
                  </Select>
                  <span class="shrink-0 text-xs text-muted-foreground">小时</span>
                </div>
                <div v-else class="mt-0.5 text-sm font-medium tabular-nums">{{ formatActual(effectiveActualMinutes(row)) }}</div>
                <div v-if="!isRowEditing(row) && !row.actualMinutesIsManual && row.suggestedActualMinutes !== null && row.suggestedActualMinutes !== undefined" class="mt-0.5 text-[11px] text-muted-foreground" :title="row.suggestedActualNote">本月 {{ formatActual(row.suggestedActualMinutes) }}</div>
                <div v-else-if="!isRowEditing(row) && !row.actualMinutesIsManual && row.suggestedActualNote" class="mt-0.5 text-[11px] text-muted-foreground" :title="row.suggestedActualNote">本月</div>
              </div>
              <div><div class="text-xs text-muted-foreground">请假</div><div class="mt-0.5 text-sm tabular-nums" :class="metricClass('leave', sumRecordMinutes(row.leaveMinutesByType))">{{ formatMinutes(sumRecordMinutes(row.leaveMinutesByType)) }}</div><div v-if="typeof row.importLeaveMinutes === 'number'" class="text-[11px] tabular-nums" :class="leaveConflict(row) ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'">导入 {{ formatMinutes(row.importLeaveMinutes) }}</div></div>
              <div><div class="text-xs text-muted-foreground">加班</div><div class="mt-0.5 text-sm tabular-nums" :class="metricClass('overtime', overtimeMinutesOf(row))">{{ formatMinutes(overtimeMinutesOf(row)) }}</div><div v-if="importedOvertimeMinutes(row) !== null" class="text-[11px] tabular-nums" :class="overtimeConflict(row) ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'">已批 {{ formatMinutes(row.overtimeApprovedMinutes) }}</div></div>
              <div><div class="text-xs text-muted-foreground">已批出差</div><div class="mt-0.5 text-sm tabular-nums" :class="metricClass('fieldwork', row.fieldworkApprovedMinutes)">{{ formatMinutes(row.fieldworkApprovedMinutes) }}</div></div>
              <div><div class="text-xs text-muted-foreground">已批外勤</div><div class="mt-0.5 text-sm tabular-nums" :class="metricClass('outing', row.outingApprovedMinutes)">{{ formatMinutes(row.outingApprovedMinutes) }}</div></div>
            </div>

            <div v-if="leaveBreakdown(row.leaveMinutesByType) !== '—' || overtimeMethodLabel(row) || pendingLeaveLabel(row) || row.pendingOvertimeMinutes || row.pendingFieldworkMinutes || row.requiresLeaveReconciliation || row.importedAt" class="space-y-0.5 border-t px-3 py-2 text-xs text-muted-foreground">
              <div v-if="row.requiresLeaveReconciliation" class="text-amber-700 dark:text-amber-400">请假分配待核对</div>
              <div v-if="leaveBreakdown(row.leaveMinutesByType) !== '—'">{{ leaveBreakdown(row.leaveMinutesByType) }}</div>
              <div v-if="overtimeMethodLabel(row)">{{ overtimeMethodLabel(row) }}</div>
              <div v-if="pendingLeaveLabel(row)" class="tabular-nums">{{ pendingLeaveLabel(row) }}</div>
              <div v-if="row.pendingOvertimeMinutes" class="tabular-nums">加班待审批 {{ formatMinutes(row.pendingOvertimeMinutes) }}</div>
              <div v-if="row.pendingFieldworkMinutes" class="tabular-nums">出差待审批 {{ formatMinutes(row.pendingFieldworkMinutes) }}</div>
              <div v-if="row.importedAt" class="tabular-nums">导入 迟到 {{ countLabel(row.lateTotal) }}（≤10 {{ countLabel(row.lateWithin10) }} · >10 {{ countLabel(row.lateOver10) }}）· 早退 {{ countLabel(row.earlyLeave) }} · 无打卡 {{ countLabel(row.noClockRecord) }}</div>
              <div v-if="row.importedAt && row.importNote">{{ row.importNote }}</div>
            </div>

            <div v-if="isRowEditing(row)" class="space-y-1.5 border-t px-3 py-2.5">
              <template v-if="confirmationEnabled">
                <div class="text-xs text-muted-foreground">确认状态</div>
                <Select :model-value="drafts[row.employeeId].confirmationState || '__pending__'" @update:model-value="value => { drafts[row.employeeId].confirmationState = value == null || value === '__pending__' ? '' : String(value) as LedgerDraft['confirmationState']; onConfirmationChange(row.employeeId) }">
                  <SelectTrigger size="sm" class="w-full text-xs" :aria-label="`${row.name}确认状态`"><SelectValue /></SelectTrigger>
                  <SelectContent><SelectItem value="__pending__">待确认</SelectItem><SelectItem value="confirmed">已确认</SelectItem><SelectItem value="no_basis">无依据</SelectItem></SelectContent>
                </Select>
              </template>
              <Textarea v-model="drafts[row.employeeId].note" rows="2" class="min-h-8 resize-y text-xs" :aria-label="`${row.name}考勤说明`" :placeholder="drafts[row.employeeId].confirmationState === 'no_basis' ? '填写无依据原因' : '说明（选填）'" />
            </div>
            <div v-else-if="row.note || row.appealOffsetLabel || row.appealPendingCount" class="space-y-0.5 border-t px-3 py-2 text-xs text-muted-foreground">
              <div v-if="row.note" class="whitespace-normal break-words">{{ row.note }}</div>
              <div v-if="row.appealOffsetLabel" class="whitespace-normal break-words">{{ row.appealOffsetLabel }}</div>
              <div v-if="row.appealPendingCount" class="tabular-nums">有 {{ row.appealPendingCount }} 条考勤申述待审批</div>
            </div>

            <div class="flex items-center justify-end gap-2 border-t px-3 py-2">
              <template v-if="isRowEditing(row)">
                <Button size="sm" variant="ghost" :disabled="hasSavingEmployees" @click="cancelEditRow(row)">取消</Button>
                <Button size="sm" :disabled="hasSavingEmployees" @click="confirmRow(row)"><Check class="mr-1.5 size-4" />保存</Button>
              </template>
              <template v-else>
                <Button size="sm" variant="ghost" @click="openDetail(row)"><List class="mr-1.5 size-4" />明细</Button>
                <Button v-if="canManage && !isClosed" size="sm" variant="outline" @click="startEditRow(row)"><Pencil class="mr-1.5 size-4" />编辑</Button>
              </template>
            </div>
          </div>
        </template>
      </div>

      <p v-if="isClosed" class="text-xs text-muted-foreground">本月已结账，台账只读。</p>
      <p v-else-if="canManage && !isMobile" class="text-xs text-muted-foreground">
        <template v-if="confirmationEnabled">点行末「编辑」确认实到分钟与状态，点对勾保存；关闭月份前需确认每位员工的实到或填写无依据原因。实到按规则预填（应出勤 − 请假 − 迟到 / 早退 / 无打卡扣减），可直接采用或改成实际值，改过的不再被覆盖；</template>
        <template v-else>点行末「编辑」可以直接改实到与说明，点对勾保存（留空实到表示还没填）；</template>
        点行末「明细」可以看这个人当月做了哪些申请、导入了哪些迟到 / 早退 / 无打卡记录；已批准的考勤申述会先核减当天对应次数，核减说明写在备注里；加班、出差、外勤按已批准时长统计，还没批完的单独标「待审批」（外勤只做统计，不抵扣应出勤也不影响实到）。
      </p>
      <p v-else-if="!canManage" class="text-xs text-muted-foreground">
        <template v-if="confirmationEnabled">每人的实到确认与本月结账由<span class="font-medium text-foreground">公司主账号或考勤管理员</span>执行，其他角色只能查看；显示「待确认」是等他们确认，不需要你操作。</template>
        <template v-else>台账由<span class="font-medium text-foreground">公司主账号或考勤管理员</span>维护，其他角色只能查看；点行末「明细」可以看某个人当月的申请与导入记录。</template>
      </p>
    </template>
    </div>

    <AlertDialog v-model:open="actionDialogOpen">
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{{ ledgerAction === 'close' ? '结账本月台账' : '重新开启本月台账' }}</AlertDialogTitle>
          <AlertDialogDescription>{{ month }} · {{ ledgerAction === 'close' ? '结账后本月数据将只读。' : '重新开启后可继续更正台账。' }}</AlertDialogDescription>
        </AlertDialogHeader>
        <label v-if="ledgerAction === 'reopen'" for="ledger-action-reason" class="space-y-1.5 text-sm">
          <span>操作原因</span>
          <Textarea id="ledger-action-reason" v-model="actionReason" rows="3" aria-label="结账或重新开启原因" required />
        </label>
        <AlertDialogFooter>
          <AlertDialogCancel :disabled="actionBusy" @click="actionDialogOpen = false">取消</AlertDialogCancel>
          <Button :disabled="actionBusy || (ledgerAction === 'reopen' && !actionReason.trim())" @click="submitLedgerAction">{{ actionBusy ? '处理中…' : ledgerAction === 'close' ? '确认结账' : '确认开启' }}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>

    <LedgerImportDialog v-model:open="importOpen" :month="month" @imported="loadLedger" />

    <LedgerPersonStatsDialog v-model:open="statsOpen" :period="statsPeriod" :month="month" :scope="scope" />

    <LedgerAttendanceLogDialog v-model:open="logOpen" :month="month" :scope="scope" />

    <LedgerPersonDetailDialog
      v-model:open="detailOpen"
      :month="month"
      :scope="scope"
      :employee-id="detailTarget.employeeId"
      :employee-name="detailTarget.name"
    />
  </main>
</template>

<route lang="yaml">
meta:
  auth: true
  attendance: true
</route>
