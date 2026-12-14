# Architecture

```mermaid
flowchart LR
  A[Webhook POST /invoice-intake] --> B[Validate submission<br/>auth + schema + doc id]
  B -->|invalid| R1[Respond 401 / 422]
  B -->|valid| C[Load register<br/>Google Sheets]
  C --> D[Prepare context]
  D --> E[HTTP Request: LLM extraction<br/>3 retries, continue on error]
  E --> F[Process invoice<br/>cross-check, validate, duplicates,<br/>category, payment status]
  F --> G[Save invoice<br/>upsert on doc_id]
  G --> R2[Respond 200 with the result]
  F --> H{Approved?}
  H -->|no| I[Gmail alert to a reviewer]
  X[Any node fails] -.-> Y[Error workflow<br/>emails the failure]
  S[Every Monday] --> T[Read register] --> U[Build report] --> V[Email report]
```

## Checks

| Code | Raised when | Result |
| --- | --- | --- |
| `MISSING_FIELD` | supplier, invoice number, invoice date, due date, subtotal, tax or total is missing | needs_review |
| `EXTRACTION_CONFLICT` | the model and the rules parser read a field differently | needs_review |
| `NON_POSITIVE_TOTAL` | total is zero or negative | needs_review |
| `TOTAL_MISMATCH` | subtotal + tax does not equal total (tolerance 0.01) | needs_review |
| `LINE_MATH` / `LINES_MISMATCH` | quantity x unit price is not the line amount, or lines do not add up to the subtotal | needs_review |
| `BAD_DATE` / `FUTURE_DATE` / `DUE_BEFORE_INVOICE` | impossible date, invoice dated in the future, due date before invoice date | needs_review |
| `CURRENCY` | currency is not USD | needs_review |
| `DUPLICATE` | same supplier and invoice number already in the register | duplicate |
| `POSSIBLE_DUPLICATE` | same supplier, invoice date and total under a different number | needs_review |
| `UNKNOWN_SUPPLIER` | supplier is not in the approved list | needs_review |
| `OVER_APPROVAL_LIMIT` | total is above 5000.00 | needs_review |
| `UNCATEGORIZED` | no supplier category and no keyword match | needs_review |

## Payment tracking

Computed from the due date and the processing date: `overdue` (past due), `due_soon` (within 7 days), `scheduled` (later), `unknown` (no valid due date) and `n/a` (duplicates). It is information for the weekly report. Nothing is paid.

## Design decisions

| Decision | Why |
| --- | --- |
| Logic lives in `src/invoice-logic.js` as pure functions | It is unit tested outside n8n, inlined into the Code nodes by `npm run build`, and inlined into the demo, so the workflow JSON and the demo are never edited by hand. |
| The model extracts, code decides | Status, category, duplicate detection and payment state are computed in code. The model only proposes field values. |
| Two independent readings of the same document | A rules parser reads the labeled lines. If the model's value differs, the invoice goes to review instead of registering either one. This also catches an instruction hidden in the document that tries to change a value. |
| The model is optional | If the call fails after retries or returns something unusable, the rules parser alone extracts the fields and the row records `rules_fallback` and why. |
| Idempotent by document hash | The document id is a hash of the exact text. A webhook retry updates the same row and is never reported as a duplicate of itself. |
| Duplicates are registered, not dropped | The row stays in the register with its status so a person can see what was received. Duplicates do not count as spend. |
| Fail closed | No secret configured means every request is rejected. |
