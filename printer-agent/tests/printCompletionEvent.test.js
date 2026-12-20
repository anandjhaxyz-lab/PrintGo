const { normalizeDocumentName, hasMatchingPrintCompletionEvent, buildPrintCompletionEventQueryCommand } = require('../src/printCompletionEvent');

describe('Windows PrintService Event 307 completion evidence', () => {
  const printer = 'EPSON L6460 Series';
  const document = 'job-12345.pdf';

  test('normalizes a full temp path to the exact document basename', () => {
    expect(normalizeDocumentName('C:\\agent\\temp\\job-12345.pdf')).toBe(document);
  });

  test('matches exact Event 307 document and printer values when no spooler id is available and PagesPrinted > 0', () => {
    const event307 = { DocumentName: 'job-12345.pdf', PrinterName: printer, PagesPrinted: 2 };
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
    expect(hasMatchingPrintCompletionEvent([{ DocumentName: 'Print Document', PrinterName: printer, PagesPrinted: 12 }], printer, document)).toBe(false);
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
    expect(hasMatchingPrintCompletionEvent([{ PrinterName: 'epson l6460 series', DocumentName: 'JOB-12345.PDF', PagesPrinted: 1 }], printer, document)).toBe(true);
    expect(hasMatchingPrintCompletionEvent([], printer, document)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ DocumentName: document, PagesPrinted: 1 }], printer, document)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ PrinterName: printer, DocumentName: document, PagesPrinted: 1 }], '', document)).toBe(false);
    expect(hasMatchingPrintCompletionEvent([{ PrinterName: printer, DocumentName: document, PagesPrinted: 1 }], printer, '')).toBe(false);
  });

  describe('UP-03 completion evidence validation hardening', () => {
    test('1. rejects matching spooler ID when PagesPrinted is zero', () => {
      expect(hasMatchingPrintCompletionEvent(
        [{ JobId: '206', DocumentName: document, PrinterName: printer, PagesPrinted: 0 }],
        printer,
        document,
        206
      )).toBe(false);
      expect(hasMatchingPrintCompletionEvent(
        [{ JobId: '206', DocumentName: 'Print Document', PrinterName: printer, PagesPrinted: '0' }],
        printer,
        document,
        206
      )).toBe(false);
    });

    test('2. rejects events with missing PagesPrinted regardless of spooler ID', () => {
      expect(hasMatchingPrintCompletionEvent(
        [{ JobId: '206', DocumentName: document, PrinterName: printer }],
        printer,
        document,
        206
      )).toBe(false);
      expect(hasMatchingPrintCompletionEvent(
        [{ DocumentName: document, PrinterName: printer }],
        printer,
        document
      )).toBe(false);
    });

    test('3. rejects events with invalid or non-finite PagesPrinted regardless of spooler ID', () => {
      const invalidValues = [-1, -5, NaN, Infinity, -Infinity, 'abc', '', '   ', null, true, false, [1], {}];
      for (const badPages of invalidValues) {
        expect(hasMatchingPrintCompletionEvent(
          [{ JobId: '206', DocumentName: document, PrinterName: printer, PagesPrinted: badPages }],
          printer,
          document,
          206
        )).toBe(false);
        expect(hasMatchingPrintCompletionEvent(
          [{ DocumentName: document, PrinterName: printer, PagesPrinted: badPages }],
          printer,
          document
        )).toBe(false);
      }
    });

    test('4. rejects matching spooler ID when DocumentName is mismatched or empty', () => {
      expect(hasMatchingPrintCompletionEvent(
        [{ JobId: '206', DocumentName: 'other-customer.pdf', PrinterName: printer, PagesPrinted: 4 }],
        printer,
        document,
        206
      )).toBe(false);
      expect(hasMatchingPrintCompletionEvent(
        [{ JobId: '206', DocumentName: '', PrinterName: printer, PagesPrinted: 4 }],
        printer,
        document,
        206
      )).toBe(false);
      expect(hasMatchingPrintCompletionEvent(
        [{ JobId: '206', PrinterName: printer, PagesPrinted: 4 }],
        printer,
        document,
        206
      )).toBe(false);
    });

    test('5. accepts valid spooler ID, matching document name and positive PagesPrinted', () => {
      expect(hasMatchingPrintCompletionEvent(
        [{ JobId: ' 206 ', DocumentName: 'C:\\agent\\temp\\JOB-12345.PDF', PrinterName: printer, PagesPrinted: 3 }],
        printer,
        document,
        206
      )).toBe(true);
      expect(hasMatchingPrintCompletionEvent(
        [{ JobId: 206, DocumentName: document, PrinterName: printer, PagesPrinted: '2' }],
        printer,
        document,
        '206'
      )).toBe(true);
    });

    test('6. accepts missing expected spooler ID when document name and positive PagesPrinted are valid', () => {
      expect(hasMatchingPrintCompletionEvent(
        [{ DocumentName: document, PrinterName: printer, PagesPrinted: 5 }],
        printer,
        document,
        null
      )).toBe(true);
      expect(hasMatchingPrintCompletionEvent(
        [{ DocumentName: document, PrinterName: printer, PagesPrinted: 1 }],
        printer,
        document,
        ''
      )).toBe(true);
      expect(hasMatchingPrintCompletionEvent(
        [{ DocumentName: 'Print Document', PrinterName: printer, PagesPrinted: 5 }],
        printer,
        document,
        null
      )).toBe(false);
    });

    test('7. rejects generic or empty expected document names even when spooler ID matches', () => {
      const genericExpectedNames = ['Print Document', 'print document', 'Document', 'Untitled', 'Untitled Document', '   ', null];
      for (const expectedName of genericExpectedNames) {
        expect(hasMatchingPrintCompletionEvent(
          [{ JobId: '206', DocumentName: 'Print Document', PrinterName: printer, PagesPrinted: 5 }],
          printer,
          expectedName,
          206
        )).toBe(false);
        expect(hasMatchingPrintCompletionEvent(
          [{ JobId: '206', DocumentName: expectedName, PrinterName: printer, PagesPrinted: 5 }],
          printer,
          expectedName,
          206
        )).toBe(false);
      }
    });
  });
});
