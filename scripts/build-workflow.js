// Generates the n8n workflow JSON files from src/invoice-logic.js and sample-data/ so the
// business logic is written once, unit tested, and never hand-edited inside the n8n UI.
//
//   node scripts/build-workflow.js
//
// Outputs (in ./workflows):
//   opsfinance.json        production intake workflow (Google Sheets register + Gmail reviewer alert)
//   opsfinance.test.json   same graph with the Google nodes replaced by stubs and a seeded register,
//                          used by the integration test (no credentials needed)
//   weekly-report.json     weekly operational report from the register (production only)
//   error-handler.json     error workflow that emails any failure
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const root = path.join(__dirname, '..');
const logicSource = fs.readFileSync(path.join(root, 'src', 'invoice-logic.js'), 'utf8').split('// --- exports')[0].trim();
const readJson = (f) => JSON.parse(fs.readFileSync(path.join(root, 'sample-data', f), 'utf8'));
const SUPPLIERS = readJson('suppliers.json');
const LEDGER = readJson('ledger.json');

const uid = (s) => {
  const h = crypto.createHash('sha1').update(s).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

const code = (name, position, wrapper, preamble) => ({
  parameters: { jsCode: `${logicSource}\n\n${preamble ? preamble + '\n\n' : ''}// ---- node logic ----\n${wrapper}\n` },
  id: uid(name), name, type: 'n8n-nodes-base.code', typeVersion: 2, position,
});

const COLUMNS = ['doc_id', 'received_at', 'filename', 'source', 'supplier', 'invoice_number', 'invoice_date', 'due_date', 'currency', 'subtotal', 'tax', 'total', 'category', 'status', 'method', 'issues', 'review_reason', 'duplicate_of', 'payment_status', 'days_to_due', 'llm_error'];
const sheetRef = { documentId: { __rl: true, value: '={{ $env.SHEET_ID }}', mode: 'id' }, sheetName: { __rl: true, value: 'Invoices', mode: 'name' } };
const link = (to) => ({ node: to, type: 'main', index: 0 });

function intakeWorkflow({ stubs }) {
  const nodes = [];
  const add = (n) => nodes.push(n);

  add({
    parameters: { content: [
      '## OpsFinance invoice intake',
      '1. Set the environment variables from `.env.example`.',
      '2. The approved suppliers inside **Process invoice** are synthetic sample data. Replace them with your own list.',
      '3. In **Load register**, **Save invoice** and **Alert reviewer**, pick your Google credentials and set the Sheet.',
      '4. Create a sheet tab named **Invoices** with the header row: ' + COLUMNS.join(', ') + '.',
      '5. Settings > Error workflow: pick **OpsFinance - error handler**.',
      '6. Activate, then POST `{ filename, source, text }` to `/webhook/invoice-intake` with header `x-webhook-secret`. `text` is the extracted text of the invoice (see README for PDFs).',
    ].join('\n'), height: 330, width: 470 },
    id: uid('note'), name: 'Setup notes', type: 'n8n-nodes-base.stickyNote', typeVersion: 1, position: [0, -380],
  });

  add({
    parameters: { httpMethod: 'POST', path: 'invoice-intake', responseMode: 'responseNode', options: {} },
    id: uid('Invoice intake'), name: 'Invoice intake', type: 'n8n-nodes-base.webhook', typeVersion: 2.2, position: [0, 0], webhookId: uid('webhook'),
  });

  add(code('Validate submission', [240, 0], [
    "const item = $input.first().json;",
    "const provided = (item.headers || {})['x-webhook-secret'];",
    "if (!isAuthorized(provided, $env.WEBHOOK_SECRET)) {",
    "  return [{ json: { ok: false, status: 401, errors: ['unauthorized'] } }];",
    "}",
    "const v = validateSubmission(item.body);",
    "return [{ json: { ok: v.ok, status: v.ok ? 200 : 422, errors: v.errors, doc: v.doc } }];",
  ].join('\n')));

  add({
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [{ id: uid('valid-cond'), leftValue: '={{ $json.ok }}', rightValue: '', operator: { type: 'boolean', operation: 'true', singleValue: true } }],
        combinator: 'and',
      },
      options: {},
    },
    id: uid('Valid?'), name: 'Valid?', type: 'n8n-nodes-base.if', typeVersion: 2.4, position: [480, 0],
  });

  add({
    parameters: { respondWith: 'json', responseBody: '={{ { ok: false, errors: $json.errors } }}', options: { responseCode: '={{ $json.status }}' } },
    id: uid('Respond rejected'), name: 'Respond rejected', type: 'n8n-nodes-base.respondToWebhook', typeVersion: 1.5, position: [720, 280],
  });

  if (stubs) {
    add(code('Load register', [720, -60], 'return LEDGER.map((r) => ({ json: r }));', '// ---- seeded register for the offline test ----\nconst LEDGER = ' + JSON.stringify(LEDGER) + ';'));
  } else {
    add({
      parameters: { operation: 'read', ...sheetRef, options: {} },
      id: uid('Load register'), name: 'Load register', type: 'n8n-nodes-base.googleSheets', typeVersion: 4.7, position: [720, -60],
      alwaysOutputData: true,
    });
  }

  add(code('Prepare context', [960, -60], [
    "const doc = $('Validate submission').first().json.doc;",
    "const now = $env.INVOICE_NOW || new Date().toISOString();",
    "const ledger = $input.all().map((i) => i.json);",
    "return [{ json: { doc, now, ledger, llm_body: buildLlmRequest(doc, $env.LLM_MODEL || 'claude-sonnet-5-5') } }];",
  ].join('\n')));

  add({
    parameters: {
      method: 'POST',
      url: '={{ $env.LLM_API_URL || "https://api.anthropic.com/v1/messages" }}',
      sendHeaders: true,
      headerParameters: { parameters: [
        { name: 'x-api-key', value: '={{ $env.ANTHROPIC_API_KEY }}' },
        { name: 'anthropic-version', value: '2023-06-01' },
      ] },
      sendBody: true, specifyBody: 'json', jsonBody: '={{ JSON.stringify($json.llm_body) }}',
      options: { timeout: 30000 },
    },
    id: uid('Extract with LLM'), name: 'Extract with LLM', type: 'n8n-nodes-base.httpRequest', typeVersion: 4.5, position: [1200, -60],
    retryOnFail: true, maxTries: 3, waitBetweenTries: 1500, onError: 'continueRegularOutput',
  });

  add(code('Process invoice', [1440, -60], [
    "const ctx = $('Prepare context').first().json;",
    "const llm = $input.first().json;",
    "return [{ json: processInvoice(ctx.doc, { ledger: ctx.ledger, suppliers: SUPPLIERS }, llm, ctx.now) }];",
  ].join('\n'), '// ---- approved suppliers (replace with your own list) ----\nconst SUPPLIERS = ' + JSON.stringify(SUPPLIERS) + ';'));

  if (stubs) {
    add({ parameters: {}, id: uid('Save invoice'), name: 'Save invoice', type: 'n8n-nodes-base.noOp', typeVersion: 1, position: [1680, -140] });
  } else {
    const schema = COLUMNS.map((id) => ({ id, displayName: id, required: false, defaultMatch: false, display: true, type: 'string', canBeUsedToMatch: id === 'doc_id' }));
    const value = Object.fromEntries(COLUMNS.map((c) => [c, `={{ $json.${c} }}`]));
    add({
      parameters: { operation: 'appendOrUpdate', ...sheetRef, columns: { mappingMode: 'defineBelow', value, matchingColumns: ['doc_id'], schema }, options: {} },
      id: uid('Save invoice'), name: 'Save invoice', type: 'n8n-nodes-base.googleSheets', typeVersion: 4.7, position: [1680, -140],
    });
  }

  add({
    parameters: {
      respondWith: 'json',
      responseBody: "={{ (() => { const r = $('Process invoice').first().json; return { ok: true, doc_id: r.doc_id, status: r.status, method: r.method, supplier: r.supplier, invoice_number: r.invoice_number, total: r.total, currency: r.currency, category: r.category, payment_status: r.payment_status, days_to_due: r.days_to_due, issues: r.issues, review_reason: r.review_reason, duplicate_of: r.duplicate_of }; })() }}",
      options: {},
    },
    id: uid('Respond accepted'), name: 'Respond accepted', type: 'n8n-nodes-base.respondToWebhook', typeVersion: 1.5, position: [1920, -140],
  });

  add({
    parameters: {
      conditions: {
        options: { caseSensitive: true, leftValue: '', typeValidation: 'strict', version: 2 },
        conditions: [{ id: uid('approved-cond'), leftValue: '={{ $json.status }}', rightValue: 'approved', operator: { type: 'string', operation: 'equals' } }],
        combinator: 'and',
      },
      options: {},
    },
    id: uid('Approved?'), name: 'Approved?', type: 'n8n-nodes-base.if', typeVersion: 2.4, position: [1680, 100],
  });

  if (stubs) {
    add({ parameters: {}, id: uid('Alert reviewer'), name: 'Alert reviewer', type: 'n8n-nodes-base.noOp', typeVersion: 1, position: [1920, 80] });
  } else {
    add({
      parameters: {
        sendTo: '={{ $env.NOTIFY_EMAIL }}',
        subject: '={{ "Invoice " + $json.status + ": " + $json.supplier + " " + $json.invoice_number }}',
        emailType: 'text',
        message: '={{ ["File: " + $json.filename + " (" + $json.source + ")", "Supplier: " + $json.supplier, "Invoice: " + $json.invoice_number + " total " + $json.total + " " + $json.currency, "Category: " + $json.category, "", "Why it needs a person: " + $json.review_reason, "", "Nothing has been paid. Open the Invoices sheet to review."].join("\\n") }}',
        options: {},
      },
      id: uid('Alert reviewer'), name: 'Alert reviewer', type: 'n8n-nodes-base.gmail', typeVersion: 2.2, position: [1920, 80],
    });
  }

  const connections = {
    'Invoice intake': { main: [[link('Validate submission')]] },
    'Validate submission': { main: [[link('Valid?')]] },
    'Valid?': { main: [[link('Load register')], [link('Respond rejected')]] },
    'Load register': { main: [[link('Prepare context')]] },
    'Prepare context': { main: [[link('Extract with LLM')]] },
    'Extract with LLM': { main: [[link('Process invoice')]] },
    'Process invoice': { main: [[link('Save invoice'), link('Approved?')]] },
    'Save invoice': { main: [[link('Respond accepted')]] },
    'Approved?': { main: [[], [link('Alert reviewer')]] },
  };
  return {
    name: stubs ? 'OpsFinance intake (test stubs)' : 'OpsFinance intake',
    nodes, connections,
    settings: { executionOrder: 'v1', saveDataSuccessExecution: 'none' },
    active: false,
  };
}

