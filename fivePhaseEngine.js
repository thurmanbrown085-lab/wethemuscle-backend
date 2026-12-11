const crypto = require("crypto");
const { archiveApprovedBundle } = require("./cloudVault");
const { syncAllSystemsOnTransmission } = require("./systemSync");

function calculateNetAndFees(b = {}) {
  const faceCents = Math.round(Number(b.faceValue || b.grossAmount || 0) * 100);
  const posCents = Math.round(Math.abs(Number(b.positiveCharges || 0)) * 100);
  const negCents = Math.round(Math.abs(Number(b.creditNoteAmount || b.negativeCharges || 0)) * 100);
  const netPrincipalCents = faceCents + posCents - negCents;

  const stripeVolumeCents = faceCents + posCents + negCents;
  const stripeProcFeeCents = b.autoStripeFee !== false
    ? (stripeVolumeCents > 0 ? Math.round(stripeVolumeCents * 0.029) + 30 : 0)
    : Math.round(Number(b.stripeProcessingFee || 0) * 100);

  const instantFeeCents = b.useInstantPayout
    ? Math.max(50, Math.round(netPrincipalCents * 0.015))
    : Math.round(Number(b.instantPayoutFee || 0) * 100);

  const treasuryFeeCents = b.treasuryManagementFee !== undefined
    ? Math.round(Number(b.treasuryManagementFee) * 100)
    : 2000; // $20.00 default

  const techFeeCents = b.itTechFee !== undefined
    ? Math.round(Number(b.itTechFee) * 100)
    : 15000; // $150.00 default

  const mgmtFeeCents = b.managementFee !== undefined
    ? Math.round(Number(b.managementFee) * 100)
    : 10000; // $100.00 default

  const lateFeeCents = b.lateFee !== undefined
    ? Math.round(Number(b.lateFee) * 100)
    : 2000; // $20.00 default

  const totalFeesCents = stripeProcFeeCents + instantFeeCents + treasuryFeeCents + techFeeCents + mgmtFeeCents + lateFeeCents;
  const exactBankDepositCents = netPrincipalCents - totalFeesCents;

  return {
    faceValue: Number((faceCents / 100).toFixed(2)),
    positiveCharges: Number((posCents / 100).toFixed(2)),
    negativeCredits: Number((negCents / 100).toFixed(2)),
    netPrincipal: Number((netPrincipalCents / 100).toFixed(2)),
    fees: {
      stripeProcessingFee: Number((stripeProcFeeCents / 100).toFixed(2)),
      stripeInstantPayoutFee: Number((instantFeeCents / 100).toFixed(2)),
      treasuryManagementFee: Number((treasuryFeeCents / 100).toFixed(2)),
      itTechFee: Number((techFeeCents / 100).toFixed(2)),
      managementFee: Number((mgmtFeeCents / 100).toFixed(2)),
      lateFee: Number((lateFeeCents / 100).toFixed(2)),
      totalFees: Number((totalFeesCents / 100).toFixed(2))
    },
    exactBankDeposit: Number((exactBankDepositCents / 100).toFixed(2)),
    glEntries: [
      { glCode: "1200-ERP-Receivable-Cleared", side: "CREDIT", amount: Number((netPrincipalCents / 100).toFixed(2)) },
      { glCode: "6100-Stripe-Processing-Fee", side: "DEBIT", amount: Number((stripeProcFeeCents / 100).toFixed(2)) },
      { glCode: "6110-Stripe-Instant-Payout-Fee", side: "DEBIT", amount: Number((instantFeeCents / 100).toFixed(2)) },
      { glCode: "6120-Treasury-Management-Fee", side: "DEBIT", amount: Number((treasuryFeeCents / 100).toFixed(2)) },
      { glCode: "6130-IT-Tech-Fee", side: "DEBIT", amount: Number((techFeeCents / 100).toFixed(2)) },
      { glCode: "6140-Management-Fee", side: "DEBIT", amount: Number((mgmtFeeCents / 100).toFixed(2)) },
      { glCode: "6150-Late-Fee", side: "DEBIT", amount: Number((lateFeeCents / 100).toFixed(2)) },
      { glCode: "1010-Huntington-Treasury-Checking", side: "DEBIT", amount: Number((exactBankDepositCents / 100).toFixed(2)) }
    ]
  };
}

