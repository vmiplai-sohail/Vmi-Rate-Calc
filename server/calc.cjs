'use strict';

const CALC_VERSION = '1.0';
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const ALLOWED_MIME = ['application/pdf', 'image/png', 'image/jpeg'];

const types = {
  Machining: ['Drilling', 'Drill marking', 'Tapping', 'Milling', 'Chamfering', 'Loading', 'Manual'],
  Cutting: ['Laser cutting', 'Manual'],
  Bending: ['Bending', 'Manual'],
  Fabrication: ['Welding', 'Grinding', 'Manual'],
  Powder: ['Powder coating', 'Hanging', 'Manual'],
};

function isAutoOp(o) {
  return Boolean(o && o.dept === 'Machining' && types.Machining.indexOf(o.type) >= 0 && types.Machining.indexOf(o.type) < 5);
}

// Preserves 3.14 for Excel compatibility and full unrounded precision until display.
function calc(o, p) {
  const rpm = o.speed ? (1000 * o.speed) / (3.14 * o.dia) : 0;
  const feed = rpm * o.feed;
  const run = rpm ? o.travel / feed : o.time;
  const min = ((run + o.handle) * o.qty + o.setup / p.batch) * (1 + p.allow / 100);
  return { rpm, feed, min, cost: (min * o.rate) / 60 };
}

function sum(p, k) {
  return p.ops.reduce((acc, op) => acc + calc(op, p)[k], 0);
}

function seedPart() {
  return {
    name: '332/P1050',
    batch: 18,
    allow: 15,
    sample: true,
    drawingId: null,
    drawingRev: 0,
    filename: null,
    pdf: false,
    ops: [
      [0, 0, 0, 0, 2, 3, 15],
      [6.8, 20, 0.08, 2, 21, 0.1, 0],
      [9, 20, 0.08, 22.7, 21, 0.1, 0],
      [21, 20, 0.08, 26.3, 16, 0.1, 0],
      [16, 35, 0.08, 24.8, 2, 0.1, 0],
    ].map(([dia, speed, feed, travel, qty, handle, setup], i) => ({
      dia,
      speed,
      feed,
      travel,
      qty,
      handle,
      setup,
      time: 0,
      rate: 90,
      dept: 'Machining',
      type: i === 0 ? 'Loading' : i === 1 ? 'Drill marking' : 'Drilling',
    })),
  };
}

function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : NaN;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function validatePartName(raw) {
  const name = String(raw ?? '').trim().toUpperCase();
  if (!name || name.length > 80) throw new Error('Part number must be 1 to 80 characters.');
  if (!/^[A-Z0-9][A-Z0-9/_.\- ]*$/.test(name)) throw new Error('Part number contains unsupported characters.');
  return name;
}

function validateOp(raw, partMeta) {
  if (!raw || typeof raw !== 'object') throw new Error('Invalid operation object.');
  const dept = String(raw.dept ?? '');
  const type = String(raw.type ?? '');
  if (!Object.prototype.hasOwnProperty.call(types, dept) || !types[dept].includes(type)) {
    throw new Error(`Unsupported department/operation: ${dept} / ${type}`);
  }
  const auto = isAutoOp({ dept, type });
  const qty = num(raw.qty);
  const handle = num(raw.handle);
  const setup = num(raw.setup);
  const rate = num(raw.rate);
  if (!Number.isInteger(qty) || qty < 1) throw new Error('Operation qty/passes must be an integer >= 1.');
  if (!Number.isFinite(handle) || handle < 0) throw new Error('Handling time must be >= 0.');
  if (!Number.isFinite(setup) || setup < 0) throw new Error('Setup time must be >= 0.');
  if (!Number.isFinite(rate) || rate <= 0) throw new Error('Hourly rate must be > 0.');

  let op;
  if (auto) {
    const dia = num(raw.dia);
    const speed = num(raw.speed);
    const feed = num(raw.feed);
    const travel = num(raw.travel);
    if (!Number.isFinite(dia) || dia <= 0) throw new Error('Tool diameter must be > 0.');
    if (!Number.isFinite(speed) || speed <= 0) throw new Error('Cutting speed must be > 0.');
    if (!Number.isFinite(feed) || feed <= 0) throw new Error('Feed must be > 0.');
    if (!Number.isFinite(travel) || travel <= 0) throw new Error('Travel per pass must be > 0.');
    op = { dept, type, dia, speed, feed, travel, time: 0, qty, handle, setup, rate };
  } else {
    const time = num(raw.time);
    if (!Number.isFinite(time) || time < 0) throw new Error('Run time must be >= 0.');
    op = { dept, type, dia: 0, speed: 0, feed: 0, travel: 0, time, qty, handle, setup, rate };
  }
  const res = calc(op, partMeta);
  if (!Number.isFinite(res.min) || res.min <= 0 || !Number.isFinite(res.cost) || res.cost <= 0) {
    throw new Error(`Operation "${type}" results in zero or invalid time/cost.`);
  }
  return op;
}

function validatePartInput(input, { requireOps = false } = {}) {
  const batch = num(input.batch);
  const allow = num(input.allow);
  if (!Number.isInteger(batch) || batch < 1) throw new Error('Batch quantity must be an integer >= 1.');
  if (!Number.isFinite(allow) || allow < 0) throw new Error('Allowance must be >= 0.');
  const rawOps = input.ops ?? [];
  if (!Array.isArray(rawOps)) throw new Error('Operations must be an array.');
  if (requireOps && rawOps.length === 0) throw new Error('At least one operation is required.');
  const ops = rawOps.map((o) => validateOp(o, { batch, allow }));
  const totals = {
    min: sum({ batch, allow, ops }, 'min'),
    cost: sum({ batch, allow, ops }, 'cost'),
  };
  return { batch, allow, ops, totals };
}

function detectDrawingMime(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8) return null;
  // PDF: %PDF-
  if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46 && buf[4] === 0x2d) {
    return 'application/pdf';
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

module.exports = {
  CALC_VERSION,
  MAX_FILE_BYTES,
  ALLOWED_MIME,
  types,
  isAutoOp,
  calc,
  sum,
  seedPart,
  validatePartName,
  validateOp,
  validatePartInput,
  detectDrawingMime,
};
