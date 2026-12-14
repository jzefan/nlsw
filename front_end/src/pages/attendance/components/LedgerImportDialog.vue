<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Download, Upload } from 'lucide-vue-next'
import { toast } from 'vue-sonner'
import * as XLSX from 'xlsx'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Select, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table'
import { getAttendanceLedger, importAttendanceLedgerRecords, type AttendanceLedgerImportEntry, type AttendanceLedgerImportResult, type AttendanceLedgerRow } from '@/services/api/attendance.api'
import { formatMinutes } from '@/utils/payroll'

const props = defineProps<{ month: string }>()
const open = defineModel<boolean>('open', { default: false })
const emit = defineEmits<{ imported: [] }>()

/** 次数类字段：单位都是「次数」。 */
type ImportField = 'lateWithin10' | 'lateOver10' | 'lateTotal' | 'earlyLeave' | 'noClockRecord'
/** 时长类字段：单位都是「分钟」（文件里的「天 / 时 / 小时」在解析时折算好）。 */
type MinuteField = 'importLeaveMinutes' | 'importOvertimeWeekdayMinutes' | 'importOvertimeSaturdayMinutes' | 'importOvertimeSundayMinutes'
type RowStatus = 'ready' | 'missing' | 'ambiguous' | 'invalid'

const IMPORT_FIELDS: ImportField[] = ['lateWithin10', 'lateOver10', 'lateTotal', 'earlyLeave', 'noClockRecord']
const fieldLabels: Record<ImportField, string> = {
  lateWithin10: '迟到（≤10分钟）',
  lateOver10: '迟到（>10分钟）',
  lateTotal: '迟到合计',
  earlyLeave: '早退',
  noClockRecord: '无打卡记录',
}
const minuteLabels: Record<MinuteField, string> = {
  importLeaveMinutes: '请假',
  importOvertimeWeekdayMinutes: '工作日加班',
  importOvertimeSaturdayMinutes: '周六加班',
  importOvertimeSundayMinutes: '周日加班',
}
/** 预览表头用短名：列宽有限，长标签会把表头折成三行。完整名仍用在报错与明细里。 */
const shortFieldLabels: Record<ImportField, string> = {
  lateWithin10: '迟到≤10',
  lateOver10: '迟到>10',
  lateTotal: '迟到合计',
  earlyLeave: '早退',
  noClockRecord: '无打卡',
}
const statusLabels: Record<RowStatus, string> = {
  ready: '待导入',
  missing: '名单里没有',
  ambiguous: '同名待确认',
  invalid: '数据有问题',
}
const nameAliases = ['姓名', '员工姓名', '名字']
const noteAliases = ['备注', '说明']

/**
 * 一组「明细列 + 合计列」。
 * 新模板每类考勤都是「明细（1+2+1 形式）+ 合计（一个数）」成对出现；旧模板只有单列。
 * 合计列表头只做**精确**匹配：否则「合计」会把「请假合计」「未打卡记录合计」全吸走。
 */
interface ColumnGroup {
  key: ImportField | MinuteField
  label: string
  /** count = 次数；hours = 小时；leave = 「0.5天 / 0.2时」这类带单位的文本 */
  kind: 'count' | 'hours' | 'leave'
  detail: string[]
  total: string[]
}
const COLUMN_GROUPS: ColumnGroup[] = [
  { key: 'lateWithin10', label: fieldLabels.lateWithin10, kind: 'count', detail: ['迟到10分钟以内', '10分钟以内', '十分钟以内'], total: [] },
  { key: 'lateOver10', label: fieldLabels.lateOver10, kind: 'count', detail: ['迟到10分钟以上', '10分钟以上', '十分钟以上'], total: [] },
  { key: 'earlyLeave', label: fieldLabels.earlyLeave, kind: 'count', detail: ['早退'], total: ['早退合计'] },
  { key: 'noClockRecord', label: fieldLabels.noClockRecord, kind: 'count', detail: ['未打卡记录', '无打卡记录', '无打卡'], total: ['未打卡记录合计', '无打卡记录合计'] },
  { key: 'importLeaveMinutes', label: minuteLabels.importLeaveMinutes, kind: 'leave', detail: ['请假'], total: ['请假合计'] },
  { key: 'importOvertimeWeekdayMinutes', label: minuteLabels.importOvertimeWeekdayMinutes, kind: 'hours', detail: ['工作日加班'], total: ['工作日加班合计'] },
  { key: 'importOvertimeSaturdayMinutes', label: minuteLabels.importOvertimeSaturdayMinutes, kind: 'hours', detail: ['周六加班'], total: ['周六加班合计'] },
  { key: 'importOvertimeSundayMinutes', label: minuteLabels.importOvertimeSundayMinutes, kind: 'hours', detail: ['周日加班'], total: ['周日加班合计'] },
]
/** 迟到合计没有自己的明细列：合计列缺失或留空时，用上面两档迟到相加。 */
const LATE_TOTAL_ALIASES = ['迟到合计', '合计']

