const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_SECRET = process.env.NEXUS_LICENSE_SECRET || 'nexus-forge-ke-2026-master-hmac-key';

class NexusLicenseGuard {
  constructor(options = {}) {
    this.productSlug = String(options.productSlug || 'pesacore-ke').toLowerCase();
    this.secret = options.secret || DEFAULT_SECRET;
    this.licenseFile = options.licenseFile || path.join(process.cwd(), 'config', 'license.json');
    this.hubUrl = options.hubUrl || process.env.NEXUS_HUB_URL || 'http://127.0.0.1:4000';
  }

  verifyOffline(rawKey) {
    const key = String(rawKey || '').trim();
    if (!key) return { valid: false, mode: 'OFFLINE', reason: 'No license key provided' };

    try {
      const parts = key.split('-');
      if (parts.length < 3 || parts[0] !== 'NXF') {
        return { valid: false, mode: 'OFFLINE', reason: 'Invalid key prefix (expected NXF-...)' };
      }

      const tail = key.slice(key.lastIndexOf('-') + 1);
      const dotIdx = tail.lastIndexOf('.');
      if (dotIdx === -1) return { valid: false, mode: 'OFFLINE', reason: 'Malformed signature segment' };

      const encoded = tail.slice(0, dotIdx);
      const sig = tail.slice(dotIdx + 1).toUpperCase();
      const payload = Buffer.from(encoded, 'base64url').toString('utf8');
      const expected = crypto.createHmac('sha256', this.secret).update(payload).digest('hex').slice(0, 16).toUpperCase();

      if (sig !== expected) {
        return { valid: false, mode: 'OFFLINE', reason: 'Cryptographic signature mismatch' };
      }

      const [clientName, licensedSlug, tier, expiresAt] = payload.split('|');
      if (licensedSlug && licensedSlug.toLowerCase() !== this.productSlug) {
        return { valid: false, mode: 'OFFLINE', reason: `Key belongs to ${licensedSlug}, not ${this.productSlug}` };
      }

      const expired = Boolean(expiresAt && expiresAt !== 'PERPETUAL' && new Date(expiresAt) < new Date());
      if (expired) {
        return { valid: false, mode: 'OFFLINE', reason: `License expired on ${expiresAt}`, clientName, tier, expiresAt };
      }

      return {
        valid: true,
        mode: 'OFFLINE',
        clientName: clientName || 'Licensed Merchant',
        productSlug: licensedSlug || this.productSlug,
        tier: tier || 'SELF_HOSTED_PRO',
        expiresAt: expiresAt || 'PERPETUAL'
      };
    } catch {
      return { valid: false, mode: 'OFFLINE', reason: 'Corrupted license token' };
    }
  }

  async verifyHybrid(rawKey) {
    const offline = this.verifyOffline(rawKey);
    if (!offline.valid) return offline;

    // Attempt live revocation check against Nexus Distribution Hub with 600ms timeout
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 600);
      const res = await fetch(`${this.hubUrl}/api/license/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ licenseKey: rawKey }),
        signal: controller.signal
      });
      clearTimeout(timer);

      if (res.ok) {
        const remote = await res.json();
        if (remote && remote.valid === false) {
          return { valid: false, mode: 'ONLINE_HUB', reason: remote.reason || 'Revoked by Nexus Hub' };
        }
        return { ...offline, mode: 'ONLINE_HUB', onlineVerifiedAt: new Date().toISOString() };
      }
    } catch {
      // Hub unreachable: gracefully remain valid in OFFLINE_GRACE mode
    }

    return { ...offline, mode: 'OFFLINE_GRACE' };
  }

  getStoredKey() {
    if (process.env.NEXUS_LICENSE_KEY && process.env.NEXUS_LICENSE_KEY !== 'REPLACE_WITH_YOUR_ISSUED_KEY') {
      return process.env.NEXUS_LICENSE_KEY.trim();
    }
    try {
      if (fs.existsSync(this.licenseFile)) {
        const data = JSON.parse(fs.readFileSync(this.licenseFile, 'utf8'));
        return data.licenseKey || '';
      }
    } catch {}
    return '';
  }

  async getStatus() {
    const key = this.getStoredKey();
    if (!key) {
      return { active: false, tier: 'SANDBOX_EVAL', reason: 'Running in evaluation mode (no license activated)' };
    }
    const verdict = await this.verifyHybrid(key);
    return { active: verdict.valid, ...verdict, maskedKey: key.slice(0, 14) + '...' + key.slice(-6) };
  }

  async activate(rawKey) {
    const verdict = await this.verifyHybrid(rawKey);
    if (!verdict.valid) return { ok: false, ...verdict };

    fs.mkdirSync(path.dirname(this.licenseFile), { recursive: true });
    fs.writeFileSync(
      this.licenseFile,
      JSON.stringify({ licenseKey: String(rawKey).trim(), activatedAt: new Date().toISOString(), ...verdict }, null, 2)
    );
    return { ok: true, ...(await this.getStatus()) };
  }
}

module.exports = { NexusLicenseGuard };
