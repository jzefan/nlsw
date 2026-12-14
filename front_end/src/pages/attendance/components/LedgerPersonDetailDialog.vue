<script setup lang="ts">
/**
 * 台账里每个人的「明细」：当月做了哪些申请（带日期）、导入的迟到/早退/无打卡次数、以及汇总口径。
 * 导入的记录本身是「当月次数」，没有具体日期，这里如实说明，不编造某一天。
 */
import { ref, watch } from 'vue'

import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { appealLabel, attendanceKindLabels, leaveTypeLabels } from '@/constants/attendance-labels'
import { getAttendancePersonDetail, type AttendanceLedgerImportDetailKey, type AttendanceLedgerScope, type AttendancePersonDetail } from '@/services/api/attendance.api'
import { formatMinutes } from '@/utils/payroll'

const props = defineProps<{
  month: string
  scope: AttendanceLedgerScope
  employeeId: string
  employeeName: string
}>()
const open = defineModel<boolean>('open', { default: false })

const loading = ref(false)
const failed = ref(false)
const detail = ref<AttendancePersonDetail | null>(null)
let requestId = 0

const statusLabels: Record<string, string> = {
  pending: '审批中',
  approved: '已通过',
  rejected: '已驳回',
  withdrawn: '已撤回',
  cancelled: '已取消',
}
const compensationLabels: Record<string, string> = { comp_time: '调休', overtime_pay: '加班费', none: '无补偿' }

function pad(value: number) {
  return String(value).padStart(2, '0')
}

function stamp(value: unknown) {
  if (typeof value !== 'string' || !value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return ''
  return new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(date)
}

/** 申请的时间：请假/加班/出差/外勤是起止时段，申述是「发生日期」。 */
function period(item: AttendancePersonDetail['requests'][number]) {
  if (item.type === 'appeal') return item.occurredOn || '—'
  if (!item.startAt || !item.endAt) return '—'
  return `${stamp(item.startAt)} 至 ${stamp(item.endAt)}`
}

/** 一条申请在台账口径里是什么内容：申述看类型，请假看假别，加班看补偿方式，出差/外勤看地点。 */
function content(item: AttendancePersonDetail['requests'][number]) {
  if (item.type === 'appeal') {
    return [appealLabel(item.appealType), item.reason].filter(Boolean).join(' · ') || '—'
  }
  const kind = attendanceKindLabels[item.type as keyof typeof attendanceKindLabels] ?? item.type
  const parts = [kind]
  if (item.type === 'leave' && item.leaveType) parts.push(leaveTypeLabels[item.leaveType] ?? item.leaveType)
  if (item.type === 'overtime' && item.compensation) parts.push(compensationLabels[item.compensation] ?? item.compensation)
  if (item.location) parts.push(`地点：${item.location}`)
  if (item.contact) parts.push(`对接：${item.contact}`)
  if (item.reason) parts.push(item.reason)
  return parts.join(' · ')
}

function countLabel(value: number | null | undefined) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '—'
}

/** 明细原文优先（「1+1+1+1」照原样显示），没有原文时才显示算出来的合计。 */
function countText(counts: AttendancePersonDetail['counts'], key: AttendanceLedgerImportDetailKey) {
  const raw = counts.importDetailTexts?.[key]
  if (raw) return raw
  if (key === 'importLeaveMinutes' || key.startsWith('importOvertime')) {
    return minutesLabel(counts[key as keyof AttendancePersonDetail['counts']] as number | null)
  }
  return countLabel(counts[key as 'lateWithin10'] as number | null)
}

function minutesLabel(value: number | null | undefined) {
  return typeof value === 'number' && Number.isFinite(value) ? formatMinutes(value) : '—'
}

/** 导入的加班按工作日 / 周六 / 周日分列展示；没导入过加班列时返回 null。 */
function importedOvertimeParts(counts: AttendancePersonDetail['counts']) {
  const parts = [
    ['工作日', 'importOvertimeWeekdayMinutes', counts.importOvertimeWeekdayMinutes],
    ['周六', 'importOvertimeSaturdayMinutes', counts.importOvertimeSaturdayMinutes],
    ['周日', 'importOvertimeSundayMinutes', counts.importOvertimeSundayMinutes],
  ].filter(([, , minutes]) => typeof minutes === 'number') as Array<[string, AttendanceLedgerImportDetailKey, number]>
  return parts.length ? parts.map(([label, key, minutes]) => `${label} ${counts.importDetailTexts?.[key] ?? formatMinutes(minutes)}`).join(' · ') : null
}

/** 导入的请假与已批申请单对不上：只提示，不改口径（实到与旷工仍按申请单算）。 */
function leaveConflict(detail: AttendancePersonDetail) {
  const imported = detail.counts.importLeaveMinutes
  return typeof imported === 'number' && imported !== detail.stats.leaveMinutes
}

