<script setup lang="ts">
import { ref } from 'vue'
import { toast } from 'vue-sonner'

import { formatNumber } from '@/utils/format'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from '@/components/ui/input-group'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import * as settleApi from '@/services/api/settle.api'

import { inputToUnitPrice, priceAmount, priceModeFromDb, priceModeToDb, unitPriceToInput } from '../price-mode'

import type { PriceMode } from '../types'

const emit = defineEmits(['confirm'])

interface RecordGroup {
  id: string
  name: string
  wno: string
  shipFrom: string
  shipTo: string
  totalWeight: number
  totalPrice: number
  price: number
  priceInput: string
  /** 单价的精确值（元/吨）：入库用它，priceInput 只是按输入方式取整后的显示 */
  exactUnitPrice: number
  /** 上次程序写入的显示值，用作「用户有没有改过」的基准 */
  lastRenderedPrice: string
  remarkInput: string
  details: Array<{ wno: string; weight: number }>
}

type VesselGroup = RecordGroup
type VehicleGroup = RecordGroup

const visible = ref(false)
const saving = ref(false)
const priceMode = ref<PriceMode>('unit')

const vesselGroups = ref<VesselGroup[]>([])
const vehicleGroups = ref<VehicleGroup[]>([])
const selectedRecords = ref<any[]>([])
const selectedInnerNo = ref<string[]>([])
const dbRecords = ref<any[]>([])

// 统一价格
const unifiedPrice = ref('')
const unifiedRemark = ref('')

function applyUnifiedPrice() {
  vesselGroups.value.forEach((group) => {
    group.priceInput = unifiedPrice.value
    group.remarkInput = unifiedRemark.value
  })
  vehicleGroups.value.forEach((group) => {
    group.priceInput = unifiedPrice.value
    group.remarkInput = unifiedRemark.value
  })
}

// 每个输入框维护「单价的精确值 + 上次程序写入的显示值」：
// 界面上的值仍等于基准 → 用户没改过 → 换算沿用精确值，
// 避免「显示取整 → 再乘回去」的漂移（打包价 500 → 显示 15.273 → 切回打包价 499.99）。
function setGroupPriceDisplay(group: RecordGroup, unitPrice: number, mode: PriceMode) {
  group.exactUnitPrice = unitPrice
  group.lastRenderedPrice = unitPriceToInput(unitPrice, group.totalWeight || 0, mode)
  group.priceInput = group.lastRenderedPrice
}

// 当前输入框对应的单价精确值；mode 显式传入（v-model 与 @update:model-value 的先后顺序不可依赖）
function groupExactUnitPrice(group: RecordGroup, mode: PriceMode) {
  if (String(group.priceInput ?? '') === group.lastRenderedPrice) {
    return group.exactUnitPrice
  }
  return inputToUnitPrice(group.priceInput, group.totalWeight || 0, mode)
}

function open(selected: any[], innerNos: string[], allRecords: any[]) {
  selectedRecords.value = selected
  selectedInnerNo.value = innerNos
  dbRecords.value = allRecords
  // 按选中记录回显上次的输入方式（价格落库前一律换算成单价，所以要换算回来展示）
  const mode = resolveInitialMode(selected, innerNos, allRecords)
  priceMode.value = mode
  unifiedPrice.value = ''
  unifiedRemark.value = ''

  // 构建车船号列表（主运单，每条记录独立）
  const vesselList: VesselGroup[] = []
  selected.forEach((record) => {
    const vehName = record.vehicle_vessel_name
    if (!vehName) return

    const group: VesselGroup = {
      id: generateId(`${vehName}_${record.waybill_no}`),
      name: vehName,
      wno: record.waybill_no,
      shipFrom: record.ship_from || '',
      shipTo: record.ship_to || '',
      totalWeight: record.total_weight,
      totalPrice: priceAmount(record.vessel_price || 0, record.total_weight, priceModeFromDb(record.price_mode)),
      price: record.vessel_price || 0,
      priceInput: '',
      exactUnitPrice: 0,
      lastRenderedPrice: '',
      remarkInput: record.price_remark || '',
      details: [{ wno: record.waybill_no, weight: record.total_weight }],
    }
    setGroupPriceDisplay(group, record.vessel_price || 0, mode)
    vesselList.push(group)
  })

  // 构建车辆列表（内部运单，同一 inner_waybill_no + veh_name 的记录需要聚合）
  const vehicleList: VehicleGroup[] = []
  innerNos.forEach((innerNo) => {
    const inv = getInvoiceByInnerNo(innerNo, allRecords)
    if (!inv) return

    // 先聚合同一 inner_waybill_no 下相同车名的记录
    let aggregatedWeight = 0
    let vehPrice = 0
    let vehName = ''
    let priceRemark = ''
    let vehMode = 0

    inv.bills?.forEach((bill: any) => {
      bill.vehicles?.forEach((veh: any) => {
        if (veh.inner_waybill_no === innerNo) {
          aggregatedWeight += veh.send_weight
          vehPrice = veh.veh_price || 0
          vehMode = veh.price_mode || 0
          vehName = veh.veh_name
          priceRemark = veh.price_remark || ''
        }
      })
    })

    if (vehName) {
      const group: VehicleGroup = {
        id: generateId(`${vehName}_${innerNo}`),
        name: vehName,
        wno: innerNo,
        shipFrom: inv.ship_from || '',
        shipTo: inv.ship_to || '',
        totalWeight: aggregatedWeight,
        totalPrice: priceAmount(vehPrice, aggregatedWeight, priceModeFromDb(vehMode)),
        price: vehPrice,
        priceInput: '',
        exactUnitPrice: 0,
        lastRenderedPrice: '',
        remarkInput: priceRemark,
        details: [{ wno: innerNo, weight: aggregatedWeight }],
      }
      setGroupPriceDisplay(group, vehPrice || 0, mode)
      vehicleList.push(group)
    }
  })

  vesselGroups.value = vesselList
  vehicleGroups.value = vehicleList

  visible.value = true
}

