const { normalizeDocumentName, hasMatchingPrintCompletionEvent, buildPrintCompletionEventQueryCommand } = require('../src/printCompletionEvent');

describe('Windows PrintService Event 307 completion evidence', () => {
  const printer = 'EPSON L6460 Series';
  const document = 'job-12345.pdf';

  test('normalizes a full temp path to the exact document basename', () => {
    expect(normalizeDocumentName('C:\\agent\\temp\\job-12345.pdf')).toBe(document);
  });

  test('matches exact Event 307 document and printer values when no spooler id is available', () => {
    const event307 = { DocumentName: 'job-12345.pdf', PrinterName: printer };
    expect(hasMatchingPrintCompletionEvent([event307], printer, document)).toBe(true);
    expect(hasMatchingPrintCompletionEvent([{ ...event307, PrinterName: 'Canon Queue' }], printer, document)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ ...event307, DocumentName: 'other-job-12345.pdf' }], printer, document)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ ...event307, DocumentName: 'job-12345.pdf-copy' }], printer, document)).toBe(false);
  });

  test('correlates generic Windows document labels by exact observed spooler JobId and printer', () => {
    const event307 = { JobId: '206', DocumentName: 'Print Document', PrinterName: printer, PagesPrinted: 12 };
    expect(hasMatchingPrintCompletionEvent([event307], printer, document, 206)).toBe(true);
    expect(hasMatchingPrintCompletionEvent([{ ...event307, JobId: '207' }], printer, document, 206)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ ...event307, PrinterName: 'Canon Queue' }], printer, document, 206)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ ...event307, PagesPrinted: 0 }], printer, document, 206)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ DocumentName: 'Print Document', PrinterName: printer }], printer, document)).toBe(false);
  });

  test('queries Event 307 XML using JobId Param1, document Param2, printer Param5 and pages Param8', () => {
    const command = buildPrintCompletionEventQueryCommand(new Date('2026-12-07T10:00:00.000Z'));
    expect(command).toContain("local-name()='Param1'");
    expect(command).toContain("local-name()='Param2'");
    expect(command).toContain("local-name()='Param5'");
    expect(command).toContain("local-name()='Param8'");
    expect(command).toContain('Id = 307');
  });

  test('is case-insensitive and fails closed on missing or malformed evidence', () => {
    expect(hasMatchingPrintCompletionEvent([{ PrinterName: 'epson l6460 series', DocumentName: 'JOB-12345.PDF' }], printer, document)).toBe(true);
    expect(hasMatchingPrintCompletionEvent([], printer, document)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ DocumentName: document }], printer, document)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ PrinterName: printer, DocumentName: document }], '', document)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ PrinterName: printer, DocumentName: document }], printer, '')).toBe(false);
  });
});
