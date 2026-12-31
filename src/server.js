const { NexusLicenseGuard } = require('./nexus-license-guard');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PesaCoreStore } = require('./store');

function createApp(store = new PesaCoreStore(), options = {}) {
  const publicDir = path.join(__dirname, '..', 'public');
  const webhookSecret = options.webhookSecret ?? process.env.WEBHOOK_SECRET ?? '';

  function sendJson(res, status, data, extraHeaders = {}) {
    const body = JSON.stringify(data);
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      ...extraHeaders
    });
    res.end(body);
  }

  function readRawBody(req) {
    return new Promise((resolve, reject) => {
      let data = '';
      req.on('data', chunk => {
        data += chunk;
        if (data.length > 1e6) {
          req.destroy();
          reject(new Error('Payload too large'));
        }
      });
      req.on('end', () => resolve(data));
      req.on('error', reject);
    });
  }

  function verifySignature(req, rawBody) {
    if (!webhookSecret) return true;
    const provided = req.headers['x-pesacore-signature'];
    if (!provided) return false;
    const expected = crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
    const a = Buffer.from(String(provided));
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function requireTenant(req, res, requiredRole = null) {
    const authCtx = store.auth.authenticate(req);
    if (!authCtx) {
      sendJson(res, 401, { error: 'Unauthorized: valid Bearer API key required.' });
      return null;
    }
    const rl = store.auth.checkRateLimit(authCtx.merchant_id);
    if (!rl.allowed) {
      sendJson(res, 429, { error: 'Rate limit exceeded for tenant.' }, { 'X-RateLimit-Remaining': '0' });
      return null;
    }
    if (requiredRole && authCtx.role !== requiredRole) {
      sendJson(res, 403, { error: `Forbidden: requires ${requiredRole} role (current: ${authCtx.role}).` });
      return null;
    }
    res.setHeader('X-RateLimit-Remaining', String(rl.remaining));
    return authCtx;
  }

  return http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    try {
      if (req.method === 'GET' && url.pathname === '/api/health') {
        return sendJson(res, 200, {
          status: 'ok',
          service: 'pesacore-ke',
          engine: 'node:sqlite',
          features: ['multi-tenant-auth', 'rbac', 'rate-limiter', 'etims-vat', 'webhook-outbox-dlq']
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/tenants') {
        const raw = await readRawBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const created = store.auth.createTenant(body);
        return sendJson(res, 201, created);
      }

      if (req.method === 'GET' && url.pathname === '/api/summary') {
        const ctx = requireTenant(req, res);
        if (!ctx) return;
        return sendJson(res, 200, store.getSummary(ctx.merchant_id));
      }

      if (req.method === 'GET' && url.pathname === '/api/export/csv') {
        const queryKey = url.searchParams.get('apiKey');
        if (queryKey && !req.headers['authorization']) {
          req.headers['authorization'] = `Bearer ${queryKey}`;
        }
        const ctx = requireTenant(req, res);
        if (!ctx) return;
        const csv = store.exportReconciledCsv(ctx.merchant_id);
        res.writeHead(200, {
          'Content-Type': 'text/csv',
          'Content-Disposition': `attachment; filename="pesacore-${ctx.merchant_id}-report.csv"`,
          'Content-Length': Buffer.byteLength(csv)
        });
        return res.end(csv);
      }

      if (req.method === 'POST' && url.pathname === '/api/invoices') {
        const ctx = requireTenant(req, res, 'ADMIN');
        if (!ctx) return;
        const raw = await readRawBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const invoice = store.createInvoice(ctx.merchant_id, body);
        return sendJson(res, 201, { invoice });
      }

      if (req.method === 'POST' && url.pathname === '/api/daraja/stkpush') {
        const ctx = requireTenant(req, res, 'ADMIN');
        if (!ctx) return;
        const raw = await readRawBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const { phone, amount, accountRef, instant = false } = body;
        if (!phone || !amount || !accountRef) {
          return sendJson(res, 400, { error: 'phone, amount, and accountRef are required.' });
        }

        const checkoutRequestId = `ws_CO_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        const merchantRequestId = `${crypto.randomInt(10000, 99999)}-${crypto.randomInt(100000, 999999)}-1`;

        if (instant) {
          const result = store.recordTransaction(ctx.merchant_id, {
            accountRef,
            phone,
            amount: Number(amount),
            gateway: 'DARAJA_STK'
          });
          return sendJson(res, 200, {
            MerchantRequestID: merchantRequestId,
            CheckoutRequestID: checkoutRequestId,
            ResponseCode: '0',
            ResponseDescription: 'Success. Request accepted for processing',
            settled: result
          });
        }

        setTimeout(() => {
          store.recordTransaction(ctx.merchant_id, {
            accountRef,
            phone,
            amount: Number(amount),
            gateway: 'DARAJA_STK'
          });
        }, 1000);

        return sendJson(res, 200, {
          MerchantRequestID: merchantRequestId,
          CheckoutRequestID: checkoutRequestId,
          ResponseCode: '0',
          ResponseDescription: 'Success. STK Push sent (auto-settling in 1s)'
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/daraja/c2b') {
        const ctx = requireTenant(req, res, 'ADMIN');
        if (!ctx) return;
        const raw = await readRawBody(req);
        if (!verifySignature(req, raw)) {
          return sendJson(res, 401, { error: 'Invalid webhook HMAC signature' });
        }
        const body = raw ? JSON.parse(raw) : {};
        const result = store.recordTransaction(ctx.merchant_id, {
          receipt: body.TransID,
          accountRef: body.BillRefNumber,
          phone: body.MSISDN,
          amount: body.TransAmount,
          gateway: 'DARAJA_C2B'
        });
        return sendJson(res, 200, { ResultCode: 0, ResultDesc: 'Accepted', reconciliation: result });
      }

      if (req.method === 'POST' && url.pathname === '/api/paystack/webhook') {
        const ctx = requireTenant(req, res, 'ADMIN');
        if (!ctx) return;
        const raw = await readRawBody(req);
        if (!verifySignature(req, raw)) {
          return sendJson(res, 401, { error: 'Invalid webhook HMAC signature' });
        }
        const body = raw ? JSON.parse(raw) : {};
        const data = body.data || body;
        const result = store.recordTransaction(ctx.merchant_id, {
          receipt: data.reference,
          accountRef: data.metadata?.accountRef || data.accountRef,
          phone: data.customer?.phone || data.phone || 'CARD_CHECKOUT',
          amount: data.amountKes || (Number(data.amount) / 100),
          gateway: 'PAYSTACK'
        });
        return sendJson(res, 200, { status: 'processed', reconciliation: result });
      }

      if (req.method === 'POST' && url.pathname === '/api/import/csv') {
        const ctx = requireTenant(req, res, 'ADMIN');
        if (!ctx) return;
        const raw = await readRawBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const summary = store.importCsv(ctx.merchant_id, body.csv);
        return sendJson(res, 200, summary);
      }

      if (req.method === 'POST' && url.pathname.startsWith('/api/outbox/') && url.pathname.endsWith('/replay')) {
        const ctx = requireTenant(req, res, 'ADMIN');
        if (!ctx) return;
        const parts = url.pathname.split('/');
        const jobId = parts[3];
        const job = store.outbox.replayJob(jobId, ctx.merchant_id);
        await store.outbox.processDueJobs();
        return sendJson(res, 200, { job });
      }

      if (req.method === 'POST' && url.pathname === '/api/outbox/flush') {
        const ctx = requireTenant(req, res, 'ADMIN');
        if (!ctx) return;
        const processed = await store.outbox.processDueJobs();
        return sendJson(res, 200, { processed });
      }

      if (req.method === 'GET' && url.pathname.startsWith('/api/receipts/') && url.pathname.endsWith('/print')) {
        const ctx = requireTenant(req, res);
        if (!ctx) return;
        const cuInvoice = decodeURIComponent(url.pathname.slice('/api/receipts/'.length, -'/print'.length));
        const html = store.renderEtimsReceiptHtml(ctx.merchant_id, cuInvoice);
        if (!html) return sendJson(res, 404, { error: 'eTIMS receipt not found' });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(html);
      }

      if (req.method === 'GET' && url.pathname === '/api/export/csv') {
        const ctx = requireTenant(req, res);
        if (!ctx) return;
        const csv = store.exportReconciledCsv(ctx.merchant_id);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="pesacore-reconciled.csv"'
        });
        return res.end(csv);
      }

      if (req.method === 'POST' && url.pathname === '/api/admin/backup') {
        const ctx = requireTenant(req, res, 'ADMIN');
        if (!ctx) return;
        const snapshot = store.createHotBackup();
        return sendJson(res, 201, snapshot);
      }

      if (req.method === 'GET' && url.pathname === '/api/admin/backups') {
        const ctx = requireTenant(req, res, 'ADMIN');
        if (!ctx) return;
        return sendJson(res, 200, { backups: store.listHotBackups() });
      }

      const licenseGuard = new NexusLicenseGuard({ productSlug: 'pesacore-ke' });
      if (req.method === 'GET' && url.pathname === '/api/license/status') {
        const ctx = requireTenant(req, res);
        if (!ctx) return;
        return sendJson(res, 200, await licenseGuard.getStatus());
      }

      if (req.method === 'POST' && url.pathname === '/api/license/activate') {
        const ctx = requireTenant(req, res, 'ADMIN');
        if (!ctx) return;
        const raw = await readRawBody(req);
        const body = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {});
        const result = await licenseGuard.activate(body.licenseKey);
        if (!result.ok) return sendJson(res, 400, result);
        if (typeof store.logAudit === 'function') {
          store.logAudit(ctx.merchant_id, 'ADMIN', 'LICENSE_ACTIVATED', { clientName: result.clientName, tier: result.tier });
        }
        return sendJson(res, 200, result);
      }

      if (req.method === 'GET' && url.pathname === '/api/tenant/branding') {
const ctx = requireTenant(req, res);
if (!ctx) return;
return sendJson(res, 200, { branding: store.getTenantBranding() });
}
if (req.method === 'POST' && url.pathname === '/api/tenant/branding') {
const ctx = requireTenant(req, res, 'ADMIN');
if (!ctx) return;
const body = JSON.parse((await readRawBody(req)) || "{}");
const updated = store.updateTenantBranding(body);
store.logAudit(ctx.merchant_id, 'ADMIN', 'BRANDING_UPDATED', updated);
return sendJson(res, 200, { branding: updated });
}
if (req.method === 'GET' && url.pathname === '/api/audit-logs') {
const ctx = requireTenant(req, res, 'ADMIN');
if (!ctx) return;
return sendJson(res, 200, { logs: store.listAuditLogs(ctx.merchant_id) });
}
if (req.method === 'POST' && url.pathname === '/api/demo/seed') {
        const ctx = requireTenant(req, res, 'ADMIN');
        if (!ctx) return;
        const result = store.seedNairobiDemo(ctx.merchant_id);
        return sendJson(res, 200, result);
      }

      if (req.method === 'GET') {
        const safePath = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '');
        const filePath = path.join(publicDir, safePath);
        if (filePath.startsWith(publicDir) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath);
          const types = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript' };
          res.writeHead(200, { 'Content-Type': types[ext] || 'text/plain' });
          return fs.createReadStream(filePath).pipe(res);
        }
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      sendJson(res, 400, { error: err.message });
    }
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  const store = new PesaCoreStore();
  store.outbox.start(1000);
  const server = createApp(store);
  server.listen(port, () => {
    console.log(`PesaCore KE listening on http://localhost:${port}`);
    console.log(`Sandbox Admin API Key: ${store.defaultSandbox.adminKey}`);
  });
}

module.exports = { createApp };