interface PreviewRow {
  /** 文件里的行号，方便回 Excel 里定位 */
  line: number
  rawName: string
  /** 自动匹配或人工指定的人；null 表示还没定 */
  matched: AttendanceLedgerRow | null
  status: RowStatus
  note: string
  /** 空白单元格按 0 写入：文件里出现的人就是本月这个人的全量数据 */
  values: Record<ImportField, number>
  /** 只包含文件里**确实有这一列**的时长字段；没列出的字段不提交，后端按整月快照清空 */
  minutes: Partial<Record<MinuteField, number>>
  importNote: string
  /** 明细列原文（「1+1+1+1」这类）：原样保留，不参与计算，只用于核对 */
  detailTexts: Partial<Record<ImportField | MinuteField, string>>
  /** 合计列原文（明细旁边一起显示，导入实际取的就是这个数） */
  totalTexts: Partial<Record<ImportField | MinuteField, string>>
  invalid: string[]
  /** 明细与合计不一致等提示：不影响导入，只让人看一眼 */
  warnings: string[]
  /** 导入后的结果 */
  outcome: AttendanceLedgerImportResult | null
}

const fileInput = ref<HTMLInputElement | null>(null)
const fileName = ref('')
const parsing = ref(false)
const importing = ref(false)
const preview = ref<PreviewRow[]>([])
/** 名单固定取全公司：导入是整月替换，不能只看当前页面的范围。 */
const roster = ref<AttendanceLedgerRow[]>([])
const rosterLoading = ref(false)
/** 1 个工作日 = 多少分钟：请假列的「天」要按它折算。 */
const dayMinutes = ref(480)
/** 文件标题里写的月份（只有「11月」这种写法时才有）；与当前月份不符要提醒。 */
const fileMonth = ref<number | null>(null)
/** 本次文件识别到哪些时长列：预览表据此决定要不要多画两列。 */
const minuteColumns = ref<MinuteField[]>([])

const rosterByName = computed(() => {
  const map = new Map<string, AttendanceLedgerRow[]>()
  for (const row of roster.value) {
    const key = normalizeText(row.name || row.displayName || '')
    if (!key) continue
    map.set(key, [...(map.get(key) ?? []), row])
  }
  return map
})

/** 下拉里默认只显示姓名；**只有同名**时才补部门，否则光看名字分不出是哪个人。 */
function needsDisambiguation(person: AttendanceLedgerRow) {
  return (rosterByName.value.get(normalizeText(person.name || person.displayName || ''))?.length ?? 0) > 1
}

const monthWarning = computed(() => {
  if (!fileMonth.value) return ''
  const current = Number(props.month.slice(5, 7))
  if (!Number.isInteger(current) || current === fileMonth.value) return ''
  return `文件标题写的是 ${fileMonth.value} 月，当前导入的是 ${props.month}，请确认没选错文件`
})

function normalizeText(value: unknown) {
  return String(value ?? '').replace(/\s+/g, '').trim()
}
function normalizeLabel(value: unknown) {
  return String(value ?? '').replace(/\s+/g, '').replace(/[（）()]/g, '').trim()
}
function matchByAliases(label: string, aliases: string[]) {
  const normalized = normalizeLabel(label)
  if (!normalized) return false
  return aliases.some(alias => normalized === normalizeLabel(alias) || normalized.includes(normalizeLabel(alias)))
}
function labelsOfRow(matrix: unknown[][], row: number) {
  return (matrix[row] ?? []).map(cell => String(cell ?? '').trim())
}
/**
 * 表头可能是两行：「迟到」跨三列、下一行才是「10分钟以内 / 10分钟以上 / 合计」。
 * 所以列名要把相邻两行拼起来判；下一行是纯数字时不拼（那是数据）。
 */
function mergedLabels(matrix: unknown[][], row: number) {
  const current = labelsOfRow(matrix, row)
  const next = row + 1 < matrix.length ? labelsOfRow(matrix, row + 1) : []
  const width = Math.max(current.length, next.length)
  return Array.from({ length: width }, (_, column) => {
    const head = current[column] ?? ''
    const tail = next[column] ?? ''
    if (!head) return tail
    if (!tail || /^\d+(\.\d+)?$/.test(tail)) return head
    return `${head}${tail}`
  })
}

