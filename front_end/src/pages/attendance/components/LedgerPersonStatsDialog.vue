<script setup lang="ts">
/**
 * 台账页「统计」下拉打开的按人统计表。
 * 月统计：一个人一行；年统计：同样列，但每行可以展开看逐月明细。
 * 字段口径（与后端 controllers/api/attendance-ledger.js 的 buildPersonMonthStats 一致）：
 * 应出勤 / 实际出勤 / 工作比率 = 实际出勤 ÷ 应出勤；全勤 = 无请假、无旷工、无迟到早退且实际出勤不少于应出勤；
 * 空值一律显示「—」（表示还没导入 / 还没确认），不要显示成 0。
 */
import { computed, ref, watch } from 'vue'
import { ChevronDown, ChevronRight, Download } from 'lucide-vue-next'
import { toast } from 'vue-sonner'

import ExportDialog from '@/components/export-dialog.vue'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import {
  getAttendancePersonStatistics,
  type AttendanceLedgerScope,
  type AttendancePersonStatistics,
  type AttendancePersonStatsPerson,
} from '@/services/api/attendance.api'
import { useExport } from '@/composables/use-export'
import { formatMinutes } from '@/utils/payroll'

const props = defineProps<{
  period: 'month' | 'year'
  /** 月份（YYYY-MM）：月统计取它，年统计取它的年份 */
  month: string
  scope: AttendanceLedgerScope
}>()
const open = defineModel<boolean>('open', { default: false })

const loading = ref(false)
const failed = ref(false)
const data = ref<AttendancePersonStatistics | null>(null)
const expandedId = ref('')
let requestId = 0

const scopeLabel = computed(() => ({ mine: '本人', team: '团队', company: '全公司' })[props.scope] ?? '')
const value = computed(() => (props.period === 'year' ? props.month.slice(0, 4) : props.month))
const title = computed(() => (props.period === 'year' ? '年统计' : '月统计'))
const people = computed(() => data.value?.people ?? [])
const dayMinutes = computed(() => data.value?.dayMinutes || 480)

/** 分钟 → 小时（保留 1 位小数）；null 表示未知。 */
function hours(minutes: number | null | undefined) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return '—'
  return String(Math.round((minutes / 60) * 10) / 10)
}

/** 分钟 → 天数（按当月 1 个工作日 = dayMinutes）；未知时返回「—」。 */
function days(minutes: number | null | undefined) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return '—'
  return String(Math.round((minutes / dayMinutes.value) * 100) / 100)
}

function count(value: number | null | undefined) {
  return typeof value === 'number' && Number.isFinite(value) ? String(value) : '—'
}

