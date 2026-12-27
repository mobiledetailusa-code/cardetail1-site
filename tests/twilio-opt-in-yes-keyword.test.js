'use strict';

/**
 * C1 (prepared 2026-12-27, not applied): removing YES from the Messaging
 * Service opt-in keywords in the Twilio console (Advanced Opt-Out).
 *
 * After that console change Twilio stops tagging "Yes" with OptOutType=START,
 * so the webhook receives a plain "Yes". These tests pin what the application
 * then does, with the owner-reply flag off (today's production) and on:
 *   - "Yes" never removes an existing STOP suppression and is not forwarded
 *     from an opted-out number;
 *   - "Yes" from a subscribed number is forwarded to the owner like any text;
 *   - START and UNSTOP (Twilio-reserved, not removable) still clear the
 *     suppression, with or without OptOutType;
 *   - HELP and INFO still return no application message (Twilio answers).
 * The current configuration (YES tagged as START) stays covered in
 * sms-owner-reply.test.js. Synthetic phones only (201555-01xx).
 */

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { handleInboundSms } = require('../netlify/lib/twilio-inbound-handler');
const { suppressPhone, clearSuppression, readPhoneSuppression } = require('../netlify/lib/sms-suppression');

const CUSTOMER = '+12015550161';
const OWNER = '+12015550199';
const OFF = Object.freeze({ TWILIO_FORWARD_SMS_TO: OWNER, PUBLIC_SITE_URL: 'https://cardetail1.com' });
const ON = Object.freeze({ ...OFF, CD1_SMS_OWNER_REPLY: 'true' });
// Fails every query: the handler must fall back to forwarding, never drop.
const BROKEN_DB = { smsConversation: {}, smsConversationMessage: { findUnique: async () => { throw Object.assign(new Error('down'), { code: 'P1001' }); } } };

let seq = 0;
function sid() {
  seq += 1;
  return `SM${String(9000 + seq).padStart(32, '0')}`;
}
function inbound(params, env) {
  return handleInboundSms({ From: CUSTOMER, MessageSid: sid(), ...params }, { env, prisma: BROKEN_DB });
}
async function suppressed() {
  const s = await readPhoneSuppression(CUSTOMER);
  assert.equal(s.ok, true);
  return s.suppressed;
}

afterEach(async () => { await clearSuppression(CUSTOMER); });

for (const [label, env] of [['flag off (production today)', OFF], ['flag on', ON]]) {
  describe(`YES removed from Twilio opt-in keywords — ${label}`, () => {
    it('"Yes" does not remove an existing STOP suppression and is not forwarded', async () => {
      await suppressPhone(CUSTOMER);
      for (const body of ['Yes', 'YES', ' yes ']) {
        const r = await inbound({ Body: body }, env);
        assert.equal(r.action, 'suppressed', body);
        assert.doesNotMatch(r.twiml, /<Message/, body);
        assert.equal(await suppressed(), true, `${body}: suppression kept`);
      }
    });

    it('"Yes" from a subscribed number is forwarded to the owner as an ordinary text', async () => {
      const r = await inbound({ Body: 'Yes' }, env);
      assert.equal(r.forwarded, true, r.action);
      assert.match(r.twiml, new RegExp(`<Message to="\\${OWNER}">Cardetail1 fwd from \\${CUSTOMER}: Yes`));
      assert.equal(await suppressed(), false);
    });

    it('START and UNSTOP still clear the suppression, with or without OptOutType', async () => {
      for (const params of [{ Body: 'START' }, { Body: 'unstop' }, { Body: 'Start', OptOutType: 'START' }, { Body: 'UNSTOP', OptOutType: 'START' }]) {
        await suppressPhone(CUSTOMER);
        const r = await inbound(params, env);
        assert.equal(r.action, 'start', JSON.stringify(params));
        assert.doesNotMatch(r.twiml, /<Message/, 'Twilio sends the opt-in confirmation, not the app');
        assert.equal(await suppressed(), false, JSON.stringify(params));
      }
    });

    it('HELP and INFO still get no application message (Twilio answers them)', async () => {
      for (const params of [{ Body: 'HELP' }, { Body: 'info' }, { Body: 'Help', OptOutType: 'HELP' }]) {
        const r = await inbound(params, env);
        assert.equal(r.action, 'help', JSON.stringify(params));
        assert.doesNotMatch(r.twiml, /<Message/);
      }
    });

    it('HELP from an opted-out number does not clear the suppression', async () => {
      await suppressPhone(CUSTOMER);
      const r = await inbound({ Body: 'HELP' }, env);
      assert.equal(r.action, 'help');
      assert.equal(await suppressed(), true);
    });

    it('STOP still suppresses after the change', async () => {
      const r = await inbound({ Body: 'STOP' }, env);
      assert.equal(r.action, 'stop');
      assert.equal(await suppressed(), true);
    });
  });
}

describe('before the console change: YES still tagged OptOutType=START (production today)', () => {
  it('the code change alone changes nothing: tagged "Yes" is still a START command, never relayed', async () => {
    await suppressPhone(CUSTOMER);
    const r = await inbound({ Body: 'Yes', OptOutType: 'START' }, OFF);
    assert.equal(r.action, 'start');
    assert.doesNotMatch(r.twiml, /<Message/);
    assert.equal(await suppressed(), false, 'Twilio re-subscribed the number; the app mirrors it');
  });

  it('YES is no longer a relay control keyword; STOP/HELP/START families still are', () => {
    const { isControlKeyword } = require('../netlify/lib/twilio-forwarding');
    assert.equal(isControlKeyword('Yes'), false);
    for (const w of ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT', 'HELP', 'INFO', 'START', 'UNSTOP']) {
      if (w === 'REVOKE' || w === 'OPTOUT') continue; // handled by the inbound handler, see below
      assert.equal(isControlKeyword(w), true, w);
    }
  });

  it('REVOKE and OPTOUT are STOP commands in the inbound handler and are never relayed', async () => {
    for (const body of ['REVOKE', 'optout']) {
      const r = await inbound({ Body: body }, OFF);
      assert.equal(r.action, 'stop', body);
      assert.doesNotMatch(r.twiml, /<Message/);
      await clearSuppression(CUSTOMER);
    }
  });
});
