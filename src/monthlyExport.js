const euro = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
const label = value => String(value ?? '').replace(/[^\x20-\x7e\xa0-\xff€–—]/gu, '?');
const safeName = value => String(value).replace(/[^a-zA-Z0-9._-]/g, '_');

export function exportRow(trip) {
  const cents = amount => Math.round(Number(amount) * 100);
  const perDiem = (trip.perDiemDays || []).reduce((sum, day) => sum + cents(day.amount), 0);
  const expenses = trip.expenses || [];
  const employee = expenses.filter(e => e.paidBy === 'employee').reduce((sum, e) => sum + cents(e.amount), 0);
  const company = expenses.filter(e => e.paidBy === 'companyCard').reduce((sum, e) => sum + cents(e.amount), 0);
  return [perDiem / 100, employee / 100, company / 100, (perDiem + employee) / 100];
}

export async function makeReport(trips, title) {
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const document = await PDFDocument.create();
  const regular = await document.embedFont(StandardFonts.Helvetica);
  const bold = await document.embedFont(StandardFonts.HelveticaBold);
  const width = 595;
  for (const trip of trips) {
    let page;
    let y;
    const addPage = () => {
      page = document.addPage([width, 842]);
      page.drawText(label(title), { x: 42, y: 792, font: bold, size: 18, color: rgb(0.10, 0.14, 0.20) });
      y = 752;
    };
    addPage();
    const line = (text, font = regular) => {
      const wrapped = [];
      let current = '';
      for (const char of label(text)) {
        if (font.widthOfTextAtSize(current + char, 11) > width - 84) {
          wrapped.push(current);
          current = '';
        }
        current += char;
      }
      wrapped.push(current);
      for (const row of wrapped) {
        if (y < 48) addPage();
        page.drawText(row, { x: 42, y, font, size: 11 });
        y -= 16;
      }
    };
    line(trip.employee + ' · ' + trip.destination, bold);
    line('Abrechnung ' + trip.id + ' · ' + trip.startDate + ' – ' + trip.endDate);
    if (trip.purpose) line(trip.purpose);
    if (trip.reviewedAt) line('Geprüft: ' + (trip.reviewedBy || 'Verwaltung') + ' · ' + trip.reviewedAt.slice(0, 10));
    line('');
    line('Verpflegungsmehraufwand', bold);
    for (const day of trip.perDiemDays || []) line(day.date + ' · ' + euro.format(day.amount));
    line('');
    line('Ausgaben', bold);
    for (const expense of trip.expenses || []) {
      const payment = expense.paidBy === 'employee' ? 'privat' : expense.paidBy === 'companyCard' ? 'Firmenkarte' : 'offen';
      line([expense.date, expense.category, expense.description, payment, euro.format(expense.amount)].filter(Boolean).join(' · '));
      if (expense.occasion || expense.attendees) line([expense.occasion, expense.attendees].filter(Boolean).join(' · '));
    }
    const [perDiem, employee, firm, reimbursement] = exportRow(trip);
    line('');
    line('Verpflegung ' + euro.format(perDiem) + ' · Privat bezahlt ' + euro.format(employee) + ' · Firmenkarte ' + euro.format(firm));
    line('Auszahlung ' + euro.format(reimbursement), bold);
  }
  return document.save();
}

export async function makeSpreadsheet(trips, month) {
  const { default: ExcelJS } = await import('exceljs');
  const book = new ExcelJS.Workbook();
  const sheet = book.addWorksheet('Abrechnungen');
  const titles = ['Abrechnungs-ID', 'Mitarbeiter', 'Firmen-E-Mail', 'Ziel', 'Abreise', 'Rückkehr', 'Monat', 'Übergabestatus',
    'Verpflegung', 'Privat bezahlt', 'Firmenkarte', 'Auszahlung'];
  sheet.addRow(titles);
  sheet.columns.forEach((column, i) => { column.width = i === 2 ? 35 : 21; });
  sheet.getRow(1).font = { bold: true };
  sheet.views = [{ state: 'frozen', ySplit: 1 }];
  sheet.autoFilter = 'A1:L1';
  const totals = [0, 0, 0, 0];
  trips.forEach(trip => {
    const amounts = exportRow(trip);
    amounts.forEach((amount, index) => { totals[index] += Math.round(amount * 100); });
    sheet.addRow([trip.id, trip.employee, trip.employeeEmail || '', trip.destination, trip.startDate, trip.endDate, month,
      ['submitted', 'paid'].includes(trip.payrollStatus) ? 'Übermittelt' : 'Vorgemerkt', ...amounts]);
  });
  sheet.addRow(['Gesamt', '', '', '', '', '', '', '', ...totals.map(value => value / 100)]).font = { bold: true };
  for (let column = 9; column <= 12; column++) sheet.getColumn(column).numFmt = '#,##0.00 "€"';
  return book.xlsx.writeBuffer();
}

export async function makeArchive(trips, month, downloadReceipt) {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const filename = 'Reisekosten_' + month;
  zip.file(filename + '.pdf', await makeReport(trips, 'LADE.ZEIT · Reisekosten ' + month));
  zip.file(filename + '.xlsx', await makeSpreadsheet(trips, month));
  const missing = [];
  for (const trip of trips) {
    for (const expense of (trip.expenses || []).filter(item => item.hasReceipt)) {
      const reference = expense.receiptPath || expense.id;
      try {
        const blob = await downloadReceipt(reference);
        const extension = reference.toLowerCase().endsWith('.pdf') ? '.pdf' : '.jpg';
        zip.file('Belege/' + safeName(trip.id) + '/' + safeName(expense.id) + extension, await blob.arrayBuffer());
      } catch {
        missing.push(trip.id + ' / ' + expense.id);
      }
    }
  }
  if (missing.length) throw new Error('Fehlende Belege verhindern den Export: ' + missing.join(', '));
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

export function downloadReport(bytes, name, mime) {
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