// 价格模式切换：按各组的单价精确值重新渲染显示（绝不拿显示值来回乘除）
function handlePriceModeChange(newMode: string) {
  const mode: PriceMode = newMode === 'bale' ? 'bale' : 'unit'
  // 输入框里现存的仍是「切换前那种方式」的值，解析时要按旧方式
  const prevMode: PriceMode = mode === 'unit' ? 'bale' : 'unit'

  // 统一价格无法转换（没有对应重量），直接清空
  unifiedPrice.value = ''

  ;[...vesselGroups.value, ...vehicleGroups.value].forEach((group) => {
    setGroupPriceDisplay(group, groupExactUnitPrice(group, prevMode), mode)
  })
}

async function handleConfirm() {
  try {
    saving.value = true

    const wnoList: string[] = []
    const priceData: any[] = []
    const mode = priceModeToDb(priceMode.value)

    // 处理车船号价格
    selectedRecords.value.forEach((record) => {
      const group = vesselGroups.value.find((g) => g.wno === record.waybill_no)
      if (!group || !group.priceInput) return
      // 发运重量为 0 的只能按打包价录入；每吨单价算不出金额，跳过不提交
      if (priceMode.value === 'unit' && !(group.totalWeight > 0)) return

      const price = Number.parseFloat(group.priceInput)
      if (isNaN(price) || (price < 0 && price !== -1)) return

      // 入库用单价精确值（显示值是取整过的，不能拿它回算）
      const unitPrice = groupExactUnitPrice(group, priceMode.value)

      wnoList.push(record.waybill_no)
      priceData.push({
        wno: record.waybill_no,
        price: priceMode.value === 'unit' ? price * record.total_weight : price,
        inner: 0,
        mode,
        unitPrice,
        remark: group.remarkInput,
      })
    })

    // 处理车辆价格
    selectedInnerNo.value.forEach((innerNo) => {
      const inv = getInvoiceByInnerNo(innerNo, dbRecords.value)
      if (!inv) return

      const group = vehicleGroups.value.find((g) => g.wno === innerNo)
      if (!group || !group.priceInput) return
      // 同上：发运重量为 0 的只能按打包价录入
      if (priceMode.value === 'unit' && !(group.totalWeight > 0)) return

      const price = Number.parseFloat(group.priceInput)
      if (isNaN(price) || (price < 0 && price !== -1)) return

      // 同上：入库用单价精确值
      const unitPrice = groupExactUnitPrice(group, priceMode.value)

      if (!wnoList.includes(inv.waybill_no)) {
        wnoList.push(inv.waybill_no)
      }

      priceData.push({
        wno: innerNo,
        price: priceMode.value === 'unit' ? price * group.totalWeight : price,
        inner: 1,
        mode,
        unitPrice,
        remark: group.remarkInput,
      })
    })

    if (priceData.length === 0) {
      toast.warning('请至少输入一个价格')
      return
    }

    await settleApi.updateVesselPrice({
      wnoList,
      priceData,
    })

    toast.success('批量价格更新成功')
    visible.value = false
    emit('confirm', priceData)
  } catch (error: any) {
    toast.error(error.message || '批量价格更新失败')
  } finally {
    saving.value = false
  }
}

