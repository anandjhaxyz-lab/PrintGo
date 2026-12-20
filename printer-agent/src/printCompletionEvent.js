'use strict';

const GENERIC_DOCUMENT_NAMES = new Set([
  'print document',
  'document',
  'untitled',
  'untitled document'
]);

function normalizeDocumentName(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return value.trim().split(/[\\\\/]/).pop().toLowerCase();
}

function isGenericDocumentName(normalizedName) {
  return !normalizedName || GENERIC_DOCUMENT_NAMES.has(normalizedName);
}

function hasPositivePagesPrinted(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return false;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0;
  }
  return false;
}

function hasMatchingPrintCompletionEvent(events, printerName, expectedDocumentName, expectedSpoolerJobId = null) {
  if (!Array.isArray(events)) events = events ? [events] : [];
  if (typeof printerName !== 'string' || !printerName.trim()) return false;

  const expectedPrinter = printerName.trim().toLowerCase();
  const expected = normalizeDocumentName(expectedDocumentName);
  if (isGenericDocumentName(expected)) return false;

  const expectedJobId =
    expectedSpoolerJobId === null || expectedSpoolerJobId === undefined
      ? null
      : (String(expectedSpoolerJobId).trim() || null);

  return events.some((event) => {
    if (!event || typeof event !== 'object') return false;
    const eventPrinter = typeof event.PrinterName === 'string' ? event.PrinterName.trim().toLowerCase() : '';
    if (eventPrinter !== expectedPrinter) return false;
    if (!hasPositivePagesPrinted(event.PagesPrinted)) return false;

    const eventDocument = normalizeDocumentName(event.DocumentName);
    if (!eventDocument) return false;

    if (expectedJobId) {
      if (event.JobId === undefined || event.JobId === null) return false;
      if (String(event.JobId).trim() !== expectedJobId) return false;
      return eventDocument === expected || isGenericDocumentName(eventDocument);
    }

    return eventDocument === expected;
  });
}

function buildPrintCompletionEventQueryCommand(startTime) {
  const encodedStart = Buffer.from(new Date(startTime).toISOString(), 'utf16le').toString('base64');
  return `$start = [DateTime]::Parse([System.Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodedStart}'))).ToLocalTime(); $events = Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-PrintService/Operational'; Id = 307; StartTime = $start } -ErrorAction Stop; $result = @($events | ForEach-Object { [xml]$xml = $_.ToXml(); $jobNode = $xml.SelectSingleNode("//*[local-name()='DocumentPrinted']/*[local-name()='Param1']"); $documentNode = $xml.SelectSingleNode("//*[local-name()='DocumentPrinted']/*[local-name()='Param2']"); $printerNode = $xml.SelectSingleNode("//*[local-name()='DocumentPrinted']/*[local-name()='Param5']"); $pagesNode = $xml.SelectSingleNode("//*[local-name()='DocumentPrinted']/*[local-name()='Param8']"); [pscustomobject]@{ JobId = [string]$jobNode.InnerText; DocumentName = [string]$documentNode.InnerText; PrinterName = [string]$printerNode.InnerText; PagesPrinted = [int]$pagesNode.InnerText; TimeCreated = $_.TimeCreated.ToString('o') } }); if ($result.Count -gt 0) { $result | ConvertTo-Json -Compress }`;
}

module.exports = { normalizeDocumentName, hasMatchingPrintCompletionEvent, buildPrintCompletionEventQueryCommand };