/** 先精确匹配（按别名顺序），再退到包含匹配；exactOnly 时只认精确。 */
function findColumn(labels: string[], aliases: string[], excluded: number[], exactOnly = false) {
  const usable = (index: number) => index >= 0 && !excluded.includes(index)
  for (const alias of aliases) {
    const target = normalizeLabel(alias)
    const index = labels.findIndex(label => normalizeLabel(label) === target)
    if (usable(index)) return index
  }
  if (exactOnly) return -1
  for (const alias of aliases) {
    const target = normalizeLabel(alias)
    const index = labels.findIndex((label) => {
      const normalized = normalizeLabel(label)
      return Boolean(normalized) && normalized.includes(target)
    })
    if (usable(index)) return index
  }
  return -1
}

interface GroupPlan {
  group: ColumnGroup
  detail: number
  total: number
}
interface ColumnPlan {
  headerRow: number
  name: number
  note: number
  groups: GroupPlan[]
  lateTotal: number
}

function matchGroups(labels: string[], excluded: number[]) {
  return COLUMN_GROUPS.map(group => ({
    group,
    detail: findColumn(labels, group.detail, excluded),
    total: findColumn(labels, group.total, excluded, true),
  }))
}
function hasLateColumn(groups: GroupPlan[], lateTotal: number) {
  return lateTotal >= 0 || groups.some(item => item.group.key === 'lateWithin10' || item.group.key === 'lateOver10')
}
function anyMatched(groups: GroupPlan[]) {
  return groups.some(item => item.detail >= 0 || item.total >= 0)
}

function planColumns(matrix: unknown[][]): ColumnPlan {
  let headerRow = -1
  for (let row = 0; row < Math.min(matrix.length, 6); row++) {
    if (labelsOfRow(matrix, row).some(label => matchByAliases(label, nameAliases))) { headerRow = row; break }
  }
  if (headerRow < 0) throw new Error('没找到「姓名」列，请对照模板检查表头')

  const name = findColumn(labelsOfRow(matrix, headerRow), nameAliases, [])
  const note = findColumn(labelsOfRow(matrix, headerRow), noteAliases, [name])
  const excluded = [name, note].filter(index => index >= 0)

  // 单层表头认不出任何迟到列时，才按「两级表头」再试一次（旧模板）
  let labels = labelsOfRow(matrix, headerRow)
  let groups = matchGroups(labels, excluded)
  let lateTotal = findColumn(labels, LATE_TOTAL_ALIASES, excluded, true)
  if (!hasLateColumn(groups, lateTotal)) {
    const merged = mergedLabels(matrix, headerRow)
    const mergedGroups = matchGroups(merged, excluded)
    const mergedLateTotal = findColumn(merged, LATE_TOTAL_ALIASES, excluded, true)
    if (hasLateColumn(mergedGroups, mergedLateTotal)) {
      labels = merged
      groups = mergedGroups
      lateTotal = mergedLateTotal
    }
  }

  if (!anyMatched(groups) && lateTotal < 0) throw new Error('没识别到迟到 / 早退 / 无打卡记录列，请对照模板检查表头')
  return { headerRow, name, note, groups, lateTotal }
}

/**
 * 表尾的说明行（「注：空白表示没有违纪行为」）、模板自带的示例行、以及新模板的合计行都不是员工行。
 * 真人姓名不会带冒号、也不会整串被圆括号包住。
 */
function isNonEmployeeLabel(name: string) {
  return /^[（(].*[)）]$/.test(name) || name.includes('：') || name.includes(':') || /^(合计|总计|小计)$/.test(name)
}

/**
 * 「1+2+1」「2」「1.5」这类写法求和。
 * 空单元格返回 undefined（按 0 计），出现负数或非数字返回 null（这一行作废）。
 */
function parseSumExpression(value: unknown): number | null | undefined {
  const text = String(value ?? '').trim()
  if (!text) return undefined
  const parts = text.split(/[+＋]/).map(part => part.trim()).filter(Boolean)
  if (!parts.length) return undefined
  let sum = 0
  for (const part of parts) {
    const number = Number(part)
    if (!Number.isFinite(number) || number < 0) return null
    sum += number
  }
  return sum
}

/** 次数：必须是 0 起的整数。 */
function cellToCount(value: unknown): number | null | undefined {
  const sum = parseSumExpression(value)
  if (sum === undefined || sum === null) return sum
  return Number.isInteger(sum) && sum >= 0 ? sum : null
}

/** 加班：文件里是小时，折成分钟入库。 */
function cellToMinutesFromHours(value: unknown): number | null | undefined {
  const hours = parseSumExpression(value)
  if (hours === undefined || hours === null) return hours
  return Math.round(hours * 60)
}

/**
 * 请假：文件里是「0.2时」「0.5天」「1天」「2天2时」这种带单位的文本，天与时混用。
 * 没写单位的纯数字按「天」处理。解析不出来返回 null（这一行作废）。
 */
