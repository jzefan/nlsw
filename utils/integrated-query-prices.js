const { PERMISSIONS } = require('./permissions');
const { migrateBinaryToArray } = require('./privilege-migration');

function getIntegratedPricePermissions(privilege) {
  const permissions = Array.isArray(privilege) ? privilege : migrateBinaryToArray(privilege);
  return {
    canSeeCustomerPrice: permissions.includes(PERMISSIONS.SEE_PRICE),
    canSeeVehiclePrice: permissions.includes(PERMISSIONS.SEE_VESSEL_PRICE),
  };
}

function filterIntegratedPrices(rows, { canSeeCustomerPrice, canSeeVehiclePrice }) {
  if (canSeeCustomerPrice && canSeeVehiclePrice) return rows;

  return rows.map(row => {
    const result = { ...row };
    if (!canSeeCustomerPrice) {
      delete result.price;
      delete result.collection_price;
      delete result.veh_ves_price;
      delete result.customer_price;
      delete result.incoming_price_remark;
    }
    if (!canSeeVehiclePrice) delete result.veh_price;

    // 未配发可返回完整提单，包含运单与转运车辆明细。
    if (row.invoices?.length) {
      result.invoices = row.invoices.map(invoice => {
        const filtered = { ...invoice };
        if (!canSeeCustomerPrice) {
          delete filtered.price;
          delete filtered.veh_ves_price;
        }
        if (!canSeeVehiclePrice && invoice.vehicles?.length) {
          filtered.vehicles = invoice.vehicles.map(({ veh_price, ...vehicle }) => vehicle);
        }
        return filtered;
      });
    }
    return result;
  });
}

module.exports = { getIntegratedPricePermissions, filterIntegratedPrices };
