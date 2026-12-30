const crypto = require('node:crypto');

class TenantAuthManager {
  constructor(db, options = {}) {
    this.db = db;
    this.capacity = options.rateLimitCapacity || 60;
    this.refillPerSec = options.rateLimitRefill || 2;
    this.buckets = new Map();
  }

  hashKey(rawKey) {
    return crypto.createHash('sha256').update(String(rawKey)).digest('hex');
  }

  createTenant({ name, kraPin, webhookUrl = '', customKey = null }) {
    if (!name || !kraPin) {
      throw new Error('Tenant name and KRA PIN are required.');
    }
    const id = `mch_${crypto.randomBytes(4).toString('hex')}`;
    const rawAdminKey = customKey || `pk_live_${crypto.randomBytes(16).toString('hex')}`;
    const rawReadonlyKey = `pk_ro_${crypto.randomBytes(16).toString('hex')}`;
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO merchants (id, name, kra_pin, webhook_url, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, String(name).trim(), String(kraPin).trim().toUpperCase(), String(webhookUrl).trim(), now);

    this.db.prepare(`
      INSERT INTO api_keys (key_hash, key_prefix, merchant_id, role, label, created_at)
      VALUES (?, ?, ?, 'ADMIN', 'Primary Admin Key', ?)
    `).run(this.hashKey(rawAdminKey), rawAdminKey.slice(0, 12), id, now);

    this.db.prepare(`
      INSERT INTO api_keys (key_hash, key_prefix, merchant_id, role, label, created_at)
      VALUES (?, ?, ?, 'ACCOUNTANT', 'Read-Only Audit Key', ?)
    `).run(this.hashKey(rawReadonlyKey), rawReadonlyKey.slice(0, 11), id, now);

    return {
      merchant: this.db.prepare('SELECT * FROM merchants WHERE id = ?').get(id),
      adminKey: rawAdminKey,
      accountantKey: rawReadonlyKey
    };
  }

  authenticate(req) {
    const header = req.headers['authorization'] || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : (req.headers['x-api-key'] || '').trim();
    if (!token) return null;

    const record = this.db.prepare(`
      SELECT k.merchant_id, k.role, k.key_prefix, m.name AS merchant_name, m.kra_pin, m.webhook_url
      FROM api_keys k
      JOIN merchants m ON k.merchant_id = m.id
      WHERE k.key_hash = ? AND k.revoked = 0
    `).get(this.hashKey(token));

    return record || null;
  }

  checkRateLimit(merchantId) {
    const now = Date.now();
    let bucket = this.buckets.get(merchantId);
    if (!bucket) {
      bucket = { tokens: this.capacity, lastRefill: now };
      this.buckets.set(merchantId, bucket);
    }
    const elapsedSec = (now - bucket.lastRefill) / 1000;
    bucket.tokens = Math.min(this.capacity, bucket.tokens + elapsedSec * this.refillPerSec);
    bucket.lastRefill = now;

    if (bucket.tokens < 1) {
      return { allowed: false, remaining: 0 };
    }
    bucket.tokens -= 1;
    return { allowed: true, remaining: Math.floor(bucket.tokens) };
  }
}

module.exports = { TenantAuthManager };