function cellToLeaveMinutes(value: unknown): number | null | undefined {
  const text = String(value ?? '').trim()
  if (!text) return undefined
  const dayMatch = text.match(/(\d+(?:\.\d+)?)\s*天/)
  const hourMatch = text.match(/(\d+(?:\.\d+)?)\s*(?:小时|时)/)
  if (!dayMatch && !hourMatch) {
    const days = parseSumExpression(text)
    if (days === undefined || days === null) return days
    return Math.round(days * dayMinutes.value)
  }
  const days = dayMatch ? Number(dayMatch[1]) : 0
  const hours = hourMatch ? Number(hourMatch[1]) : 0
  if (!Number.isFinite(days) || !Number.isFinite(hours) || days < 0 || hours < 0) return null
  return Math.round(days * dayMinutes.value + hours * 60)
}

function parseCell(kind: ColumnGroup['kind'], value: unknown) {
  if (kind === 'count') return cellToCount(value)
  if (kind === 'hours') return cellToMinutesFromHours(value)
  return cellToLeaveMinutes(value)
}

/**
 * 提示里回显**文件里那一格的原样内容**，不要回显折算后的内部值。
 * 加班在文件里是小时、请假是「0.5天」这类文本，内部一律折成分钟；
 * 直接把分钟数写进提示会造出「合计列 300」这种 Excel 里根本不存在的数。
 */
function sourceText(kind: ColumnGroup['kind'], value: unknown) {
  const text = String(value ?? '').trim()
  if (!text) return ''
  return kind === 'hours' ? `${text} 小时` : text
}

function buildPreview(matrix: unknown[][], plan: ColumnPlan): PreviewRow[] {
  const rows: PreviewRow[] = []
  for (let index = plan.headerRow + 1; index < matrix.length; index++) {
    const raw = matrix[index] ?? []
    // 两级表头的第二行、空行、表尾注释行、合计行都没有姓名，跳过
    const rawName = String(raw[plan.name] ?? '').trim()
    if (!rawName || isNonEmployeeLabel(rawName)) continue

    const values = Object.fromEntries(IMPORT_FIELDS.map(key => [key, 0])) as Record<ImportField, number>
    const minutes: Partial<Record<MinuteField, number>> = {}
    const detailTexts: Partial<Record<ImportField | MinuteField, string>> = {}
    const totalTexts: Partial<Record<ImportField | MinuteField, string>> = {}
    const invalid: string[] = []
    const warnings: string[] = []

    for (const item of plan.groups) {
      const { group } = item
      // 文件里完全没有这一组（明细列与合计列都没识别到）时不能当 0：
      // 时长字段传 0 会被后端当成「导入过、这个月 0 小时」，加班就再也回退不到已批申请单。
      const present = item.detail >= 0 || item.total >= 0
      const totalValue = item.total >= 0 ? parseCell(group.kind, raw[item.total]) : undefined
      const detailValue = item.detail >= 0 ? parseCell(group.kind, raw[item.detail]) : undefined
      if (totalValue === null) invalid.push(`${group.label}的合计列不是有效的${group.kind === 'count' ? '次数' : '时长'}`)
      if (detailValue === null) invalid.push(`${group.label}的明细列不是有效的${group.kind === 'count' ? '次数' : '时长'}`)
      // 合计列优先；合计列留空而明细列有值时用明细补上（求和只作临时比对，不当口径）；都空按 0
      const value = totalValue ?? detailValue ?? 0
      if (typeof totalValue === 'number' && typeof detailValue === 'number' && totalValue !== detailValue) {
        // 回显文件原文（「1+2+1+2」对「5 小时」）；加班额外标出明细折算的小时数，别让人自己算
        const detailRaw = sourceText(group.kind, raw[item.detail])
        const detailShown = group.kind === 'hours'
          ? `${String(raw[item.detail] ?? '').trim() || '—'}（共 ${formatMinutes(detailValue)}）`
          : (detailRaw || String(detailValue))
        const totalShown = sourceText(group.kind, raw[item.total]) || String(totalValue)
        warnings.push(`${group.label}：明细 ${detailShown} 与合计列 ${totalShown} 不一致，按合计列导入`)
      }
      // 明细原文原样留着（「1+1+1+1」不写成 4）：台账上要能对上那张 Excel
      const detailRaw = item.detail >= 0 ? String(raw[item.detail] ?? '').trim() : ''
      if (detailRaw) detailTexts[group.key] = detailRaw
      const totalRaw = item.total >= 0 ? String(raw[item.total] ?? '').trim() : ''
      if (totalRaw) totalTexts[group.key] = totalRaw
      if (group.key === 'lateWithin10' || group.key === 'lateOver10' || group.key === 'earlyLeave' || group.key === 'noClockRecord') {
        values[group.key] = value
      }
      else if (present) {
        minutes[group.key as MinuteField] = value
      }
    }

    // 迟到合计：合计列优先，缺失或留空时用两档迟到相加
    const lateTotalValue = plan.lateTotal >= 0 ? cellToCount(raw[plan.lateTotal]) : undefined
    if (lateTotalValue === null) invalid.push(`${fieldLabels.lateTotal}不是有效的次数（应为非负整数）`)
    const hasLateDetail = plan.groups.some(item => item.group.key === 'lateWithin10' || item.group.key === 'lateOver10')
    const lateDetail = values.lateWithin10 + values.lateOver10
    values.lateTotal = lateTotalValue ?? (hasLateDetail ? lateDetail : 0)
    if (typeof lateTotalValue === 'number' && hasLateDetail && lateTotalValue !== lateDetail) {
      warnings.push(`${fieldLabels.lateTotal}：两档迟到相加 ${lateDetail} 与合计列 ${lateTotalValue} 不一致，按合计列导入`)
    }

    const importNote = plan.note >= 0 ? String(raw[plan.note] ?? '').trim() : ''

    const candidates = rosterByName.value.get(normalizeText(rawName)) ?? []
    const matched: AttendanceLedgerRow | null = candidates.length === 1 ? candidates[0] : null
    let status: RowStatus = 'ready'
    let note = ''
    if (candidates.length > 1) { status = 'ambiguous'; note = `有 ${candidates.length} 个同名员工，请在「对应员工」里指定` }
    else if (!candidates.length) { status = 'missing'; note = '名单里没有这个姓名，请在「对应员工」里指定或检查错别字' }
    if (invalid.length) status = 'invalid'

    rows.push({ line: index + 1, rawName, matched, status, note, values, minutes, detailTexts, totalTexts, importNote, invalid, warnings, outcome: null })
  }
  if (!rows.length) throw new Error('没有解析到任何员工行，请检查姓名列')
  return rows
}

