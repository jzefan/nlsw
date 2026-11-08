<script setup lang="ts">
/**
 * 考勤日志：本月所有人的申请明细 + 导入的迟到/早退/无打卡记录，按时间倒序。
 * 申请按业务日期排，导入按导入时间排；导入本身只有「当月次数」，没有具体到哪一天。
 */
import { computed, ref, watch } from 'vue'
import { Download } from 'lucide-vue-next'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { useExport } from '@/composables/use-export'
import { appealLabel, attendanceKindLabels, leaveTypeLabels } from '@/constants/attendance-labels'
import { getAttendanceLog, type AttendanceLedgerScope, type AttendanceLogEntry } from '@/services/api/attendance.api'
import { formatMinutes } from '@/utils/payroll'

const props = defineProps<{ month: string, scope: AttendanceLedgerScope }>()
const open = defineModel<boolean>('open', { default: false })
const { exportFromAOAWithPicker, showExportDialog, exportFileName, confirmExport } = useExport()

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

/**
 * 一条记录的时间：申请看起止（或申述的发生日期），导入看导入时间。
 */
function timeLabel(entry: AttendanceLogEntry) {
  if (entry.kind === 'import') return stamp(entry.at)
  // 申述只有发生日期：写成 10/08，和上面的 10/20 10:00 同一视觉口径
  if (entry.type === 'appeal') return entry.occurredOn ? entry.occurredOn.slice(5).replace('-', '/') : '—'
  if (!entry.startAt || !entry.endAt) return '—'
  const start = stamp(entry.startAt)
  const end = stamp(entry.endAt)
  return start === end ? start : `${start} 至 ${end}`
}

/** 审核通过时间带年份：审批可能落在上个月，只给月日会看错。 */
function fullStamp(value: unknown) {
  if (typeof value !== 'string' || !value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.valueOf())) return ''
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date)
}

/** 导入记录没有审批，留空（表格里显示 —）。 */
function approvedAtText(entry: AttendanceLogEntry) {
  return entry.kind === 'import' ? '' : fullStamp(entry.approvedAt)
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

/** 申请时长（分钟 → 「X 小时」）；导入记录只有次数，没有时长。 */
function durationText(entry: AttendanceLogEntry) {
  return entry.kind === 'request' && entry.durationMinutes ? formatMinutes(entry.durationMinutes) : ''
}

/** 导出成 Excel：列与表格同口径，时间一律用页面上的显示文本。 */
function exportLog() {
  if (!entries.value.length) return
  const headers = ['时间', '员工', '部门', '类型', '内容', '时长', '状态', '审核通过时间']
  const rows = entries.value.map(entry => [
    timeLabel(entry),
    entry.name,
    entry.department || '',
    typeLabel(entry),
    detailLabel(entry),
    durationText(entry),
    stateLabel(entry),
    approvedAtText(entry),
  ])
  exportFromAOAWithPicker([headers, ...rows], `考勤日志_${props.month}`, '考勤日志', headers.map(() => null), { freezeHeader: true, autoFilter: true })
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
    <DialogContent class="sm:max-w-6xl">
      <DialogHeader>
        <DialogTitle>考勤日志 · {{ month }}<span class="ml-2 text-sm font-normal text-muted-foreground">{{ scopeLabel }}</span></DialogTitle>
        <DialogDescription>本月所有人的申请与导入记录，按时间倒序；导入的迟到 / 早退 / 无打卡只到「次数」，没有具体日期。</DialogDescription>
      </DialogHeader>

      <div v-if="loading" class="py-16 text-center text-sm text-muted-foreground">加载中…</div>
      <div v-else-if="failed" class="py-16 text-center text-sm text-destructive">日志读取失败，请稍后重试。</div>
      <div v-else-if="!entries.length" class="py-16 text-center text-sm text-muted-foreground">本月还没有考勤记录</div>
      <template v-else>
        <div class="max-h-[66vh] overflow-auto rounded-md border bg-background">
          <Table class="min-w-[1000px]">
            <TableHeader>
              <TableRow>
                <TableHead class="w-44">时间</TableHead>
                <TableHead class="w-28">员工</TableHead>
                <TableHead class="w-24">部门</TableHead>
                <TableHead class="w-32">类型</TableHead>
                <TableHead>内容</TableHead>
                <TableHead class="w-24">状态</TableHead>
                <TableHead class="w-36">审核通过时间</TableHead>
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
                  <span v-if="durationText(entry)" class="text-muted-foreground"> · {{ durationText(entry) }}</span>
                </TableCell>
                <TableCell>
                  <Badge variant="outline" class="text-[11px]" :class="entry.kind === 'request' && entry.status === 'pending' ? 'text-amber-700 dark:text-amber-400' : ''">{{ stateLabel(entry) }}</Badge>
                </TableCell>
                <TableCell class="whitespace-nowrap text-xs text-muted-foreground">{{ approvedAtText(entry) || '—' }}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </div>
        <div class="flex items-center justify-between gap-2">
          <span class="text-xs text-muted-foreground">共 {{ entries.length }} 条</span>
          <Button variant="outline" size="sm" :disabled="loading || failed" @click="exportLog"><Download class="mr-1.5 size-4" />导出</Button>
        </div>
      </template>
    </DialogContent>
  </Dialog>

  <ExportDialog v-model:open="showExportDialog" :default-file-name="exportFileName" @confirm="confirmExport" />
</template>
