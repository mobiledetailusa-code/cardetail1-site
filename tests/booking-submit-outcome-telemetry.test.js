const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

// Extract the submit/showSuccess wrapper block from booking-conversion-ux.js and
// run it against stubs. The review runtime calls its private showSuccess and
// returns { ok:false, kind:'rejected' } instead of throwing, so the outcome
// must come from the submit result.
function loadWrapper() {
  const js = read('assets/booking-conversion-ux.js');
  const start = js.indexOf('let submitSuccessTracked = false;');
  const end = js.indexOf('throw err;', start);
  assert.ok(start > 0 && end > start, 'wrapper block found');
  // Close the `if (typeof origSubmit === 'function') {` opened inside the block.
  const block = js.slice(start, js.indexOf('};', end) + 2) + '\n}';
  return block;
}

function harness(results) {
  const events = [];
  const sandbox = {
    events,
    queue: results.slice(),
    window: {},
    document: { getElementById: () => null },
    track: (name, props) => events.push([name, props && props.error_code]),
    deviceType: () => 'mobile',
  };
  sandbox.window.showSuccess = () => {};
  sandbox.window.submitBooking = async function () {
    const next = sandbox.queue.shift();
    if (next && next.callShowSuccess) sandbox.window.showSuccess();
    if (next instanceof Error) throw next;
    return next && next.result;
  };
  vm.createContext(sandbox);
  vm.runInContext(`(function(){ ${loadWrapper()} })();`, sandbox);
  return sandbox;
}

test('persisted runtime result records booking_submit_succeeded once', async () => {
  const s = harness([{ result: { ok: true, kind: 'persisted', id: 'CD1-X' } }, { result: { ok: true, kind: 'already_persisted', id: 'CD1-X' } }]);
  await s.window.submitBooking();
  await s.window.submitBooking();
  assert.deepEqual(s.events.map((e) => e[0]), [
    'booking_submit_attempted', 'booking_submit_succeeded', 'booking_submit_attempted',
  ]);
});

test('legacy showSuccess path plus persisted result does not double count', async () => {
  const s = harness([{ callShowSuccess: true, result: { ok: true, kind: 'persisted', id: 'CD1-X' } }]);
  await s.window.submitBooking();
  assert.equal(s.events.filter((e) => e[0] === 'booking_submit_succeeded').length, 1);
});

test('rejected result records booking_submit_failed with a bounded code', async () => {
  const s = harness([
    { result: { ok: false, kind: 'rejected' } },
    { result: { ok: false, kind: 'rejected', code: 'booking_slot_unavailable' } },
    { result: { ok: false, kind: 'rejected', code: 'We could not securely verify this booking session.' } },
    { result: { ok: false, kind: 'in_flight' } },
  ]);
  for (let i = 0; i < 4; i++) await s.window.submitBooking();
  assert.deepEqual(s.events.filter((e) => e[0] === 'booking_submit_failed').map((e) => e[1]), [
    'rejected', 'booking_slot_unavailable', 'rejected',
  ]);
});

test('thrown exception still records client_exception and rethrows', async () => {
  const s = harness([new Error('boom')]);
  await assert.rejects(() => s.window.submitBooking(), /boom/);
  assert.deepEqual(s.events.at(-1), ['booking_submit_failed', 'client_exception']);
});
