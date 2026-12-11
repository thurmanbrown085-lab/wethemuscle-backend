async function initRelationalSchema() {
  if (!process.env.DATABASE_URL) return { skipped: true };
  const { Client } = require("pg");
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();await c.query("CREATE TABLE IF NOT EXISTS wtm_master_register (invoice_ref TEXT PRIMARY KEY,po_number TEXT,erp_voucher_id TEXT,party TEXT,category TEXT,terms TEXT,gross_amount NUMERIC(14,2),total_fees NUMERIC(14,2),net_amount NUMERIC(14,2),status TEXT,metadata_json JSONB,updated_at TIMESTAMPTZ)");
  await c.query(`
    CREATE TABLE IF NOT EXISTS "Business" (
      "id" TEXT PRIMARY KEY,
      "legalName" TEXT NOT NULL,
      "notificationEmails" TEXT[] DEFAULT ARRAY[]::TEXT[],
      "factoringStatus" TEXT NOT NULL DEFAULT 'ACTIVE',
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS "TreasuryVault" (
      "id" TEXT PRIMARY KEY,
      "businessId" TEXT UNIQUE NOT NULL REFERENCES "Business"("id") ON DELETE CASCADE,
      "upicRoutingNumberEncrypted" TEXT NOT NULL,
      "upicAccountNumberEncrypted" TEXT NOT NULL,
      "debitWhitelistedBankToken" TEXT NOT NULL,
      "verifiedDebitCardToken" TEXT,
      "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS "TerminalDocument" (
      "id" TEXT PRIMARY KEY,
      "businessId" TEXT NOT NULL REFERENCES "Business"("id") ON DELETE CASCADE,
      "intakeChannel" TEXT NOT NULL,
      "terminalDirection" TEXT NOT NULL,
      "docType" TEXT NOT NULL,
      "storageKey" TEXT NOT NULL,
      "documentHash" TEXT UNIQUE NOT NULL,
      "poNumber" TEXT,
      "invoiceNumber" TEXT,
      "packageTrackingId" TEXT,
      "totalCents" INTEGER,
      "matchStatus" TEXT NOT NULL DEFAULT 'EXTRACTED',
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS "LedgerEntry" (
      "id" TEXT PRIMARY KEY,
      "businessId" TEXT NOT NULL REFERENCES "Business"("id") ON DELETE CASCADE,
      "invoiceId" TEXT NOT NULL,
      "transferId" TEXT UNIQUE NOT NULL,
      "direction" TEXT NOT NULL,
      "amountCents" INTEGER NOT NULL,
      "status" TEXT NOT NULL,
      "returnCode" TEXT,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS "Correspondence" (
      "id" TEXT PRIMARY KEY,
      "businessId" TEXT NOT NULL REFERENCES "Business"("id") ON DELETE CASCADE,
      "auditId" TEXT NOT NULL,
      "referenceId" TEXT NOT NULL,
      "channel" TEXT NOT NULL,
      "summary" TEXT NOT NULL,
      "amountBadge" TEXT,
      "previewUrl" TEXT,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS "CloudAuditLog" (
      "id" TEXT PRIMARY KEY,
      "businessId" TEXT NOT NULL REFERENCES "Business"("id") ON DELETE CASCADE,
      "eventType" TEXT NOT NULL,
      "referenceId" TEXT NOT NULL,
      "summaryText" TEXT NOT NULL,
      "displayAmount" TEXT,
      "attachmentKey" TEXT,
      "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    INSERT INTO "Business" ("id", "legalName", "notificationEmails", "factoringStatus")
    VALUES ('WE-THE-MUSCLE-LLC', 'WE THE MUSCLE LLC', ARRAY['billing@wethemuscleglobal.com'], 'ACTIVE')
    ON CONFLICT ("id") DO NOTHING;
    CREATE TABLE IF NOT EXISTS "vendors" (
      "id" TEXT PRIMARY KEY,
      "status" TEXT NOT NULL DEFAULT 'VERIFIED',
      "bank_account" TEXT NOT NULL DEFAULT 'HUNTINGTON-UPIC',
      "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS "purchase_agreements" (
      "id" TEXT PRIMARY KEY,
      "vendor_id" TEXT NOT NULL REFERENCES "vendors"("id") ON DELETE CASCADE,
      "sku" TEXT NOT NULL,
      "contract_cost" NUMERIC(14,2) NOT NULL,
      UNIQUE("vendor_id", "sku")
    );
    INSERT INTO "vendors" ("id", "status", "bank_account")
    VALUES ('WE-THE-MUSCLE-LLC', 'VERIFIED', 'HUNTINGTON-UPIC'), ('WTM-INTERNAL', 'VERIFIED', 'HUNTINGTON-UPIC'), ('WTM-OPS', 'VERIFIED', 'HUNTINGTON-UPIC')
    ON CONFLICT ("id") DO NOTHING;
  `);
  await c.end();
  return { initialized: true, tables: ["Business", "TreasuryVault", "TerminalDocument", "LedgerEntry", "Correspondence", "CloudAuditLog"] };
}

module.exports = { initRelationalSchema };
