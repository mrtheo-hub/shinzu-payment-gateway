'use strict';

// One-time GoBiz login: phone -> OTP (SMS/WA) -> tokens saved to data/gobiz-session.json.

const readline = require('node:readline/promises');
const { loadConfig } = require('../src/config');
const { Gobiz } = require('../src/gobiz');

(async () => {
  const cfg = loadConfig({ requireServer: false });
  const gobiz = new Gobiz({ sessionFile: cfg.sessionFile, appVersion: cfg.appVersion });
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const phone = await rl.question('GoBiz account phone number (08xx / 628xx): ');
    const otpToken = await gobiz.requestOtp(phone);
    const otp = await rl.question('OTP code: ');
    const session = await gobiz.verifyOtp(otp, otpToken);
    console.log(`Logged in. merchant_id: ${session.merchant_id}. Restart the gateway if it is already running (logging in through POST /v1/auth/* needs no restart).`);
  } catch (err) {
    console.error(`Login failed: ${err.message}`);
    process.exitCode = 1;
  } finally {
    rl.close();
  }
})();
