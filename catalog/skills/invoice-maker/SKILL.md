---
name: Invoice maker
description: Make a clean PDF invoice (or quotation) in Rupiah with tax, discount and payment details, and send it as a file.
version: 1.0.0
metadata:
  category: Finance
  tags: [invoice, quotation, pdf, tax, ppn]
  needs: [terminal, filesystem]
---
# Invoice maker

## Collect
Seller (name, address, phone/email, NPWP if any, logo file if any), buyer (name, company, address), invoice number (suggest INV-YYYYMM-001 and keep a running count in memory), date, due date (default +14 days), line items (description, qty, unit price), discount, tax (PPN 11% or 12% only if the seller is a PKP and asks for it), payment details (bank, account number, account name), notes.
Ask for everything missing in one message. Use details saved in memory from earlier invoices.

## Make it
Write and run a Python script with reportlab (installed). Layout:
- Header: seller name/logo left, "INVOICE" (or "PENAWARAN HARGA" for a quotation) + number + dates right.
- Bill to block.
- Table: No, Description, Qty, Unit price, Amount. Right-align numbers.
- Totals: Subtotal, Discount, DPP and PPN (when tax applies), **Total**.
- Payment details and notes at the bottom; "Terbilang" (amount in Indonesian words) for Indonesian invoices.

Format money as `Rp 1.250.000` (dots for thousands, no decimals). Compute in integers; double-check that the total equals the sum of the lines minus discount plus tax.

Save as `invoices/<number>.pdf`, then call `send_file`. Remember the seller details and the last number in memory.