const readyRows = computed(() => preview.value.filter(row => row.matched && !row.invalid.length))
const readyIds = computed(() => new Set(readyRows.value.map(row => row.matched!.employeeId)))
const showLeaveColumn = computed(() => minuteColumns.value.includes('importLeaveMinutes'))
const showOvertimeColumn = computed(() => minuteColumns.value.some(key => key.startsWith('importOvertime')))
/** 提示行要横跨整张表：行 + 姓名 + 员工 + 5 个次数列 + 可选的请假/加班 + 备注 + 状态。 */
const columnCount = computed(() => 3 + IMPORT_FIELDS.length + (showLeaveColumn.value ? 1 : 0) + (showOvertimeColumn.value ? 1 : 0) + 2)

/** 有过导入记录的台账行：文件里没出现时，这次导入会把它们清空。 */
function hasImportedRecords(row: AttendanceLedgerRow) {
  return Boolean(row.importedAt) || Boolean(row.importNote)
    || [row.lateWithin10, row.lateOver10, row.lateTotal, row.earlyLeave, row.noClockRecord].some(value => typeof value === 'number')
    || [row.importLeaveMinutes, row.importOvertimeWeekdayMinutes, row.importOvertimeSaturdayMinutes, row.importOvertimeSundayMinutes].some(value => typeof value === 'number')
    || Boolean(row.importDetailTexts)
}
const clearedCount = computed(() => roster.value.filter(row => hasImportedRecords(row) && !readyIds.value.has(row.employeeId)).length)

/** 请假：明细原文（「0.5天，年假抵扣」）与合计列一起给，导入取的是合计。 */
function leaveCell(row: PreviewRow) {
  const detail = row.detailTexts.importLeaveMinutes
  const total = row.totalTexts.importLeaveMinutes
  const minutes = row.minutes.importLeaveMinutes
  const totalShown = total || (typeof minutes === 'number' ? formatMinutes(minutes) : '')
  if (detail) return totalShown ? `${detail}（合计 ${totalShown}）` : detail
  return totalShown || '—'
}

/** 次数的显示：明细列原文优先（「1+1+1+1」原样），没有原文时显示数字。 */
function countCell(row: PreviewRow, key: ImportField) {
  return row.detailTexts[key] ?? row.values[key]
}

/** 悬停提示：原文旁边给出实际导入的数字，避免只看表达式不知道总和。 */
function countCellTitle(row: PreviewRow, key: ImportField) {
  const raw = row.detailTexts[key]
  return raw ? `按 ${row.values[key]} 次导入` : ''
}

/**
 * 加班按「工作日 / 周六 / 周日」各占一行：列宽有限，拼成一行会挤出横向滚动。
 * 明细原文 + 合计一起给（导入实际取的是合计）；原文补「小时」——文件里这一列的单位就是小时。
 */
