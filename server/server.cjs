'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { openDb, verifyPassword, logAudit } = require('./db.cjs');
const {
  CALC_VERSION,
  MAX_FILE_BYTES,
  validatePartName,
  validatePartInput,
  detectDrawingMime,
  sum,
} = require('./calc.cjs');

const SESSION_COOKIE = 'vmi_rc_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

function sha256(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function sendJson(res, status, data, extraHeaders = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...securityHeaders(),
    ...extraHeaders,
  });
  res.end(JSON.stringify(data));
}

function securityHeaders() {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'same-origin',
    'Content-Security-Policy':
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'self'",
  };
}

function readBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error('Payload too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const buf = await readBody(req);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw Object.assign(new Error('Invalid JSON body.'), { status: 400 });
  }
}

function parseMultipartFile(buf, contentType) {
  const m = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!m) throw Object.assign(new Error('Missing multipart boundary.'), { status: 400 });
  const boundary = Buffer.from('--' + (m[1] || m[2]));
  const parts = [];
  let start = buf.indexOf(boundary);
  while (start >= 0) {
    start += boundary.length;
    if (buf[start] === 0x2d && buf[start + 1] === 0x2d) break; // closing --
    if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;
    const next = buf.indexOf(boundary, start);
    if (next < 0) break;
    let end = next;
    if (buf[end - 2] === 0x0d && buf[end - 1] === 0x0a) end -= 2;
    parts.push(buf.subarray(start, end));
    start = next;
  }
  for (const part of parts) {
    const sep = part.indexOf(Buffer.from('\r\n\r\n'));
    if (sep < 0) continue;
    const headerStr = part.subarray(0, sep).toString('utf8');
    const body = part.subarray(sep + 4);
    const fnMatch = headerStr.match(/filename="([^"]+)"/i);
    if (fnMatch) {
      const safeName = path.basename(fnMatch[1]).replace(/[\r\n"]/g, '_').slice(0, 120) || 'drawing';
      return { filename: safeName, buffer: body };
    }
  }
  throw Object.assign(new Error('No file uploaded.'), { status: 400 });
}

