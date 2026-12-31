const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { DatabaseSync } = require('node:sqlite');
const { EtimsFiscalizer } = require('./etims');
const { TenantAuthManager } = require('./auth');
const { WebhookOutboxWorker } = require('./outbox');

class PesaCoreStore extends EventEmitter {
  constructor(dbPath = path.join(__dirname, '..', 'data', 'pesacore.sqlite'), options = {}) {
    super();
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this._initSchema();
    this.etims = new EtimsFiscalizer(this.db);
    this.auth = new TenantAuthManager(this.db, options);
    this.outbox = new WebhookOutboxWorker(this.db, options);
    this._wireEvents();
    this.defaultSandbox = this._seedIfEmpty();
  }

  _initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS merchants (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kra_pin TEXT NOT NULL,
        webhook_url TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS api_keys (
        key_hash TEXT PRIMARY KEY,
        key_prefix TEXT NOT NULL,
        merchant_id TEXT NOT NULL,
        role TEXT NOT NULL,
        label TEXT NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        FOREIGN KEY (merchant_id) REFERENCES merchants(id)
      );

      CREATE TABLE IF NOT EXISTS invoices (
        id TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL,
        account_ref TEXT NOT NULL,
        customer_name TEXT NOT NULL,
        customer_pin TEXT DEFAULT '',
        phone TEXT DEFAULT '',
        expected_amount REAL NOT NULL,
        paid_amount REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'PENDING',
        created_at TEXT NOT NULL,
        FOREIGN KEY (merchant_id) REFERENCES merchants(id)
      );

      CREATE INDEX IF NOT EXISTS idx_invoices_tenant_ref ON invoices(merchant_id, account_ref);

      CREATE TABLE IF NOT EXISTS transactions (
        receipt TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL,
        account_ref TEXT NOT NULL,
        phone TEXT NOT NULL,
        amount REAL NOT NULL,
        gateway TEXT NOT NULL,
        match_status TEXT NOT NULL,
        matched_invoice_id TEXT,
        timestamp TEXT NOT NULL,
        FOREIGN KEY (merchant_id) REFERENCES merchants(id),
        FOREIGN KEY (matched_invoice_id) REFERENCES invoices(id)
      );

      CREATE TABLE IF NOT EXISTS etims_receipts (
        cu_invoice_number TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL,
        invoice_id TEXT UNIQUE NOT NULL,
        mpesa_receipt TEXT NOT NULL,
        merchant_pin TEXT NOT NULL,
        net_amount REAL NOT NULL,
        vat_amount REAL NOT NULL,
        gross_amount REAL NOT NULL,
        signature_hash TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (merchant_id) REFERENCES merchants(id),
        FOREIGN KEY (invoice_id) REFERENCES invoices(id)
      );

      CREATE TABLE IF NOT EXISTS webhook_outbox (
        id TEXT PRIMARY KEY,
        merchant_id TEXT NOT NULL,
        target_url TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        next_attempt_at TEXT NOT NULL,
        last_error TEXT DEFAULT '',
        delivered_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (merchant_id) REFERENCES merchants(id)
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        merchant_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        detail TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  }

  _wireEvents() {
    this.on('payment.matched', ({ merchant, invoice, transaction }) => {
      const fiscal = this.etims.fiscalizeInvoice(invoice, transaction.receipt, merchant.kra_pin);
      this._log(merchant.id, 'ETIMS_FISCALIZED', `Issued KRA CU ${fiscal.cu_invoice_number} for ${invoice.id} (${transaction.receipt})`);

      if (merchant.webhook_url) {
        const job = this.outbox.enqueue({
          merchantId: merchant.id,
          targetUrl: merchant.webhook_url,
          eventType: 'invoice.settled',
          payload: {
            event: 'invoice.settled',
            merchantId: merchant.id,
            invoiceId: invoice.id,
            accountRef: invoice.account_ref,
            receipt: transaction.receipt,
            amount: transaction.amount,
            etimsCuSerial: fiscal.cu_invoice_number,
            vatAmount: fiscal.vat_amount
          }
        });
        if (job) {
          this._log(merchant.id, 'OUTBOX_QUEUED', `Queued webhook ${job.id} -> ${merchant.webhook_url}`);
        }
      }
    });

    this.on('payment.underpaid', ({ merchant, invoice, transaction }) => {
      const balance = Number((invoice.expected_amount - invoice.paid_amount).toFixed(2));
      this._log(merchant.id, 'REMINDER_QUEUED', `Partial payment on ${invoice.id} (${transaction.receipt}). Balance due: KES ${balance}`);
    });

    this.on('payment.unclaimed', ({ merchant, transaction }) => {
      this._log(merchant.id, 'UNCLAIMED_ALERT', `Unmatched receipt ${transaction.receipt} for ref ${transaction.account_ref} (KES ${transaction.amount})`);
    });
  }

  _log(merchantId, eventType, detail) {
    this.db
      .prepare('INSERT INTO audit_logs (merchant_id, event_type, detail, created_at) VALUES (?, ?, ?, ?)')
      .run(merchantId, eventType, detail, new Date().toISOString());
  }

  _seedIfEmpty() {
    const existing = this.db.prepare('SELECT * FROM merchants LIMIT 1').get();
    if (existing) {
      return { merchant: existing, adminKey: 'pk_live_sandbox_demo_key_2026', accountantKey: null };
    }

    const demo = this.auth.createTenant({
      name: 'Nairobi Apex Merchants Ltd',
      kraPin: 'P051234567X',
      webhookUrl: 'http://127.0.0',
      customKey: 'pk_live_sandbox_demo_key_2026'
    });

    this.createInvoice(demo.merchant.id, {
      accountRef: 'ACC-204',
      customerName: 'Wanjiku Enterprises Ltd',
      customerPin: 'P051987654Z',
      phone: '254712345678',
      expectedAmount: 4500
    });

    this.createInvoice(demo.merchant.id, {
      accountRef: 'ACC-205',
      customerName: 'Kiprop Hardware & Builders',
      customerPin: 'P051443322A',
      phone: '254722987654',
      expectedAmount: 12000
    });

    return demo;
  }

  generateReceipt(prefix = 'SBL') {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = prefix;
    for (let i = 0; i < 7; i++) code += chars[crypto.randomInt(0, chars.length)];
    return code;
  }

  createInvoice(merchantId, { accountRef, customerName, customerPin = '', phone = '', expectedAmount }) {
    const amount = Number(expectedAmount);
    if (!accountRef || !customerName || !Number.isFinite(amount) || amount <= 0) {
      throw new Error('accountRef, customerName, and positive expectedAmount are required.');
    }
    const id = `INV-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const cleanRef = String(accountRef).trim().toUpperCase();
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO invoices (id, merchant_id, account_ref, customer_name, customer_pin, phone, expected_amount, paid_amount, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'PENDING', ?)
    `).run(id, merchantId, cleanRef, String(customerName).trim(), String(customerPin).trim().toUpperCase(), String(phone).trim(), amount, now);

    this._log(merchantId, 'INVOICE_CREATED', `Created ${id} (${cleanRef}) for KES ${amount}`);
    return this.db.prepare('SELECT * FROM invoices WHERE id = ?').get(id);
  }