function overtimeParts(row: PreviewRow) {
  const raw = row.detailTexts
  const totals = row.totalTexts
  const withUnit = (text: string) => (/小时|时|h$/i.test(text) ? text : `${text} 小时`)
  const part = (detail: string | undefined, total: string | undefined, minutes: number | undefined) => {
    const totalShown = total ? withUnit(total) : (typeof minutes === 'number' ? formatMinutes(minutes) : '')
    if (!detail) return totalShown
    return totalShown ? `${withUnit(detail)}（合计 ${totalShown}）` : withUnit(detail)
  }
  return [
    ['工作日', part(raw.importOvertimeWeekdayMinutes, totals.importOvertimeWeekdayMinutes, row.minutes.importOvertimeWeekdayMinutes)],
    ['周六', part(raw.importOvertimeSaturdayMinutes, totals.importOvertimeSaturdayMinutes, row.minutes.importOvertimeSaturdayMinutes)],
    ['周日', part(raw.importOvertimeSundayMinutes, totals.importOvertimeSundayMinutes, row.minutes.importOvertimeSundayMinutes)],
  ]
    .filter(([, text]) => Boolean(text))
    .map(([label, text]) => `${label} ${text}`)
}

function pickEmployee(row: PreviewRow, employeeId: string) {
  row.matched = roster.value.find(item => item.employeeId === employeeId) ?? null
  if (row.matched) {
    row.status = row.invalid.length ? 'invalid' : 'ready'
    row.note = ''
  }
}

async function loadRoster() {
  rosterLoading.value = true
  try {
    const response = await getAttendanceLedger(props.month, 'company')
    if (response.ok === false) throw new Error(String(response.error || '读取员工名单失败'))
    roster.value = response.data?.rows ?? []
    if (typeof response.data?.dayMinutes === 'number' && response.data.dayMinutes > 0) dayMinutes.value = response.data.dayMinutes
  }
  catch (error) {
    roster.value = []
    toast.error(errorMessage(error, '读取员工名单失败'))
  }
  finally {
    rosterLoading.value = false
  }
}

function errorMessage(error: unknown, fallback: string) {
  const value = error as { response?: { data?: { message?: string, error?: string } }, message?: string }
  return value?.response?.data?.message || value?.response?.data?.error || value?.message || fallback
}

/** 标题行常写「11月考勤」：只有月份没有年份，与当前月份对不上时要提醒。 */
function detectFileMonth(matrix: unknown[][], headerRow: number) {
  for (let row = 0; row < headerRow; row++) {
    for (const cell of matrix[row] ?? []) {
      const match = String(cell ?? '').match(/(\d{1,2})\s*月/)
      if (match) {
        const month = Number(match[1])
        if (month >= 1 && month <= 12) return month
      }
    }
  }
  return null
}

async function handleFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  parsing.value = true
  fileName.value = file.name
  preview.value = []
  fileMonth.value = null
  minuteColumns.value = []
  try {
    if (!roster.value.length) await loadRoster()
    const buffer = await file.arrayBuffer()
    const book = XLSX.read(buffer, { type: 'array' })
    const sheet = book.Sheets[book.SheetNames[0]]
    if (!sheet) throw new Error('文件里没有工作表')
    const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, blankrows: false, defval: '' })
    const plan = planColumns(matrix)
    fileMonth.value = detectFileMonth(matrix, plan.headerRow)
    minuteColumns.value = plan.groups.filter(item => item.detail >= 0 || item.total >= 0).map(item => item.group.key as MinuteField).filter(key => key.startsWith('import'))
    preview.value = buildPreview(matrix, plan)
  }
  catch (error) {
    preview.value = []
    toast.error(errorMessage(error, '文件解析失败'))
  }
  finally {
    parsing.value = false
    if (input) input.value = ''
  }
}

function downloadTemplate() {
  const header1 = ['姓名', '迟到', null, null, '早退', '无打卡记录', '备注']
  const header2 = [null, '10分钟以内', '10分钟以上', '合计', null, null, null]
  const sheet = XLSX.utils.aoa_to_sheet([header1, header2, ['（示例）', 0, 0, 0, 0, 0, '']])
  sheet['!merges'] = [{ s: { r: 0, c: 1 }, e: { r: 0, c: 3 } }]
  sheet['!cols'] = [{ wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 10 }, { wch: 10 }, { wch: 14 }, { wch: 40 }]
  const book = XLSX.utils.book_new()
  XLSX.utils.book_append_sheet(book, sheet, '考勤记录')
  XLSX.writeFile(book, `考勤导入模板_${props.month}.xlsx`)
}

