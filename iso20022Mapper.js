const esc = s => String(s || '').replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' }[c]));

function buildPain001({ msgId, amount, beneficiaryName, beneficiaryAcct, routingNumber, remittanceInfo }) {
  const id = esc(msgId || 'WTM-' + Date.now());
  const amt = (Math.abs(Number(amount)) || 0).toFixed(2);
  const ustrd = esc(String(remittanceInfo || '').slice(0, 140));
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.001.001.09">
  <CstmrCdtTrfInitn>
    <GrpHdr><MsgId>${id}</MsgId><CreDtTm>${new Date().toISOString()}</CreDtTm><NbOfTxs>1</NbOfTxs></GrpHdr>
    <PmtInf>
      <PmtInfId>${id}-PMT</PmtInfId><PmtMtd>TRF</PmtMtd>
      <Dbtr><Nm>WE THE MUSCLE LLC</Nm></Dbtr>
      <CdtTrfTxInf>
        <PmtId><EndToEndId>${id}</EndToEndId></PmtId>
        <Amt><InstdAmt Ccy="USD">${amt}</InstdAmt></Amt>
        <CdtrAgt><FinInstnId><ClrSysMmbId><MmbId>${esc(routingNumber)}</MmbId></ClrSysMmbId></FinInstnId></CdtrAgt>
        <Cdtr><Nm>${esc(beneficiaryName)}</Nm></Cdtr>
        <CdtrAcct><Id><Othr><Id>${esc(beneficiaryAcct)}</Id></Othr></Id></CdtrAcct>
        <RmtInf><Ustrd>${ustrd}</Ustrd></RmtInf>
      </CdtTrfTxInf>
    </PmtInf>
  </CstmrCdtTrfInitn>
</Document>`;
}

module.exports = { buildPain001 };
