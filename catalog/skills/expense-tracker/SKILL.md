---
name: Expense tracker
description: Record expenses and income from chat messages or receipt photos into one spreadsheet, with monthly recaps by category.
version: 1.0.0
metadata:
  category: Finance
  tags: [expenses, bookkeeping, receipts, excel, budget]
  needs: [terminal, filesystem]
---
# Expense tracker

Keep one workbook: `finance/ledger.xlsx`, sheet "Ledger" with columns Date, Type (expense/income), Category, Description, Amount, Payment method, Note.

## Recording
- From a message like "bensin 50rb", "makan siang tim 320.000", or "terima DP 2jt dari Budi": parse amount ("rb"/"ribu" = 000, "jt"/"juta" = 000000), date (today unless stated), type and category.
- From a receipt photo: read the store, date, total (not subtotal) and items.
- Categories (keep them stable, add only when needed): Food, Transport, Office, Stock/Materials, Marketing, Salaries, Utilities, Rent, Tax, Other; income: Sales, DP/Deposit, Other income.
- Append with openpyxl (create the file and header if missing). Confirm in one line: "Saved: Transport, Rp 50.000, today. Month to date: Rp 1.240.000."

## Recap (when asked, or monthly via `cronjob`)
Totals per category for the month, income vs expenses, the biggest 5 expenses, and the change vs last month. Add a "Recap YYYY-MM" sheet and send the file if they want it.

Never delete rows; corrections are a new row or an edit the user confirmed.
