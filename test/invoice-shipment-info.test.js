const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const Bill = require('../models/Bill');
const OrderPlan = require('../models/OrderPlan');
const Vehicle = require('../models/Vehicle');
const invoiceApi = require('../controllers/api/invoice');

function id() { return new mongoose.Types.ObjectId(); }

function response() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

/** 假运单文档：还原 findOne(...).exec() 链与 save() */
function fakeInvoice(overrides = {}) {
  const doc = {
    _id: id(),
    waybill_no: '01202610180280001',
    report_title: '',
    ship_name: '北京南钢钢材销售有限公司',
    ship_customer: '北京南钢钢材销售有限公司',
    ship_from: '南钢',
    ship_to: '青县',
    ship_phone: '',
    ship_to_phone: '',
    ship_to_contact: '',
    saveCalls: 0,
    ...overrides,
  };
  doc.save = async function () {
    doc.saveCalls += 1;
    return doc;
  };
  return doc;
}

function req(body, waybillNo = '01202610180280001') {
  return { tenantId: id(), params: { waybillNo }, body };
}

/** 数据字典护栏：这个接口只许改 Invoice，任何字典模型被摸都算回归 */
function guardDataDicts(t) {
  const boom = () => { throw new Error('不应修改数据字典'); };
  t.mock.method(Bill, 'find', boom);
  t.mock.method(Bill, 'findOne', boom);
  t.mock.method(OrderPlan, 'findOne', boom);
  t.mock.method(Vehicle, 'find', boom);
  t.mock.method(Vehicle, 'findOne', boom);
}

test('Invoice schema 声明发货单位电话/目的地电话/联系人（strict 模式不会静默丢弃）', () => {
  for (const field of ['ship_phone', 'ship_to_phone', 'ship_to_contact']) {
    assert.ok(Invoice.schema.path(field), `Invoice schema 缺少字段 ${field}`);
  }
});

test('修改运单信息：六个字段落库，返回更新后的值，且不碰数据字典', async t => {
  const doc = fakeInvoice();
  t.mock.method(Invoice, 'findOne', () => ({ exec: async () => doc }));
  guardDataDicts(t);

  const res = response();
  await invoiceApi.updateInvoiceShipmentInfo(req({
    report_title: '军铁发货单',
    ship_from: '梅钢',
    ship_to: '天津',
    ship_to_phone: '022-12345678',
    ship_to_contact: '王五',
    ship_phone: '010-88889999',
  }), res);

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(doc.saveCalls, 1);
  assert.equal(doc.report_title, '军铁发货单');
  assert.equal(doc.ship_from, '梅钢');
  assert.equal(doc.ship_to, '天津');
  assert.equal(doc.ship_to_phone, '022-12345678');
  assert.equal(doc.ship_to_contact, '王五');
  assert.equal(doc.ship_phone, '010-88889999');
  assert.deepEqual(res.body.data, {
    waybill_no: doc.waybill_no,
    report_title: '军铁发货单',
    ship_from: '梅钢',
    ship_to: '天津',
    ship_to_phone: '022-12345678',
    ship_to_contact: '王五',
    ship_phone: '010-88889999',
  });
});

test('修改运单信息：入参首尾空格被修剪，report_title 允许传空串（回退公司名由前端处理）', async t => {
  const doc = fakeInvoice({ report_title: '旧抬头' });
  t.mock.method(Invoice, 'findOne', () => ({ exec: async () => doc }));
  guardDataDicts(t);

  const res = response();
  await invoiceApi.updateInvoiceShipmentInfo(req({
    report_title: '   ',
    ship_from: ' 南钢 ',
    ship_to: ' 青县 ',
    ship_to_phone: ' 13800000000 ',
  }), res);

  assert.equal(res.body.ok, true);
  assert.equal(doc.report_title, '');
  assert.equal(doc.ship_from, '南钢');
  assert.equal(doc.ship_to, '青县');
  assert.equal(doc.ship_to_phone, '13800000000');
});

test('修改运单信息：始发地/目的地缺失或为空时拒绝，不落库', async t => {
  const doc = fakeInvoice();
  t.mock.method(Invoice, 'findOne', () => ({ exec: async () => doc }));

  for (const body of [
    { ship_to: '天津' },
    { ship_from: '南钢' },
    { ship_from: '  ', ship_to: '天津' },
    { ship_from: '南钢', ship_to: '' },
  ]) {
    doc.saveCalls = 0;
    const res = response();
    await invoiceApi.updateInvoiceShipmentInfo(req(body), res);

    assert.equal(res.body.ok, false, JSON.stringify(body));
    assert.equal(doc.saveCalls, 0, JSON.stringify(body));
  }
});

test('修改运单信息：非字符串字段拒绝，不落库', async t => {
  const doc = fakeInvoice();
  t.mock.method(Invoice, 'findOne', () => ({ exec: async () => doc }));

  const res = response();
  await invoiceApi.updateInvoiceShipmentInfo(req({
    ship_from: '南钢',
    ship_to: '天津',
    ship_to_phone: 13800000000,
  }), res);

  assert.equal(res.body.ok, false);
  assert.equal(doc.saveCalls, 0);
});

test('修改运单信息：运单不存在时返回提示，不落库', async t => {
  t.mock.method(Invoice, 'findOne', () => ({ exec: async () => null }));
  guardDataDicts(t);

  const res = response();
  await invoiceApi.updateInvoiceShipmentInfo(req({
    report_title: '军铁发货单',
    ship_from: '南钢',
    ship_to: '青县',
  }), res);

  assert.equal(res.body.ok, false);
  assert.equal(res.body.message, '运单不存在');
});
