---
name: Sales report
description: Turn sales data (spreadsheet, CSV, pasted orders) into a clear report with totals, trends, best sellers and a chart.
version: 1.0.0
metadata:
  category: Finance
  tags: [sales, excel, chart, analysis, report]
  needs: [terminal, filesystem]
---
# Sales report

## Steps
1. Load the data with pandas (xlsx/csv) or parse what was pasted. Show the user the columns you found and how you read them (date, product, qty, price, channel) if anything is unclear.
2. Clean: dates to real dates, money to numbers (strip "Rp", dots), drop exact duplicates. Say how many rows you dropped.
3. Compute for the period asked (default: last full month vs the month before):
   - revenue, orders, average order value, units
   - change vs the previous period in %
   - top 10 products by revenue, and the ones that dropped the most
   - revenue by channel (marketplace, WhatsApp, store...) and by week/day
4. Chart with matplotlib: revenue per day/week (line) and top products (horizontal bar). Rupiah axis labels.
5. Write the output the user wants (default xlsx):
   - **xlsx** with openpyxl/xlsxwriter: sheet "Summary" (KPIs + charts), "By product", "By channel", "Data". Number format `#,##0`.
   - **pdf/docx** for a printable report.
6. `send_file` the result, and in the chat give 3-5 plain findings ("Revenue up 12%, mostly from Shopee; product X fell 40% after the price change").

Never invent numbers. If the data cannot answer the question, say what is missing.
