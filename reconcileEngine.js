function parseFactoringBatchXml(xml) {
  const s = String(xml || '');
  const tag = (t, src) => (src.match(new RegExp(`<(?:[\\w-]+:)?${t}[^>]*>([^<]+)</(?:[\\w-]+:)?${t}>`, 'i')) || [])[1]?.trim() || '';
  const blocks = [...s.matchAll(/<(?:[\w-]+:)?(?:Settlement|Invoice|BatchItem|Item|Tx)[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?(?:Settlement|Invoice|BatchItem|Item|Tx)>/gi)];
  return blocks.map(m => {
    const b = m[1];
    const ref = tag('Reference', b) || tag('InvoiceNumber', b) || tag('EndToEndId', b) || tag('Id', b);
    const amt = parseFloat((tag('NetAmount', b) || tag('SettlementAmount', b) || tag('Amount', b) || tag('InstdAmt', b) || '0').replace(/[^0-9.-]/g, '')) || 0;
    const fee = parseFloat((tag('FeeAmount', b) || tag('Fees', b) || '0').replace(/[^0-9.-]/g, '')) || 0;
    return ref ? { reference: ref, amount: amt, fees: fee, status: tag('Status', b) || 'SETTLED' } : null;
  }).filter(Boolean);
}

function parseBankStatementXml(xml) {
  const s = String(xml || '');
  const tag = (t, src) => (src.match(new RegExp(`<(?:[\\w-]+:)?${t}[^>]*>([^<]+)</(?:[\\w-]+:)?${t}>`, 'i')) || [])[1]?.trim() || '';
  const entries = [...s.matchAll(/<(?:[\w-]+:)?(?:Ntry|TxDtls|TxInfAndSts)[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?(?:Ntry|TxDtls|TxInfAndSts)>/gi)];
  return entries.map(m => {
    const b = m[1];
    const ref = tag('EndToEndId', b) || tag('OrgnlEndToEndId', b) || tag('AcctSvcrRef', b) || tag('Ustrd', b);
    const rawAmt = parseFloat((tag('Amt', b) || tag('InstdAmt', b) || '0').replace(/[^0-9.-]/g, '')) || 0;
    const cdtDbt = tag('CdtDbtInd', b).toUpperCase();
    const amount = cdtDbt === 'DBIT' ? -Math.abs(rawAmt) : rawAmt;
    const status = tag('Sts', b) || tag('TxSts', b) || tag('GrpSts', b) || 'BOOK';
    return (ref || amount !== 0) ? { reference: ref, amount, status } : null;
  }).filter(Boolean);
}

function reconcileThreeWay({ ledgerRows = [], factoringRows = [], bankRows = [] }) {
  const matchRow = (arr, ref, amt) => arr.find(x =>
    (ref && x.reference && String(x.reference).toLowerCase().includes(String(ref).toLowerCase())) ||
    (Math.abs(Number(x.amount || 0) - Number(amt || 0)) <= 0.01 && Number(amt || 0) !== 0)
  );
  const results = ledgerRows.map(l => {
    const targetAmt = Number(l.netCapital ?? l.net_capital ?? l.grossAmount ?? l.gross_amount ?? 0);
    const ref = l.reference || l.poNumber || l.po_number || '';
    const fMatch = matchRow(factoringRows, ref, targetAmt);
    const bMatch = matchRow(bankRows, ref, targetAmt);
    const hits = 1 + (fMatch ? 1 : 0) + (bMatch ? 1 : 0);
    const status = hits === 3 ? 'MATCHED_3WAY' : hits === 2 ? 'PARTIAL_2WAY' : 'UNMATCHED_EXCEPTION';
    return {
      id: l.id,
      reference: ref,
      ledgerAmount: targetAmt,
      factoringMatched: Boolean(fMatch),
      bankMatched: Boolean(bMatch),
      bankStatus: bMatch?.status || null,
      status,
      journalEntry: {
        date: new Date().toISOString().slice(0, 10),
        reference: ref,
        debitAccount: targetAmt >= 0 ? '1010-Huntington-Treasury-Checking' : '5020-Recoupment-Expense',
        creditAccount: targetAmt >= 0 ? '1200-Factored-Receivables' : '1010-Huntington-Treasury-Checking',
        amount: Math.abs(targetAmt).toFixed(2),
        memo: `3WAY:${status} | ${l.party || 'WTM'}`
      }
    };
  });
  return {
    summary: {
      total: results.length,
      matched3Way: results.filter(r => r.status === 'MATCHED_3WAY').length,
      partial2Way: results.filter(r => r.status === 'PARTIAL_2WAY').length,
      exceptions: results.filter(r => r.status === 'UNMATCHED_EXCEPTION').length
    },
    results
  };
}

module.exports = { parseFactoringBatchXml, parseBankStatementXml, reconcileThreeWay };