  recordTransaction(merchantId, { receipt, accountRef, phone, amount, gateway = 'DARAJA_STK', timestamp }) {
    const numAmount = Number(amount);
    if (!Number.isFinite(numAmount) || numAmount <= 0) {
      throw new Error('Transaction amount must be positive.');
    }

    const merchant = this.db.prepare('SELECT * FROM merchants WHERE id = ?').get(merchantId);
    if (!merchant) throw new Error('Invalid merchant tenant.');

    const code = (receipt || this.generateReceipt(gateway === 'PAYSTACK' ? 'PSK' : 'SBL')).trim().toUpperCase();
    const existing = this.db.prepare('SELECT * FROM transactions WHERE receipt = ?').get(code);
    if (existing) {
      return { transaction: existing, duplicate: true };
    }

    const cleanRef = String(accountRef || '').trim().toUpperCase();
    const openInvoice = this.db
      .prepare("SELECT * FROM invoices WHERE merchant_id = ? AND account_ref = ? AND status != 'MATCHED' ORDER BY created_at ASC LIMIT 1")
      .get(merchantId, cleanRef) ||
      this.db.prepare('SELECT * FROM invoices WHERE merchant_id = ? AND account_ref = ? LIMIT 1').get(merchantId, cleanRef);

    let matchStatus = 'UNCLAIMED';
    let matchedInvoiceId = null;
    let updatedInvoice = null;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (openInvoice) {
        matchedInvoiceId = openInvoice.id;
        const newPaid = Number((openInvoice.paid_amount + numAmount).toFixed(2));
        if (newPaid === openInvoice.expected_amount) matchStatus = 'MATCHED';
        else if (newPaid < openInvoice.expected_amount) matchStatus = 'UNDERPAID';
        else matchStatus = 'OVERPAID';

        this.db
          .prepare('UPDATE invoices SET paid_amount = ?, status = ? WHERE id = ?')
          .run(newPaid, matchStatus, openInvoice.id);
updatedInvoice = this.db.prepare('SELECT * FROM invoices WHERE id = ?').get(openInvoice.id);
}
const txTime = timestamp || new Date().toISOString();
this.db.prepare('INSERT INTO transactions (receipt, merchant_id, account_ref, phone, amount, gateway, match_status, matched_invoice_id, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(code, merchantId, cleanRef || 'UNKNOWN', String(phone || '254700000000').trim(), numAmount, gateway, matchStatus, matchedInvoiceId, txTime);
this.db.exec('COMMIT');
} catch (err) {
this.db.exec('ROLLBACK');
throw err;
}
const tx = this.db.prepare('SELECT * FROM transactions WHERE receipt = ?').get(code);
if (matchStatus === 'MATCHED' && updatedInvoice) {
this.emit('payment.matched', { merchant, invoice: updatedInvoice, transaction: tx });
} else if (matchStatus === 'UNDERPAID' && updatedInvoice) {
this.emit('payment.underpaid', { merchant, invoice: updatedInvoice, transaction: tx });
} else if (matchStatus === 'UNCLAIMED') {
this.emit('payment.unclaimed', { merchant, transaction: tx });
}
const etimsReceipt = matchedInvoiceId
? this.db.prepare('SELECT * FROM etims_receipts WHERE invoice_id = ?').get(matchedInvoiceId) || null
: null;
return { transaction: tx, invoice: updatedInvoice, etimsReceipt, duplicate: false };
}
importCsv(merchantId, csvText) {
const lines = String(csvText || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
const results = { imported: 0, duplicates: 0, errors: [] };
for (let i = 0; i < lines.length; i++) {
if (i === 0 && lines[i].toLowerCase().startsWith('receipt')) continue;
const [receipt, accountRef, phone, amount] = lines[i].split(',').map(s => s.trim());
try {
const res = this.recordTransaction(merchantId, { receipt, accountRef, phone, amount, gateway: 'CSV_IMPORT' });
if (res.duplicate) results.duplicates++;
else results.imported++;
} catch (err) {
results.errors.push({ line: i + 1, error: err.message });
}
}
return results;
}
exportReconciledCsv(merchantId) {
    const rows = this.db.prepare("SELECT t.receipt, t.account_ref, t.phone, t.amount, t.gateway, t.match_status, COALESCE(e.cu_invoice_number, 'N/A') AS cu_invoice_number, COALESCE(e.vat_amount, 0) AS vat_amount, t.timestamp FROM transactions t LEFT JOIN etims_receipts e ON t.matched_invoice_id = e.invoice_id WHERE t.merchant_id = ? ORDER BY t.timestamp DESC").all(merchantId);
    const header = "receipt,account_ref,phone,amount,gateway,match_status,cu_invoice_number,vat_amount,timestamp";
    const body = rows.map(r => [r.receipt, r.account_ref, r.phone, r.amount, r.gateway, r.match_status, r.cu_invoice_number, r.vat_amount, r.timestamp].join(","));
    return [header, ...body].join("\n");
  }

  getSummary(merchantId) {
    const merchant = this.db.prepare("SELECT * FROM merchants WHERE id = ?").get(merchantId);
    const totals = this.db.prepare("SELECT COALESCE((SELECT SUM(expected_amount) FROM invoices WHERE merchant_id = ?), 0) AS totalExpected, COALESCE((SELECT SUM(amount) FROM transactions WHERE merchant_id = ?), 0) AS totalCollected, (SELECT COUNT(*) FROM transactions WHERE merchant_id = ? AND match_status = 'MATCHED') AS matchedCount, (SELECT COUNT(*) FROM transactions WHERE merchant_id = ? AND match_status = 'UNCLAIMED') AS unclaimedCount, (SELECT COUNT(*) FROM etims_receipts WHERE merchant_id = ?) AS fiscalizedCount, (SELECT COUNT(*) FROM webhook_outbox WHERE merchant_id = ? AND status = 'DEAD_LETTER') AS deadLetterCount").get(merchantId, merchantId, merchantId, merchantId, merchantId, merchantId);
    return {
      merchant,
      ...totals,
      invoices: this.db.prepare("SELECT * FROM invoices WHERE merchant_id = ? ORDER BY created_at DESC").all(merchantId),
      transactions: this.db.prepare("SELECT * FROM transactions WHERE merchant_id = ? ORDER BY timestamp DESC").all(merchantId),
      etimsReceipts: this.db.prepare("SELECT * FROM etims_receipts WHERE merchant_id = ? ORDER BY created_at DESC").all(merchantId),
      outboxJobs: this.db.prepare("SELECT * FROM webhook_outbox WHERE merchant_id = ? ORDER BY created_at DESC LIMIT 15").all(merchantId),
      auditLogs: this.db.prepare("SELECT * FROM audit_logs WHERE merchant_id = ? ORDER BY id DESC LIMIT 12").all(merchantId)
    };
  }
}

const { attachMarketUpgrades } = require("./extensions");
attachMarketUpgrades(PesaCoreStore);

module.exports = { PesaCoreStore };
