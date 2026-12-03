/**
 * 账号删除前的依赖检查
 *
 * 删除账号会留下指向不存在用户的引用（考勤台账、工资条、用章审批链），所以分两层把关：
 *   1. isDeletionProtected —— 带管理权或涉薪/审批身份的账号一律不许删（接管风险）；
 *   2. findUserBusinessRecords —— 普通员工也要先确认没有任何业务记录。
 *
 * 注意判据边界：
 * - 不再用「有没有 tenantId」判断员工身份 —— 租户内所有账号都有 tenantId，
 *   那样等于所有账号都不可删（历史上删除功能就是这样失效的）；
 * - 也不再用 employeeNo —— 工号已全员回填，它不能区分「能不能删」。
 */
const AttendanceMonthLedger = require('../models/AttendanceMonthLedger');
const AttendanceRequest = require('../models/AttendanceRequest');
const AttendanceSubmissionLock = require('../models/AttendanceSubmissionLock');
const PayrollStandard = require('../models/PayrollStandard');
const PayrollStatement = require('../models/PayrollStatement');
const SealRequest = require('../models/SealRequest');
const { hasAdminPrivilege, hasPayrollAccess } = require('./user-security');
const { isGeneralManagerTitle, isChairmanTitle } = require('./user-title');

/** 身份本身受保护：平台账号、主账号、管理员、薪资角色、考勤审批角色、总经理/董事长 */
function isDeletionProtected(user) {
  if (!user) return false;
  return Boolean(
    user.role === 'platform' ||
    user.role === 'owner' ||
    hasAdminPrivilege(user) ||
    hasPayrollAccess(user) ||
    (Array.isArray(user.attendanceRoles) && user.attendanceRoles.length > 0) ||
    isGeneralManagerTitle(user.title) ||
    isChairmanTitle(user.title) ||
    user.payrollGeneralManagerTenantId ||
    user.attendanceGeneralManagerTenantId
  );
}

// 只统计「跟这个人的劳动/用印挂账有关」的记录；系统通知（Notice）不算，否则谁都删不掉。
const BUSINESS_DATA_CHECKS = [
  {
    label: '考勤申请',
    model: AttendanceRequest,
    filter: id => ({ $or: [{ applicantId: id }, { currentApproverId: id }] }),
  },
  { label: '考勤台账', model: AttendanceMonthLedger, filter: id => ({ employeeId: id }) },
  { label: '考勤提交记录', model: AttendanceSubmissionLock, filter: id => ({ applicantId: id }) },
  { label: '薪资标准', model: PayrollStandard, filter: id => ({ employeeId: id }) },
  { label: '工资条', model: PayrollStatement, filter: id => ({ employeeId: id }) },
  {
    label: '用章申请',
    model: SealRequest,
    filter: id => ({ $or: [{ applicantId: id }, { currentApproverIds: id }] }),
  },
];

/**
 * 返回该用户已有的业务记录（只列非零项，便于直接拼进提示）。
 * @returns {Promise<Array<{ label: string, count: number }>>}
 */
async function findUserBusinessRecords(userId) {
  if (!userId) return [];
  const results = await Promise.all(
    BUSINESS_DATA_CHECKS.map(async check => ({
      label: check.label,
      count: await check.model.countDocuments(check.filter(userId)),
    })),
  );
  return results.filter(item => item.count > 0);
}

module.exports = { isDeletionProtected, findUserBusinessRecords };
