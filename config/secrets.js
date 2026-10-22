// MongoDB configuration
const mongoHost = process.env.MONGO_HOST || "localhost";
const mongoPort = process.env.MONGO_PORT || "27027";
const mongoDatabase = process.env.MONGO_DATABASE || "nldb";
const mongoUser = process.env.MONGO_USER || "nlsw2026";
const mongoPassword = process.env.MONGO_PASSWORD || "HiNlsw2026.";
const mongoAuthSource = process.env.MONGO_AUTH_SOURCE || "admin";

// Build MongoDB connection string
function buildMongoUri() {
  if (process.env.MONGODB) {
    return process.env.MONGODB; // Allow full URI override
  }

  if (mongoUser && mongoPassword) {
    return `mongodb://${mongoUser}:${mongoPassword}@${mongoHost}:${mongoPort}/${mongoDatabase}?authSource=${mongoAuthSource}`;
  }

  return `mongodb://${mongoHost}:${mongoPort}/${mongoDatabase}`;
}

module.exports = {
  db: buildMongoUri(),
  port: process.env.PORT || 1080,
  env: process.env.NODE_ENV || "development",

  // MongoDB config (exposed for reference)
  mongo: {
    host: mongoHost,
    port: mongoPort,
    database: mongoDatabase,
    user: mongoUser,
  },

  development: {
    port: 1080,
    host: "127.0.0.1",
    errorHandlerOptions: { dumpExceptions: true, showStack: true },
  },
  production: {
    port: 1080,
    host: "127.0.0.1",
    errorHandlerOptions: { dumpExceptions: false, showStack: false },
  },

  sessionSecret: process.env.SESSION_SECRET || "Your Session Secret goes here",

  mailgun: {
    login:
      process.env.MAILGUN_LOGIN ||
      "postmaster@sandbox697fcddc09814c6b83718b9fd5d4e5dc.mailgun.org",
    password: process.env.MAILGUN_PASSWORD || "29eldds1uri6",
  },

  sendgrid: {
    user: process.env.SENDGRID_USER || "hslogin",
    password: process.env.SENDGRID_PASSWORD || "hspassword00",
  },

  companyName: process.env.COMPANY_NAME || "物流管理平台",
  deployMode: process.env.DEPLOY_MODE || "saas",
  standaloneCompany: process.env.STANDALONE_COMPANY || "",
  enableSelfVehicle: process.env.ENABLE_SELF_VEHICLE === "true",
  serveFrontend: process.env.SERVE_FRONTEND === "true",
  enablePublicBasket: process.env.ENABLE_PUBLIC_BASKET === "true",
  enableAttendance: process.env.ENABLE_ATTENDANCE === "true",
  // 考勤台账的「确认状态」：默认关闭（不展示确认状态、不能确认实到）。
  // 需要按行确认实到并冻结月台账时，在 .env 里设置 ENABLE_ATTENDANCE_LEDGER_CONFIRMATION=true。
  ledgerConfirmation: process.env.ENABLE_ATTENDANCE_LEDGER_CONFIRMATION === "true",
  enableSeal: process.env.ENABLE_SEAL === "true",

  // MinIO 配置
  minio: {
    endpoint: process.env.MINIO_ENDPOINT || "localhost",
    port: parseInt(process.env.MINIO_PORT || "9000"),
    useSSL: process.env.MINIO_USE_SSL === "true",
    accessKey: process.env.MINIO_ACCESS_KEY || "",
    secretKey: process.env.MINIO_SECRET_KEY || "",
    bucket: process.env.MINIO_BUCKET || "receipts",
  },
};
