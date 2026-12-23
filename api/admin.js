const crypto = require('crypto');
const https = require('https');
const { Client } = require('pg');

const ALLOWED_ORIGINS = new Set([
  'https://laptertech.store',
  'https://www.laptertech.store',
  'http://localhost:3000',
  'http://127.0.0.1:3000'
]);

const PROTECTED_USERS = new Set(['lapter', 'admin', 'root']);
const USERNAME_REGEX = /^[a-zA-Z0-9._-]{1,32}$/;
const REQUEST_ID_REGEX = /^REQ-[A-F0-9]{8}$/;
const PG_IDENT_REGEX = /^[a-z][a-z0-9_]{2,48}$/;

const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_FAILS = 10;
const authFailures = new Map();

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

function isAuthLocked(ip) {
  const entry = authFailures.get(ip);
  if (!entry) return false;
  if (Date.now() > entry.resetAt) {
    authFailures.delete(ip);
    return false;
  }
  return entry.count >= AUTH_MAX_FAILS;
}

function recordAuthFailure(ip) {
  const now = Date.now();
  const entry = authFailures.get(ip);
  if (!entry || now > entry.resetAt) {
    authFailures.set(ip, { count: 1, resetAt: now + AUTH_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function clearAuthFailures(ip) {
  authFailures.delete(ip);
}

function safeComparePassword(provided, expected) {
  if (!provided || !expected) return false;
  const hashA = crypto.createHash('sha256').update(String(provided)).digest();
  const hashB = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function generateStrongPassword() {
  return crypto.randomBytes(12).toString('base64url').replace(/[^a-zA-Z0-9]/g, 'A').slice(0, 14) + '!9';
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

function quotePgLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

function hasPgConfig() {
  return Boolean(
    process.env.PG_HOST &&
    process.env.PG_ADMIN_USER &&
    process.env.PG_ADMIN_PASSWORD &&
    process.env.PG_ADMIN_DB
  );
}

function getPgClient() {
  return new Client({
    host: process.env.PG_HOST,
    port: parseInt(process.env.PG_PORT || '5432', 10),
    user: process.env.PG_ADMIN_USER,
    password: process.env.PG_ADMIN_PASSWORD,
    database: process.env.PG_ADMIN_DB,
    connectionTimeoutMillis: 8000
  });
}

function callHestia(cmd, args = []) {
  return new Promise((resolve, reject) => {
    if (!process.env.HESTIA_HOST || !process.env.HESTIA_ACCESS_KEY_ID || !process.env.HESTIA_SECRET_ACCESS_KEY) {
      return reject(new Error('HestiaCP environment variables are not configured.'));
    }

    const payload = {
      access_key: process.env.HESTIA_ACCESS_KEY_ID,
      secret_key: process.env.HESTIA_SECRET_ACCESS_KEY,
      cmd
    };
    args.forEach((arg, i) => {
      payload[`arg${i + 1}`] = arg;
    });

    const body = JSON.stringify(payload);
    const req = https.request({
      hostname: process.env.HESTIA_HOST,
      port: 8083,
      path: '/api/',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      },
      rejectUnauthorized: false
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        const exitCode = res.headers['hestia-exit-code'];
        resolve({
          statusCode: res.statusCode,
          exitCode: exitCode ? parseInt(exitCode, 10) : 0,
          body: data.trim()
        });
      });
    });

    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

async function sendApprovedWelcomeEmail(toEmail, toName, details) {
  const apiKey = process.env.SENDGRID_API_KEY;
  if (!apiKey) return { skipped: true };

  const isDb = details.serviceType === 'database';
  const rows = isDb
    ? [
        ['Host', details.host],
        ['Port', details.port],
        ['Database', details.dbName],
        ['User Role', details.dbUser],
        ['Password', details.password],
        ['Connection URI', details.connectionString],
        ['Dashboard', 'https://db.laptertech.store']
      ]
    : [
        ['Control Panel', details.controlPanel],
        ['Username', details.username],
        ['Password', details.password],
        ['Domain', details.domain],
        ['Email Account', details.emailAccount],
        ['Webmail', details.webmail]
      ];

  const rowsHtml = rows
    .map(([label, val]) => `<tr><td style="padding:7px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;">${escapeHtml(label)}</td><td style="padding:7px 10px;border-bottom:1px solid #e2e8f0;font-family:monospace;font-weight:600;color:#0b2149;word-break:break-all;">${escapeHtml(val)}</td></tr>`)
    .join('');

  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; border: 1px solid #e2e8f0; border-radius: 10px; overflow: hidden;">
      <div style="background: linear-gradient(135deg,#008099,#0b2149); color: #fff; padding: 24px; text-align: center;">
        <h1 style="margin: 0; font-size: 20px;">Your Lapter Technologies Account is Approved</h1>
      </div>
      <div style="padding: 24px; font-size: 14px; color: #0f172a;">
        <p>Hello ${escapeHtml(toName)},</p>
        <p>Your request for <strong>${escapeHtml(details.plan)}</strong> has been approved and provisioned. Please store these credentials securely and change your password after signing in:</p>
        <table style="width: 100%; border-collapse: collapse; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; margin: 16px 0;">${rowsHtml}</table>
        <p style="font-size: 12px; color: #64748b;">Questions? Reply to info@laptertech.store.</p>
      </div>
    </div>
  `;

  const payload = JSON.stringify({
    personalizations: [{ to: [{ email: toEmail, name: toName }] }],
    from: { email: 'info@laptertech.store', name: 'Lapter Technologies' },
    subject: `Approved: Your ${details.plan} Credentials`,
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

async function provisionApprovedDatabase(pgClient, request) {
  const emailPrefix = request.client_email.split('@')[0].replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  const suffix = crypto.randomInt(1000, 9999);
  const safeUser = `u_${(emailPrefix.slice(0, 10) || 'client')}_${suffix}`;
  const rawBase = (request.db_name || `${safeUser}_db`).replace(/[^a-z0-9_]/g, '').toLowerCase();
  const safeDb = rawBase.endsWith('_db') ? rawBase : `${rawBase}_db`;

  if (!PG_IDENT_REGEX.test(safeUser) || !PG_IDENT_REGEX.test(safeDb)) {
    throw new Error('Generated PostgreSQL identifier failed validation.');
  }

  const password = generateStrongPassword();
  const passLit = quotePgLiteral(password);

  await pgClient.query(`DO $$
  BEGIN
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = ${quotePgLiteral(safeUser)}) THEN
      EXECUTE format('CREATE ROLE %I WITH LOGIN PASSWORD %L', ${quotePgLiteral(safeUser)}, ${passLit});
    ELSE
      EXECUTE format('ALTER ROLE %I WITH PASSWORD %L', ${quotePgLiteral(safeUser)}, ${passLit});
    END IF;
  END
  $$;`);

  const checkDb = await pgClient.query('SELECT 1 FROM pg_database WHERE datname = $1', [safeDb]);
  if (checkDb.rows.length === 0) {
    await pgClient.query(`CREATE DATABASE "${safeDb}" OWNER "${safeUser}";`);
  } else {
    throw new Error(`Database "${safeDb}" already exists. Reject or rename before approving.`);
  }
  await pgClient.query(`GRANT ALL PRIVILEGES ON DATABASE "${safeDb}" TO "${safeUser}";`);

  const host = process.env.PG_HOST;
  const port = parseInt(process.env.PG_PORT || '5432', 10);
  return {
    serviceType: 'database',
    plan: request.plan_name,
    host,
    port,
    dbName: safeDb,
    dbUser: safeUser,
    password,
    connectionString: `postgresql://${safeUser}:${encodeURIComponent(password)}@${host}:${port}/${safeDb}?sslmode=prefer`,
    webDashboard: 'https://db.laptertech.store'
  };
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
  if (isAuthLocked(clientIp)) {
    return res.status(429).json({ error: 'Too many failed login attempts. Please wait 15 minutes.' });
  }

  try {
    const { adminPassword, action, targetUser, newPassword, requestId, note } = req.body || {};

    // Security Gate — password stored strictly in Vercel environment variable
    if (!process.env.ADMIN_PASSWORD) {
      return res.status(503).json({ error: 'Admin portal is not configured on this server.' });
    }
    if (!safeComparePassword(adminPassword, process.env.ADMIN_PASSWORD)) {
      recordAuthFailure(clientIp);
      return res.status(401).json({ error: 'Unauthorized: Invalid Administrator Password' });
    }
    clearAuthFailures(clientIp);

    // -------------------------------------------------------------
    // Approval Queue Actions (Owner-Only)
    // -------------------------------------------------------------
    if (action === 'listRequests') {
      if (!hasPgConfig()) {
        return res.status(200).json({ success: true, requests: [], dbConfigured: false });
      }
      const pgClient = getPgClient();
      await pgClient.connect();
      try {
        await pgClient.query(`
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
        const result = await pgClient.query(
          `SELECT request_id, client_name, client_email, client_phone, service_type, plan_name,
                  domain, db_name, mailbox_count, mailbox_storage_gb, status, admin_note,
                  provisioned_user, provisioned_db, created_at, reviewed_at
           FROM account_requests
           ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC
           LIMIT 100;`
        );
        return res.status(200).json({ success: true, requests: result.rows, dbConfigured: true });
      } finally {
        await pgClient.end();
      }
    }

    if (action === 'rejectRequest') {
      if (!REQUEST_ID_REGEX.test(String(requestId || ''))) {
        return res.status(400).json({ error: 'Invalid request ID.' });
      }
      if (!hasPgConfig()) {
        return res.status(503).json({ error: 'Database not configured.' });
      }
      const pgClient = getPgClient();
      await pgClient.connect();
      try {
        const result = await pgClient.query(
          `UPDATE account_requests
           SET status = 'rejected', admin_note = $2, reviewed_at = CURRENT_TIMESTAMP
           WHERE request_id = $1 AND status = 'pending'
           RETURNING request_id;`,
          [requestId, String(note || '').slice(0, 500) || null]
        );
        if (result.rowCount === 0) {
          return res.status(404).json({ error: 'Pending request not found.' });
        }
        return res.status(200).json({ success: true, requestId });
      } finally {
        await pgClient.end();
      }
    }

    if (action === 'approveRequest') {
      if (!REQUEST_ID_REGEX.test(String(requestId || ''))) {
        return res.status(400).json({ error: 'Invalid request ID.' });
      }
      if (!hasPgConfig()) {
        return res.status(503).json({ error: 'Database not configured.' });
      }

      const pgClient = getPgClient();
      await pgClient.connect();
      try {
        const found = await pgClient.query(
          'SELECT * FROM account_requests WHERE request_id = $1 LIMIT 1;',
          [requestId]
        );
        if (found.rows.length === 0) {
          return res.status(404).json({ error: 'Request not found.' });
        }
        const request = found.rows[0];
        if (request.status !== 'pending') {
          return res.status(409).json({ error: `Request is already ${request.status}.` });
        }

        let details;
        if (request.service_type === 'database') {
          details = await provisionApprovedDatabase(pgClient, request);
        } else {
          const emailPrefix = request.client_email.split('@')[0].replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
          const username = `${emailPrefix.slice(0, 8) || 'client'}${crypto.randomInt(1000, 9999)}`.slice(0, 12);
          const password = generateStrongPassword();
          const clientDomain = request.domain || `${username}.laptertech.store`;

          const userRes = await callHestia('v-add-user', [username, password, request.client_email]);
          if (userRes.exitCode > 0) {
            return res.status(500).json({ error: 'Failed to create hosting user in HestiaCP.' });
          }

          if (request.service_type === 'email-only') {
            await callHestia('v-add-mail-domain', [username, clientDomain]);
            await callHestia('v-add-mail-account', [username, clientDomain, 'info', password]);
            await callHestia('v-change-user-config-value', [username, 'WEB_DOMAINS', '0']);
            await callHestia('v-change-user-config-value', [username, 'DATABASES', '0']);
            await callHestia('v-change-user-config-value', [username, 'MAIL_DOMAINS', '1']);
            await callHestia('v-change-user-config-value', [username, 'MAIL_ACCOUNTS', String(request.mailbox_count || 5)]);
            await callHestia('v-change-user-config-value', [username, 'DISK_QUOTA', String((request.mailbox_storage_gb || 5) * 1024)]);
          } else {
            await callHestia('v-add-web-domain', [username, clientDomain]);
            await callHestia('v-add-mail-domain', [username, clientDomain]);
            await callHestia('v-add-mail-account', [username, clientDomain, 'info', password]);
            await callHestia('v-add-database', [username, 'db1', 'user1', password]);
          }

          details = {
            serviceType: request.service_type,
            plan: request.plan_name,
            username,
            password,
            domain: clientDomain,
            emailAccount: `info@${clientDomain}`,
            controlPanel: 'https://mail.laptertech.store:8083',
            webmail: 'https://webmail.laptertech.store'
          };
        }

        await pgClient.query(
          `UPDATE account_requests
           SET status = 'approved',
               provisioned_user = $2,
               provisioned_db = $3,
               reviewed_at = CURRENT_TIMESTAMP
           WHERE request_id = $1;`,
          [requestId, details.username || details.dbUser || null, details.dbName || null]
        );

        let emailSent = false;
        try {
          const mailRes = await sendApprovedWelcomeEmail(request.client_email, request.client_name, details);
          emailSent = !mailRes.skipped;
        } catch (mailErr) {
          console.error('Approval welcome email error:', mailErr.message);
        }

        return res.status(200).json({
          success: true,
          requestId,
          emailSent,
          credentials: details
        });
      } finally {
        await pgClient.end();
      }
    }

    // -------------------------------------------------------------
    // Existing HestiaCP User Management Actions (Hardened)
    // -------------------------------------------------------------
    if (action === 'list') {
      const apiRes = await callHestia('v-list-users', ['json']);
      if (apiRes.exitCode > 0) {
        return res.status(500).json({ error: 'Failed to list users.' });
      }
      return res.status(200).json({ success: true, users: JSON.parse(apiRes.body) });
    }

    if (action === 'suspend' || action === 'unsuspend' || action === 'delete' || action === 'password') {
      if (!USERNAME_REGEX.test(String(targetUser || ''))) {
        return res.status(400).json({ error: 'Invalid target username.' });
      }
      if (action === 'delete' && PROTECTED_USERS.has(targetUser.toLowerCase())) {
        return res.status(400).json({ error: 'Cannot delete protected administrator account.' });
      }
    }

    if (action === 'suspend') {
      const apiRes = await callHestia('v-suspend-user', [targetUser]);
      if (apiRes.exitCode > 0) {
        return res.status(500).json({ error: 'Failed to suspend user.' });
      }
      return res.status(200).json({ success: true });
    }

    if (action === 'unsuspend') {
      const apiRes = await callHestia('v-unsuspend-user', [targetUser]);
      if (apiRes.exitCode > 0) {
        return res.status(500).json({ error: 'Failed to unsuspend user.' });
      }
      return res.status(200).json({ success: true });
    }

    if (action === 'delete') {
      const apiRes = await callHestia('v-delete-user', [targetUser]);
      if (apiRes.exitCode > 0) {
        return res.status(500).json({ error: 'Failed to delete user.' });
      }
      return res.status(200).json({ success: true });
    }

    if (action === 'password') {
      const pwd = String(newPassword || '');
      if (pwd.length < 8 || pwd.length > 128) {
        return res.status(400).json({ error: 'Password must be between 8 and 128 characters.' });
      }
      const apiRes = await callHestia('v-change-user-password', [targetUser, pwd]);
      if (apiRes.exitCode > 0) {
        return res.status(500).json({ error: 'Failed to change password.' });
      }
      return res.status(200).json({ success: true });
    }

    return res.status(400).json({ error: 'Invalid action specified.' });
  } catch (error) {
    console.error('Admin API Error:', error.message);
    return res.status(500).json({ error: 'Internal server error.' });
  }
};
