const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function attachMarketUpgrades(PesaCoreStore) {
  // Ensure immutable audit_logs table exists
  PesaCoreStore.prototype.ensureAuditSchema = function () {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        merchant_id TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        action TEXT NOT NULL,
        details_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
  };

  PesaCoreStore.prototype.logAudit = function (merchantId, actorRole, action, details = {}) {
    this.ensureAuditSchema();
    this.db.prepare(`
      INSERT INTO audit_logs (merchant_id, actor_role, action, details_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(merchantId, actorRole || 'SYSTEM', action, JSON.stringify(details), new Date().toISOString());
  };

  PesaCoreStore.prototype.listAuditLogs = function (merchantId, limit = 50) {
    this.ensureAuditSchema();
    return this.db.prepare(`
      SELECT id, actor_role, action, details_json, created_at
      FROM audit_logs
      WHERE merchant_id = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(merchantId, limit);
  };

  // White-label tenant branding config (config/tenant.json)
  PesaCoreStore.prototype.getTenantBranding = function (configPath = path.join(process.cwd(), 'config', 'tenant.json')) {
    const defaults = {
      businessName: 'PesaCore Nairobi Merchant Ltd',
      kraPin: 'P051234567X',
      paybillOrTill: '522522 (Acc: PESACORE)',
      supportPhone: '+254 700 000 000',
      receiptFooter: 'Thank you for your business. Fiscalized via KRA eTIMS.'
    };
    try {
      if (fs.existsSync(configPath)) {
        return { ...defaults, ...JSON.parse(fs.readFileSync(configPath, 'utf8')) };
      }
    } catch {}
    return defaults;
  };

  PesaCoreStore.prototype.updateTenantBranding = function (updates = {}, configPath = path.join(process.cwd(), 'config', 'tenant.json')) {
    const current = this.getTenantBranding(configPath);
    const next = {
      businessName: String(updates.businessName || current.businessName).slice(0, 120),
      kraPin: String(updates.kraPin || current.kraPin).slice(0, 32),
      paybillOrTill: String(updates.paybillOrTill || current.paybillOrTill).slice(0, 64),
      supportPhone: String(updates.supportPhone || current.supportPhone).slice(0, 32),
      receiptFooter: String(updates.receiptFooter || current.receiptFooter).slice(0, 240)
    };
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(next, null, 2));
    return next;
  };

  // Printable KRA eTIMS Tax Receipt with White-Label Branding
  PesaCoreStore.prototype.renderEtimsReceiptHtml = function (merchantId, cuInvoiceNumber) {
    const row = this.db.prepare(`
      SELECT e.*, m.name AS merchant_name, m.kra_pin AS profile_pin, i.account_ref, i.customer_name
      FROM etims_receipts e
      JOIN merchants m ON e.merchant_id = m.id
      LEFT JOIN invoices i ON e.invoice_id = i.id
      WHERE e.merchant_id = ? AND e.cu_invoice_number = ?
    `).get(merchantId, cuInvoiceNumber);

    if (!row) return null;
    const brand = this.getTenantBranding();
    const displayName = brand.businessName || row.merchant_name;
    const displayPin = brand.kraPin || row.merchant_pin || row.profile_pin;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>KRA eTIMS Tax Invoice - ${escapeHtml(row.cu_invoice_number)}</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; color: #0f172a; max-width: 680px; margin: 24px auto; padding: 24px; border: 1px solid #cbd5e1; border-radius: 8px; }
    .header { display: flex; justify-content: space-between; border-bottom: 2px solid #0f172a; padding-bottom: 12px; margin-bottom: 16px; }
    .badge { background: #dcfce7; color: #166534; padding: 4px 10px; border-radius: 999px; font-weight: 600; font-size: 12px; }
    table { width: 100%; border-collapse: collapse; margin: 16px 0; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid #e2e8f0; }
    .right { text-align: right; }
    .hash { font-family: monospace; font-size: 11px; word-break: break-all; background: #f8fafc; padding: 10px; border-radius: 6px; border: 1px solid #e2e8f0; }
    @media print { .no-print { display: none; } body { border: none; margin: 0; } }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h2 style="margin:0;">${escapeHtml(displayName)}</h2>
      <div style="font-size:13px;color:#475569;">KRA PIN: <strong>${escapeHtml(displayPin)}</strong> &nbsp;|&nbsp; Paybill/Till: <strong>${escapeHtml(brand.paybillOrTill)}</strong></div>
      <div style="font-size:12px;color:#64748b;">Tel: ${escapeHtml(brand.supportPhone)}</div>
    </div>
    <div style="text-align:right;">
      <span class="badge">KRA eTIMS FISCALIZED</span>
      <div style="font-size:13px;margin-top:6px;">CU Inv: <strong>${escapeHtml(row.cu_invoice_number)}</strong></div>
      <div style="font-size:12px;color:#64748b;">${escapeHtml(row.created_at)}</div>
    </div>
  </div>
  <p style="font-size:14px;">
    <strong>Customer:</strong> ${escapeHtml(row.customer_name || 'Walk-in Customer')} &nbsp;|&nbsp;
    <strong>Account Ref:</strong> ${escapeHtml(row.account_ref || 'N/A')} &nbsp;|&nbsp;
    <strong>Payment Ref:</strong> ${escapeHtml(row.mpesa_receipt)}
  </p>
  <table>
    <thead>
      <tr><th>Description</th><th class="right">Amount (KES)</th></tr>
    </thead>
    <tbody>
      <tr><td>Taxable Net Value</td><td class="right">${Number(row.net_amount).toFixed(2)}</td></tr>
      <tr><td>VAT (16% Standard Rate)</td><td class="right">${Number(row.vat_amount).toFixed(2)}</td></tr>
      <tr><th>Total Gross Paid</th><th class="right">KES ${Number(row.gross_amount).toFixed(2)}</th></tr>
    </tbody>
  </table>
  <div class="hash">
    <strong>eTIMS Control Signature (SHA-256):</strong><br/>${escapeHtml(row.signature_hash)}
  </div>
  <p style="font-size:12px;color:#475569;margin-top:12px;text-align:center;">${escapeHtml(brand.receiptFooter)}</p>
  <div class="no-print" style="margin-top:16px;text-align:right;">
    <button onclick="window.print()" style="padding:8px 16px;background:#0f172a;color:#fff;border:none;border-radius:6px;cursor:pointer;">Print / Save PDF</button>
  </div>
</body>
</html>`;
  };

  // Atomic SQLite Hot Backup + Automatic 7-Snapshot Rotation
  PesaCoreStore.prototype.createHotBackup = function (backupDir = path.join(process.cwd(), 'data', 'backups'), keepLast = 7) {
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `pesacore-snapshot-${stamp}-${crypto.randomBytes(2).toString('hex')}.sqlite`;
    const fullPath = path.join(backupDir, filename);
    const safeSqlPath = fullPath.replace(/'/g, "''");
    this.db.exec(`VACUUM INTO '${safeSqlPath}'`);
    const stats = fs.statSync(fullPath);

    // Rotate older backups beyond keepLast
    const all = this.listHotBackups(backupDir);
    if (all.length > keepLast) {
      for (const old of all.slice(keepLast)) {
        try { fs.unlinkSync(path.join(backupDir, old.filename)); } catch {}
      }
    }

    return { filename, path: fullPath, bytes: stats.size, createdAt: new Date().toISOString(), retained: Math.min(all.length, keepLast) };
  };

  PesaCoreStore.prototype.listHotBackups = function (backupDir = path.join(process.cwd(), 'data', 'backups')) {
    if (!fs.existsSync(backupDir)) return [];
    return fs.readdirSync(backupDir)
      .filter((f) => f.endsWith('.sqlite'))
      .map((filename) => {
        const st = fs.statSync(path.join(backupDir, filename));
        return { filename, bytes: st.size, createdAt: st.mtime.toISOString() };
      })
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  };

  PesaCoreStore.prototype.seedNairobiDemo = function (merchantId) {
    const samples = [
      { accountRef: 'INV-NRB-101', customerName: 'Kilimani Fresh Mart Ltd', customerPin: 'P051987654Z', amount: 14500, receipt: 'QWE89RT101', phone: '254712345678', gateway: 'DARAJA_C2B' },
      { accountRef: 'INV-NRB-102', customerName: 'Westlands Logistics Hub', customerPin: 'P051443322K', amount: 38200, receipt: 'QWE89RT102', phone: '254722987654', gateway: 'DARAJA_C2B' },
      { accountRef: 'INV-NRB-103', customerName: 'Karen Coffee Roasters', customerPin: 'P051778899M', amount: 9600, receipt: 'PSK_9928371', phone: '254733112233', gateway: 'PAYSTACK' }
    ];

    let seededCount = 0;
    for (const item of samples) {
      const exists = this.db.prepare('SELECT receipt FROM transactions WHERE merchant_id = ? AND receipt = ?').get(merchantId, item.receipt);
      if (exists) continue;
      if (typeof this.createInvoice === 'function') {
        this.createInvoice(merchantId, {
          accountRef: item.accountRef,
          customerName: item.customerName,
          customerPin: item.customerPin,
          phone: item.phone,
          expectedAmount: item.amount
        });
      }
      if (typeof this.recordTransaction === 'function') {
        this.recordTransaction(merchantId, {
          receipt: item.receipt,
          accountRef: item.accountRef,
          phone: item.phone,
          amount: item.amount,
          gateway: item.gateway
        });
      }
      seededCount++;
    }

    const suspenseReceipt = 'QWE89UNCLM';
    const hasSuspense = this.db.prepare('SELECT receipt FROM transactions WHERE merchant_id = ? AND receipt = ?').get(merchantId, suspenseReceipt);
    if (!hasSuspense && typeof this.recordTransaction === 'function') {
      this.recordTransaction(merchantId, {

receipt: suspenseReceipt,
accountRef: 'WALKIN-REF-09',
phone: '254701554433',
amount: 4250,
gateway: 'DARAJA_C2B'
});
seededCount++;
}
this.logAudit(merchantId, 'ADMIN', 'DEMO_SEED', { seededTransactions: seededCount });
return { seededTransactions: seededCount, summary: this.getSummary(merchantId) };
};
}
module.exports = { attachMarketUpgrades };