async function submit() {
  if (importing.value || !readyRows.value.length) return
  importing.value = true
  try {
    const entries: AttendanceLedgerImportEntry[] = readyRows.value.map(row => ({
      employeeId: row.matched!.employeeId,
      name: row.rawName,
      ...row.values,
      // 文件里没有的时长列不传：后端按整月快照把它们清空
      ...row.minutes,
      // 明细原文（「1+1+1+1」）原样提交，台账上照原样显示
      importDetailTexts: row.detailTexts,
      importNote: row.importNote,
    }))
    const response = await importAttendanceLedgerRecords(props.month, entries)
    if (response.ok === false) throw new Error(String(response.error || '导入失败'))
    const results = response.data?.results ?? []
    const cleared = response.data?.cleared ?? []
    for (const row of preview.value) {
      row.outcome = results.find(item => item.employeeId === row.matched?.employeeId) ?? null
    }
    const failed = results.filter(item => item.status === 'failed').length
    const succeeded = results.length - failed
    emit('imported')
    // 全部成功就直接关掉：导入是整月覆盖，结果在台账里看更清楚。
    // 有失败行时留在弹窗里，让失败原因露在眼前，不能静默关掉当成功。
    if (failed) {
      toast.error(`导入完成：成功 ${succeeded} 人，失败 ${failed} 人`)
      await loadRoster()
      return
    }
    toast.success(cleared.length ? `已覆盖 ${succeeded} 人，清空 ${cleared.length} 人` : `已覆盖 ${succeeded} 人的考勤记录`)
    open.value = false
  }
  catch (error) {
    toast.error(errorMessage(error, '导入失败'))
  }
  finally {
    importing.value = false
  }
}

watch(open, value => {
  if (!value) {
    preview.value = []
    fileName.value = ''
    fileMonth.value = null
    minuteColumns.value = []
    return
  }
  void loadRoster()
}, { immediate: true })

watch(() => props.month, () => {
  preview.value = []
  fileName.value = ''
  fileMonth.value = null
  minuteColumns.value = []
  if (open.value) void loadRoster()
})
</script>

