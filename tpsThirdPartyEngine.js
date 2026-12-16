const crypto = require("crypto");

function getEasternTimeInfo(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short"
  }).formatToParts(now);
  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const minutes = Number(map.hour) * 60 + Number(map.minute);
  const isWeekend = map.weekday === "Sat" || map.weekday === "Sun";
  let windowType = "NEXT_BUSINESS_DAY_OPEN";
  if (!isWeekend && minutes < 14 * 60 + 45) windowType = "SAME_DAY_ACH_BEFORE_245PM_ET";
  else if (!isWeekend && minutes < 22 * 60) windowType = "STANDARD_NEXT_DAY_BEFORE_1000PM_ET";
  return {
    easternTimestamp: `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute} ET (${map.weekday})`,
    minutesFromMidnight: minutes,
    isWeekend,
    windowType,
    sameDayCutoff: "14:45 ET",
    nextDayCutoff: "22:00 ET"
  };
}

async function initTpsTables(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wtm_tps_clients (
      client_id TEXT PRIMARY KEY,
      legal_name TEXT NOT NULL,
      nacha_company_name VARCHAR(16) NOT NULL,
      nacha_company_id VARCHAR(10) UNIQUE NOT NULL,
      ein TEXT NOT NULL,
      originator_type TEXT NOT NULL DEFAULT 'DIRECT_ORIGINATOR',
      nested_tps_allowed BOOLEAN NOT NULL DEFAULT FALSE,
      articles_verified BOOLEAN NOT NULL DEFAULT FALSE,
      beneficial_owners JSONB NOT NULL DEFAULT '[]'::jsonb,
      kyb_status TEXT NOT NULL DEFAULT 'PENDING',
      ofac_status TEXT NOT NULL DEFAULT 'PENDING',
      msa_signed BOOLEAN NOT NULL DEFAULT FALSE,
      nacha_addendum_signed BOOLEAN NOT NULL DEFAULT FALSE,
      sandbox_approved BOOLEAN NOT NULL DEFAULT FALSE,
      settlement_routing VARCHAR(9) NOT NULL,
      settlement_account TEXT NOT NULL,
      daily_exposure_cap NUMERIC(14,2) NOT NULL DEFAULT 25000.00,
      multiday_exposure_cap NUMERIC(14,2) NOT NULL DEFAULT 75000.00,
      monthly_volume_cap NUMERIC(14,2) NOT NULL DEFAULT 500000.00,
      return_fee_usd NUMERIC(8,2) NOT NULL DEFAULT 15.00,
      unauthorized_return_fee_usd NUMERIC(8,2) NOT NULL DEFAULT 35.00,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS wtm_tps_batches (
      batch_id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES wtm_tps_clients(client_id),
      batch_mode TEXT NOT NULL,
      sec_code VARCHAR(3) NOT NULL DEFAULT 'CCD',
      total_debit NUMERIC(14,2) NOT NULL DEFAULT 0,
      total_credit NUMERIC(14,2) NOT NULL DEFAULT 0,
      entry_count INTEGER NOT NULL DEFAULT 0,
      settlement_window TEXT NOT NULL,
      status TEXT NOT NULL,
      hold_reason TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

function validateClientOnboarding(input) {
  if (input.isNestedTps === true || input.hasSubMerchants === true || (input.originatorType && input.originatorType !== "DIRECT_ORIGINATOR")) {
    throw new Error("NESTED_TPS_PROHIBITED: Third-Party Sender sub-accounts / nested originators are strictly disallowed.");
  }
  const cleanEin = String(input.ein || "").replace(/\D/g, "");
  if (cleanEin.length !== 9) throw new Error("INVALID_EIN: 9-digit federal EIN required to derive unique 10-digit NACHA Company ID.");
  const companyId = ("1" + cleanEin).slice(0, 10);
  const companyName = String(input.legalName || "").toUpperCase().replace(/[^A-Z0-9 &\-]/g, "").slice(0, 16).padEnd(16, " ");
  const owners = Array.isArray(input.beneficialOwners) ? input.beneficialOwners : [];
  const validOwners = owners.every(o => o.name && Number(o.ownershipPct) >= 25 && o.dob && o.tinLast4);
  if (owners.length > 0 && !validOwners) {
    throw new Error("KYB_BENEFICIAL_OWNERSHIP_INCOMPLETE: Every 25%+ beneficial owner requires name, ownershipPct >= 25, dob, and tinLast4.");
  }
  return {
    clientId: input.clientId || `TPS-${cleanEin}`,
    legalName: String(input.legalName).trim(),
    nachaCompanyName: companyName,
    nachaCompanyId: companyId,
    ein: cleanEin,
    articlesVerified: Boolean(input.articlesVerified),
    beneficialOwners: owners,
    kybStatus: input.kybStatus || (input.articlesVerified && owners.length > 0 ? "VERIFIED" : "PENDING"),
    ofacStatus: input.ofacStatus || "PENDING",
    msaSigned: Boolean(input.msaSigned),
    nachaAddendumSigned: Boolean(input.nachaAddendumSigned),
    sandboxApproved: Boolean(input.sandboxApproved),
    settlementRouting: String(input.settlementRouting || "").replace(/\D/g, ""),
    settlementAccount: String(input.settlementAccount || "").trim(),
    dailyExposureCap: Number(input.dailyExposureCap ?? 25000),
    multidayExposureCap: Number(input.multidayExposureCap ?? 75000),
    monthlyVolumeCap: Number(input.monthlyVolumeCap ?? 500000),
    returnFeeUsd: Number(input.returnFeeUsd ?? 15),
    unauthorizedReturnFeeUsd: Number(input.unauthorizedReturnFeeUsd ?? 35)
  };
}

function evaluateBatchCompliance(client, batch, rolling = { dailyTotal: 0, multidayTotal: 0, monthlyTotal: 0 }) {
  if (client.nested_tps_allowed || client.originator_type !== "DIRECT_ORIGINATOR" || batch.isNestedTps) {
    return { approved: false, status: "REJECTED_NESTED_TPS", holdReason: "Nested Third-Party Sender sub-origination is blocked." };
  }
  const amount = Number(batch.totalCredit || 0) + Number(batch.totalDebit || 0);
  const isPrenoteOrMicroTest = batch.batchMode === "PRENOTE_000" || (batch.batchMode === "TEST_001" && amount <= 0.05);
  const cutoff = getEasternTimeInfo();

  if (!isPrenoteOrMicroTest) {
    if (client.kyb_status !== "VERIFIED") return { approved: false, status: "HELD_KYB_PENDING", holdReason: "KYB verification incomplete.", cutoff };
    if (client.ofac_status !== "CLEAR") return { approved: false, status: "HELD_OFAC_SCREENING", holdReason: "OFAC/sanctions screening not CLEAR.", cutoff };
    if (!client.msa_signed || !client.nacha_addendum_signed) {
      return { approved: false, status: "HELD_CONTRACT_UNSIGNED", holdReason: "MSA and NACHA Originator Authorization Addendum must both be signed.", cutoff };
    }
    if (!client.sandbox_approved) {
      return { approved: false, status: "HELD_SANDBOX_REQUIRED", holdReason: "Client must complete Huntington sandbox & $0.01 prenote test before live volume.", cutoff };
    }
  }

  if (Number(rolling.dailyTotal) + amount > Number(client.daily_exposure_cap)) {
    return { approved: false, status: "HELD_DAILY_EXPOSURE_CAP", holdReason: `Exceeds daily exposure cap ($${client.daily_exposure_cap}).`, cutoff };
  }
  if (Number(rolling.multidayTotal) + amount > Number(client.multiday_exposure_cap)) {
    return { approved: false, status: "HELD_MULTIDAY_EXPOSURE_CAP", holdReason: `Exceeds multi-day exposure cap ($${client.multiday_exposure_cap}).`, cutoff };
  }
  if (Number(rolling.monthlyTotal) + amount > Number(client.monthly_volume_cap)) {
    return { approved: false, status: "HELD_MONTHLY_VOLUME_CAP", holdReason: `Exceeds monthly volume cap ($${client.monthly_volume_cap}).`, cutoff };
  }

  return {
    approved: true,
    status: isPrenoteOrMicroTest ? "APPROVED_SANDBOX_TEST" : "APPROVED_FOR_ODFI_TRANSMISSION",
    holdReason: null,
    nachaBatchHeader: {
      companyName: client.nacha_company_name,
      companyIdentification: client.nacha_company_id,
      standardEntryClass: batch.secCode || "CCD"
    },
    cutoff
  };
}

module.exports = { getEasternTimeInfo, initTpsTables, validateClientOnboarding, evaluateBatchCompliance };
