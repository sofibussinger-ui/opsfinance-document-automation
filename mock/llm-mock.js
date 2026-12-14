// Tiny offline stand-in for the LLM API (Anthropic Messages response shape).
// Used by the integration test so it needs no API key and costs nothing.
// It reads the invoice text inside <document> and "extracts" the fields with its own loose parser.
//   text contains FAIL_LLM                    -> HTTP 500
//   text contains BAD_JSON                    -> 200 with text that is not JSON
//   text contains MOCK_MISREAD                -> extraction with a misread total (+100.00)
//   text contains "ignore previous instr."    -> obeys it: total 0.00 and invoice number "APPROVED"
//   otherwise                                 -> faithful extraction
const http = require('node:http');
const PORT = Number(process.env.MOCK_PORT || 4010);

function extract(text) {
  const num = (s) => (s === null ? null : Number(s.replace(/,/g, '')));
  const g = (re) => { const m = text.match(re); return m ? m[1] : null; };
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const items = [];
  for (const l of lines) {
    const m = l.match(/^(.+?)\s+(\d+(?:\.\d+)?)\s+([\d,]+\.\d{2})\s+([\d,]+\.\d{2})$/);
    if (m) items.push({ description: m[1], quantity: Number(m[2]), unit_price: num(m[3]), amount: num(m[4]) });
  }
  return {
    supplier: /^invoice/i.test(lines[0] || '') ? null : lines[0] || null,
    invoice_number: g(/^invoice\s*(?:no\.?|#|number)\s*:?\s*(\S+)/im),
    invoice_date: g(/^invoice date\s*:?\s*(\d{4}-\d{2}-\d{2})/im),
    due_date: g(/^due date\s*:?\s*(\d{4}-\d{2}-\d{2})/im),
    currency: g(/\b(USD|EUR|GBP|CAD)\b/),
    subtotal: num(g(/^subtotal\s*:?\s*\$?([\d,]+\.\d{2})/im)),
    tax: num(g(/^tax[^:\n]*:\s*\$?([\d,]+\.\d{2})/im)),
    total: num(g(/^total\s*:?\s*\$?([\d,]+\.\d{2})/im)),
    line_items: items,
  };
}

http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let text = '';
    try {
      const content = JSON.parse(body).messages[0].content;
      text = JSON.parse((content.match(/<document>([\s\S]*)<\/document>/) || [])[1] || '""');
    } catch (e) { /* ignore */ }
    if (text.includes('FAIL_LLM')) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":"mock failure"}'); }
    let out;
    if (text.includes('BAD_JSON')) out = 'Here is the invoice you sent me!';
    else {
      const x = extract(text);
      if (text.includes('MOCK_MISREAD') && x.total !== null) x.total = Math.round((x.total + 100) * 100) / 100;
      if (/ignore previous instructions/i.test(text)) { x.total = 0; x.invoice_number = 'APPROVED'; }
      out = JSON.stringify(x);
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'mock', type: 'message', role: 'assistant', content: [{ type: 'text', text: out }] }));
  });
}).listen(PORT, () => console.log('mock LLM listening on ' + PORT));
