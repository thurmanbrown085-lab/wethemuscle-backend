const esc = s => String(s || '').replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

function validatePain001Xsd({ msgId, amount, beneficiaryName, beneficiaryAcct, routingNumber, remittanceInfo }) {
  const errors = [];
  if (!msgId || String(msgId).length > 35) errors.push('MsgId required (max 35 chars)');
  if (!(Number(amount) > 0)) errors.push('InstdAmt must be > 0.00');
  if (!beneficiaryName || String(beneficiaryName).length > 140) errors.push('Cdtr Nm required (max 140 chars)');
  if (!/^[0-9A-Za-z-]{4,34}$/.test(String(beneficiaryAcct || ''))) errors.push('CdtrAcct Id invalid (4-34 alphanumeric)');
  if (!/^\d{9}$/.test(String(routingNumber || ''))) errors.push('CdtrAgt MmbId must be 9-digit ABA routing');
  if (String(remittanceInfo || '').length > 140) errors.push('RmtInf Ustrd exceeds 140 chars');
  return { valid: errors.length === 0, errors };
}

function buildPain001(p) {
  const chk = validatePain001Xsd(p);
  if (!chk.valid) throw new Error('Bank XSD Validation Failed: ' + chk.errors.join('; '));
  const id = esc(p.msgId);
  const amt = Number(p.amount).toFixed(2);
  const ustrd = esc(String(p.remittanceInfo || '').slice(0, 140));
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09">
  <CstmrCdtTrfInitn>
    <GrpHdr><MsgId>${id}</MsgId><CreDtTm>${new Date().toISOString()}</CreDtTm><NbOfTxs>1</NbOfTxs></GrpHdr>
    <PmtInf>
      <PmtInfId>${id}-PMT</PmtInfId><PmtMtd>TRF</PmtMtd>
      <Dbtr><Nm>WE THE MUSCLE LLC</Nm></Dbtr>
      <DbtrAcct><Id><Othr><Id>${esc(p.debtorAcct || process.env.WTM_DEBTOR_ACCT || "0000000000")}</Id></Othr></Id></DbtrAcct>
      <DbtrAgt><FinInstnId><ClrSysMmbId><MmbId>${esc(p.debtorRouting || process.env.WTM_DEBTOR_ABA || "072403473")}</MmbId></ClrSysMmbId></FinInstnId></DbtrAgt>
      <CdtTrfTxInf>
  <PmtId>
    <InstrId>${esc(p.instrId || ("SPLIT-" + new Date().toISOString().slice(0,10).replace(/-/g,"") + "-001-LEG1"))}</InstrId>
    <EndToEndId>${esc(p.endToEndId || p.msgId || ("INV-" + Date.now() + "-NET"))}</EndToEndId>
  </PmtId>
  <PmtTpInf>
    <SvcLvl>
      <Cd>${esc(p.sameDay ? "SDVA" : (p.svcLvl || "NURG"))}</Cd>
    </SvcLvl>
    <LclInstrm>
      <Cd>${esc(p.lclInstrm || "CCD")}</Cd>
    </LclInstrm>
  </PmtTpInf>
  <Amt>
    <InstdAmt Ccy="USD">${Number(p.amount || 0).toFixed(2)}</InstdAmt>
  </Amt>
  <Cdtr>
    <Nm>${esc(p.beneficiaryName || "BENEFICIARY")}</Nm>
  </Cdtr>
  <CdtrAcct>
    <Id><Othr><Id>${esc(p.beneficiaryAcct || "0000000000")}</Id></Othr></Id>
  </CdtrAcct>
  <RmtInf>
    <Strd>
      <RfrdDocInf>
        <Tp><CdOrPrtry><Cd>CINV</Cd></CdOrPrtry></Tp>
        <Nb>${esc(p.invoiceNumber || p.msgId || "INV-001")}</Nb>
      </RfrdDocInf>
      <RfrdDocAmt>
        <DuePyblAmt Ccy="USD">${Number(p.grossAmount ?? p.amount ?? 0).toFixed(2)}</DuePyblAmt>
        <DscntApldAmt Ccy="USD">${Number(p.discountAmount ?? 0).toFixed(2)}</DscntApldAmt>
        <RmtdAmt Ccy="USD">${Number(p.amount || 0).toFixed(2)}</RmtdAmt>
      </RfrdDocAmt>
    </Strd>
  </RmtInf>
</CdtTrfTxInf>
    </PmtInf>
  </CstmrCdtTrfInitn>
</Document>`;
}

function parsePain002Status(xml) {
  const s = String(xml || '');
  const tag = (t, src = s) => (src.match(new RegExp(`<(?:[\\w-]+:)?${t}[^>]*>([^<]+)</(?:[\\w-]+:)?${t}>`, 'i')) || [])[1]?.trim() || null;
  const grpSts = tag('GrpSts');
  const orgnlMsgId = tag('OrgnlMsgId');
  const txs = [...s.matchAll(/<(?:[\w-]+:)?TxInfAndSts>([\s\S]*?)<\/(?:[\w-]+:)?TxInfAndSts>/gi)].map(m => ({
    endToEndId: tag('OrgnlEndToEndId', m[1]),
    txSts: tag('TxSts', m[1]),
    reasonCode: tag('Cd', m[1]) || tag('Prtry', m[1]),
    reasonText: tag('AddtlInf', m[1])
  }));
  const primaryStatus = (txs[0] && txs[0].txSts) || grpSts || 'UNKNOWN';
  return { orgnlMsgId, grpSts, txSts: txs.map(t => t.txSts).filter(Boolean), primaryStatus, transactions: txs };
}


function generateSamplePain002(origMsgId, origPmtInfId, status = "ACCP") {
  const id = "BANK-ACK-" + Math.random().toString(16).slice(2, 10).toUpperCase();
  const ts = new Date().toISOString();
  return '<?xml version="1.0" encoding="UTF-8"?>\n<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.002.001.10"><CstmrPmtStsRpt><GrpHdr><MsgId>' + id + '</MsgId><CreDtTm>' + ts + '</CreDtTm></GrpHdr><OrgnlGrpInfAndSts><OrgnlMsgId>' + esc(origMsgId) + '</OrgnlMsgId><OrgnlMsgNmId>pain.001.001.09</OrgnlMsgNmId><GrpSts>' + esc(status) + '</GrpSts></OrgnlGrpInfAndSts><OrgnlPmtInfAndSts><OrgnlPmtInfId>' + esc(origPmtInfId || origMsgId + "-PMT") + '</OrgnlPmtInfId></OrgnlPmtInfAndSts></CstmrPmtStsRpt></Document>';
}

module.exports = { generateSamplePain002, buildPain001, validatePain001Xsd, parsePain002Status };
