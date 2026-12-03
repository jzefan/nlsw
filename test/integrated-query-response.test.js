const test = require('node:test');
const assert = require('node:assert/strict');

const mongoose = require('mongoose');
const Bill = require('../models/Bill');
const Invoice = require('../models/Invoice');
const Settle = require('../models/Settle');
const Vehicle = require('../models/Vehicle');
const { getIntegratedQuery, __testables } = require('../controllers/api/report');
const { getInvoiceBill } = require('../controllers/query');

test('buildIntegratedQueryEmptyResponse returns ok=true for empty results', () => {
  assert.deepEqual(__testables.buildIntegratedQueryEmptyResponse(), {
    ok: true,
    bills: [],
    total: 0,
    message: '暂无符合条件的数据',
  });
});

test('normalizeIntegratedQueryTextFields trims order and bill numbers', () => {
  assert.deepEqual(__testables.normalizeIntegratedQueryTextFields({
    fOrder: '  OS126020032  ',
    fBno: '\tTB123456 \n',
    fCustomerName: '  保留原样  ',
  }), {
    fOrder: 'OS126020032',
    fBno: 'TB123456',
    fCustomerName: '  保留原样  ',
  });
});

test('integrated query applies explicit price permissions to rows and exports in both query APIs', async t => {
  const tenantId = new mongoose.Types.ObjectId();
  const billId = new mongoose.Types.ObjectId();
  const bill = {
    _id: billId, bill_no: 'B1', order_no: 'O1', order_item_no: 1,
    block_num: 2, weight: 10, left_num: 1, collection_price: 0, customer_price: 350,
    invoices: [{
      inv_no: 'I1', num: 2, veh_ves_name: '船1', price: 20, veh_ves_price: 30,
      vehicles: [{ inner_waybill_no: 'V1', veh_name: '车1', veh_price: 40 }],
    }],
  };
  const invoice = { waybill_no: 'I1', bills: [{ bill_id: billId }], incoming_price_remark: '客户报价记录' };
  const queryResult = rows => ({ select() { return this; }, lean() { return this; }, exec: async () => structuredClone(rows) });
  t.mock.method(Bill, 'find', () => queryResult([bill]));
  t.mock.method(Invoice, 'find', () => queryResult([invoice]));
  t.mock.method(Settle, 'find', () => queryResult([]));
  t.mock.method(Vehicle, 'find', () => queryResult([]));
  t.mock.method(Invoice, 'aggregate', pipeline => ({
    allowDiskUse() { return this; },
    async exec() {
      const { $project: projection } = pipeline.find(stage => stage.$project);
      const metadata = { total: 1, totalSendNum: 2, totalSendWeight: 20 };
      const priceSources = { '$binv.price': 20, '$billDoc.collection_price': 0, '$binv.vehicles.veh_price': 40 };
      const row = { _id: billId };
      for (const field of ['price', 'collection_price', 'veh_price']) {
        if (projection[field]) row[field] = priceSources[projection[field]];
      }
      if (projection.veh_ves_price) row.veh_ves_price = 30;
      if (pipeline.at(-1).$facet) return [{ metadata: [metadata], data: [row] }];
      if (pipeline.at(-1).$group) return [metadata];
      return [row];
    },
  }));

  async function getRow(handler, privilege, query) {
    const req = { query, user: { privilege }, tenantId };
    let result;
    await handler(req, { json: body => { result = body; } });
    assert.equal(result.ok, true, result.error);
    return result.bills[0];
  }

  for (const handler of [getIntegratedQuery, getInvoiceBill]) {
    for (const [privilege, customer, vehicle] of [
      [['operator', 'custSettle', 'vesselSettle'], false, false],
      [['admin'], false, false],
      [['seePrice'], true, false],
      [['seeVesselPrice'], false, true],
      [['admin', 'seePrice', 'seeVesselPrice'], true, true],
      ['00000001', true, false],
    ]) {
      const filters = handler === getIntegratedQuery ? [{ fBno: 'B1' }, {}] : [{ fBno: 'B1' }];
      for (const filter of filters) {
        const standard = await getRow(handler, privilege, filter);
        assert.equal(standard.price, customer ? 20 : undefined);
        assert.equal(standard.collection_price, customer ? 0 : undefined);
        assert.equal(standard.veh_ves_price, customer ? 30 : undefined);
        assert.equal(standard.veh_price, undefined);

        const ship = await getRow(handler, privilege, { ...filter, fShowDestForVessel: '1', isExport: 'true' });
        assert.equal(ship.veh_price, vehicle ? 40 : undefined);
        assert.equal(ship.price, undefined);
        assert.equal(ship.collection_price, customer ? 0 : undefined);
      }

      const unsent = await getRow(handler, privilege, { fBno: 'B1', fShowUnsend: '1' });
      assert.equal(unsent.customer_price, customer ? 350 : undefined);
      assert.equal(unsent.invoices[0].price, customer ? 20 : undefined);
      assert.equal(unsent.invoices[0].veh_ves_price, customer ? 30 : undefined);
      assert.equal(unsent.invoices[0].vehicles[0].veh_price, vehicle ? 40 : undefined);
      assert.equal(unsent.invoices[0].vehicles[0].veh_name, '车1');

      const invoiceFirst = await getRow(handler, privilege, { fType: 'invoice-first' });
      assert.equal(invoiceFirst.incoming_price_remark, customer ? '客户报价记录' : undefined);
    }
  }
});
