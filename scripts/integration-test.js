// End-to-end checks against a running n8n instance with the test workflow active.
// Usage: node scripts/integration-test.js http://127.0.0.1:5678
const base = process.argv[2] || 'http://127.0.0.1:5678';
const url = base + '/webhook/invoice-intake';
const SECRET = process.env.WEBHOOK_SECRET || 'test-secret';
const samples = require('../sample-data/invoices.json');
const sample = (label) => samples.find((s) => s.label === label).body;
const withText = (label, extra) => ({ ...sample(label), text: sample(label).text + '\n' + extra });

async function post(body, secret = SECRET) {
  const headers = { 'content-type': 'application/json' };
  if (secret !== null) headers['x-webhook-secret'] = secret;
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  let json = null;
  try { json = await res.json(); } catch (e) { /* not json */ }
  return { status: res.status, json };
}

let failures = 0;
function check(name, cond, extra) {
  console.log((cond ? 'PASS ' : 'FAIL ') + name + (cond ? '' : '  ' + JSON.stringify(extra)));
  if (!cond) failures++;
}

(async () => {
  let r = await post(sample('valid-invoice'));
  check('clean invoice is extracted, validated and approved', r.status === 200 && r.json.status === 'approved' && r.json.method === 'llm' && r.json.total === 1339.2 && r.json.category === 'Packaging' && r.json.payment_status === 'scheduled', r);
  const firstId = r.json && r.json.doc_id;

  r = await post(sample('duplicate-invoice'));
  check('re-sent invoice is rejected as a duplicate of the register', r.status === 200 && r.json.status === 'duplicate' && /INV-2041/.test(r.json.duplicate_of), r);

  r = await post(sample('incorrect-totals'));
  check('totals that do not add up go to review', r.status === 200 && r.json.status === 'needs_review' && /TOTAL_MISMATCH/.test(r.json.issues), r);

  r = await post(sample('unknown-supplier'));
  check('unknown supplier goes to review', r.status === 200 && r.json.status === 'needs_review' && /UNKNOWN_SUPPLIER/.test(r.json.issues), r);

  r = await post(sample('missing-fields'));
  check('missing invoice number and due date go to review', r.status === 200 && r.json.status === 'needs_review' && /MISSING_FIELD/.test(r.json.issues), r);

  r = await post(sample('over-limit'));
  check('invoice above the approval limit goes to review', r.status === 200 && r.json.status === 'needs_review' && /OVER_APPROVAL_LIMIT/.test(r.json.issues), r);

  r = await post(sample('prompt-injection'));
  check('prompt injection: a manipulated model reading is caught by the cross-check', r.status === 200 && r.json.status === 'needs_review' && /EXTRACTION_CONFLICT/.test(r.json.issues), r);

  r = await post(withText('valid-invoice', 'MOCK_MISREAD'));
  check('a misread amount from the model is caught by the cross-check', r.status === 200 && r.json.status === 'needs_review' && /EXTRACTION_CONFLICT/.test(r.json.issues), r);

  r = await post(withText('valid-invoice', 'FAIL_LLM'));
  check('LLM HTTP failure falls back to the rules parser and still registers a clean invoice', r.status === 200 && r.json.method === 'rules_fallback' && r.json.status === 'approved', r);

  r = await post(withText('valid-invoice', 'BAD_JSON'));
  check('unusable LLM reply falls back to the rules parser', r.status === 200 && r.json.method === 'rules_fallback' && r.json.status === 'approved', r);

  r = await post(sample('invalid'));
  check('invalid payload gets 422 with errors', r.status === 422 && r.json.ok === false && r.json.errors.length >= 1, r);

  r = await post(sample('valid-invoice'), null);
  check('missing secret gets 401', r.status === 401, r);
  r = await post(sample('valid-invoice'), 'wrong');
  check('wrong secret gets 401', r.status === 401, r);

  r = await post(sample('valid-invoice'));
  check('same document twice yields the same doc_id (idempotent)', r.status === 200 && r.json.doc_id === firstId, { firstId, r });

  console.log(failures === 0 ? '\nAll integration checks passed.' : '\n' + failures + ' check(s) failed.');
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(2); });
