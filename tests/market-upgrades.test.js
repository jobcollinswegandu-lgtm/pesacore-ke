const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PesaCoreStore } = require('../src/store');
const { createApp } = require('../src/server');

test('Market upgrades: demo seed, printable eTIMS HTML, CSV export, and SQLite hot backup', async () => {
  const store = new PesaCoreStore(':memory:');
  const app = createApp(store);
  await new Promise((resolve) => app.listen(0, resolve));
  const port = app.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { 'x-api-key': store.defaultSandbox.adminKey, 'Content-Type': 'application/json' };

  try {
    // 1. Seed Nairobi SME demo transactions
    const seedRes = await fetch(`${baseUrl}/api/demo/seed`, { method: 'POST', headers });
    assert.equal(seedRes.status, 200);
    const seedBody = await seedRes.json();
    assert.ok(seedBody.seededTransactions >= 3);
    assert.ok(seedBody.summary.etimsReceipts.length >= 3);

    // 2. Render printable KRA eTIMS receipt HTML
    const cuNumber = seedBody.summary.etimsReceipts[0].cu_invoice_number;
    const printRes = await fetch(`${baseUrl}/api/receipts/${encodeURIComponent(cuNumber)}/print`, { headers });
    assert.equal(printRes.status, 200);
    const html = await printRes.text();
    assert.match(html, /KRA eTIMS FISCALIZED/);
    assert.match(html, new RegExp(cuNumber));

    // 3. Export CSV ledger
    const csvRes = await fetch(`${baseUrl}/api/export/csv`, { headers });
    assert.equal(csvRes.status, 200);
    const csv = await csvRes.text();
    assert.match(csv, /QWE89RT101/);

    // 4. Atomic SQLite hot backup via VACUUM INTO
    const tmpBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pesacore-bak-'));
    const snap = store.createHotBackup(tmpBackupDir);
    assert.ok(fs.existsSync(snap.path));
    assert.ok(snap.bytes > 0);
    fs.rmSync(tmpBackupDir, { recursive: true, force: true });
  } finally {
    app.close();
  }
});
