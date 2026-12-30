const crypto = require('node:crypto');

class DoubleEntryLedger {
  constructor(db, options = {}) {
    this.db = db;
    this.feeRate = options.feeRate ?? 0.015; // 1.5% gateway fee
  }

  postBalancedEntry({ merchantId, referenceId, description, lines }) {
    if (!Array.isArray(lines) || lines.length < 2) {
      throw new Error('Journal entry requires at least two lines.');
    }

    let totalDebit = 0;
    let totalCredit = 0;
    for (const line of lines) {
      const dr = Number((line.debit || 0).toFixed(2));
      const cr = Number((line.credit || 0).toFixed(2));
      if (dr < 0 || cr < 0 || (dr === 0 && cr === 0)) {
        throw new Error('Invalid debit/credit line amounts.');
      }
      totalDebit = Number((totalDebit + dr).toFixed(2));
      totalCredit = Number((totalCredit + cr).toFixed(2));
    }

    if (totalDebit !== totalCredit) {
      throw new Error(`Unbalanced journal entry: DEBIT ${totalDebit} != CREDIT ${totalCredit}`);
    }

    const journalId = `JRN-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO journal_entries (id, merchant_id, reference_id, description, total_amount, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(journalId, merchantId, referenceId, description, totalDebit, now);

    const insertLine = this.db.prepare(`
      INSERT INTO journal_lines (journal_id, merchant_id, account_code, account_name, debit, credit, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    for (const line of lines) {
      insertLine.run(
        journalId,
        merchantId,
        line.accountCode,
        line.accountName,
        Number((line.debit || 0).toFixed(2)),
        Number((line.credit || 0).toFixed(2)),
        now
      );
    }

    return this.db.prepare('SELECT * FROM journal_entries WHERE id = ?').get(journalId);
  }

  recordSettlementRevenue({ merchantId, invoiceId, receiptCode, grossAmount, vatAmount }) {
    const gross = Number(grossAmount);
    const vat = Number(vatAmount);
    const fee = Number((gross * this.feeRate).toFixed(2));
    const merchantNet = Number((gross - vat - fee).toFixed(2));

    return this.postBalancedEntry({
      merchantId,
      referenceId: receiptCode,
      description: `Settlement & VAT split for ${invoiceId} (${receiptCode})`,
      lines: [
        { accountCode: '1010', accountName: 'Gateway Clearing Cash', debit: gross, credit: 0 },
        { accountCode: '5010', accountName: 'Gateway Fee Expense', debit: fee, credit: 0 },
        { accountCode: '2010', accountName: 'Merchant Settleable Payable', debit: 0, credit: merchantNet },
        { accountCode: '2020', accountName: 'KRA VAT Liability (16%)', debit: 0, credit: vat }
      ]
    });
  }

  executePayout(merchantId, destination = 'M-PESA B2C / BANK EFT') {
    const payable = this.getAccountBalance(merchantId, '2010');
    if (payable <= 0) {
      throw new Error('No settleable merchant balance available for payout.');
    }

    const payoutId = `SET-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const now = new Date().toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const journal = this.postBalancedEntry({
        merchantId,
        referenceId: payoutId,
        description: `Merchant payout sweep to ${destination}`,
        lines: [
          { accountCode: '2010', accountName: 'Merchant Settleable Payable', debit: payable, credit: 0 },
          { accountCode: '1010', accountName: 'Gateway Clearing Cash', debit: 0, credit: payable }
        ]
      });

      this.db.prepare(`
        INSERT INTO settlements (id, merchant_id, journal_id, amount, destination, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'COMPLETED', ?)
      `).run(payoutId, merchantId, journal.id, payable, destination, now);

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.db.prepare('SELECT * FROM settlements WHERE id = ?').get(payoutId);
  }

  getAccountBalance(merchantId, accountCode) {
    const row = this.db.prepare(`
      SELECT COALESCE(SUM(debit), 0) AS dr, COALESCE(SUM(credit), 0) AS cr
      FROM journal_lines
      WHERE merchant_id = ? AND account_code = ?
    `).get(merchantId, accountCode);

    // Assets (1xxx) and Expenses (5xxx) are Debit-normal; Liabilities (2xxx) are Credit-normal
    if (accountCode.startsWith('1') || accountCode.startsWith('5')) {
      return Number((row.dr - row.cr).toFixed(2));
    }
    return Number((row.cr - row.dr).toFixed(2));
  }

  getTrialBalance(merchantId) {
    const accounts = [
      { code: '1010', name: 'Gateway Clearing Cash', type: 'ASSET' },
      { code: '2010', name: 'Merchant Settleable Payable', type: 'LIABILITY' },
      { code: '2020', name: 'KRA VAT Liability (16%)', type: 'LIABILITY' },
      { code: '5010', name: 'Gateway Fee Expense (1.5%)', type: 'EXPENSE' }
    ].map(acc => ({
      ...acc,
      balance: this.getAccountBalance(merchantId, acc.code)
    }));

    const totals = this.db.prepare(`
      SELECT COALESCE(SUM(debit), 0) AS totalDebits, COALESCE(SUM(credit), 0) AS totalCredits
      FROM journal_lines WHERE merchant_id = ?
    `).get(merchantId);

    const totalDebits = Number(totals.totalDebits.toFixed(2));
    const totalCredits = Number(totals.totalCredits.toFixed(2));

    return {
      accounts,
      totalDebits,
      totalCredits,
      isBalanced: totalDebits === totalCredits,
      recentJournals: this.db
        .prepare('SELECT * FROM journal_entries WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 10')
        .all(merchantId),
      settlements: this.db
        .prepare('SELECT * FROM settlements WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 10')
        .all(merchantId)
    };
  }
}

module.exports = { DoubleEntryLedger };