function reportWorkflow() {
  const nodes = [
    {
      parameters: { rule: { interval: [{ field: 'weeks', weeksInterval: 1, triggerAtDay: [1], triggerAtHour: 8 }] } },
      id: uid('Every Monday'), name: 'Every Monday', type: 'n8n-nodes-base.scheduleTrigger', typeVersion: 1.2, position: [0, 0],
    },
    { parameters: { operation: 'read', ...sheetRef, options: {} }, id: uid('Read register'), name: 'Read register', type: 'n8n-nodes-base.googleSheets', typeVersion: 4.7, position: [240, 0], alwaysOutputData: true },
    code('Build report', [480, 0], [
      "const rows = $input.all().map((i) => i.json);",
      "const report = buildReport(rows, new Date().toISOString());",
      "return [{ json: { subject: 'OpsFinance weekly report', text: reportText(report) } }];",
    ].join('\n')),
    {
      parameters: { sendTo: '={{ $env.NOTIFY_EMAIL }}', subject: '={{ $json.subject }}', emailType: 'text', message: '={{ $json.text }}', options: {} },
      id: uid('Email report'), name: 'Email report', type: 'n8n-nodes-base.gmail', typeVersion: 2.2, position: [720, 0],
    },
  ];
  return {
    name: 'OpsFinance weekly report', nodes,
    connections: { 'Every Monday': { main: [[link('Read register')]] }, 'Read register': { main: [[link('Build report')]] }, 'Build report': { main: [[link('Email report')]] } },
    settings: { executionOrder: 'v1' }, active: false,
  };
}

