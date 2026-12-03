// Worker-thread entry for PDF text extraction (see extract.ts). It imports nothing from the service: the file
// runs as the built pdf-worker.js, or as this source file from a source checkout.
import { parentPort, workerData } from 'node:worker_threads';

interface Input { bytes: Uint8Array; maxPages: number }
export type PdfWorkerReply = { kind: 'text'; text: string } | { kind: 'too_many_pages'; pages: number } | { kind: 'error'; message: string };

async function pdfText({ bytes, maxPages }: Input): Promise<PdfWorkerReply> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  // The bytes are this thread's own copy, so pdf.js may keep or transfer them.
  const task = pdfjs.getDocument({ data: bytes, disableFontFace: true, useSystemFonts: false, verbosity: 0 });
  try {
    const document = await task.promise;
    if (document.numPages > maxPages) return { kind: 'too_many_pages', pages: document.numPages };
    const pages: string[] = [];
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      const text = content.items.map(item => ('str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '')).join('').replace(/[ \t]+\n/g, '\n').trim();
      if (text) pages.push(`[Page ${number}]\n${text}`);
      page.cleanup();
    }
    return { kind: 'text', text: pages.join('\n\n') };
  } finally {
    await task.destroy();
  }
}

if (parentPort) {
  const port = parentPort;
  pdfText(workerData as Input).then(
    reply => port.postMessage(reply),
    (error: unknown) => port.postMessage({ kind: 'error', message: error instanceof Error ? error.message : String(error) } satisfies PdfWorkerReply),
  );
}
