'use strict';

function normalizeDocumentName(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return value.trim().split(/[\\\\/]/).pop().toLowerCase();
}

function hasMatchingPrintCompletionEvent(events, printerName, expectedDocumentName, expectedSpoolerJobId = null) {
  if (!Array.isArray(events)) events = events ? [events] : [];
  if (typeof printerName !== 'string' || !printerName.trim()) return false;
  const expected = normalizeDocumentName(expectedDocumentName);
  const expectedJobId = expectedSpoolerJobId === null || expectedSpoolerJobId === undefined ? null : String(expectedSpoolerJobId).trim();
  if (!expectedJobId && (!expected || expected === 'print document')) return false;
  return events.some((event) => {
    if (!event || typeof event !== 'object') return false;
    const eventPrinter = typeof event.PrinterName === 'string' ? event.PrinterName.trim().toLowerCase() : '';
    if (eventPrinter !== printerName.trim().toLowerCase()) return false;
    if (expectedJobId) {
      const pagesPrinted = Number(event.PagesPrinted);
      return event.JobId !== undefined && String(event.JobId).trim() === expectedJobId && Number.isFinite(pagesPrinted) && pagesPrinted > 0;
    }
    return normalizeDocumentName(event.DocumentName) === expected;
  });
}

function buildPrintCompletionEventQueryCommand(startTime) {
  const encodedStart = Buffer.from(new Date(startTime).toISOString(), 'utf16le').toString('base64');
  return `$start = [DateTime]::Parse([System.Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encodedStart}'))).ToLocalTime(); $events = Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-PrintService/Operational'; Id = 307; StartTime = $start } -ErrorAction Stop; $result = @($events | ForEach-Object { [xml]$xml = $_.ToXml(); $jobNode = $xml.SelectSingleNode("//*[local-name()='DocumentPrinted']/*[local-name()='Param1']"); $documentNode = $xml.SelectSingleNode("//*[local-name()='DocumentPrinted']/*[local-name()='Param2']"); $printerNode = $xml.SelectSingleNode("//*[local-name()='DocumentPrinted']/*[local-name()='Param5']"); $pagesNode = $xml.SelectSingleNode("//*[local-name()='DocumentPrinted']/*[local-name()='Param8']"); [pscustomobject]@{ JobId = [string]$jobNode.InnerText; DocumentName = [string]$documentNode.InnerText; PrinterName = [string]$printerNode.InnerText; PagesPrinted = [int]$pagesNode.InnerText; TimeCreated = $_.TimeCreated.ToString('o') } }); if ($result.Count -gt 0) { $result | ConvertTo-Json -Compress }`;
}

module.exports = { normalizeDocumentName, hasMatchingPrintCompletionEvent, buildPrintCompletionEventQueryCommand };
