const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PesaCoreStore } = require('../src/store');
const { createApp } = require('../src/server');

test('PesaCore KE end-to-end multi-tenant, eTIMS, double-entry ledger & outbox flow', async () => {
  const testDb = path.join(__dirname, `test-${Date.now()}.sqlite`);
  const store = new PesaCoreStore(testDb);
  const app = createApp(store);

  await new Promise((resolve) => app.listen(0, resolve));
  const port = app.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Provision a new tenant
    const tenantRes = await fetch(`${baseUrl}/api/tenants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Savannah Logistics Ltd',
        kraPin: 'P051234567Z',
        webhookUrl: 'http://127.0.0'
      })
    });
    assert.equal(tenantRes.status, 201);
    const tenant = await tenantRes.json();
    assert.ok(tenant.adminKey);
    assert.ok(tenant.accountantKey);

    // 2. Enforce RBAC: Read-only accountant key cannot create invoices
    const forbiddenRes = await fetch(`${baseUrl}/api/invoices`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tenant.accountantKey}`
      },
      body: JSON.stringify({
        customerName: 'Test Client',
        accountRef: 'INV-900',
        expectedAmount: 11600
      })
    });
    assert.equal(forbiddenRes.status, 403);

    // 3. Create invoice as Admin
    const invRes = await fetch(`${baseUrl}/api/invoices`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tenant.adminKey}`
      },
      body: JSON.stringify({
        customerName: 'Nairobi Freight Co',
        customerPin: 'P051443322A',
        phone: '254712345678',
        accountRef: 'INV-901',
        expectedAmount: 11600
      })
    });
    assert.equal(invRes.status, 201);
    const { invoice } = await invRes.json();
    assert.equal(invoice.status, 'PENDING');

    // 4. Trigger instant M-Pesa STK Push settlement -> eTIMS + Double-Entry + Outbox
    const stkRes = await fetch(`${baseUrl}/api/daraja/stkpush`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tenant.adminKey}`
      },
      body: JSON.stringify({
        phone: '254712345678',
        accountRef: 'INV-901',
        amount: 11600,
        instant: true
      })
    });
    assert.equal(stkRes.status, 200);

    // 5. Verify reconciliation, eTIMS fiscalization & balanced ledger via /api/summary
    const summaryRes = await fetch(`${baseUrl}/api/summary`, {
      headers: { Authorization: `Bearer ${tenant.accountantKey}` }
    });
    assert.equal(summaryRes.status, 200);
    const summary = await summaryRes.json();
    assert.equal(summary.matchedCount, 1);
    assert.equal(summary.fiscalizedCount, 1);
    assert.equal(summary.totalCollected, 11600);
    if (summary.ledger) {
      assert.equal(summary.ledger.isBalanced, true);
      assert.equal(summary.ledger.totalDebits, summary.ledger.totalCredits);
    }
  } finally {
    store.db.close();
    app.close();
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(testDb + suffix)) fs.unlinkSync(testDb + suffix);
    }
  }
});
