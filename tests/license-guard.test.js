const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NexusLicenseGuard } = require('../src/nexus-license-guard');
const { PesaCoreStore } = require('../src/store');
const { createApp } = require('../src/server');

function mintTestKey({ clientName, productSlug, tier = 'SELF_HOSTED_PRO', expiresAt = 'PERPETUAL', secret = 'nexus-forge-ke-2026-master-hmac-key' }) {
  const payload = [clientName, productSlug, tier, expiresAt].join('|');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex').slice(0, 16).toUpperCase();
  const encoded = Buffer.from(payload).toString('base64url');
  return 'NXF-' + productSlug.toUpperCase() + '-' + encoded + '.' + sig;
}

test('NexusLicenseGuard: offline HMAC verification, product binding, expiry, and HTTP activation', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pesacore-lic-'));
  const licFile = path.join(tmpDir, 'license.json');
  const guard = new NexusLicenseGuard({ productSlug: 'pesacore-ke', licenseFile: licFile, hubUrl: 'http://127.0.0.1:59999' });

  const validKey = mintTestKey({ clientName: 'Kilimani Grocers Ltd', productSlug: 'pesacore-ke' });
  const v1 = guard.verifyOffline(validKey);
  assert.equal(v1.valid, true);
  assert.equal(v1.clientName, 'Kilimani Grocers Ltd');

  const wrongProductKey = mintTestKey({ clientName: 'Kilimani Grocers Ltd', productSlug: 'kodi-pro-ke' });
  const v2 = guard.verifyOffline(wrongProductKey);
  assert.equal(v2.valid, false);
  assert.match(v2.reason, /kodi-pro-ke/);

  const expiredKey = mintTestKey({ clientName: 'Old Client', productSlug: 'pesacore-ke', expiresAt: '2020-01-01' });
  const v3 = guard.verifyOffline(expiredKey);
  assert.equal(v3.valid, false);
  assert.match(v3.reason, /expired/i);

  const store = new PesaCoreStore(':memory:');
  const app = createApp(store, { licenseFile: licFile, hubUrl: 'http://127.0.0.1:59999' });
  await new Promise((r) => app.listen(0, r));
  const baseUrl = 'http://127.0.0.1:' + app.address().port;
  const headers = { 'x-api-key': store.defaultSandbox.adminKey, 'Content-Type': 'application/json' };

  try {
    const actRes = await fetch(baseUrl + '/api/license/activate', {
      method: 'POST',
      headers,
      body: JSON.stringify({ licenseKey: validKey })
    });
    assert.equal(actRes.status, 200);
    const actBody = await actRes.json();
    assert.equal(actBody.active, true);
    assert.equal(actBody.mode, 'OFFLINE_GRACE');

    const stRes = await fetch(baseUrl + '/api/license/status', { headers });
    const stBody = await stRes.json();
    assert.equal(stBody.active, true);
    assert.equal(stBody.clientName, 'Kilimani Grocers Ltd');
  } finally {
    app.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
