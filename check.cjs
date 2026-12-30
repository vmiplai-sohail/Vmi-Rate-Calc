const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(__dirname + '/dist/index.html', 'utf8');
const code = html.split('<script>')[1].split(/let db,\s*state/)[0];
const { seed, sum, calc, esc, money, formatOpParams, isAutoOp, CALC_VERSION } =
  vm.runInNewContext(code + '\n;({seed,sum,calc,esc,money,formatOpParams,isAutoOp,CALC_VERSION})');

// Baseline regression checks (original)
const p = seed().parts[0];
assert.equal(p.ops.length, 5);
assert.equal(sum(p, 'cost').toFixed(2), '69.08');
assert.ok(Math.abs(sum(p, 'min') - 46.05258122) < 1e-7);
assert.equal(calc(p.ops[2], p).cost.toFixed(2), '18.15');
assert.equal(calc({ time: 2, handle: 1, qty: 2, setup: 10, rate: 60 }, { batch: 10, allow: 0 }).cost, 7);

// Additional precision & formula checks (3.14 Excel compatibility)
assert.equal(CALC_VERSION, '1.0');
assert.equal(p.ops[4].dia, 16);
assert.equal(p.ops[4].speed, 35);
const rpm16 = 1000 * 35 / (3.14 * 16);
assert.ok(Math.abs(calc(p.ops[4], p).rpm - rpm16) < 1e-10);
assert.ok(Math.abs(calc(p.ops[4], p).feed - rpm16 * 0.08) < 1e-10);

// Measured operations across non-machining departments
for (const dept of ['Cutting', 'Bending', 'Fabrication', 'Powder']) {
  const op = { dept, type: 'Manual', dia: 0, speed: 0, feed: 0, travel: 0, time: 1.5, qty: 4, handle: 0.5, setup: 12, rate: 120 };
  assert.equal(isAutoOp(op), false);
  // ((1.5 + 0.5) * 4 + 12 / 6) * 1.15 = (8 + 2) * 1.15 = 11.5 min => cost = 11.5 * 2 = 23
  const r = calc(op, { batch: 6, allow: 15 });
  assert.ok(Math.abs(r.min - 11.5) < 1e-10);
  assert.ok(Math.abs(r.cost - 23) < 1e-10);
}

// Auto vs measured detection & param formatting
assert.equal(isAutoOp({ dept: 'Machining', type: 'Drilling' }), true);
assert.equal(isAutoOp({ dept: 'Machining', type: 'Chamfering' }), true);
assert.equal(isAutoOp({ dept: 'Machining', type: 'Loading' }), false);
assert.equal(isAutoOp({ dept: 'Machining', type: 'Manual' }), false);
assert.ok(!formatOpParams(p.ops[2]).includes('Run '));
assert.ok(formatOpParams(p.ops[0]).includes('Run 0 min/cycle'));

// Escaping & money formatting
assert.equal(esc(`<script>"x"&'y'</script>`), '&lt;script&gt;&quot;x&quot;&amp;&#39;y&#39;&lt;/script&gt;');
assert.equal(money(69.0788), '₹69.08');

// Full script syntax check (prevents blank page from JS parse errors)
const fullScript = html.split('<script>')[1].split('</script>')[0];
new vm.Script(fullScript, { filename: 'dist/index.html' });

// Check zero unescaped inline alert/prompt/confirm calls in dist/index.html
const scriptBody = fullScript;
assert.ok(!/\balert\s*\(/.test(scriptBody), 'No native alert() calls should remain');
assert.ok(!/\bprompt\s*\(/.test(scriptBody), 'No native prompt() calls should remain');
assert.ok(!/\bconfirm\s*\(/.test(scriptBody), 'No native confirm() calls should remain');

console.log('PASS: sample total, time, drilling, measured cycle, escaping, formatting and modal UX checks');
