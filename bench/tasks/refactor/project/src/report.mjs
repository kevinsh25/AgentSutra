// Plain-text summaries of money amounts, used by the monthly statement.

export function formatInvoice(invoice) {
  const lines = invoice.items.map(item => {
    const amount = item.quantity * item.unitPrice;
    return item.name.padEnd(12) + ' ' + item.quantity + ' x ' + item.unitPrice.toFixed(2) + ' = ' + amount.toFixed(2);
  });
  const total = invoice.items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0);
  lines.push('TOTAL'.padEnd(12) + ' ' + total.toFixed(2) + ' ' + invoice.currency);
  return lines.join('\n');
}

export function formatRefund(refund) {
  const lines = refund.items.map(item => {
    const amount = item.quantity * item.unitPrice;
    return item.name.padEnd(12) + ' ' + item.quantity + ' x ' + item.unitPrice.toFixed(2) + ' = -' + amount.toFixed(2);
  });
  const total = refund.items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0);
  lines.push('REFUND'.padEnd(12) + ' -' + total.toFixed(2) + ' ' + refund.currency);
  return lines.join('\n');
}

export function formatQuote(quote) {
  const lines = quote.items.map(item => {
    const amount = item.quantity * item.unitPrice;
    return item.name.padEnd(12) + ' ' + item.quantity + ' x ' + item.unitPrice.toFixed(2) + ' = ' + amount.toFixed(2);
  });
  const total = quote.items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0);
  lines.push('ESTIMATE'.padEnd(12) + ' ' + total.toFixed(2) + ' ' + quote.currency + ' (valid ' + quote.validDays + ' days)');
  return lines.join('\n');
}