/** 加班以导入为准；导入值与已批申请单不一致时把审批口径摆出来。 */
function overtimeConflict(detail: AttendancePersonDetail) {
  if (!importedOvertimeParts(detail.counts)) return false
  const imported = detail.stats.importedOvertimeMinutes
  return typeof imported === 'number' && imported !== (detail.stats.overtimeApprovedMinutes ?? 0)
}

function hours(minutes: number | null | undefined) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return '—'
  return `${Math.round((minutes / 60) * 10) / 10}`
}

function days(minutes: number | null | undefined) {
  const dayMinutes = detail.value?.dayMinutes || 480
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return '—'
  return `${Math.round((minutes / dayMinutes) * 100) / 100}`
}

async function load() {
  const request = ++requestId
  loading.value = true
  failed.value = false
  detail.value = null
  try {
    const response = await getAttendancePersonDetail(props.month, props.employeeId, props.scope)
    if (request !== requestId) return
    if (response.ok === false) throw new Error(typeof response.error === 'string' ? response.error : '读取考勤明细失败')
    detail.value = response.data ?? null
  }
  catch {
    if (request === requestId) failed.value = true
  }
  finally {
    if (request === requestId) loading.value = false
  }
}

watch(open, (value) => { if (value) void load() })
watch(() => [props.month, props.employeeId, props.scope], () => { if (open.value) void load() })
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-3xl">
      <DialogHeader>
        <DialogTitle>{{ employeeName }} · {{ month }}<span v-if="detail?.employee.department" class="ml-2 text-sm font-normal text-muted-foreground">{{ detail.employee.department }}</span></DialogTitle>
        <DialogDescription>当月申请与考勤记录；导入的迟到 / 早退 / 无打卡只到「次数」，没有具体日期；导入的请假与加班按分钟登记。</DialogDescription>
      </DialogHeader>

      <div v-if="loading" class="py-16 text-center text-sm text-muted-foreground">加载中…</div>
      <div v-else-if="failed" class="py-16 text-center text-sm text-destructive">明细读取失败，请稍后重试。</div>
      <div v-else-if="!detail" class="py-16 text-center text-sm text-muted-foreground">该月没有考勤明细</div>
      <div v-else class="max-h-[70vh] space-y-4 overflow-y-auto pr-1">
        <section class="grid grid-cols-2 gap-x-4 gap-y-2 rounded-md border px-3 py-2.5 text-xs sm:grid-cols-4">
          <div><div class="text-muted-foreground">应出勤</div><div class="mt-0.5 text-sm font-medium tabular-nums">{{ hours(detail.stats.expectedMinutes) }} 小时</div></div>
          <div><div class="text-muted-foreground">实际出勤</div><div class="mt-0.5 text-sm font-medium tabular-nums">{{ hours(detail.stats.actualMinutes) }} 小时</div></div>
          <div><div class="text-muted-foreground">请假</div><div class="mt-0.5 text-sm tabular-nums">{{ formatMinutes(detail.stats.leaveMinutes) }}</div></div>
          <div><div class="text-muted-foreground">加班</div><div class="mt-0.5 text-sm tabular-nums">{{ formatMinutes(detail.stats.overtimeMinutes) }}</div><div v-if="importedOvertimeParts(detail.counts)" class="text-[11px] text-muted-foreground">按导入</div></div>
          <div><div class="text-muted-foreground">出差</div><div class="mt-0.5 text-sm tabular-nums">{{ detail.stats.fieldworkDays }} 天</div></div>
          <div><div class="text-muted-foreground">外勤</div><div class="mt-0.5 text-sm tabular-nums">{{ formatMinutes(detail.stats.outingMinutes) }}</div></div>
          <div><div class="text-muted-foreground">旷工</div><div class="mt-0.5 text-sm tabular-nums">{{ days(detail.stats.absenceMinutes) }} 天</div></div>
          <div><div class="text-muted-foreground">迟到 / 早退</div><div class="mt-0.5 text-sm tabular-nums">{{ countLabel(detail.stats.lateCount) }} / {{ countLabel(detail.stats.earlyLeaveCount) }}</div></div>
          <p class="col-span-2 text-[11px] leading-5 text-muted-foreground sm:col-span-4">
            旷工按「应出勤 − 实际出勤 − 请假 − 违纪扣减」推导，只能给当月合计，无法定位到具体某一天。
            <span v-if="detail.suggestedActualNote" class="block">实到口径：{{ detail.suggestedActualNote }}</span>
          </p>
        </section>

        <section class="space-y-2">
          <h3 class="text-sm font-medium">申请明细</h3>
          <p v-if="!detail.requests.length" class="rounded-md border py-6 text-center text-xs text-muted-foreground">本月没有申请记录</p>
          <div v-else class="overflow-x-auto rounded-md border">
            <Table class="min-w-[560px]">
              <TableHeader>
                <TableRow>
                  <TableHead class="w-44">时间</TableHead>
                  <TableHead>内容</TableHead>
                  <TableHead class="w-24 text-right">时长</TableHead>
                  <TableHead class="w-20">状态</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <TableRow v-for="item in detail.requests" :key="String(item.id)">
                  <TableCell class="whitespace-nowrap text-xs text-muted-foreground">{{ period(item) }}</TableCell>
                  <TableCell class="whitespace-normal text-xs">
                    {{ content(item) }}
                    <span v-if="item.type === 'appeal'" class="text-muted-foreground">（考勤申述）</span>
                  </TableCell>
                  <TableCell class="text-right text-xs tabular-nums">{{ item.durationMinutes ? formatMinutes(item.durationMinutes) : '—' }}</TableCell>
                  <TableCell>
                    <Badge variant="outline" class="text-[11px]" :class="item.status === 'pending' ? 'text-amber-700 dark:text-amber-400' : ''">{{ statusLabels[item.status] ?? item.status }}</Badge>
                  </TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </div>
        </section>

        <section class="space-y-2">
          <h3 class="text-sm font-medium">导入的考勤记录</h3>
          <div v-if="!detail.counts.importedAt" class="rounded-md border py-6 text-center text-xs text-muted-foreground">本月还没导入考勤记录</div>
          <div v-else class="space-y-2 rounded-md border px-3 py-2.5 text-xs">
            <div class="grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
              <div class="flex justify-between gap-2"><span class="text-muted-foreground">迟到（≤10 分钟）</span><span class="tabular-nums">{{ countText(detail.counts, 'lateWithin10') }}</span></div>
              <div class="flex justify-between gap-2"><span class="text-muted-foreground">迟到（>10 分钟）</span><span class="tabular-nums">{{ countText(detail.counts, 'lateOver10') }}</span></div>
              <div class="flex justify-between gap-2"><span class="text-muted-foreground">迟到合计</span><span class="tabular-nums">{{ countText(detail.counts, 'lateTotal') }}</span></div>
              <div class="flex justify-between gap-2"><span class="text-muted-foreground">早退</span><span class="tabular-nums">{{ countText(detail.counts, 'earlyLeave') }}</span></div>
              <div class="flex justify-between gap-2"><span class="text-muted-foreground">无打卡记录</span><span class="tabular-nums">{{ countText(detail.counts, 'noClockRecord') }}</span></div>
              <div class="flex justify-between gap-2"><span class="text-muted-foreground">请假</span><span class="tabular-nums" :class="leaveConflict(detail) ? 'text-amber-700 dark:text-amber-400' : ''">{{ countText(detail.counts, 'importLeaveMinutes') }}</span></div>
              <div v-if="importedOvertimeParts(detail.counts)" class="col-span-2 flex justify-between gap-2 sm:col-span-3"><span class="text-muted-foreground">加班（工作日 / 周六 / 周日）</span><span class="tabular-nums" :class="overtimeConflict(detail) ? 'text-amber-700 dark:text-amber-400' : ''">{{ importedOvertimeParts(detail.counts) }}</span></div>
              <div class="col-span-2 flex justify-between gap-2 sm:col-span-3"><span class="text-muted-foreground">导入时间</span><span class="tabular-nums">{{ stamp(detail.counts.importedAt) }}</span></div>
            </div>
            <p v-if="detail.counts.importNote" class="text-muted-foreground">备注：{{ detail.counts.importNote }}</p>
            <p v-if="leaveConflict(detail)" class="text-amber-700 dark:text-amber-400">导入的请假 {{ minutesLabel(detail.counts.importLeaveMinutes) }} 与已批申请单 {{ minutesLabel(detail.stats.leaveMinutes) }} 不一致；实到与旷工仍按已批申请单计算。</p>
            <p v-if="overtimeConflict(detail)" class="text-amber-700 dark:text-amber-400">加班以导入的 {{ minutesLabel(detail.stats.importedOvertimeMinutes) }} 为准；已批申请单为 {{ minutesLabel(detail.stats.overtimeApprovedMinutes) }}。</p>
            <p class="text-[11px] text-muted-foreground">导入表登记的是当月次数，没有具体到哪一天；已批准的考勤申述会先核减对应次数。</p>
          </div>
          <p v-if="detail.note" class="text-xs text-muted-foreground">台账说明：{{ detail.note }}</p>
        </section>
      </div>
    </DialogContent>
  </Dialog>
</template>