function handleClose(open: boolean) {
  if (!open && !saving.value) {
    visible.value = false
  }
}

// 根据内部运单号查找运单
function getInvoiceByInnerNo(innerNo: string, records: any[]) {
  const wno = innerNo.substring(0, 17)
  return records.find((inv) => inv.waybill_no === wno)
}

// 查内部运单对应的车辆记录（取最后一条匹配，与价格聚合口径一致）
function findVehicle(inv: any, innerNo: string) {
  let hit: any = null
  inv?.bills?.forEach((bill: any) => {
    (bill.vehicles || []).forEach((veh: any) => {
      if (veh.inner_waybill_no === innerNo) {
        hit = veh
      }
    })
  })
  return hit
}

// 打开时该用什么输入方式：以第一条选中记录为准。
// 同一批里方式可能不一致，这只影响展示口径，不改任何数值。
function resolveInitialMode(selected: any[], innerNos: string[], allRecords: any[]): PriceMode {
  if (selected.length > 0) {
    return priceModeFromDb(selected[0].price_mode)
  }
  if (innerNos.length > 0) {
    const inv = getInvoiceByInnerNo(innerNos[0], allRecords)
    return priceModeFromDb(findVehicle(inv, innerNos[0])?.price_mode)
  }
  return 'unit'
}

