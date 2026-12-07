const { normalizeDocumentName, hasMatchingPrintCompletionEvent, buildPrintCompletionEventQueryCommand } = require('../src/printCompletionEvent');

describe('Windows PrintService Event 307 completion evidence', () => {
  const printer = 'EPSON L6460 Series';
  const document = 'job-12345.pdf';

  test('normalizes a full temp path to the exact document basename', () => {
    expect(normalizeDocumentName('C:\\agent\\temp\\job-12345.pdf')).toBe(document);
  });

  test('matches exact Event 307 Param2 document and Param5 printer values', () => {
    const event307 = { DocumentName: 'job-12345.pdf', PrinterName: printer };
    expect(hasMatchingPrintCompletionEvent([event307], printer, document)).toBe(true);
    expect(hasMatchingPrintCompletionEvent([{ ...event307, PrinterName: 'Canon Queue' }], printer, document)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ ...event307, DocumentName: 'other-job-12345.pdf' }], printer, document)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ ...event307, DocumentName: 'job-12345.pdf-copy' }], printer, document)).toBe(false);
  });

  test('rejects generic document labels when Windows job-name logging is unavailable', () => {
    expect(hasMatchingPrintCompletionEvent([{ DocumentName: 'Print Document', PrinterName: printer }], printer, document)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ DocumentName: 'Print Document', PrinterName: printer }], printer, 'Print Document')).toBe(false);
  });

  test('queries Event 307 XML using named Param2 document and Param5 printer fields', () => {
    const command = buildPrintCompletionEventQueryCommand(new Date('2026-12-07T10:00:00.000Z'));
    expect(command).toContain("local-name()='Param2'");
    expect(command).toContain("local-name()='Param5'");
    expect(command).toContain("Id = 307");
  });

  test('is case-insensitive and fails closed on missing or malformed evidence', () => {
    expect(hasMatchingPrintCompletionEvent([{ PrinterName: 'epson l6460 series', DocumentName: 'JOB-12345.PDF' }], printer, document)).toBe(true);
    expect(hasMatchingPrintCompletionEvent([], printer, document)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ DocumentName: document }], printer, document)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ PrinterName: printer, DocumentName: document }], '', document)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ PrinterName: printer, DocumentName: document }], printer, '')).toBe(false);
  });
});