function errorWorkflow() {
  const nodes = [
    { parameters: {}, id: uid('Error Trigger'), name: 'Error Trigger', type: 'n8n-nodes-base.errorTrigger', typeVersion: 1, position: [0, 0] },
    code('Format error', [240, 0], [
      "const e = $input.first().json;",
      "const text = [",
      "  'Workflow: ' + (e.workflow && e.workflow.name),",
      "  'Failed node: ' + (e.execution && e.execution.lastNodeExecuted),",
      "  'Error: ' + (e.execution && e.execution.error && e.execution.error.message),",
      "  'Execution: ' + (e.execution && (e.execution.url || e.execution.id)),",
      "].join('\\n');",
      "return [{ json: { subject: 'n8n failure: ' + (e.workflow && e.workflow.name), text } }];",
    ].join('\n')),
    {
      parameters: { sendTo: '={{ $env.NOTIFY_EMAIL }}', subject: '={{ $json.subject }}', emailType: 'text', message: '={{ $json.text }}', options: {} },
      id: uid('Email failure'), name: 'Email failure', type: 'n8n-nodes-base.gmail', typeVersion: 2.2, position: [480, 0],
    },
  ];
  return {
    name: 'OpsFinance - error handler', nodes,
    connections: { 'Error Trigger': { main: [[link('Format error')]] }, 'Format error': { main: [[link('Email failure')]] } },
    settings: { executionOrder: 'v1' }, active: false,
  };
}

const out = path.join(root, 'workflows');
fs.mkdirSync(out, { recursive: true });
const write = (file, wf) => fs.writeFileSync(path.join(out, file), JSON.stringify(wf, null, 2) + '\n');
write('opsfinance.json', intakeWorkflow({ stubs: false }));
write('opsfinance.test.json', intakeWorkflow({ stubs: true }));
write('weekly-report.json', reportWorkflow());
write('error-handler.json', errorWorkflow());
console.log('workflows written to ' + out);
