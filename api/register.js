const crypto = require('crypto');
const https = require('https');
const { Client } = require('pg');

const ALLOWED_ORIGINS = new Set([
  'https://laptertech.store',
  'https://www.laptertech.store',
  'http://localhost:3000',
  'http://127.0.0.1:3000'
]);

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 5;
const rateLimitStore = new Map();

function setCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function isRateLimited(ip) {
  const now = Date.now();
  const entry = rateLimitStore.get(ip);
  if (!entry || now > entry.resetAt) {
    rateLimitStore.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT_MAX;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  })[ch]);
}

function hasPgConfig() {
  return Boolean(
    process.env.PG_HOST &&
    process.env.PG_ADMIN_USER &&
    process.env.PG_ADMIN_PASSWORD &&
    process.env.PG_ADMIN_DB
  );
}

async function storePendingRequest(record) {
  if (!hasPgConfig()) {
    return { storedInDb: false };
  }

  const client = new Client({
    host: process.env.PG_HOST,
    port: parseInt(process.env.PG_PORT || '5432', 10),
    user: process.env.PG_ADMIN_USER,
    password: process.env.PG_ADMIN_PASSWORD,
    database: process.env.PG_ADMIN_DB,
    connectionTimeoutMillis: 8000
  });

  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS account_requests (
        id SERIAL PRIMARY KEY,
        request_id VARCHAR(20) UNIQUE NOT NULL,
        client_name VARCHAR(150) NOT NULL,
        client_email VARCHAR(200) NOT NULL,
        client_phone VARCHAR(40),
        service_type VARCHAR(30) NOT NULL,
        plan_name VARCHAR(120) NOT NULL,
        domain VARCHAR(255),
        db_name VARCHAR(80),
        mailbox_count INTEGER DEFAULT 1,
        mailbox_storage_gb INTEGER DEFAULT 5,
        status VARCHAR(20) NOT NULL DEFAULT 'pending',
        admin_note TEXT,
        provisioned_user VARCHAR(100),
        provisioned_db VARCHAR(100),
        created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
        reviewed_at TIMESTAMPTZ
      );
    `);

    await client.query(
      `INSERT INTO account_requests
        (request_id, client_name, client_email, client_phone, service_type, plan_name, domain, db_name, mailbox_count, mailbox_storage_gb, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending');`,
      [
        record.requestId,
        record.name,
        record.email,
        record.phone || null,
        record.serviceType,
        record.plan,
        record.domain || null,
        record.dbName || null,
        record.mailboxCount,
        record.mailboxStorage
      ]
    );
    return { storedInDb: true };
  } finally {
    await client.end();
  }
}

