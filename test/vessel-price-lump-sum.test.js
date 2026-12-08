const test = require('node:test');
const assert = require('node:assert/strict');

const Invoice = require('../models/Invoice');
const Bill = require('../models/Bill');
const { updateVesselPrice } = require('../controllers/api/vessel_settle');
const {
  isLumpSumPrice,
  vesselAmount,
  vesselAmountExpr,
  vesselSinglePriceExpr,
} = require('../utils/vessel-price');

// 改动前各处的写法（单价×重量），用来证明「常规场景零差异」
function legacyAmount(price, weight) {
  return price > 0 ? price * weight : 0;
}

test('常规场景：与旧口径（单价×重量）完全一致', () => {
  const cases = [
    [16.5, 30],
    [16.5, 0.001],
    [0, 30],
    [-1, 30],
    [0, 0],
    [-1, 0],
    [68.424, 1234.567],
    [0.001, 0.001],
    [5000, 100],
  ];
  for (const [price, weight] of cases) {
    for (const mode of [0, 1, undefined]) {
      // 打包价 + 无重量是特例，单独覆盖
      if (mode === 1 && !(weight > 0) && price > 0) continue;
      assert.equal(
        vesselAmount(price, weight, mode),
        legacyAmount(price, weight),
        `price=${price} weight=${weight} mode=${mode}`,
      );
    }
  }
});

test('特例：发运重量为 0 的打包价 = 总价本身', () => {
  assert.equal(vesselAmount(500, 0, 1), 500);
  assert.equal(vesselAmount(500, 0, '1'), 500, 'mode 以字符串传 1 也应识别');
  assert.equal(isLumpSumPrice(500, 0, 1), true);
  assert.equal(isLumpSumPrice(500, undefined, 1), true, '重量缺失按 0 处理');
});

test('特例不越界：重量为 0 但按每吨单价录入，金额仍为 0', () => {
  assert.equal(vesselAmount(16.5, 0, 0), 0);
  assert.equal(isLumpSumPrice(16.5, 0, 0), false);
});

test('特例不越界：有重量时打包价录入存的仍是单价，金额仍按吨算', () => {
  assert.equal(vesselAmount(16.5, 30, 1), 495);
  assert.equal(isLumpSumPrice(16.5, 30, 1), false);
});

test('0（未录入）/ -1（不需结算）永远不算金额', () => {
  assert.equal(vesselAmount(0, 0, 1), 0);
  assert.equal(vesselAmount(-1, 0, 1), 0);
  assert.equal(vesselAmount(-1, 30, 1), 0);
});

test('聚合金额表达式：常规分支仍是 单价×重量', () => {
  const expr = vesselAmountExpr('$vessel_price', '$total_weight', '$price_mode');
  assert.equal(expr.$cond.length, 3);
  const [cond, lumpSumValue, normalValue] = expr.$cond;
  assert.equal(cond.$and.length, 3, '三个条件：打包价 + 无重量 + 有价格');
  assert.equal(lumpSumValue, '$vessel_price', '特例取该值本身');
  assert.deepEqual(normalValue, { $multiply: ['$vessel_price', '$total_weight'] });
});

test('聚合单价表达式：无重量打包价返回 0（没有单价）', () => {
  const expr = vesselSinglePriceExpr('$vessel_price', '$total_weight', '$price_mode');
  assert.equal(expr.$cond[1], 0);
  assert.equal(expr.$cond[2], '$vessel_price');
});

function makeRes() {
  const res = {};
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
}

function makeInvoice(overrides = {}) {
  return {
    waybill_no: 'W001',
    vessel_price: 0,
    price_mode: 0,
    price_remark: '',
    bills: [],
    saved: false,
    async save() {
      this.saved = true;
    },
    ...overrides,
  };
}

function makeReq(priceData, wnoList = ['W001']) {
  return { tenantId: 'tenant-test', body: { wnoList, priceData } };
}

test('落库：重量为 0 的打包价原样存进 vessel_price，price_mode=1', async () => {
  const invoice = makeInvoice({ total_weight: 0 });
  Invoice.find = () => ({ exec: async () => [invoice] });
  Bill.findById = () => ({ exec: async () => null });

  const res = makeRes();
  await updateVesselPrice(
    makeReq([{ wno: 'W001', price: 500, inner: 0, mode: 1, unitPrice: 500 }]),
    res,
  );

  assert.equal(res.body.ok, true);
  assert.equal(invoice.vessel_price, 500, '没有吨数可换算，总价原样落库');
  assert.equal(invoice.price_mode, 1);
});

test('落库：Infinity / NaN 不写入（重量为 0 误做除法的兜底）', async () => {
  const invoice = makeInvoice({ vessel_price: 88 });
  Invoice.find = () => ({ exec: async () => [invoice] });
  Bill.findById = () => ({ exec: async () => null });

  const res = makeRes();
  await updateVesselPrice(
    makeReq([{ wno: 'W001', price: 500, inner: 0, mode: 1, unitPrice: Infinity }]),
    res,
  );

  assert.equal(invoice.vessel_price, 0);

  await updateVesselPrice(
    makeReq([{ wno: 'W001', price: 500, inner: 0, mode: 1, unitPrice: NaN }]),
    res,
  );

  assert.equal(invoice.vessel_price, 0);
});

test('落库：内部车辆同样支持无重量打包价', async () => {
  const mainWno = '01202607280286001';
  const innerWno = '0120260728028600101';
  const vehicle = {
    inner_waybill_no: innerWno,
    veh_price: 0,
    price_mode: 0,
    price_remark: '',
  };
  const invoice = makeInvoice({
    waybill_no: mainWno,
    bills: [{ bill_id: null, vehicles: [vehicle] }],
  });
  Invoice.find = () => ({ exec: async () => [invoice] });
  Bill.findById = () => ({ exec: async () => null });

  const res = makeRes();
  await updateVesselPrice(
    makeReq([{ wno: innerWno, price: 300, inner: 1, mode: 1, unitPrice: 300 }], [innerWno]),
    res,
  );

  assert.equal(vehicle.veh_price, 300);
  assert.equal(vehicle.price_mode, 1);
  assert.equal(vesselAmount(vehicle.veh_price, 0, vehicle.price_mode), 300);
});
