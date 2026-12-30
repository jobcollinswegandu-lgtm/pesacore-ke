const crypto = require('node:crypto');

class WebhookOutboxWorker {
  constructor(db, options = {}) {
    this.db = db;
    this.maxAttempts = options.maxAttempts || 3;
    this.baseBackoffMs = options.baseBackoffMs || 1000;
    this.signingSecret = options.signingSecret || process.env.OUTBOX_SECRET || 'pesacore_outbox_hmac_2026';
    this.timer = null;
  }

  enqueue({ merchantId, targetUrl, eventType, payload }) {
    if (!targetUrl) return null;
    const id = `evt_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO webhook_outbox (
        id, merchant_id, target_url, event_type, payload_json,
        status, attempts, max_attempts, next_attempt_at, last_error, created_at
      ) VALUES (?, ?, ?, ?, ?, 'PENDING', 0, ?, ?, '', ?)
    `).run(id, merchantId, targetUrl, eventType, JSON.stringify(payload), this.maxAttempts, now, now);

    return this.db.prepare('SELECT * FROM webhook_outbox WHERE id = ?').get(id);
  }

  async processDueJobs() {
    const nowIso = new Date().toISOString();
    const dueJobs = this.db.prepare(`
      SELECT * FROM webhook_outbox
      WHERE status IN ('PENDING', 'RETRYING') AND next_attempt_at <= ?
      ORDER BY created_at ASC
      LIMIT 10
    `).all(nowIso);

    let processed = 0;
    for (const job of dueJobs) {
      await this.deliverJob(job);
      processed++;
    }
    return processed;
  }

  async deliverJob(job) {
    const attemptNum = job.attempts + 1;
    const signature = crypto
      .createHmac('sha256', this.signingSecret)
      .update(job.payload_json)
      .digest('hex');

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);

      const res = await fetch(job.target_url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-pesacore-event': job.event_type,
          'x-pesacore-delivery-id': job.id,
          'x-pesacore-delivery-sig': signature
        },
        body: job.payload_json,
        signal: controller.signal
      });
      clearTimeout(timeout);

      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }

      this.db.prepare(`
        UPDATE webhook_outbox
        SET status = 'DELIVERED', attempts = ?, last_error = '', delivered_at = ?
        WHERE id = ?
      `).run(attemptNum, new Date().toISOString(), job.id);
    } catch (err) {
      const isDead = attemptNum >= job.max_attempts;
      const delayMs = this.baseBackoffMs * Math.pow(4, attemptNum - 1);
      const nextRetry = new Date(Date.now() + delayMs).toISOString();

      this.db.prepare(`
        UPDATE webhook_outbox
        SET status = ?, attempts = ?, next_attempt_at = ?, last_error = ?
        WHERE id = ?
      `).run(
        isDead ? 'DEAD_LETTER' : 'RETRYING',
        attemptNum,
        nextRetry,
        String(err.message || 'Delivery failed'),
        job.id
      );
    }
  }

  replayJob(jobId, merchantId) {
    const job = this.db
      .prepare('SELECT * FROM webhook_outbox WHERE id = ? AND merchant_id = ?')
      .get(jobId, merchantId);
    if (!job) throw new Error('Outbox job not found for tenant.');

    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE webhook_outbox
      SET status = 'PENDING', attempts = 0, next_attempt_at = ?, last_error = ''
      WHERE id = ?
    `).run(now, jobId);

    return this.db.prepare('SELECT * FROM webhook_outbox WHERE id = ?').get(jobId);
  }

  start(intervalMs = 800) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.processDueJobs().catch(() => {});
    }, intervalMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

module.exports = { WebhookOutboxWorker };