function formatPartRow(row, drawingRow) {
  return {
    name: row.name,
    batch: row.batch,
    allow: row.allow,
    ops: JSON.parse(row.ops_json),
    sample: Boolean(row.sample),
    drawingId: row.drawing_id || null,
    drawingRev: row.drawing_rev || 0,
    filename: drawingRow ? drawingRow.filename : null,
    pdf: drawingRow ? Boolean(drawingRow.pdf) : false,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

function formatRevisionRow(row) {
  const ops = JSON.parse(row.ops_json);
  return {
    id: row.id,
    name: row.part_name,
    rev: row.rev,
    status: row.status,
    calcVersion: row.calc_version,
    batch: row.batch,
    allow: row.allow,
    ops,
    drawingId: row.drawing_id || null,
    drawingRev: row.drawing_rev || 0,
    filename: row.filename || null,
    pdf: Boolean(row.pdf),
    sample: Boolean(row.sample),
    totals: { min: row.total_min, cost: row.total_cost },
    submittedBy: row.submitted_by,
    submittedAt: row.submitted_at,
    date: new Date(row.submitted_at).toLocaleString('en-IN'),
    reviewedBy: row.reviewed_by || null,
    reviewedAt: row.reviewed_at || null,
    remarks: row.remarks || '',
    note: row.reviewed_by ? `· ${row.reviewed_by} · ${new Date(row.reviewed_at).toLocaleString('en-IN')}${row.remarks ? ' ' + row.remarks : ''}` : '',
  };
}

function createServer({
  dataDir = path.resolve(process.env.VMI_DATA_DIR || path.join(__dirname, '..', 'data')),
  distHtmlPath = path.join(__dirname, '..', 'dist', 'index.html'),
  secureCookie = process.env.VMI_SECURE_COOKIE === '1',
} = {}) {
  const { db, drawingsDir } = openDb(dataDir);
  const rawHtml = fs.readFileSync(distHtmlPath, 'utf8');
  const servedHtml = rawHtml.replace('<!--VMI_MODE-->', '<meta name="vmi-mode" content="server">');

  function getDrawingById(id) {
    if (!id) return null;
    return db.prepare('SELECT * FROM drawings WHERE id = ?').get(id) || null;
  }

  function getPartWithDrawing(name) {
    const row = db.prepare('SELECT * FROM parts WHERE name = ?').get(name);
    if (!row) return null;
    return formatPartRow(row, getDrawingById(row.drawing_id));
  }

  function getUserFromReq(req) {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    if (!token) return null;
    const tokenHash = sha256(token);
    const row = db.prepare(`
      SELECT u.id, u.username, u.name, u.role, s.expires_at
      FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `).get(tokenHash);
    if (!row) return null;
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
      return null;
    }
    return { id: row.id, username: row.username, name: row.name, role: row.role, tokenHash };
  }

  function requireAuth(req, res) {
    const user = getUserFromReq(req);
    if (!user) {
      sendJson(res, 401, { error: 'Authentication required.' });
      return null;
    }
    return user;
  }

  function requireRole(req, res, role) {
    const user = requireAuth(req, res);
    if (!user) return null;
    if (user.role !== role) {
      sendJson(res, 403, { error: `Forbidden: requires ${role} role.` });
      return null;
    }
    return user;
  }

  function sameOriginOk(req) {
    const origin = req.headers.origin;
    if (!origin) return true; // non-browser clients / same-origin
    const host = req.headers.host;
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }

  const loginAttempts = new Map();
  function checkRateLimit(ip) {
    const now = Date.now();
    const rec = loginAttempts.get(ip) || { count: 0, resetAt: now + 60_000 };
    if (now > rec.resetAt) {
      rec.count = 0;
      rec.resetAt = now + 60_000;
    }
    rec.count += 1;
    loginAttempts.set(ip, rec);
    return rec.count <= 20;
  }

  function storeDrawingBuffer(partName, filename, buf, uploadedBy, explicitRev) {
    if (buf.length > MAX_FILE_BYTES) {
      throw Object.assign(new Error('File exceeds 10 MB limit.'), { status: 400 });
    }
    const mime = detectDrawingMime(buf);
    if (!mime) {
      throw Object.assign(new Error('Unsupported or corrupted file. Upload a valid PDF, PNG, or JPG.'), { status: 400 });
    }
    const ext = mime === 'application/pdf' ? '.pdf' : mime === 'image/png' ? '.png' : '.jpg';
    const id = 'dwg_' + crypto.randomUUID();
    const storageKey = id + ext;
    const fullPath = path.join(drawingsDir, path.basename(storageKey));
    fs.writeFileSync(fullPath, buf, { mode: 0o600 });
    const now = new Date().toISOString();
    const revRow = db.prepare('SELECT COALESCE(MAX(rev), 0) AS m FROM drawings WHERE part_name = ?').get(partName);
    const rev = explicitRev || (revRow.m + 1);
    db.prepare(`
      INSERT INTO drawings (id, part_name, rev, filename, mime_type, pdf, size_bytes, sha256, storage_key, uploaded_by, uploaded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, partName, rev, filename, mime, mime === 'application/pdf' ? 1 : 0, buf.length, sha256(buf), storageKey, uploadedBy, now);
    return { id, rev, filename, pdf: mime === 'application/pdf', mime_type: mime, uploaded_at: now };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const method = req.method || 'GET';
      const p = url.pathname;

      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && !sameOriginOk(req)) {
        return sendJson(res, 403, { error: 'Cross-origin request rejected.' });
      }

      if (method === 'GET' && (p === '/' || p === '/index.html')) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', ...securityHeaders() });
        return res.end(servedHtml);
      }

      if (method === 'GET' && p === '/api/health') {
        return sendJson(res, 200, { ok: true, mode: 'server', calcVersion: CALC_VERSION });
      }

      if (method === 'POST' && p === '/api/auth/login') {
        const ip = req.socket.remoteAddress || 'local';
        if (!checkRateLimit(ip)) return sendJson(res, 429, { error: 'Too many login attempts. Try again shortly.' });
        const body = await readJson(req);
        const username = String(body.username || '').trim();
        const password = String(body.password || '');
        const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
        if (!user || !verifyPassword(password, user.password_hash)) {
          return sendJson(res, 401, { error: 'Invalid username or password.' });
        }
        const token = crypto.randomBytes(32).toString('base64url');
        const tokenHash = sha256(token);
        const now = new Date();
        const expires = new Date(now.getTime() + SESSION_TTL_MS);
        db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)').run(
          tokenHash, user.id, expires.toISOString(), now.toISOString()
        );
        const cookie = `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${secureCookie ? '; Secure' : ''}`;
        logAudit(db, user, 'login', user.username);
        return sendJson(res, 200, { user: { id: user.id, username: user.username, name: user.name, role: user.role } }, { 'Set-Cookie': cookie });
      }

      if (method === 'POST' && p === '/api/auth/logout') {
        const user = getUserFromReq(req);
        if (user) {
          db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(user.tokenHash);
          logAudit(db, user, 'logout', user.username);
        }
        const clear = `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clear });
      }

      if (method === 'GET' && p === '/api/auth/me') {
        const user = requireAuth(req, res);
        if (!user) return;
        return sendJson(res, 200, { user: { id: user.id, username: user.username, name: user.name, role: user.role } });
      }

      if (method === 'GET' && p === '/api/state') {
        const user = requireAuth(req, res);
        if (!user) return;
        const partRows = db.prepare('SELECT * FROM parts ORDER BY name ASC').all();
        const parts = partRows.map((r) => formatPartRow(r, getDrawingById(r.drawing_id)));
        const revRows = db.prepare('SELECT * FROM revisions ORDER BY submitted_at DESC, rowid DESC').all();
        const history = revRows.map(formatRevisionRow);
        return sendJson(res, 200, { parts, history, drawings: {} });
      }

      if (method === 'POST' && p === '/api/parts') {
        const user = requireRole(req, res, 'calculator');
        if (!user) return;
        const body = await readJson(req);
        let name, validated;
        try {
          name = validatePartName(body.name);
          validated = validatePartInput(body, { requireOps: false });
        } catch (err) {
          return sendJson(res, 400, { error: err.message });
        }
        if (db.prepare('SELECT 1 FROM parts WHERE name = ?').get(name)) {
          return sendJson(res, 409, { error: `Part ${name} already exists.` });
        }
        const now = new Date().toISOString();
        db.prepare(`
          INSERT INTO parts (name, batch, allow, ops_json, sample, drawing_id, drawing_rev, updated_by, updated_at)
          VALUES (?, ?, ?, ?, 0, NULL, 0, ?, ?)
        `).run(name, validated.batch, validated.allow, JSON.stringify(validated.ops), user.name, now);
        logAudit(db, user, 'part.create', name, { batch: validated.batch, allow: validated.allow });
        return sendJson(res, 201, { part: getPartWithDrawing(name) });
      }

      const partMatch = p.match(/^\/api\/parts\/([^/]+)$/);
      if (partMatch) {
        const partName = decodeURIComponent(partMatch[1]).toUpperCase();
        if (method === 'PUT') {
          const user = requireRole(req, res, 'calculator');
          if (!user) return;
          if (!db.prepare('SELECT 1 FROM parts WHERE name = ?').get(partName)) {
            return sendJson(res, 404, { error: 'Part not found.' });
          }
          const body = await readJson(req);
          let validated;
          try {
            validated = validatePartInput(body, { requireOps: false });
          } catch (err) {
            return sendJson(res, 400, { error: err.message });
          }
          db.prepare('UPDATE parts SET batch = ?, allow = ?, ops_json = ?, updated_by = ?, updated_at = ? WHERE name = ?').run(
            validated.batch, validated.allow, JSON.stringify(validated.ops), user.name, new Date().toISOString(), partName
          );
          return sendJson(res, 200, { part: getPartWithDrawing(partName), totals: validated.totals });
        }
        if (method === 'PATCH') {
          const user = requireRole(req, res, 'calculator');
          if (!user) return;
          const body = await readJson(req);
          let newName;
          try {
            newName = validatePartName(body.newName);
          } catch (err) {
            return sendJson(res, 400, { error: err.message });
          }
          if (!db.prepare('SELECT 1 FROM parts WHERE name = ?').get(partName)) {
            return sendJson(res, 404, { error: 'Part not found.' });
          }
          if (newName !== partName && db.prepare('SELECT 1 FROM parts WHERE name = ?').get(newName)) {
            return sendJson(res, 409, { error: `Part ${newName} already exists.` });
          }
          db.prepare('UPDATE parts SET name = ?, updated_by = ?, updated_at = ? WHERE name = ?').run(
            newName, user.name, new Date().toISOString(), partName
          );
          logAudit(db, user, 'part.rename', partName, { newName });
          return sendJson(res, 200, { part: getPartWithDrawing(newName) });
        }
        if (method === 'DELETE') {
          const user = requireRole(req, res, 'calculator');
          if (!user) return;
          const totalParts = db.prepare('SELECT COUNT(*) AS c FROM parts').get().c;
          if (totalParts <= 1) return sendJson(res, 400, { error: 'Cannot delete the last remaining part.' });
          const info = db.prepare('DELETE FROM parts WHERE name = ?').run(partName);
          if (info.changes === 0) return sendJson(res, 404, { error: 'Part not found.' });
          logAudit(db, user, 'part.delete', partName);
          return sendJson(res, 200, { ok: true });
        }
      }

      const drawUploadMatch = p.match(/^\/api\/parts\/([^/]+)\/drawing$/);
      if (drawUploadMatch && method === 'POST') {
        const user = requireRole(req, res, 'calculator');
        if (!user) return;
        const partName = decodeURIComponent(drawUploadMatch[1]).toUpperCase();
        if (!db.prepare('SELECT 1 FROM parts WHERE name = ?').get(partName)) {
          return sendJson(res, 404, { error: 'Part not found.' });
        }
        const raw = await readBody(req, MAX_FILE_BYTES + 1024 * 1024);
        const file = parseMultipartFile(raw, req.headers['content-type']);
        const stored = storeDrawingBuffer(partName, file.filename, file.buffer, user.name);
        db.prepare('UPDATE parts SET drawing_id = ?, drawing_rev = ?, sample = 0, updated_by = ?, updated_at = ? WHERE name = ?').run(
          stored.id, stored.rev, user.name, new Date().toISOString(), partName
        );
        logAudit(db, user, 'drawing.upload', partName, { drawingId: stored.id, rev: stored.rev, filename: stored.filename });
        return sendJson(res, 201, { part: getPartWithDrawing(partName) });
      }

      const drawGetMatch = p.match(/^\/api\/drawings\/([^/]+)$/);
      if (drawGetMatch && method === 'GET') {
        const user = requireAuth(req, res);
        if (!user) return;
        const row = getDrawingById(decodeURIComponent(drawGetMatch[1]));
        if (!row) return sendJson(res, 404, { error: 'Drawing not found.' });
        const fullPath = path.join(drawingsDir, path.basename(row.storage_key));
        if (!fs.existsSync(fullPath)) return sendJson(res, 404, { error: 'Drawing file missing from storage.' });
        const buf = fs.readFileSync(fullPath);
        res.writeHead(200, {
          'Content-Type': row.mime_type,
          'Content-Disposition': `inline; filename="${row.filename.replace(/["\r\n]/g, '_')}"`,
          'Content-Length': buf.length,
          'Cache-Control': 'private, max-age=3600',
          ...securityHeaders(),
        });
        return res.end(buf);
      }

      const submitMatch = p.match(/^\/api\/parts\/([^/]+)\/submit$/);
      if (submitMatch && method === 'POST') {
        const user = requireRole(req, res, 'calculator');
        if (!user) return;
        const partName = decodeURIComponent(submitMatch[1]).toUpperCase();
        db.exec('BEGIN IMMEDIATE;');
        try {
          const row = db.prepare('SELECT * FROM parts WHERE name = ?').get(partName);
          if (!row) {
            db.exec('ROLLBACK;');
            return sendJson(res, 404, { error: 'Part not found.' });
          }
          const validated = validatePartInput(
            { batch: row.batch, allow: row.allow, ops: JSON.parse(row.ops_json) },
            { requireOps: true }
          );
          const pending = db.prepare("SELECT id, rev FROM revisions WHERE part_name = ? AND status = 'Pending'").get(partName);
          if (pending) {
            db.exec('ROLLBACK;');
            return sendJson(res, 409, { error: `Pending revision R${String(pending.rev).padStart(2, '0')} already exists for ${partName}.` });
          }
          const revCount = db.prepare('SELECT COALESCE(MAX(rev), -1) + 1 AS next FROM revisions WHERE part_name = ?').get(partName).next;
          const dwg = getDrawingById(row.drawing_id);
          const revId = 'rev_' + crypto.randomUUID();
          const now = new Date().toISOString();
          db.prepare(`
            INSERT INTO revisions (
              id, part_name, rev, status, calc_version, batch, allow, ops_json,
              drawing_id, drawing_rev, filename, pdf, sample,
              total_min, total_cost, submitted_by, submitted_at, remarks
            ) VALUES (?, ?, ?, 'Pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
          `).run(
            revId, partName, revCount, CALC_VERSION, validated.batch, validated.allow, JSON.stringify(validated.ops),
            row.drawing_id || null, row.drawing_rev || 0, dwg ? dwg.filename : null, dwg ? dwg.pdf : 0, row.sample ? 1 : 0,
            validated.totals.min, validated.totals.cost, user.name, now
          );
          logAudit(db, user, 'revision.submit', `${partName}#R${String(revCount).padStart(2, '0')}`, {
            revisionId: revId,
            totalMin: validated.totals.min,
            totalCost: validated.totals.cost,
            drawingId: row.drawing_id || null,
          });
          db.exec('COMMIT;');
          const created = db.prepare('SELECT * FROM revisions WHERE id = ?').get(revId);
          return sendJson(res, 201, { revision: formatRevisionRow(created) });
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch {}
          if (String(err.message).includes('UNIQUE constraint')) {
            return sendJson(res, 409, { error: 'Concurrent pending revision detected.' });
          }
          return sendJson(res, 400, { error: err.message });
        }
      }

      const decisionMatch = p.match(/^\/api\/revisions\/([^/]+)\/decision$/);
      if (decisionMatch && method === 'POST') {
        const user = requireRole(req, res, 'approver');
        if (!user) return;
        const revId = decodeURIComponent(decisionMatch[1]);
        const body = await readJson(req);
        const decision = String(body.decision || '');
        const remarks = String(body.remarks || '').trim().slice(0, 1000);
        if (!['Approved', 'Returned'].includes(decision)) {
          return sendJson(res, 400, { error: 'Decision must be Approved or Returned.' });
        }
        if (decision === 'Returned' && !remarks) {
          return sendJson(res, 400, { error: 'Remarks are required when returning a revision.' });
        }
        const now = new Date().toISOString();
        const result = db.prepare(`
          UPDATE revisions
          SET status = ?, reviewed_by = ?, reviewed_at = ?, remarks = ?
          WHERE id = ? AND status = 'Pending'
        `).run(decision, user.name, now, remarks, revId);
        if (result.changes === 0) {
          const exists = db.prepare('SELECT status FROM revisions WHERE id = ?').get(revId);
          if (!exists) return sendJson(res, 404, { error: 'Revision not found.' });
          return sendJson(res, 409, { error: `Revision already decided (${exists.status}).` });
        }
        const updated = db.prepare('SELECT * FROM revisions WHERE id = ?').get(revId);
        logAudit(db, user, `revision.${decision.toLowerCase()}`, `${updated.part_name}#R${String(updated.rev).padStart(2, '0')}`, { remarks });
        return sendJson(res, 200, { revision: formatRevisionRow(updated) });
      }

      if (method === 'GET' && p === '/api/backup') {
        const user = requireAuth(req, res);
        if (!user) return;
        const parts = db.prepare('SELECT * FROM parts ORDER BY name ASC').all().map((r) => formatPartRow(r, getDrawingById(r.drawing_id)));
        const history = db.prepare('SELECT * FROM revisions ORDER BY submitted_at DESC').all().map(formatRevisionRow);
        const drawings = {};
        for (const d of db.prepare('SELECT * FROM drawings ORDER BY uploaded_at ASC').all()) {
          const fullPath = path.join(drawingsDir, path.basename(d.storage_key));
          if (!fs.existsSync(fullPath)) continue;
          const b64 = fs.readFileSync(fullPath).toString('base64');
          drawings[d.id] = {
            data: `data:${d.mime_type};base64,${b64}`,
            pdf: Boolean(d.pdf),
            filename: d.filename,
            size: d.size_bytes,
            rev: d.rev,
            partName: d.part_name,
            uploadedAt: d.uploaded_at,
          };
        }
        const backup = {
          format: 'vmi-ratecalc-backup',
          version: 1,
          calcVersion: CALC_VERSION,
          exportedAt: new Date().toISOString(),
          exportedBy: user.name,
          data: { parts, history, drawings },
        };
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="vmi_ratecalc_server_backup_${new Date().toISOString().slice(0, 10)}.json"`,
          'Cache-Control': 'no-store',
          ...securityHeaders(),
        });
        return res.end(JSON.stringify(backup, null, 2));
      }

      if (method === 'POST' && p === '/api/import') {
        const user = requireRole(req, res, 'calculator');
        if (!user) return;
        const body = await readJson(req);
        const dryRun = body.dryRun !== false;
        const payload = body.payload?.data || body.payload;
        if (!payload || !Array.isArray(payload.parts)) {
          return sendJson(res, 400, { error: 'Invalid backup payload: missing parts array.' });
        }
        const incomingDrawings = payload.drawings && typeof payload.drawings === 'object' ? payload.drawings : {};
        let newParts = 0, existingParts = 0, newRevisions = 0, skippedRevisions = 0;
        const errors = [];

        const validParts = [];
        for (const pt of payload.parts) {
          try {
            const name = validatePartName(pt.name);
            const validated = validatePartInput(pt, { requireOps: false });
            if (db.prepare('SELECT 1 FROM parts WHERE name = ?').get(name)) {
              existingParts++;
            } else {
              newParts++;
              validParts.push({ raw: pt, name, validated });
            }
          } catch (err) {
            errors.push(`Part ${pt?.name || '?'}: ${err.message}`);
          }
        }

        const incomingHistory = Array.isArray(payload.history) ? payload.history : [];
        const validRevs = [];
        for (const rev of incomingHistory) {
          try {
            const name = validatePartName(rev.name);
            const validated = validatePartInput(rev, { requireOps: true });
            const revNum = Number.isInteger(rev.rev) ? rev.rev : 0;
            const status = ['Pending', 'Approved', 'Returned'].includes(rev.status) ? rev.status : 'Pending';
            const exists = db.prepare('SELECT 1 FROM revisions WHERE part_name = ? AND rev = ?').get(name, revNum);
            if (exists) {
              skippedRevisions++;
            } else {
              newRevisions++;
              validRevs.push({ raw: rev, name, revNum, status, validated });
            }
          } catch (err) {
            errors.push(`Revision ${rev?.name || '?'} R${rev?.rev ?? '?'}: ${err.message}`);
          }
        }

        if (errors.length) {
          return sendJson(res, 400, { error: 'Import validation failed.', errors });
        }
        if (dryRun) {
          return sendJson(res, 200, { dryRun: true, newParts, existingParts, newRevisions, skippedRevisions });
        }

        const drawingIdMap = new Map();
        const importDrawing = (oldId, inlineFile, partName, filename, revNum) => {
          if (oldId && drawingIdMap.has(oldId)) return drawingIdMap.get(oldId);
          const meta = oldId && incomingDrawings[oldId] ? incomingDrawings[oldId] : (inlineFile ? { data: inlineFile, filename } : null);
          if (!meta || typeof meta.data !== 'string' || !meta.data.startsWith('data:')) return null;
          const b64 = meta.data.split(',')[1];
          if (!b64) return null;
          const stored = storeDrawingBuffer(partName, meta.filename || filename || 'drawing', Buffer.from(b64, 'base64'), user.name, revNum || undefined);
          if (oldId) drawingIdMap.set(oldId, stored);
          return stored;
        };

        db.exec('BEGIN IMMEDIATE;');
        try {
          for (const item of validParts) {
            const dwg = importDrawing(item.raw.drawingId, item.raw.file, item.name, item.raw.filename, item.raw.drawingRev);
            db.prepare(`
              INSERT INTO parts (name, batch, allow, ops_json, sample, drawing_id, drawing_rev, updated_by, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              item.name, item.validated.batch, item.validated.allow, JSON.stringify(item.validated.ops),
              item.raw.sample ? 1 : 0, dwg ? dwg.id : null, dwg ? dwg.rev : 0, user.name, new Date().toISOString()
            );
          }
          for (const item of validRevs) {
            const dwg = importDrawing(item.raw.drawingId, item.raw.file, item.name, item.raw.filename, item.raw.drawingRev);
            const revId = item.raw.id && !db.prepare('SELECT 1 FROM revisions WHERE id = ?').get(item.raw.id)
              ? String(item.raw.id) : 'rev_' + crypto.randomUUID();
            db.prepare(`
              INSERT INTO revisions (
                id, part_name, rev, status, calc_version, batch, allow, ops_json,
                drawing_id, drawing_rev, filename, pdf, sample,
                total_min, total_cost, submitted_by, submitted_at, reviewed_by, reviewed_at, remarks
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(
              revId, item.name, item.revNum, item.status, String(item.raw.calcVersion || CALC_VERSION),
              item.validated.batch, item.validated.allow, JSON.stringify(item.validated.ops),
              dwg ? dwg.id : null, dwg ? dwg.rev : 0, dwg ? dwg.filename : (item.raw.filename || null), dwg ? (dwg.pdf ? 1 : 0) : 0,
              item.raw.sample ? 1 : 0,
              sum({ batch: item.validated.batch, allow: item.validated.allow, ops: item.validated.ops }, 'min'),
              sum({ batch: item.validated.batch, allow: item.validated.allow, ops: item.validated.ops }, 'cost'),
              String(item.raw.submittedBy || 'Imported'), String(item.raw.submittedAt || new Date().toISOString()),
              item.raw.reviewedBy || null, item.raw.reviewedAt || null, String(item.raw.remarks || item.raw.note || '')
            );
          }
          logAudit(db, user, 'backup.import', 'merge', { newParts, existingParts, newRevisions, skippedRevisions });
          db.exec('COMMIT;');
        } catch (err) {
          try { db.exec('ROLLBACK;'); } catch {}
          return sendJson(res, 409, { error: 'Import rolled back: ' + err.message });
        }

        return sendJson(res, 200, { dryRun: false, newParts, existingParts, newRevisions, skippedRevisions });
      }

      return sendJson(res, 404, { error: 'Not found.' });
    } catch (err) {
      const status = err.status || 500;
      return sendJson(res, status, { error: status === 500 ? 'Internal server error.' : err.message });
    }
  });

  server.on('close', () => {
    try { db.close(); } catch {}
  });

  return server;
}

if (require.main === module) {
  const port = Number(process.env.PORT || 8083);
  const host = process.env.HOST || '127.0.0.1';
  const server = createServer();
  server.listen(port, host, () => {
    console.log(`VMI RateCalc authenticated server listening on http://${host}:${port}/`);
  });
}

module.exports = { createServer };
