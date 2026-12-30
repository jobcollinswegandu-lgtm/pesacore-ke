const crypto = require('node:crypto');

class EtimsFiscalizer {
  constructor(db) {
    this.db = db;
  }

  fiscalizeInvoice(invoice, receiptCode, merchantPin) {
    const existing = this.db
      .prepare('SELECT * FROM etims_receipts WHERE invoice_id = ? AND merchant_id = ?')
      .get(invoice.id, invoice.merchant_id);
    if (existing) return existing;

    const grossAmount = Number(invoice.expected_amount);
    const netAmount = Number((grossAmount / 1.16).toFixed(2));
    const vatAmount = Number((grossAmount - netAmount).toFixed(2));
    const cuInvoiceNumber = `012026000842/${String(Date.now()).slice(-6)}${crypto.randomInt(10, 99)}`;
    const timestamp = new Date().toISOString();

    const payloadToSign = `${merchantPin}|${cuInvoiceNumber}|${invoice.id}|${grossAmount}|${receiptCode}|${timestamp}`;
    const signatureHash = crypto
      .createHash('sha256')
      .update(payloadToSign)
      .digest('hex')
      .slice(0, 16)
      .toUpperCase();

    this.db.prepare(`
      INSERT INTO etims_receipts (
        cu_invoice_number, merchant_id, invoice_id, mpesa_receipt, merchant_pin,
        net_amount, vat_amount, gross_amount, signature_hash, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      cuInvoiceNumber,
      invoice.merchant_id,
      invoice.id,
      receiptCode,
      merchantPin,
      netAmount,
      vatAmount,
      grossAmount,
      signatureHash,
      timestamp
    );

    return this.db
      .prepare('SELECT * FROM etims_receipts WHERE cu_invoice_number = ?')
      .get(cuInvoiceNumber);
  }
}

module.exports = { EtimsFiscalizer };
