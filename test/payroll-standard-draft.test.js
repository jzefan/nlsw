const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const frontend = path.resolve(__dirname, '../front_end');
const ts = require(path.join(frontend, 'node_modules/typescript'));
const vue = require(path.join(frontend, 'node_modules/vue'));

function evaluate(source, dependencies, extras = {}) {
  const output = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  const context = { exports, module: { exports }, require: name => dependencies[name] || {}, ...extras };
  vm.runInNewContext(output, context);
  return context.module.exports;
}

// Execute the actual SFC script; isolate API writes and lifecycle mounting only.
function settings() {
  const utils = evaluate(fs.readFileSync(path.join(frontend, 'src/utils/payroll.ts'), 'utf8'), {});
  let standard = { basicPayCents: 500000, positionPayCents: 0, seniorityPayCents: 0, attendanceBonusCents: 0, companySocialInsuranceBaseCents: 0, personalSocialInsuranceBaseCents: 0, companyHousingFundBaseCents: 0, personalHousingFundBaseCents: 0, version: 1 };
  let reads = 0;
  const messages = [];
  const savedStandards = [];
  const api = {
    async getPayrollStandards() { reads++; return { ok: true, data: { rows: [{ employeeId: 'employee', name: '员工', standard: { ...standard } }] } }; },
    async getPayrollContributionScheme() { return { ok: true, data: { scheme: { ...utils.DEFAULT_CONTRIBUTION_SCHEME } } }; },
    async savePayrollStandard(employeeId, value, version) { assert.equal(employeeId, 'employee'); assert.equal(version, standard.version); savedStandards.push(value); standard = { ...value, version: version + 1 }; return { ok: true }; },
    async savePayrollContributionScheme() { return { ok: true }; },
  };
  const script = fs.readFileSync(path.join(frontend, 'src/pages/attendance/components/PayrollStandardSettings.vue'), 'utf8').split('<script setup lang="ts">')[1].split('</script>')[0];
  const fields = evaluate(fs.readFileSync(path.join(frontend, 'src/constants/payroll-fields.ts'), 'utf8'), {});
  const state = evaluate(`${script}\nmodule.exports = {load, startEdit, confirmEdit, startSchemeEdit, confirmSchemeEdit, openDeductionForRow, openDeductionDialog, deductionItemsFor, rows, drafts, deductionDrafts, deductionDialogOpen, editingId, schemeDraft, schemeEditing};`, {
    vue: { ...vue, onMounted() {} },
    'vue-sonner': { toast: { error: value => messages.push(value), success() {} } },
    '@/services/api/payroll.api': api,
    '@/utils/payroll': utils,
    '@/constants/payroll-fields': fields,
    '@/composables/use-device': { useDevice: () => ({ isMobile: false }) },
  }, { defineProps: () => ({ canEdit: true }), defineExpose() {} });
  return { ...state, reads: () => reads, messages, savedStandards };
}

test('只读态点「设置」先进入编辑态，勾选的项目随保存一起写进薪资标准', async () => {
  const state = settings();
  await state.load();
  const row = state.rows.value[0];
  assert.equal(state.editingId.value, '');

  state.openDeductionForRow(row);
  // 关键：不改状态就开弹窗，改完没有「保存」按钮，勾选会被静悄悄丢掉
  assert.equal(state.editingId.value, 'employee');
  assert.equal(state.deductionDialogOpen.value, true);

  state.deductionDrafts.value.employee.checked.child_education = true;
  state.deductionDrafts.value.employee.amount.child_education = '2000.00';
  await state.confirmEdit(row);

  assert.equal(state.savedStandards.length, 1);
  // 组件脚本跑在 vm 的独立上下文里，跨 realm 的对象原型不同，deepEqual 会比原型 → 用 JSON 比结构
  assert.equal(JSON.stringify(state.savedStandards[0].additionalDeductions), JSON.stringify([{ key: 'child_education', amountCents: 200000 }]));
  // 保存后按接口返回重新拉一遍，表格里就能显示已勾选的项目
  assert.equal(JSON.stringify(state.rows.value[0].standard.additionalDeductions), JSON.stringify([{ key: 'child_education', amountCents: 200000 }]));
});

test('勾选了但金额还是 0 的项目不显示，勾选状态本身仍保留', async () => {
  const state = settings();
  await state.load();
  const row = state.rows.value[0];
  row.standard.additionalDeductions = [
    { key: 'child_education', amountCents: 0 },
    { key: 'elderly_support', amountCents: 150000 },
  ];

  const shown = state.deductionItemsFor(row);
  assert.equal(JSON.stringify(shown), JSON.stringify([{ key: 'elderly_support', amountCents: 150000 }]), '¥0.00 那项不进列表');

  // 数据里仍留着它：打开弹窗应该还是勾着的，方便直接补金额
  state.openDeductionForRow(row);
  assert.equal(state.deductionDrafts.value.employee.checked.child_education, true);
});

test('勾选了却填了无效金额时拦住不保存，并提示是哪一项', async () => {
  const state = settings();
  await state.load();
  const row = state.rows.value[0];
  state.openDeductionForRow(row);
  state.deductionDrafts.value.employee.checked.housing_rent = true;
  state.deductionDrafts.value.employee.amount.housing_rent = 'abc';

  await state.confirmEdit(row);

  assert.equal(state.savedStandards.length, 0, '金额无效不应写库');
  assert.match(state.messages.join(' '), /住房租金/);
  assert.equal(state.editingId.value, 'employee', '仍留在编辑态，方便改完再存');
});

test('refresh preserves an unsaved employee standard and does not fetch replacement data', async () => {
  const state = settings();
  await state.load();
  state.startEdit(state.rows.value[0]);
  state.drafts.value.employee.basicPayCents = '6000.00';
  await state.load();
  assert.equal(state.reads(), 1);
  assert.equal(state.editingId.value, 'employee');
  assert.equal(state.drafts.value.employee.basicPayCents, '6000.00');
});

test('scheme editing excludes employee edits and refresh preserves the unsaved scheme', async () => {
  const state = settings();
  await state.load();
  state.startSchemeEdit();
  state.schemeDraft.value.pensionEmployerPercent = '16';
  state.startEdit(state.rows.value[0]);
  assert.equal(state.editingId.value, '');
  await state.load();
  assert.equal(state.reads(), 1);
  assert.equal(state.schemeDraft.value.pensionEmployerPercent, '16');
  assert.equal(state.schemeEditing.value, true);
});

test('successful standard save clears its draft and reloads the saved version', async () => {
  const state = settings();
  await state.load();
  const row = state.rows.value[0];
  state.startEdit(row);
  state.drafts.value.employee.basicPayCents = '6000.00';
  await state.confirmEdit(row);
  assert.equal(state.reads(), 2);
  assert.equal(state.editingId.value, '');
  assert.equal(state.rows.value[0].standard.basicPayCents, 600000);
  assert.equal(state.rows.value[0].standard.version, 2);
});
