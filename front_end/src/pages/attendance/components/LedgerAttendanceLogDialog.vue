<script setup lang="ts">
/**
 * 考勤日志：本月所有人的申请明细 + 导入的迟到/早退/无打卡记录，按时间倒序。
 * 申请按业务日期排，导入按导入时间排；导入本身只有「当月次数」，没有具体到哪一天。
 */
import { computed, ref, watch } from 'vue'

import { Badge } from '@/components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { appealLabel, attendanceKindLabels, leaveTypeLabels } from '@/constants/attendance-labels'
import { getAttendanceLog, type AttendanceLedgerScope, type AttendanceLogEntry } from '@/services/api/attendance.api'
import { formatMinutes } from '@/utils/payroll'

const props = defineProps<{ month: string, scope: AttendanceLedgerScope }>()
const open = defineModel<boolean>('open', { default: false })

const loading = ref(false)
const failed = ref(false)
const entries = ref<AttendanceLogEntry[]>([])
let requestId = 0

const scopeLabel = computed(() => ({ mine: '本人', team: '团队', company: '全公司' })[props.scope] ?? '')
const statusLabels: Record<string, string> = {
  pending: '审批中',
  approved: '已通过',
  rejected: '已驳回',
  withdrawn: '已撤回',
  cancelled: '已取消',
}
const compensationLabels: Record<string, string> = { comp_time: '调休', overtime_pay: '加班费', none: '无补偿' }

function stamp(value: unknown, withTime = true) {
  if (typeof value !== 'string' || !value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return '—'
  const options: Intl.DateTimeFormatOptions = withTime
    ? { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }
    : { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }
  return new Intl.DateTimeFormat('zh-CN', options).format(date)
}

/** 一条记录的时间：申请看起止（或申述的发生日期），导入看导入时间。 */
function timeLabel(entry: AttendanceLogEntry) {
  if (entry.kind === 'import') return stamp(entry.at)
  // 申述只有发生日期：写成 10/08，和上面的 10/20 10:00 同一视觉口径
  if (entry.type === 'appeal') return entry.occurredOn ? entry.occurredOn.slice(5).replace('-', '/') : '—'
  if (!entry.startAt || !entry.endAt) return '—'
  const start = stamp(entry.startAt)
  const end = stamp(entry.endAt)
  return start === end ? start : `${start} 至 ${end}`
}

function typeLabel(entry: AttendanceLogEntry) {
  if (entry.kind === 'import') return '考勤记录（导入）'
  return attendanceKindLabels[(entry.type ?? '') as keyof typeof attendanceKindLabels] ?? entry.type ?? '—'
}

function detailLabel(entry: AttendanceLogEntry) {
  if (entry.kind === 'import') {
    const counts = entry.counts ?? { lateWithin10: null, lateOver10: null, lateTotal: null, earlyLeave: null, noClockRecord: null }
    const count = (value: number | null) => (typeof value === 'number' ? String(value) : '—')
    const parts = [
      `迟到 ${count(counts.lateTotal)}（≤10 ${count(counts.lateWithin10)} · >10 ${count(counts.lateOver10)}）`,
      `早退 ${count(counts.earlyLeave)}`,
      `无打卡 ${count(counts.noClockRecord)}`,
    ]
    if (entry.importNote) parts.push(`备注：${entry.importNote}`)
    return parts.join(' · ')
  }
  if (entry.type === 'appeal') return [appealLabel(entry.appealType), entry.reason].filter(Boolean).join(' · ') || '—'
  const parts: string[] = []
  if (entry.type === 'leave' && entry.leaveType) parts.push(leaveTypeLabels[entry.leaveType] ?? entry.leaveType)
  if (entry.type === 'overtime' && entry.compensation) parts.push(compensationLabels[entry.compensation] ?? entry.compensation)
  if (entry.location) parts.push(`地点：${entry.location}`)
  if (entry.contact) parts.push(`对接：${entry.contact}`)
  if (entry.reason) parts.push(entry.reason)
  return parts.join(' · ') || '—'
}

function stateLabel(entry: AttendanceLogEntry) {
  if (entry.kind === 'import') return '已导入'
  return statusLabels[entry.status ?? ''] ?? entry.status ?? '—'
}

async function load() {
  const request = ++requestId
  loading.value = true
  failed.value = false
  entries.value = []
  try {
    const response = await getAttendanceLog(props.month, props.scope)
    if (request !== requestId) return
    if (response.ok === false) throw new Error(typeof response.error === 'string' ? response.error : '读取考勤日志失败')
    entries.value = response.data?.entries ?? []
  }
  catch {
    if (request === requestId) failed.value = true
  }
  finally {
    if (request === requestId) loading.value = false
  }
}

watch(open, (value) => { if (value) void load() })
watch(() => [props.month, props.scope], () => { if (open.value) void load() })
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-5xl">
      <DialogHeader>
        <DialogTitle>考勤日志 · {{ month }}<span class="ml-2 text-sm font-normal text-muted-foreground">{{ scopeLabel }}</span></DialogTitle>
        <DialogDescription>本月所有人的申请与导入记录，按时间倒序；导入的迟到 / 早退 / 无打卡只到「次数」，没有具体日期。</DialogDescription>
      </DialogHeader>

      <div v-if="loading" class="py-16 text-center text-sm text-muted-foreground">加载中…</div>
      <div v-else-if="failed" class="py-16 text-center text-sm text-destructive">日志读取失败，请稍后重试。</div>
      <div v-else-if="!entries.length" class="py-16 text-center text-sm text-muted-foreground">本月还没有考勤记录</div>
      <div v-else class="max-h-[70vh] overflow-auto rounded-md border bg-background">
        <Table class="min-w-[820px]">
          <TableHeader>
            <TableRow>
              <TableHead class="w-44">时间</TableHead>
              <TableHead class="w-28">员工</TableHead>
              <TableHead class="w-24">部门</TableHead>
              <TableHead class="w-32">类型</TableHead>
              <TableHead>内容</TableHead>
              <TableHead class="w-24">状态</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <TableRow v-for="entry in entries" :key="`${entry.kind}-${entry.id}`">
              <TableCell class="whitespace-nowrap text-xs text-muted-foreground">{{ timeLabel(entry) }}</TableCell>
              <TableCell class="whitespace-nowrap text-sm">{{ entry.name }}</TableCell>
              <TableCell class="whitespace-nowrap text-xs text-muted-foreground">{{ entry.department || '—' }}</TableCell>
              <TableCell class="whitespace-nowrap text-xs">{{ typeLabel(entry) }}</TableCell>
              <TableCell class="whitespace-normal text-xs">
                {{ detailLabel(entry) }}
                <span v-if="entry.kind === 'request' && entry.durationMinutes" class="text-muted-foreground"> · {{ formatMinutes(entry.durationMinutes) }}</span>
              </TableCell>
              <TableCell>
                <Badge variant="outline" class="text-[11px]" :class="entry.kind === 'request' && entry.status === 'pending' ? 'text-amber-700 dark:text-amber-400' : ''">{{ stateLabel(entry) }}</Badge>
              </TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>
    </DialogContent>
  </Dialog>
</template>
