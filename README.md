# OpsFinance (n8n)

![OpsFinance overview](docs/cover.png)

An n8n workflow that processes supplier invoices for a fictional B2B distribution company. It extracts the invoice fields, validates the amounts, detects duplicates, categorizes the expense, sends anything inconsistent to a person, and keeps a register with payment deadlines. A second workflow emails a weekly operational report from that register.

Built to be reviewed: the business logic is plain JavaScript with unit tests, the workflow JSON and the demo are generated from it, and the whole intake flow runs offline against a mock language model in a real n8n instance.

Open `docs/interactive-demo.html` in a browser to play with it: pick an invoice, break the model on purpose (it can go down, misread a number or obey an instruction hidden in the document) and watch the checks decide. The page runs the same code as the n8n Code nodes. The model is simulated there.

![Demo walkthrough](docs/demo.gif)

## What it does

```
POST /webhook/invoice-intake   { filename, source, text }
  -> authenticate (shared secret) and validate the payload
  -> load the register of invoices already processed
  -> ask the LLM to extract the fields as JSON (the document text is untrusted data)
  -> parse the same text with plain rules and compare it with the model's answer
  -> validate: required fields, subtotal + tax = total, line items, dates, currency
  -> detect duplicates (same supplier + invoice number, or same supplier, date and total)
  -> categorize from supplier master data or line item keywords
  -> status: approved | needs_review | duplicate
  -> save one row per document to Google Sheets (updated if the same document is replayed)
  -> respond with the result; anything not approved emails a reviewer with the reasons
```

Every Monday a second workflow reads the register and emails a report: documents processed, approved spend, spend by category, overdue invoices, invoices due within 7 days and how many are waiting for review.

See [docs/architecture.md](docs/architecture.md) for the diagram, the checks table and the design decisions.

## Example

```bash
curl -X POST http://localhost:5678/webhook/invoice-intake \
  -H "content-type: application/json" \
  -H "x-webhook-secret: $WEBHOOK_SECRET" \
  -d '{"filename":"INV-3107.pdf","source":"email","text":"ALDER PACKAGING CO.\nInvoice No: INV-3107\nInvoice Date: 2026-12-10\nDue Date: 2027-01-09\n..."}'
```

```json
{
  "ok": true,
  "doc_id": "D-ariu5",
  "status": "approved",
  "method": "llm",
  "supplier": "ALDER PACKAGING CO.",
  "invoice_number": "INV-3107",
  "total": 1339.2,
  "currency": "USD",
  "category": "Packaging",
  "payment_status": "scheduled",
  "days_to_due": 26,
  "issues": "",
  "review_reason": "",
  "duplicate_of": ""
}
```

| Status | Meaning |
| --- | --- |
| `approved` | All checks passed and the data is registered. It does not authorize a payment |
| `needs_review` | A person must look at it. The reasons are listed in `issues` and `review_reason` |
| `duplicate` | Same supplier and invoice number as a row already in the register. Registered as a duplicate, not counted as spend |

## What it will not do

- It never makes, schedules or simulates a payment or a bank transaction. It only tracks dates.
- It never lets the model decide the status, the category or the payment state. Those are computed in code.
- It never registers a number that the model and the rules parser read differently. A disagreement is sent to review.
- It never approves an invoice above the approval limit (5000.00), from an unknown supplier, with missing required fields or with arithmetic that does not add up.

## Setup

1. Requirements: n8n 2.x (Node 24+). Copy `.env.example` to `.env`, fill it in, and load it into the environment where n8n runs.
2. Import `workflows/opsfinance.json`, `workflows/weekly-report.json` and `workflows/error-handler.json` into n8n.
3. The approved suppliers inside the **Process invoice** node are synthetic sample data. Replace them with your own list (same shape as `sample-data/suppliers.json`).
4. In **Load register**, **Save invoice**, **Alert reviewer** and the report workflow, choose your Google credentials. Create a sheet with a tab named `Invoices` and the header row listed in the sticky note of the intake workflow (`doc_id, received_at, filename, source, supplier, ...`).
5. In the workflow settings, set **Error workflow** to *OpsFinance - error handler*.
6. Activate the workflows and send invoices to `/webhook/invoice-intake` with the `x-webhook-secret` header.

### Input is text, not a PDF

The webhook receives the invoice as extracted text. Getting text out of a PDF or an image is a separate step that this repository does not include. In n8n it would be an Extract From File node (or an OCR service for scans) in front of the webhook call. That step was not built or tested here.

## Tests

```bash
npm test                 # 29 unit tests, no dependencies
npm run test:integration # starts a mock LLM and a local n8n, runs 14 end-to-end checks
```

The integration test needs `n8n` on your PATH (or `N8N_BIN=/path/to/n8n`). It uses `workflows/opsfinance.test.json`, the same graph with the Google nodes replaced by stubs and a seeded register, so it needs no credentials or API keys. The mock server can fail, return broken JSON, misread an amount or obey an injected instruction, so the fallback and cross-check paths are exercised.

## What was verified, and what was not

- Verified on n8n 2.50.11: the 29 unit tests, the 14 end-to-end checks above, and that all three production workflow files import cleanly.
- Not executed in this repository: the Google Sheets and Gmail nodes (they need your credentials), the weekly report workflow (it reads from Google Sheets; its report logic is unit tested), and a call to a real LLM API (it needs your key). Their parameters follow the node definitions shipped with n8n 2.50.11.
- The suppliers, invoices and register are fictional and synthetic. This is a technical demonstration, not a client project and not a measured result. No time savings are claimed.
- Extraction from free text is hard in general. The rules parser here understands the labeled layout of the sample invoices. Real invoices will need the model to do most of the work and a human to watch the review queue at first.
- The duplicate check compares normalized supplier and invoice number. A duplicate with a retyped number is only caught by the second rule (same supplier, date and total), which sends it to review.

## Security notes

- Authentication fails closed: with no `WEBHOOK_SECRET`, every request is rejected.
- The invoice text is untrusted. It is JSON-escaped, delimited in the prompt, and the model is told to treat it as data. The model's answer is cross-checked against a rules parser, so an instruction hidden in a document cannot silently change a registered amount or number.
- n8n blocks `$env` access in nodes by default. This project reads its settings from environment variables, so `N8N_BLOCK_ENV_ACCESS_IN_NODE=false` is required. If you prefer, move the API key and secret to n8n credentials.
- Successful executions are not stored (`saveDataSuccessExecution: none`) so invoice data does not pile up in n8n's execution history. The sample data in this repo is synthetic.
- Invoices contain business and sometimes personal data. Decide who may read the sheet and how long you keep it.

## Project layout

```
src/invoice-logic.js   pure functions: validation, parsing, reconciliation, checks, report
test/                  unit tests (node:test)
mock/llm-mock.js       offline stand-in for the LLM API
scripts/               workflow and demo generators, integration test runner
workflows/             generated n8n workflows (committed so you can import them directly)
sample-data/           synthetic suppliers, register and sample invoices
demo/template.html     source of the interactive demo
docs/                  architecture, interactive demo (generated), cover and GIF
```

After changing `src/invoice-logic.js` or `sample-data/`, run `npm run build` to regenerate the workflows and the demo. CI fails if they are out of date.

## License

MIT