function ratio(value: number | null | undefined) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value}%` : '—'
}

function duration(minutes: number | null | undefined) {
  return typeof minutes === 'number' && Number.isFinite(minutes) ? formatMinutes(minutes) : '—'
}

function toggle(person: AttendancePersonStatsPerson) {
  expandedId.value = expandedId.value === String(person.employeeId) ? '' : String(person.employeeId)
}

const { exportFromAOAWithPicker, showExportDialog, exportFileName, confirmExport } = useExport()

/** 分钟 → 小时数值（导出用，未知给空串而不是 0）。 */
function hoursNumber(minutes: number | null | undefined) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return ''
  return Number((minutes / 60).toFixed(2))
}

function daysNumber(minutes: number | null | undefined) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return ''
  return Number((minutes / dayMinutes.value).toFixed(2))
}

/**
 * 导出成 Excel：与表格同口径，时长统一换成小时 / 天、比率给数字，
 * 年统计多一列「月份」，每人先一行「全年」再逐月。
 */
async function exportStats() {
  if (!people.value.length) return
  const isYear = props.period === 'year'
  const headers = [
    '姓名', '部门',
    ...(isYear ? ['月份'] : []),
    '应出勤(小时)', '实际出勤(小时)', '迟到', '早退', '旷工(天)',
    '加班时长(小时)', '出差(天)', '外勤时长(小时)', '请假(小时)', '工作比率(%)', '全勤',
  ]
  const toRow = (name: string, department: string, month: string | null, item: {
    expectedMinutes: number | null
    actualMinutes: number | null
    lateCount: number | null
    earlyLeaveCount: number | null
    absenceMinutes: number | null
    overtimeMinutes: number
    fieldworkDays: number
    outingMinutes: number
    leaveMinutes: number
    workRatio: number | null
    fullAttendance: boolean
  }) => [
    name,
    department,
    ...(isYear ? [month ?? ''] : []),
    hoursNumber(item.expectedMinutes),
    hoursNumber(item.actualMinutes),
    typeof item.lateCount === 'number' ? item.lateCount : '',
    typeof item.earlyLeaveCount === 'number' ? item.earlyLeaveCount : '',
    daysNumber(item.absenceMinutes),
    hoursNumber(item.overtimeMinutes),
    Number(item.fieldworkDays) || 0,
    hoursNumber(item.outingMinutes),
    hoursNumber(item.leaveMinutes),
    typeof item.workRatio === 'number' ? item.workRatio : '',
    item.fullAttendance ? '全勤' : '',
  ]

  const rows = people.value.flatMap(person => [
    toRow(person.name, person.department, '全年', person),
    ...(isYear ? person.months.map(item => toRow(person.name, person.department, `${item.month.slice(5)}月`, item)) : []),
  ])

  const columnFormats: (string | null)[] = headers.map((header) => {
    if (header === '应出勤(小时)' || header === '实际出勤(小时)') return '0.0'
    if (header === '迟到' || header === '早退' || header === '出差(天)') return '0'
    if (header === '旷工(天)' || header === '加班时长(小时)' || header === '外勤时长(小时)' || header === '请假(小时)') return '0.00'
    if (header === '工作比率(%)') return '0.0"%"'
    return null
  })
  const label = props.period === 'year' ? '年统计' : '月统计'
  try {
    await exportFromAOAWithPicker([headers, ...rows], `考勤${label}_${value.value}`, `考勤${label}`, columnFormats, { freezeHeader: true, autoFilter: true })
  }
  catch (error) {
    toast.error('导出出错', { description: (error as Error).message })
  }
}

async function load() {
  const request = ++requestId
  loading.value = true
  failed.value = false
  data.value = null
  expandedId.value = ''
  try {
    const response = await getAttendancePersonStatistics(props.period, value.value, props.scope)
    if (request !== requestId) return
    if (response.ok === false) throw new Error(typeof response.error === 'string' ? response.error : '读取统计失败')
    data.value = response.data ?? null
  }
  catch {
    if (request === requestId) failed.value = true
  }
  finally {
    if (request === requestId) loading.value = false
  }
}

watch(open, (value) => { if (value) void load() })
watch([() => props.period, value, () => props.scope], () => { if (open.value) void load() })
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="sm:max-w-6xl">
      <DialogHeader>
        <DialogTitle>{{ title }} · {{ value }}<span class="ml-2 text-sm font-normal text-muted-foreground">{{ scopeLabel }}</span></DialogTitle>
        <DialogDescription>
          工作比率 = 实际出勤 ÷ 应出勤；数据取当前最新值，还没确认的月份按系统建议值计。
        </DialogDescription>
      </DialogHeader>

      <div v-if="loading" class="py-16 text-center text-sm text-muted-foreground">加载中…</div>
      <div v-else-if="failed" class="py-16 text-center text-sm text-destructive">统计读取失败，请稍后重试。</div>
      <div v-else-if="!people.length" class="py-16 text-center text-sm text-muted-foreground">{{ period === 'year' ? '本年度暂无考勤统计' : '本月暂无考勤统计' }}</div>
      <div v-else class="max-h-[65vh] overflow-auto rounded-md border bg-background">
        <Table class="min-w-[1080px]">
          <TableHeader>
            <TableRow>
              <TableHead class="sticky left-0 z-10 w-28 bg-muted">姓名</TableHead>
              <TableHead class="w-24">部门</TableHead>
              <TableHead class="w-24 text-right">应出勤</TableHead>
              <TableHead class="w-28 text-right">实际出勤</TableHead>
              <TableHead class="w-16 text-right">迟到</TableHead>
              <TableHead class="w-16 text-right">早退</TableHead>
              <TableHead class="w-20 text-right">旷工天数</TableHead>
              <TableHead class="w-24 text-right">加班时长</TableHead>
              <TableHead class="w-20 text-right">出差天数</TableHead>
              <TableHead class="w-24 text-right">外勤时长</TableHead>
              <TableHead class="w-24 text-right">请假</TableHead>
              <TableHead class="w-24 text-right">工作比率</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            <template v-for="person in people" :key="person.employeeId">
              <TableRow :class="period === 'year' ? 'cursor-pointer' : ''" @click="period === 'year' && toggle(person)">
                <TableCell class="sticky left-0 z-[1] bg-background">
                  <div class="flex items-center gap-1.5 font-medium">
                    <template v-if="period === 'year'">
                      <ChevronDown v-if="expandedId === String(person.employeeId)" class="size-3.5 shrink-0 text-muted-foreground" />
                      <ChevronRight v-else class="size-3.5 shrink-0 text-muted-foreground" />
                    </template>
                    {{ person.name }}
                    <Badge
                      v-if="person.fullAttendance"
                      variant="outline"
                      class="shrink-0 border-emerald-600/40 text-[10px] text-emerald-700 dark:text-emerald-400"
                      :title="period === 'year' ? '全年无请假、无旷工、无迟到早退，实际出勤不少于应出勤' : '本月无请假、无旷工、无迟到早退，实际出勤不少于应出勤'"
                    >全勤</Badge>
                  </div>
                </TableCell>
                <TableCell class="whitespace-normal text-muted-foreground">{{ person.department || '—' }}</TableCell>
                <TableCell class="text-right tabular-nums">{{ hours(person.expectedMinutes) }}</TableCell>
                <TableCell class="text-right tabular-nums">{{ hours(person.actualMinutes) }}</TableCell>
                <TableCell class="text-right tabular-nums">{{ count(person.lateCount) }}</TableCell>
                <TableCell class="text-right tabular-nums">{{ count(person.earlyLeaveCount) }}</TableCell>
                <TableCell class="text-right tabular-nums">{{ days(person.absenceMinutes) }}</TableCell>
                <TableCell class="text-right tabular-nums">{{ duration(person.overtimeMinutes) }}</TableCell>
                <TableCell class="text-right tabular-nums">{{ person.fieldworkDays ? person.fieldworkDays : '—' }}</TableCell>
                <TableCell class="text-right tabular-nums">{{ duration(person.outingMinutes) }}</TableCell>
                <TableCell class="text-right tabular-nums">{{ duration(person.leaveMinutes) }}</TableCell>
                <TableCell class="text-right font-medium tabular-nums">{{ ratio(person.workRatio) }}</TableCell>
              </TableRow>
              <template v-if="period === 'year' && expandedId === String(person.employeeId)">
                <TableRow v-for="item in person.months" :key="`${person.employeeId}-${item.month}`" class="bg-muted/30">
                  <TableCell colspan="2" class="sticky left-0 z-[1] bg-muted/30 pl-9 text-xs text-muted-foreground">
                    {{ item.month.slice(5) }} 月
                    <span v-if="item.fullAttendance" class="ml-1 text-emerald-700 dark:text-emerald-400">全勤</span>
                  </TableCell>
                  <TableCell class="text-right tabular-nums">{{ hours(item.expectedMinutes) }}</TableCell>
                  <TableCell class="text-right tabular-nums">{{ hours(item.actualMinutes) }}</TableCell>
                  <TableCell class="text-right tabular-nums">{{ count(item.lateCount) }}</TableCell>
                  <TableCell class="text-right tabular-nums">{{ count(item.earlyLeaveCount) }}</TableCell>
                  <TableCell class="text-right tabular-nums">{{ days(item.absenceMinutes) }}</TableCell>
                  <TableCell class="text-right tabular-nums">{{ duration(item.overtimeMinutes) }}</TableCell>
                  <TableCell class="text-right tabular-nums">{{ item.fieldworkDays ? item.fieldworkDays : '—' }}</TableCell>
                  <TableCell class="text-right tabular-nums">{{ duration(item.outingMinutes) }}</TableCell>
                  <TableCell class="text-right tabular-nums">{{ duration(item.leaveMinutes) }}</TableCell>
                  <TableCell class="text-right tabular-nums">{{ ratio(item.workRatio) }}</TableCell>
                </TableRow>
              </template>
            </template>
          </TableBody>
        </Table>
      </div>

      <div class="flex items-center justify-end">
        <Button variant="outline" size="sm" :disabled="loading || failed || !people.length" @click="exportStats">
          <Download class="mr-1.5 size-4" />导出
        </Button>
      </div>
    </DialogContent>
  </Dialog>

  <ExportDialog v-model:open="showExportDialog" :default-file-name="exportFileName" @confirm="confirmExport" />
</template>
