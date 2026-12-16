function padR(str, len) {
  return String(str || "").toUpperCase().slice(0, len).padEnd(len, " ");
}

function padL(numStr, len) {
  return String(numStr || "").replace(/\D/g, "").slice(-len).padStart(len, "0");
}

function formatYyMmDd(date = new Date()) {
  const yy = String(date.getFullYear()).slice(-2);
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yy}${mm}${dd}`;
}

function formatHhMm(date = new Date()) {
  return `${String(date.getHours()).padStart(2, "0")}${String(date.getMinutes()).padStart(2, "0")}`;
}

function parsePain001Entries(xmlString) {
  const entries = [];
  const txRegex = /<CdtTrfTxInf>([\s\S]*?)<\/CdtTrfTxInf>/g;
  let m;
  while ((m = txRegex.exec(xmlString)) !== null) {
    const block = m[1];
    const amt = Number((block.match(/<InstdAmt[^>]*>([\d.]+)<\/InstdAmt>/) || [])[1] || 0);
    const routing = ((block.match(/<CdtrAgt>[\s\S]*?<MmbId>(\d+)<\/MmbId>/) || [])[1] || "").padStart(9, "0");
    const acct = ((block.match(/<CdtrAcct>[\s\S]*?<Id>([^<]+)<\/Id>/) || [])[1] || "");
    const name = ((block.match(/<Cdtr>[\s\S]*?<Nm>([^<]+)<\/Nm>/) || [])[1] || "RECEIVER");
    const id = ((block.match(/<EndToEndId>([^<]+)<\/EndToEndId>/) || [])[1] || `E2E${entries.length + 1}`);
    entries.push({ routing, account: acct, amount: amt, receiverName: name, receiverId: id, isDebit: false });
  }
  return entries;
}

function buildNachaTpsFile({
  odfiRouting = "072403473",
  tpsTaxId = "1921922354",
  tpsName = "WE THE MUSCLE LLC",
  odfiName = "HUNTINGTON NATL BANK",
  fileIdModifier = "A",
  clientCompanyName,
  clientCompanyId,
  secCode = "CCD",
  companyEntryDescription = "SETTLEMENT",
  serviceClassCode = "200",
  effectiveDate = new Date(Date.now() + 86400000),
  entries = []
}) {
  if (!clientCompanyName || !clientCompanyId) {
    throw new Error("NACHA_TPS_HEADER_MISSING: Unique clientCompanyName and clientCompanyId (EIN) are required in Batch Header 5.");
  }
  const now = new Date();
  const odfi8 = padL(odfiRouting, 9).slice(0, 8);
  const lines = [];

  // Record 1: File Header (94 chars)
  const rec1 =
    "1" +
    "01" +
    " " + padL(odfiRouting, 9) +
    padL(tpsTaxId, 10) +
    formatYyMmDd(now) +
    formatHhMm(now) +
    padR(fileIdModifier, 1) +
    "094" +
    "10" +
    "1" +
    padR(odfiName, 23) +
    padR(tpsName, 23) +
    padR("", 8);
  lines.push(rec1);

  // Record 5: Batch Header with UNIQUE Client Company Name & Client EIN Company ID (94 chars)
  const batchNumber = 1;
  const rec5 =
    "5" +
    padL(serviceClassCode, 3) +
    padR(clientCompanyName, 16) +
    padR("TPS-" + clientCompanyId, 20) +
    padR(clientCompanyId, 10) +
    padR(secCode, 3) +
    padR(companyEntryDescription, 10) +
    formatYyMmDd(now) +
    formatYyMmDd(effectiveDate) +
    "   " +
    "1" +
    odfi8 +
    padL(batchNumber, 7);
  lines.push(rec5);

  let entryHash = 0n;
  let totalDebitCents = 0n;
  let totalCreditCents = 0n;

  entries.forEach((e, idx) => {
    const r9 = padL(e.routing, 9);
    const r8 = r9.slice(0, 8);
    const checkDigit = r9.slice(8, 9);
    const cents = BigInt(Math.round(Number(e.amount || 0) * 100));
    const isPrenote = Boolean(e.prenote) || cents === 0n;
    let txCode = e.isDebit ? (isPrenote ? "28" : "27") : (isPrenote ? "23" : "22");
    if (e.isSavings) txCode = e.isDebit ? (isPrenote ? "38" : "37") : (isPrenote ? "33" : "32");

    if (e.isDebit) totalDebitCents += cents;
    else totalCreditCents += cents;

    entryHash += BigInt(r8);
    const traceNumber = odfi8 + padL(idx + 1, 7);

    // Record 6: Entry Detail (94 chars)
    const rec6 =
      "6" +
      txCode +
      r8 +
      checkDigit +
      padR(e.account, 17) +
      padL(cents.toString(), 10) +
      padR(e.receiverId || `ID${idx + 1}`, 15) +
      padR(e.receiverName, 22) +
      "  " +
      "0" +
      traceNumber;
    lines.push(rec6);
  });

  const hash10 = (entryHash % 10000000000n).toString().padStart(10, "0");

  // Record 8: Batch Control (94 chars)
  const rec8 =
    "8" +
    padL(serviceClassCode, 3) +
    padL(entries.length, 6) +
    hash10 +
    padL(totalDebitCents.toString(), 12) +
    padL(totalCreditCents.toString(), 12) +
    padR(clientCompanyId, 10) +
    padR("", 19) +
    padR("", 6) +
    odfi8 +
    padL(batchNumber, 7);
  lines.push(rec8);

  // Record 9: File Control (94 chars)
  const rawLineCount = lines.length + 1;
  const blockCount = Math.ceil(rawLineCount / 10);
  const rec9 =
    "9" +
    padL(1, 6) +
    padL(blockCount, 6) +
    padL(entries.length, 8) +
    hash10 +
    padL(totalDebitCents.toString(), 12) +
    padL(totalCreditCents.toString(), 12) +
    padR("", 39);
  lines.push(rec9);

  while (lines.length % 10 !== 0) {
    lines.push("9".repeat(94));
  }

  return {
    nachaText: lines.join("\r\n") + "\r\n",
    lineCount: lines.length,
    blockCount,
    entryCount: entries.length,
    totalDebit: Number(totalDebitCents) / 100,
    totalCredit: Number(totalCreditCents) / 100,
    entryHash: hash10,
    batchHeaderClient: { companyName: padR(clientCompanyName, 16).trim(), companyId: padR(clientCompanyId, 10).trim() }
  };
}

module.exports = { parsePain001Entries, buildNachaTpsFile };