async function executeFivePhase(b = {}) {
  if (!b.adminApproved) throw new Error("Phase 2 Gate: adminApproved must be true");
  const calc = calculateNetAndFees(b);
  if (calc.exactBankDeposit <= 0) throw new Error("Net bank deposit must be > $0.00");

  const erpVoucherId = b.erpVoucherId || ("ERP-" + Date.now());
  const coupaInvoiceId = b.coupaInvoiceId || b.reference || ("COUPA-" + Date.now());
  const poNumber = b.poNumber || "PO-PENDING";
  const creditNoteIds = Array.isArray(b.creditNoteIds) ? b.creditNoteIds : (b.creditNoteIds ? [b.creditNoteIds] : []);
  const idempotencyKey = crypto.createHash("sha256").update([erpVoucherId, coupaInvoiceId, poNumber].join("|")).digest("hex");

  let stripePayout = { status: "QUEUED_DRY_RUN", mode: b.useInstantPayout ? "instant" : "standard", id: null };
  if (b.executeStripePayout && process.env.STRIPE_SECRET_KEY) {
    const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
    let po;try{po=await stripe.payouts.create({
      amount: Math.round(calc.exactBankDeposit * 100),
      currency: "usd",
      method: b.useInstantPayout ? "instant" : "standard",
      metadata: {
        ERP_Voucher_ID: erpVoucherId,
        Coupa_Invoice_ID: coupaInvoiceId,
        PO_Number: poNumber,
        Credit_Note_IDs: creditNoteIds.join(",") || "NONE",
        Idempotency_Key: idempotencyKey
      }
    },{idempotencyKey});}catch(err){if(b.useInstantPayout&&String(err.message||"").includes("Instant Payouts")){po=await stripe.payouts.create({amount:Math.round(calc.exactBankDeposit*100),currency:"usd",method:"standard",metadata:{ERP_Voucher_ID:erpVoucherId,Coupa_Invoice_ID:coupaInvoiceId,PO_Number:poNumber,Credit_Note_IDs:creditNoteIds.join(",")||"NONE",Idempotency_Key:idempotencyKey}},{idempotencyKey:idempotencyKey+"-std"});}else{throw err;}}
    stripePayout = { status: po.status, mode: po.method, id: po.id, arrivalDate: po.arrival_date };
  }

  const notice = {
    subject: `Instant Settlement & Remittance Notice - ${coupaInvoiceId} (PO ${poNumber})`,
    body: `WE THE MUSCLE LLC (905 S. Dort Hwy, Flint, MI 48503)\nERP Voucher: ${erpVoucherId} | Coupa Invoice: ${coupaInvoiceId} | PO: ${poNumber}\nCredit Notes: ${creditNoteIds.join(", ") || "None"}\nFace Value: $${calc.faceValue.toFixed(2)} | +Charges: $${calc.positiveCharges.toFixed(2)} | -Credits: $${calc.negativeCredits.toFixed(2)}\nNet Principal: $${calc.netPrincipal.toFixed(2)} | Fees (Stripe $${calc.fees.stripeProcessingFee.toFixed(2)}, Instant $${calc.fees.stripeInstantPayoutFee.toFixed(2)}, Treasury $${calc.fees.treasuryManagementFee.toFixed(2)}, IT/Tech $${calc.fees.itTechFee.toFixed(2)}, Mgmt $${calc.fees.managementFee.toFixed(2)}, Late $${calc.fees.lateFee.toFixed(2)}): $${calc.fees.totalFees.toFixed(2)}\nExact Treasury Deposit: $${calc.exactBankDeposit.toFixed(2)} USD\nApproved By: ${b.adminUser || "Thurman Brown"} (${new Date().toISOString()})`
  };

  const vault = await archiveApprovedBundle({
    reference: coupaInvoiceId,
    category: "FIVE_PHASE_SETTLEMENT",
    party: b.party || "WE THE MUSCLE LLC",
    amount: calc.exactBankDeposit,
    payload: { erpVoucherId, coupaInvoiceId, poNumber, creditNoteIds, idempotencyKey, calc, stripePayout },
    pdfMeta: { erpVoucherId, poNumber, creditNoteIds, adminUser: b.adminUser || "Thurman Brown", glEntries: calc.glEntries, omadTrace: b.omadTrace || "PENDING_BANK_TRACE" },
    pain001Xml: ""
  });

  const systemSync = await syncAllSystemsOnTransmission({
    ledgerId: "5P-" + idempotencyKey.slice(0, 12),
    reference: coupaInvoiceId,
    poNumber,
    erpVoucherId,
    party: b.party || "WE THE MUSCLE LLC",
    category: "FIVE_PHASE_SETTLEMENT",
    terms: b.paymentTerms || "INSTANT",
    grossAmount: calc.netPrincipal,
    totalFees: calc.fees.totalFees,
    netAmount: calc.exactBankDeposit,
    status: stripePayout.id ? "SETTLED_PAYOUT_SENT" : "APPROVED_LOCKED",
    metadata: { creditNoteIds, glEntries: calc.glEntries, stripePayout }
  });

  return { success: true, idempotencyKey, erpVoucherId, coupaInvoiceId, poNumber, creditNoteIds, calc, stripePayout, notice, vault, systemSync };
}

module.exports = { calculateNetAndFees, executeFivePhase };
