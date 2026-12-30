'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { openDb, upsertUser } = require('./db.cjs');
const { createServer } = require('./server.cjs');
const serverCalc = require('./calc.cjs');

// Minimal valid 1x1 PNG and tiny PDF bytes
const VALID_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
const VALID_PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');

function makeMultipart(filename, contentType, buf) {
  const boundary = '----vmiTestBoundary999';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    'utf8'
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([head, buf, tail]),
  };
}

async function req(baseUrl, method, urlPath, { cookie, json, rawBody, contentType } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  let body;
  if (json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  } else if (rawBody !== undefined) {
    headers['Content-Type'] = contentType;
    body = rawBody;
  }
  const res = await fetch(baseUrl + urlPath, { method, headers, body });
  const setCookie = res.headers.get('set-cookie');
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : await res.arrayBuffer();
  return { status: res.status, headers: res.headers, cookie: setCookie ? setCookie.split(';')[0] : null, data };
}

async function startTempServer(tmpPrefix) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), tmpPrefix));
  const { db } = openDb(dataDir);
  upsertUser(db, { username: 'sohail', name: 'Sohail Pathan', role: 'calculator', password: 'Sohail-Test-Password!' });
  upsertUser(db, { username: 'vivek', name: 'Vivek Mittal', role: 'approver', password: 'Vivek-Test-Password!' });
  db.close();
  const server = createServer({ dataDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return { server, dataDir, baseUrl: `http://127.0.0.1:${addr.port}` };
}

(async () => {
  // 0. Parity check between dist/index.html calc and server/calc.cjs
  const html = fs.readFileSync(path.join(__dirname, '..', 'dist', 'index.html'), 'utf8');
  const clientCode = html.split('<script>')[1].split(/let db,\s*state/)[0];
  const client = vm.runInNewContext(clientCode + '\n;({seed,sum,calc})');
  const cp = client.seed().parts[0];
  const sp = serverCalc.seedPart();
  assert.ok(Math.abs(client.sum(cp, 'min') - serverCalc.sum(sp, 'min')) < 1e-12);
  assert.ok(Math.abs(client.sum(cp, 'cost') - serverCalc.sum(sp, 'cost')) < 1e-12);

  const env1 = await startTempServer('vmi-rc-test1-');
  const env2 = await startTempServer('vmi-rc-test2-');
  try {
    const { baseUrl } = env1;

    // 1. HTML serves server mode meta tag & security headers
    const page = await fetch(baseUrl + '/');
    const pageText = await page.text();
    assert.equal(page.status, 200);
    assert.ok(pageText.includes('<meta name="vmi-mode" content="server">'));
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');

    // 2. Unauthenticated requests blocked (401)
    assert.equal((await req(baseUrl, 'GET', '/api/state')).status, 401);
    assert.equal((await req(baseUrl, 'GET', '/api/backup')).status, 401);
    assert.equal((await req(baseUrl, 'POST', '/api/parts', { json: { name: 'X1', batch: 1, allow: 0 } })).status, 401);

    // 3. Invalid login rejected (401) & valid separate sessions created
    assert.equal((await req(baseUrl, 'POST', '/api/auth/login', { json: { username: 'sohail', password: 'wrong' } })).status, 401);
    const sohailLogin = await req(baseUrl, 'POST', '/api/auth/login', { json: { username: 'sohail', password: 'Sohail-Test-Password!' } });
    const vivekLogin = await req(baseUrl, 'POST', '/api/auth/login', { json: { username: 'vivek', password: 'Vivek-Test-Password!' } });
    assert.equal(sohailLogin.status, 200);
    assert.equal(vivekLogin.status, 200);
    const sCookie = sohailLogin.cookie;
    const vCookie = vivekLogin.cookie;
    assert.ok(sCookie && vCookie && sCookie !== vCookie);

    // 4. Verify initial sample part 332/P1050 & server-side recalculation ignoring tampered totals
    const st = await req(baseUrl, 'GET', '/api/state', { cookie: sCookie });
    assert.equal(st.status, 200);
    const sample = st.data.parts.find((x) => x.name === '332/P1050');
    assert.ok(sample);
    const tamperedPut = await req(baseUrl, 'PUT', '/api/parts/' + encodeURIComponent('332/P1050'), {
      cookie: sCookie,
      json: { batch: sample.batch, allow: sample.allow, ops: sample.ops, totals: { min: 0.01, cost: 0.01 } },
    });
    assert.equal(tamperedPut.status, 200);
    assert.equal(tamperedPut.data.totals.cost.toFixed(2), '69.08');
    assert.ok(Math.abs(tamperedPut.data.totals.min - 46.05258122) < 1e-7);

    // 5. Reject invalid inputs (400)
    assert.equal((await req(baseUrl, 'PUT', '/api/parts/' + encodeURIComponent('332/P1050'), {
      cookie: sCookie,
      json: { batch: 0, allow: 15, ops: sample.ops },
    })).status, 400);
    assert.equal((await req(baseUrl, 'PUT', '/api/parts/' + encodeURIComponent('332/P1050'), {
      cookie: sCookie,
      json: { batch: 18, allow: -5, ops: sample.ops },
    })).status, 400);
    assert.equal((await req(baseUrl, 'PUT', '/api/parts/' + encodeURIComponent('332/P1050'), {
      cookie: sCookie,
      json: { batch: 18, allow: 15, ops: [{ dept: 'Machining', type: 'Drilling', dia: 0, speed: 20, feed: 0.08, travel: 10, qty: 1, handle: 0, setup: 0, rate: 90 }] },
    })).status, 400);

    // 6. RBAC: Vivek cannot create/edit/submit parts (403)
    assert.equal((await req(baseUrl, 'POST', '/api/parts', {
      cookie: vCookie,
      json: { name: 'V-BLOCK', batch: 1, allow: 15, ops: [] },
    })).status, 403);
    assert.equal((await req(baseUrl, 'POST', '/api/parts/' + encodeURIComponent('332/P1050') + '/submit', { cookie: vCookie })).status, 403);

    // 7. Create a second part, reject spoofed drawing upload, upload valid PNG (Rev 1)
    const created = await req(baseUrl, 'POST', '/api/parts', {
      cookie: sCookie,
      json: {
        name: 'VMI-200',
        batch: 10,
        allow: 10,
        ops: [{ dept: 'Cutting', type: 'Laser cutting', time: 2, handle: 0.5, qty: 2, setup: 10, rate: 120 }],
      },
    });
    assert.equal(created.status, 201);

    const fakePng = makeMultipart('evil.png', 'image/png', Buffer.from('<script>alert(1)</script>', 'utf8'));
    assert.equal((await req(baseUrl, 'POST', '/api/parts/VMI-200/drawing', {
      cookie: sCookie, rawBody: fakePng.body, contentType: fakePng.contentType,
    })).status, 400);

    const pngMp = makeMultipart('vmi200_r1.png', 'image/png', VALID_PNG);
    const up1 = await req(baseUrl, 'POST', '/api/parts/VMI-200/drawing', {
      cookie: sCookie, rawBody: pngMp.body, contentType: pngMp.contentType,
    });
    assert.equal(up1.status, 201);
    assert.equal(up1.data.part.drawingRev, 1);
    const dwg1Id = up1.data.part.drawingId;

    // Drawing requires auth & serves with nosniff
    assert.equal((await req(baseUrl, 'GET', `/api/drawings/${dwg1Id}`)).status, 401);
    const dwgFetch = await req(baseUrl, 'GET', `/api/drawings/${dwg1Id}`, { cookie: vCookie });
    assert.equal(dwgFetch.status, 200);
    assert.equal(dwgFetch.headers.get('content-type'), 'image/png');
    assert.equal(dwgFetch.headers.get('x-content-type-options'), 'nosniff');

    // 8. Concurrent submissions: only one Pending revision allowed per part
    const [subA, subB] = await Promise.all([
      req(baseUrl, 'POST', '/api/parts/VMI-200/submit', { cookie: sCookie }),
      req(baseUrl, 'POST', '/api/parts/VMI-200/submit', { cookie: sCookie }),
    ]);
    const statuses = [subA.status, subB.status].sort();
    assert.deepEqual(statuses, [201, 409]);
    const rev0 = (subA.status === 201 ? subA : subB).data.revision;
    assert.equal(rev0.rev, 0);
    assert.equal(rev0.drawingId, dwg1Id);
    // ((2 + 0.5)*2 + 10/10) * 1.1 = 6 * 1.1 = 6.6 min; 6.6 * 120 / 60 = 13.20
    assert.equal(rev0.totals.cost.toFixed(2), '13.20');

    // 9. RBAC: Sohail cannot approve/return (403)
    assert.equal((await req(baseUrl, 'POST', `/api/revisions/${rev0.id}/decision`, {
      cookie: sCookie, json: { decision: 'Approved', remarks: '' },
    })).status, 403);

    // 10. Return without remarks rejected (400); return with remarks succeeds
    assert.equal((await req(baseUrl, 'POST', `/api/revisions/${rev0.id}/decision`, {
      cookie: vCookie, json: { decision: 'Returned', remarks: '   ' },
    })).status, 400);
    const ret = await req(baseUrl, 'POST', `/api/revisions/${rev0.id}/decision`, {
      cookie: vCookie, json: { decision: 'Returned', remarks: 'Update laser run time to 3 min' },
    });
    assert.equal(ret.status, 200);
    assert.equal(ret.data.revision.status, 'Returned');

    // 11. Replace drawing with PDF (Rev 2), edit draft, resubmit R01, concurrent decision test
    const pdfMp = makeMultipart('vmi200_r2.pdf', 'application/pdf', VALID_PDF);
    const up2 = await req(baseUrl, 'POST', '/api/parts/VMI-200/drawing', {
      cookie: sCookie, rawBody: pdfMp.body, contentType: pdfMp.contentType,
    });
    assert.equal(up2.status, 201);
    assert.equal(up2.data.part.drawingRev, 2);
    const dwg2Id = up2.data.part.drawingId;

    await req(baseUrl, 'PUT', '/api/parts/VMI-200', {
      cookie: sCookie,
      json: {
        batch: 10,
        allow: 10,
        ops: [{ dept: 'Cutting', type: 'Laser cutting', time: 3, handle: 0.5, qty: 2, setup: 10, rate: 120 }],
      },
    });
    const rev1Res = await req(baseUrl, 'POST', '/api/parts/VMI-200/submit', { cookie: sCookie });
    assert.equal(rev1Res.status, 201);
    const rev1 = rev1Res.data.revision;
    assert.equal(rev1.rev, 1);
    assert.equal(rev1.drawingId, dwg2Id);
    // ((3 + 0.5)*2 + 10/10) * 1.1 = 8 * 1.1 = 8.8 min; 8.8 * 2 = 17.60
    assert.equal(rev1.totals.cost.toFixed(2), '17.60');

    // Concurrent approve decisions -> exactly one 200, one 409
    const [decA, decB] = await Promise.all([
      req(baseUrl, 'POST', `/api/revisions/${rev1.id}/decision`, { cookie: vCookie, json: { decision: 'Approved', remarks: 'Looks good' } }),
      req(baseUrl, 'POST', `/api/revisions/${rev1.id}/decision`, { cookie: vCookie, json: { decision: 'Returned', remarks: 'Too late' } }),
    ]);
    assert.deepEqual([decA.status, decB.status].sort(), [200, 409]);

    // Verify R00 snapshot remained immutable (old drawing, old cost, old remarks)
    const after = await req(baseUrl, 'GET', '/api/state', { cookie: vCookie });
    const h0 = after.data.history.find((h) => h.id === rev0.id);
    const h1 = after.data.history.find((h) => h.id === rev1.id);
    assert.equal(h0.drawingId, dwg1Id);
    assert.equal(h0.drawingRev, 1);
    assert.equal(h0.totals.cost.toFixed(2), '13.20');
    assert.equal(h0.ops[0].time, 2);
    assert.equal(h0.status, 'Returned');
    assert.equal(h1.drawingId, dwg2Id);
    assert.equal(h1.drawingRev, 2);
    assert.equal(h1.totals.cost.toFixed(2), '17.60');
    assert.equal(h1.ops[0].time, 3);

    // 12. Deleting draft preserves approved history
    assert.equal((await req(baseUrl, 'DELETE', '/api/parts/VMI-200', { cookie: sCookie })).status, 200);
    const afterDel = await req(baseUrl, 'GET', '/api/state', { cookie: vCookie });
    assert.ok(!afterDel.data.parts.some((x) => x.name === 'VMI-200'));
    assert.equal(afterDel.data.history.filter((h) => h.name === 'VMI-200').length, 2);

    // 13. Backup export + dry-run/merge import onto a fresh DB
    const backup = await req(baseUrl, 'GET', '/api/backup', { cookie: sCookie });
    assert.equal(backup.status, 200);
    assert.equal(backup.data.format, 'vmi-ratecalc-backup');

    const s2Login = await req(env2.baseUrl, 'POST', '/api/auth/login', { json: { username: 'sohail', password: 'Sohail-Test-Password!' } });
    const s2Cookie = s2Login.cookie;
    const dry = await req(env2.baseUrl, 'POST', '/api/import', { cookie: s2Cookie, json: { payload: backup.data, dryRun: true } });
    assert.equal(dry.status, 200);
    assert.equal(dry.data.existingParts, 1); // 332/P1050 already seeded
    assert.equal(dry.data.newRevisions, 2);

    const applied = await req(env2.baseUrl, 'POST', '/api/import', { cookie: s2Cookie, json: { payload: backup.data, dryRun: false } });
    assert.equal(applied.status, 200);
    assert.equal(applied.data.newRevisions, 2);
    const restoredState = await req(env2.baseUrl, 'GET', '/api/state', { cookie: s2Cookie });
    assert.equal(restoredState.data.history.length, 2);
    const r0Restored = restoredState.data.history.find((h) => h.rev === 0);
    assert.ok(r0Restored.drawingId);
    const r0Dwg = await req(env2.baseUrl, 'GET', `/api/drawings/${r0Restored.drawingId}`, { cookie: s2Cookie });
    assert.equal(r0Dwg.status, 200);
    assert.equal(r0Dwg.headers.get('content-type'), 'image/png');

    console.log('PASS: auth, RBAC, server recalculation, input validation, drawing magic-bytes & versioning, concurrency, immutability, backup & restore');
  } finally {
    for (const env of [env1, env2]) {
      env.server.closeAllConnections?.();
      await new Promise((resolve) => env.server.close(() => resolve()));
      fs.rmSync(env.dataDir, { recursive: true, force: true });
    }
  }
})().catch((err) => {
  console.error('FAIL:', err);
  process.exit(1);
});