<template>
  <Dialog v-model:open="open">
    <DialogContent class="flex max-h-[90vh] flex-col gap-4 sm:max-w-6xl">
      <DialogHeader class="shrink-0">
        <DialogTitle>导入考勤记录 · {{ month }}</DialogTitle>
        <DialogDescription>
          按整月替换：文件里每个人的次数以文件为准（空白按 0），备注也按文件覆盖或清空；
          文件里没有的人，本月导入的次数与备注一并清空。实到与确认说明不受影响。
          模板里的请假与加班会一并导入：加班以导入值为准，请假只登记在导入信息里与审批单核对。
        </DialogDescription>
      </DialogHeader>

      <div class="flex shrink-0 flex-wrap items-center gap-2">
        <input ref="fileInput" type="file" accept=".xlsx,.xls,.csv" class="hidden" @change="handleFile">
        <Button size="sm" :disabled="parsing || importing || rosterLoading" @click="fileInput?.click()"><Upload class="mr-1.5 size-4" />{{ parsing ? '解析中…' : '选择文件' }}</Button>
        <Button size="sm" variant="outline" :disabled="importing" @click="downloadTemplate"><Download class="mr-1.5 size-4" />下载模板</Button>
        <span v-if="fileName" class="text-xs text-muted-foreground">{{ fileName }}</span>
        <span v-else-if="rosterLoading" class="text-xs text-muted-foreground">读取员工名单…</span>
      </div>

      <p v-if="monthWarning" class="shrink-0 rounded-md border border-amber-500/40 px-3 py-2 text-xs text-amber-700 dark:text-amber-400">{{ monthWarning }}</p>

      <p v-if="!preview.length" class="shrink-0 rounded-md border border-dashed py-8 text-center text-sm text-muted-foreground">选择考勤表后，这里会先显示逐行核对结果，确认无误再导入</p>

      <div v-else class="flex min-h-0 flex-1 flex-col gap-2">
        <p class="text-xs text-muted-foreground">
          将覆盖 {{ readyRows.length }} 人<span v-if="clearedCount">，另有 {{ clearedCount }} 人旧导入记录会被清空</span>
        </p>
        <!-- 只有表格自己滚：底部按钮与顶部说明留在原位（内部 table 容器放开 overflow，统一由这层滚） -->
        <div class="min-h-0 flex-1 overflow-y-auto rounded-md border [&_[data-slot=table-container]]:overflow-visible">
          <Table class="w-full table-fixed text-xs">
            <TableHeader class="[&_th]:sticky [&_th]:top-0 [&_th]:z-10 [&_th]:bg-background">
              <TableRow>
                <TableHead class="w-[4%] px-1">行</TableHead>
                <TableHead class="w-[9%] whitespace-normal px-1">表中姓名</TableHead>
                <TableHead class="w-[13%] px-1">对应员工</TableHead>
                <TableHead v-for="key in IMPORT_FIELDS" :key="key" class="w-[7%] whitespace-normal px-1 text-right" :title="fieldLabels[key]">{{ shortFieldLabels[key] }}</TableHead>
                <TableHead v-if="showLeaveColumn" class="w-[8%] whitespace-normal px-1 text-right">请假</TableHead>
                <TableHead v-if="showOvertimeColumn" class="px-1">加班</TableHead>
                <TableHead class="w-[10%] whitespace-normal px-1">备注</TableHead>
                <TableHead class="w-[8%] whitespace-normal px-1">状态</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <template v-for="row in preview" :key="row.line">
                <TableRow>
                <TableCell class="px-1 tabular-nums text-muted-foreground">{{ row.line }}</TableCell>
                <TableCell class="whitespace-normal break-words px-1 font-medium">{{ row.rawName }}</TableCell>
                <TableCell class="whitespace-normal px-1">
                  <Select :model-value="row.matched?.employeeId ?? ''" @update:model-value="value => pickEmployee(row, String(value ?? ''))">
                    <SelectTrigger size="sm" class="w-full text-xs" :aria-label="`指定${row.rawName}对应的员工`">
                      <!-- 只显示姓名：工号已经在下拉里区分同名，摆在触发器里是重复信息 -->
                      <span class="truncate" :class="row.matched ? '' : 'text-muted-foreground'" :title="row.matched?.name || row.matched?.displayName || ''">{{ row.matched?.name || row.matched?.displayName || '请选择员工' }}</span>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem v-for="person in roster" :key="person.employeeId" :value="person.employeeId">
                        {{ person.name }}<span v-if="needsDisambiguation(person)" class="text-muted-foreground">（{{ person.department || '同部门' }}）</span>
                      </SelectItem>
                    </SelectContent>
                  </Select>
                  <div v-if="row.matched?.department" class="mt-1 break-words text-[11px] text-muted-foreground">{{ row.matched.department }}</div>
                </TableCell>
                <TableCell v-for="key in IMPORT_FIELDS" :key="key" class="whitespace-normal break-words px-1 text-right tabular-nums" :title="countCellTitle(row, key)">{{ countCell(row, key) }}</TableCell>
                <TableCell v-if="showLeaveColumn" class="whitespace-normal break-words px-1 text-right tabular-nums">{{ leaveCell(row) }}</TableCell>
                <TableCell v-if="showOvertimeColumn" class="whitespace-normal px-1 text-muted-foreground">
                  <template v-if="overtimeParts(row).length">
                    <div v-for="part in overtimeParts(row)" :key="part" class="break-words">{{ part }}</div>
                  </template>
                  <span v-else>—</span>
                </TableCell>
                <TableCell class="whitespace-normal px-1">
                  <div v-if="row.importNote" class="whitespace-normal break-words text-muted-foreground">{{ row.importNote }}</div>
                  <span v-else class="text-muted-foreground">—</span>
                </TableCell>
                <TableCell class="whitespace-normal break-words px-1">
                  <Badge v-if="row.outcome" :variant="row.outcome.status === 'failed' ? 'destructive' : 'outline'">
                    {{ row.outcome.status === 'failed' ? '失败' : row.outcome.status === 'created' ? '已新建行' : '已更新' }}
                  </Badge>
                  <Badge v-else-if="row.status === 'ready'" variant="outline">待导入</Badge>
                  <Badge v-else variant="outline" class="text-amber-700 dark:text-amber-400" :title="row.note">{{ statusLabels[row.status] }}</Badge>
                </TableCell>
              </TableRow>
              <!-- 数据问题与明细/合计不一致的提示：整行铺开，不挤在窄列里把行撑高 -->
              <TableRow v-if="row.invalid.length || row.warnings.length || row.outcome?.status === 'failed'" class="hover:bg-transparent">
                <TableCell :colspan="columnCount" class="whitespace-normal break-words border-0 px-1 pb-2 pt-0 text-[11px]">
                  <div v-if="row.outcome?.status === 'failed'" class="text-destructive">失败：{{ row.outcome.error }}</div>
                  <div v-if="row.invalid.length" class="text-muted-foreground">{{ row.invalid.join('；') }}</div>
                  <div v-for="warning in row.warnings" :key="warning" class="text-amber-700 dark:text-amber-400">{{ warning }}</div>
                </TableCell>
              </TableRow>
              </template>
            </TableBody>
          </Table>
        </div>
      </div>

      <DialogFooter class="shrink-0">
        <Button variant="outline" :disabled="importing" @click="open = false">关闭</Button>
        <Button :disabled="!readyRows.length || importing || rosterLoading" @click="submit">{{ importing ? '导入中…' : `覆盖导入 ${readyRows.length} 人` }}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