async function notifyOwnerViaSendGrid(record) {
  const apiKey = process.env.SENDGRID_API_KEY;
  if (!apiKey) return { skipped: true };

  const ownerEmail = process.env.OWNER_APPROVAL_EMAIL || 'info@laptertech.store';
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden;">
      <div style="background: #0b2149; color: #fff; padding: 20px 24px;">
        <h2 style="margin: 0; font-size: 18px;">Approval Required: New Account Request</h2>
        <p style="margin: 6px 0 0; font-size: 13px; color: #cbd5e1;">Reference: ${escapeHtml(record.requestId)}</p>
      </div>
      <div style="padding: 20px 24px; font-size: 14px; color: #0f172a;">
        <p style="margin-top: 0;">A new client requested server resources. <strong>Nothing has been provisioned yet.</strong></p>
        <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
          <tr><td style="padding: 6px 0; color: #64748b;">Name</td><td style="padding: 6px 0; font-weight: 600;">${escapeHtml(record.name)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">Email</td><td style="padding: 6px 0; font-weight: 600;">${escapeHtml(record.email)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">Phone</td><td style="padding: 6px 0;">${escapeHtml(record.phone || 'Not provided')}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">Service</td><td style="padding: 6px 0; font-weight: 600;">${escapeHtml(record.serviceType)}</td></tr>
          <tr><td style="padding: 6px 0; color: #64748b;">Plan</td><td style="padding: 6px 0;">${escapeHtml(record.plan)}</td></tr>
          ${record.domain ? `<tr><td style="padding: 6px 0; color: #64748b;">Domain</td><td style="padding: 6px 0;">${escapeHtml(record.domain)}</td></tr>` : ''}
          ${record.dbName ? `<tr><td style="padding: 6px 0; color: #64748b;">Requested DB</td><td style="padding: 6px 0;">${escapeHtml(record.dbName)}</td></tr>` : ''}
        </table>
        <p><a href="https://laptertech.store/admin.html" style="display: inline-block; background: #2563eb; color: #fff; padding: 10px 18px; border-radius: 6px; text-decoration: none; font-weight: 600;">Review &amp; Approve in Admin Portal</a></p>
      </div>
    </div>
  `;

  const payload = JSON.stringify({
    personalizations: [{ to: [{ email: ownerEmail, name: 'Lapter Admin' }] }],
    from: { email: 'info@laptertech.store', name: 'Lapter Technologies Security' },
    subject: `[Approval Required] ${record.requestId} — ${record.plan}`,
    content: [{ type: 'text/html', value: html }]
  });

  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: 'api.sendgrid.com',
      path: '/v3/mail/send',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) resolve({ success: true });
        else reject(new Error(`SendGrid status ${res.statusCode}`));
      });
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function notifyOwnerViaFormSubmit(record) {
  const res = await fetch('https://formsubmit.co/ajax/84561253b0208cfa5a295d9bee25ff9d', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      _subject: `[Approval Required] ${record.requestId} — ${record.plan}`,
      _template: 'table',
      requestId: record.requestId,
      status: 'PENDING ADMIN APPROVAL (Not yet provisioned)',
      name: record.name,
      email: record.email,
      phone: record.phone || 'Not provided',
      serviceType: record.serviceType,
      plan: record.plan,
      domain: record.domain || 'N/A',
      requestedDbName: record.dbName || 'N/A',
      mailboxCount: record.serviceType === 'email-only' ? record.mailboxCount : 'N/A',
      mailboxStorageGB: record.serviceType === 'email-only' ? record.mailboxStorage : 'N/A',
      reviewUrl: 'https://laptertech.store/admin.html'
    })
  });
  return res.ok;
}

module.exports = async (req, res) => {
  setCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const clientIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  if (isRateLimited(clientIp)) {
    return res.status(429).json({ error: 'Too many requests. Please wait a few minutes before trying again.' });
  }

  try {
    const body = req.body || {};

    // Silent honeypot drop for bots
    if (body._honey && String(body._honey).trim().length > 0) {
      return res.status(202).json({ success: true, status: 'pending_approval', requestId: 'REQ-RECEIVED' });
    }

    const name = String(body.name || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const phone = String(body.phone || '').trim().slice(0, 32);
    const plan = String(body.plan || '').trim().slice(0, 120);
    const rawService = String(body.serviceType || '').trim().toLowerCase();
    const domain = String(body.domain || '').trim().toLowerCase();
    const dbName = String(body.dbName || '').trim().toLowerCase();
    const mailboxCount = Math.min(50, Math.max(1, parseInt(body.mailboxCount || '1', 10) || 1));
    const mailboxStorage = Math.min(50, Math.max(1, parseInt(body.mailboxStorage || '5', 10) || 5));

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (name.length < 2 || name.length > 120) {
      return res.status(400).json({ error: 'Please provide a valid full name (2–120 characters).' });
    }
    if (!emailRegex.test(email) || email.length > 180) {
      return res.status(400).json({ error: 'Please provide a valid email address.' });
    }
    if (!plan) {
      return res.status(400).json({ error: 'Please select a hosting or database plan.' });
    }

    let serviceType = 'web-hosting';
    if (rawService === 'database' || rawService === 'postgres' || plan.toLowerCase().includes('postgres') || plan.toLowerCase().includes('database')) {
      serviceType = 'database';
    } else if (rawService === 'email-only' || plan.toLowerCase().includes('email')) {
      serviceType = 'email-only';
    }

    if (domain && !/^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain)) {
      return res.status(400).json({ error: 'Please provide a valid domain name (e.g. yourbusiness.com).' });
    }
    if (dbName && !/^[a-z][a-z0-9_]{1,40}$/.test(dbName)) {
      return res.status(400).json({ error: 'Database name must start with a letter and use only lowercase letters, numbers, and underscores.' });
    }

    const requestId = `REQ-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
    const record = {
      requestId,
      name,
      email,
      phone,
      serviceType,
      plan,
      domain,
      dbName,
      mailboxCount,
      mailboxStorage
    };

    let storedInDb = false;
    try {
      const dbResult = await storePendingRequest(record);
      storedInDb = dbResult.storedInDb;
    } catch (dbErr) {
      console.error('Could not store request in DB:', dbErr.message);
    }

    let notifiedOwner = false;
    try {
      await notifyOwnerViaSendGrid(record);
      if (process.env.SENDGRID_API_KEY) notifiedOwner = true;
    } catch (sgErr) {
      console.error('SendGrid owner notify error:', sgErr.message);
    }

    try {
      const fsOk = await notifyOwnerViaFormSubmit(record);
      if (fsOk) notifiedOwner = true;
    } catch (fsErr) {
      console.error('FormSubmit owner notify error:', fsErr.message);
    }

    if (!storedInDb && !notifiedOwner) {
      return res.status(503).json({
        error: 'Unable to record your request right now. Please contact info@laptertech.store directly.'
      });
    }

    return res.status(202).json({
      success: true,
      status: 'pending_approval',
      requestId,
      plan,
      serviceType,
      storedInDb,
      message: 'Your request has been submitted and is awaiting administrator approval. No resources are provisioned until approved.'
    });
  } catch (error) {
    console.error('Register Request Error:', error.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
};
