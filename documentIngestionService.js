const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { parseTerminalDocument } = require("./ocrService");
const { processFactoringSettlement } = require("./settlementService");
const { dispatchSystemTrigger } = require("./eventDispatcher");

async function verifyThreeWayMatch({ businessId, poNumber, invoiceNumber, packageTrackingId }) {
  const missingItems = [];
  if (!poNumber) missingItems.push("PO");
  if (!invoiceNumber) missingItems.push("INVOICE");
  if (!packageTrackingId) missingItems.push("MANIFEST");

  if (!process.env.DATABASE_URL) {
    return { isComplete: missingItems.length === 0, missingItems, invoiceId: invoiceNumber || poNumber };
  }

  const { Client } = require("pg");
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  const docs = poNumber
    ? (await c.query(`SELECT "docType", "invoiceNumber", "poNumber", "packageTrackingId" FROM "TerminalDocument" WHERE "businessId" = $1 AND "poNumber" = $2`, [businessId, poNumber])).rows
    : [];
  const types = new Set(docs.map(d => d.docType));
  const hasPo = Boolean(poNumber) || types.has("PO");
  const hasInv = Boolean(invoiceNumber) || types.has("INVOICE");
  const hasMan = Boolean(packageTrackingId) || types.has("MANIFEST");

  const missing = [];
  if (!hasPo) missing.push("PO");
  if (!hasInv) missing.push("INVOICE");
  if (!hasMan) missing.push("MANIFEST");

  const resolvedInvoiceId = invoiceNumber || (docs.find(d => d.invoiceNumber)?.invoiceNumber) || poNumber;
  if (missing.length === 0 && poNumber) {
    await c.query(`UPDATE "TerminalDocument" SET "matchStatus" = 'MATCHED' WHERE "businessId" = $1 AND "poNumber" = $2`, [businessId, poNumber]);
  }
  await c.end();
  return { isComplete: missing.length === 0, missingItems: missing, invoiceId: resolvedInvoiceId };
}

async function ingestTerminalDocument({ fileBuffer, mimeType = "application/pdf", fileName = "document.pdf", rawText = "", businessId = "WE-THE-MUSCLE-LLC", terminalDirection = "INBOUND", intakeChannel = "API", executeLive = false }) {
  const safeName = String(fileName || "document.pdf").replace(/[^a-zA-Z0-9._-]/g, "_");
  const storageKey = `businesses/${businessId}/docs/${Date.now()}-${safeName}`;
  const fullPath = path.join(__dirname, "cloud-vault", storageKey);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  if (fileBuffer && fileBuffer.length) fs.writeFileSync(fullPath, fileBuffer);

  const extracted = await parseTerminalDocument(fileBuffer, rawText);
  const docId = "DOC-" + crypto.randomUUID();
  const docHash = crypto.createHash("sha256").update([businessId, extracted.poNumber || "", extracted.invoiceNumber || "", extracted.totalCents || 0, safeName].join("|")).digest("hex");

  if (process.env.DATABASE_URL) {
    const { Client } = require("pg");
    const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
    await c.connect();
    await c.query(
      `INSERT INTO "TerminalDocument" ("id","businessId","intakeChannel","terminalDirection","docType","storageKey","documentHash","poNumber","invoiceNumber","packageTrackingId","totalCents","matchStatus")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'EXTRACTED')
       ON CONFLICT ("documentHash") DO NOTHING`,
      [docId, businessId, intakeChannel, terminalDirection, extracted.docType, storageKey, docHash, extracted.poNumber, extracted.invoiceNumber, extracted.packageTrackingId, extracted.totalCents]
    );
    await c.end();
  }

  await dispatchSystemTrigger({
    eventType: "DOC_INGESTED",
    businessId,
    referenceId: docId,
    summaryText: `${terminalDirection} ${extracted.docType} (${extracted.invoiceNumber || extracted.poNumber || safeName}) ingested from terminal.`,
    displayAmount: extracted.totalCents != null ? `$${(extracted.totalCents / 100).toFixed(2)}` : null,
    attachmentKey: storageKey
  });

  const matchResult = await verifyThreeWayMatch({
    businessId,
    poNumber: extracted.poNumber,
    invoiceNumber: extracted.invoiceNumber,
    packageTrackingId: extracted.packageTrackingId
  });

  if (!matchResult.isComplete) {
    await dispatchSystemTrigger({
      eventType: "PENDING_MATCH",
      businessId,
      referenceId: docId,
      summaryText: `Awaiting matching documents for PO #${extracted.poNumber || "N/A"}: Missing ${matchResult.missingItems.join(", ")}.`
    });
    return { status: "PENDING_MATCH", docId, extracted, missing: matchResult.missingItems };
  }

  const settlementResult = await processFactoringSettlement({
    invoiceId: matchResult.invoiceId,
    businessId,
    executeLive
  });

  await dispatchSystemTrigger({
    eventType: "THREE_WAY_MATCHED",
    businessId,
    referenceId: docId,
    summaryText: `3-Way Match verified for PO #${extracted.poNumber}. Settlement status: ${settlementResult.status}.`,
    displayAmount: settlementResult.displayAmount ? `$${settlementResult.displayAmount}` : null
  });

  return { status: "MATCHED_AND_TRIGGERED", docId, extracted, settlement: settlementResult };
}

module.exports = { verifyThreeWayMatch, ingestTerminalDocument };