// 生成唯一ID（替换特殊字符）
function generateId(name: string): string {
  return name.replace(/[\s()#]+/g, '_')
}

defineExpose({ open })
</script>

<template>
  <Dialog :open="visible" @update:open="handleClose">
    <DialogContent class="sm:max-w-[800px] max-h-[90vh] flex flex-col">
      <DialogHeader>
        <DialogTitle>批量输入价格</DialogTitle>
      </DialogHeader>

      <div class="flex-1 overflow-y-auto py-4 px-1">
        <!-- 输入方式 -->
        <div class="grid grid-cols-4 items-center gap-4 mb-6">
          <Label class="text-right">输入方式</Label>
          <div class="col-span-3">
            <RadioGroup v-model="priceMode" class="flex gap-4" @update:model-value="handlePriceModeChange">
              <div class="flex items-center space-x-2">
                <RadioGroupItem id="batch-mode-unit" value="unit" />
                <Label html-for="batch-mode-unit">每吨单价</Label>
              </div>
              <div class="flex items-center space-x-2">
                <RadioGroupItem id="batch-mode-bale" value="bale" />
                <Label html-for="batch-mode-bale">打包价</Label>
              </div>
            </RadioGroup>
          </div>
        </div>

        <!-- 统一价格 -->
        <div class="mb-6 p-3 bg-primary/5 rounded-md border border-primary/20">
          <div class="grid grid-cols-4 items-start gap-4">
            <Label class="text-right pt-2 font-medium">统一价格</Label>
            <div class="col-span-3 space-y-2">
              <div class="flex items-center gap-4">
                <InputGroup class="flex-1">
                  <InputGroupInput v-model="unifiedPrice" type="number" placeholder="输入统一价格" step="0.01" />
                  <InputGroupAddon align="inline-end">
                    <InputGroupText>¥</InputGroupText>
                  </InputGroupAddon>
                </InputGroup>
                <Input v-model="unifiedRemark" placeholder="统一备注" class="flex-1" />
              </div>
              <div class="flex items-center justify-between">
                <span class="text-[11px] text-muted-foreground">设置后点击"应用"将价格填入下方所有车船号</span>
                <Button size="sm" variant="secondary" :disabled="!unifiedPrice" @click="applyUnifiedPrice">
                  应用到全部
                </Button>
              </div>
            </div>
          </div>
        </div>

        <!-- 车船号列表 -->
        <div v-if="vesselGroups.length > 0" class="mb-6">
          <h4 class="text-sm font-bold border-b pb-2 mb-4 text-foreground">车船号列表</h4>
          <div
            v-for="group in vesselGroups"
            :key="group.id"
            class="mb-3 p-3 bg-muted/30 rounded-md border hover:bg-muted/50 transition-colors space-y-2"
          >
            <div class="flex items-center gap-3 text-sm">
              <span class="font-semibold shrink-0">{{ group.name }}</span>
              <span class="text-muted-foreground text-xs">{{ group.wno }}</span>
              <span v-if="group.shipFrom || group.shipTo" class="text-muted-foreground text-xs">
                {{ group.shipFrom }} → {{ group.shipTo }}
              </span>
              <span class="text-muted-foreground text-xs">{{ formatNumber(group.totalWeight) }}吨</span>
              <span v-if="priceMode === 'unit' && !(group.totalWeight > 0)" class="text-xs text-amber-600 whitespace-nowrap">
                重量为 0，请改用打包价
              </span>
              <span v-if="priceMode === 'unit' && group.priceInput && group.totalWeight" class="text-xs text-blue-600 whitespace-nowrap">
                ¥{{ formatNumber(parseFloat(group.priceInput) * group.totalWeight) }}
              </span>
              <span
                v-if="priceMode === 'bale' && group.priceInput && group.totalWeight"
                class="text-xs text-blue-600 whitespace-nowrap"
              >
                ¥{{ formatNumber(parseFloat(group.priceInput) / group.totalWeight) }}/吨
              </span>
            </div>
            <div class="flex items-center gap-3">
              <InputGroup class="flex-1">
                <InputGroupInput
                  v-model="group.priceInput"
                  type="number"
                  :placeholder="priceMode === 'unit' ? '单价(元/吨)' : (group.totalWeight > 0 ? '打包价(元)' : '总价(元)')"
                  step="0.001"
                  :disabled="priceMode === 'unit' && !(group.totalWeight > 0)"
                />
                <InputGroupAddon align="inline-end">
                  <InputGroupText>¥</InputGroupText>
                </InputGroupAddon>
              </InputGroup>
              <Input v-model="group.remarkInput" placeholder="备注" class="flex-1" />
            </div>
          </div>
        </div>

        <!-- 目的地为船的车辆 -->
        <div v-if="vehicleGroups.length > 0" class="mb-6">
          <h4 class="text-sm font-bold border-b pb-2 mb-4 text-foreground">目的地为(船)的车辆</h4>
          <div
            v-for="group in vehicleGroups"
            :key="group.id"
            class="mb-3 p-3 bg-muted/30 rounded-md border hover:bg-muted/50 transition-colors space-y-2"
          >
            <div class="flex items-center gap-3 text-sm">
              <span class="font-semibold shrink-0">{{ group.name }}</span>
              <span class="text-muted-foreground text-xs">{{ group.wno }}</span>
              <span v-if="group.shipFrom || group.shipTo" class="text-muted-foreground text-xs">
                {{ group.shipFrom }} → {{ group.shipTo }}
              </span>
              <span class="text-muted-foreground text-xs">{{ formatNumber(group.totalWeight) }}吨</span>
              <span v-if="priceMode === 'unit' && !(group.totalWeight > 0)" class="text-xs text-amber-600 whitespace-nowrap">
                重量为 0，请改用打包价
              </span>
              <span v-if="priceMode === 'unit' && group.priceInput && group.totalWeight" class="text-xs text-blue-600 whitespace-nowrap">
                ¥{{ formatNumber(parseFloat(group.priceInput) * group.totalWeight) }}
              </span>
              <span
                v-if="priceMode === 'bale' && group.priceInput && group.totalWeight"
                class="text-xs text-blue-600 whitespace-nowrap"
              >
                ¥{{ formatNumber(parseFloat(group.priceInput) / group.totalWeight) }}/吨
              </span>
            </div>
            <div class="flex items-center gap-3">
              <InputGroup class="flex-1">
                <InputGroupInput
                  v-model="group.priceInput"
                  type="number"
                  :placeholder="priceMode === 'unit' ? '单价(元/吨)' : (group.totalWeight > 0 ? '打包价(元)' : '总价(元)')"
                  step="0.001"
                  :disabled="priceMode === 'unit' && !(group.totalWeight > 0)"
                />
                <InputGroupAddon align="inline-end">
                  <InputGroupText>¥</InputGroupText>
                </InputGroupAddon>
              </InputGroup>
              <Input v-model="group.remarkInput" placeholder="备注" class="flex-1" />
            </div>
          </div>
        </div>
      </div>

      <DialogFooter>
        <Button variant="outline" @click="visible = false"> 取消 </Button>
        <Button :disabled="saving" @click="handleConfirm">
          <span v-if="saving" class="mr-2 animate-spin">⏳</span>
          确定
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</template>
