'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const { openDb, upsertUser } = require('./db.cjs');

const dataDir = path.resolve(process.env.VMI_DATA_DIR || path.join(__dirname, '..', 'data'));
const { db } = openDb(dataDir);

const sohailPassword = process.env.VMI_SOHAIL_PASSWORD || crypto.randomBytes(12).toString('base64url');
const vivekPassword = process.env.VMI_VIVEK_PASSWORD || crypto.randomBytes(12).toString('base64url');

upsertUser(db, {
  username: process.env.VMI_SOHAIL_USER || 'sohail',
  name: 'Sohail Pathan',
  role: 'calculator',
  password: sohailPassword,
});

upsertUser(db, {
  username: process.env.VMI_VIVEK_USER || 'vivek',
  name: 'Vivek Mittal',
  role: 'approver',
  password: vivekPassword,
});

console.log('Initialized VMI RateCalc database at:', path.join(dataDir, 'ratecalc.db'));
console.log('Provisioned accounts:');
console.log(`  - ${process.env.VMI_SOHAIL_USER || 'sohail'} (Sohail Pathan · calculator)${process.env.VMI_SOHAIL_PASSWORD ? ' [from env]' : ` password: ${sohailPassword}`}`);
console.log(`  - ${process.env.VMI_VIVEK_USER || 'vivek'} (Vivek Mittal · approver)${process.env.VMI_VIVEK_PASSWORD ? ' [from env]' : ` password: ${vivekPassword}`}`);
console.log('Store these passwords securely outside Git and client code.');
db.close();
