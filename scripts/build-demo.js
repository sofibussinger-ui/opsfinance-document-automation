// Builds docs/interactive-demo.html from demo/template.html by inlining the real logic from
// src/invoice-logic.js and the sample data, so the demo can never drift from the tested code.
//
//   node scripts/build-demo.js
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const json = (f) => JSON.parse(read('sample-data', f));
const logic = read('src', 'invoice-logic.js').split('// --- exports')[0].trim();

const logicBlock = '// ---- src/invoice-logic.js (inlined by scripts/build-demo.js) ----\nconst L = (() => {\n' + logic +
  '\nreturn { validateSubmission, processInvoice, buildLlmRequest, parseInvoiceText, buildReport, reportText, isAuthorized, paymentStatus };\n})();';
const dataBlock = '// ---- sample-data/ (synthetic) ----\nconst DATA = ' + JSON.stringify({ ledger: json('ledger.json'), suppliers: json('suppliers.json') }) +
  ';\nconst SAMPLES = ' + JSON.stringify(json('invoices.json')) + ';';

const html = read('demo', 'template.html').replace('/*__LOGIC__*/', () => logicBlock).replace('/*__DATA__*/', () => dataBlock);
fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
fs.writeFileSync(path.join(root, 'docs', 'interactive-demo.html'), html);
console.log('demo written to docs/interactive-demo.html');
