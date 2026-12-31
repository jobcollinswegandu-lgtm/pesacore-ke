const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PesaCoreStore } = require('../src/store');
const { createApp } = require('../src/server');

test('Market upgrades v1.2: white-label branding, audit logs, demo seed, printable eTIMS HTML, and SQLite backup rotation', async () => {
  const store = new PesaCoreStore(':memory:');
  const app = createApp(store);
  await new Promise((resolve) => app.listen(0, resolve));
  const port = app.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { 'x-api-key': store.defaultSandbox.adminKey, 'Content-Type': 'application/json' };

  try {
    const brandRes = await fetch(`${baseUrl}/api/tenant/branding`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ businessName: 'Savannah Hardware & Agrovet Ltd', paybillOrTill: '4098122' })
    });
    assert.equal(brandRes.status, 200);

    const seedRes = await fetch(`${baseUrl}/api/demo/seed`, { method: 'POST', headers });
    assert.equal(seedRes.status, 200);
    const seedBody = await seedRes.json();
    assert.ok(seedBody.seededTransactions >= 3);

    const cuNumber = seedBody.summary.etimsReceipts[0].cu_invoice_number;
    const printRes = await fetch(`${baseUrl}/api/receipts/${encodeURIComponent(cuNumber)}/print`, { headers });
    assert.equal(printRes.status, 200);
    const html = await printRes.text();
    assert.match(html, /Savannah Hardware &amp; Agrovet Ltd/);
    assert.match(html, /4098122/);

    const auditRes = await fetch(`${baseUrl}/api/audit-logs`, { headers });
    assert.equal(auditRes.status, 200);
    const auditBody = await auditRes.json();
    assert.ok(auditBody.logs.some((l) => l.event_type === 'BRANDING_UPDATED'));
    assert.ok(auditBody.logs.some((l) => l.event_type === 'DEMO_SEED'));

    const tmpBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pesacore-bak-'));
    store.createHotBackup(tmpBackupDir, 2);
    store.createHotBackup(tmpBackupDir, 2);
    store.createHotBackup(tmpBackupDir, 2);
    assert.equal(store.listHotBackups(tmpBackupDir).length, 2);
    fs.rmSync(tmpBackupDir, { recursive: true, force: true });
  } finally {
    app.close();
  }
});
