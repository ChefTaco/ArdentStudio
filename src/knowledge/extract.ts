// Text for project knowledge. Markdown, text, CSV, JSON and SVG are read as UTF-8; PDF text
// comes from pdf.js (legacy build, no font loading) in a worker thread. DOCX waits for the canvas codec package.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { chunkHash, HIVEMEM_MAX_CHUNK_BYTES, HIVEMEM_MAX_CHUNKS, HIVEMEM_MAX_SYNC_BYTES, type KnowledgeChunk } from '../clients/hivemem.js';
import type { PdfWorkerReply } from './pdf-worker.js';

export type Extraction = { kind: 'text'; text: string } | { kind: 'unsupported'; reason: string };

const UTF8_TYPES = new Set(['text/markdown', 'text/plain', 'text/csv', 'application/json', 'image/svg+xml']);

/** Limits of PDF text extraction. Ordinary documents are far below each. */
export const PDF_MAX_PAGES = 5_000;
export const PDF_TIMEOUT_MS = 120_000;
export const PDF_MAX_HEAP_MB = 512;
export interface PdfLimits { maxPages?: number; timeoutMs?: number; maxHeapMb?: number }

// The built worker next to this file, or its source when the service runs from a source checkout (tests).
const PDF_WORKER = (() => {
  const built = new URL('./pdf-worker.js', import.meta.url);
  return existsSync(fileURLToPath(built)) ? built : new URL('./pdf-worker.ts', import.meta.url);
})();

export async function extractText(mime: string, bytes: Uint8Array, limits: PdfLimits = {}): Promise<Extraction> {
  if (UTF8_TYPES.has(mime)) {
    try {
      return { kind: 'text', text: new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^﻿/, '') };
    } catch {
      return { kind: 'unsupported', reason: 'The file is not valid UTF-8 text' };
    }
  }
  if (mime === 'application/pdf') return pdfText(bytes, limits);
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    return { kind: 'unsupported', reason: 'DOCX text extraction is not available yet; the file is stored and can be downloaded' };
  }
  return { kind: 'unsupported', reason: 'This file type is stored but has no text to index' };
}

/**
 * PDF text, extracted in a worker thread so a hostile or huge file cannot hold the service: the thread has its own
 * heap limit, a page limit and a deadline, and is stopped when it passes one. A PDF beyond a limit is stored and
 * reported as not indexable (not retried); a PDF pdf.js cannot read fails as before.
 */
async function pdfText(bytes: Uint8Array, limits: PdfLimits): Promise<Extraction> {
  const maxPages = limits.maxPages ?? PDF_MAX_PAGES;
  const timeoutMs = limits.timeoutMs ?? PDF_TIMEOUT_MS;
  // The worker gets its own copy: the caller's buffer stays usable.
  const copy = Uint8Array.from(bytes);
  const worker = new Worker(PDF_WORKER, {
    workerData: { bytes: copy, maxPages }, transferList: [copy.buffer],
    resourceLimits: { maxOldGenerationSizeMb: limits.maxHeapMb ?? PDF_MAX_HEAP_MB, maxYoungGenerationSizeMb: 64, stackSizeMb: 4 },
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const reply = await new Promise<PdfWorkerReply | { kind: 'timeout' } | { kind: 'memory' }>((resolve, reject) => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs);
      worker.once('message', (message: PdfWorkerReply) => resolve(message));
      worker.once('error', (error: Error & { code?: string }) => {
        if (error.code === 'ERR_WORKER_OUT_OF_MEMORY') resolve({ kind: 'memory' });
        else reject(error);
      });
      worker.once('exit', code => reject(new Error(`PDF text extraction stopped unexpectedly (exit ${code})`)));
    });
    switch (reply.kind) {
      case 'text': return { kind: 'text', text: reply.text };
      case 'too_many_pages': return { kind: 'unsupported', reason: `The PDF has ${reply.pages} pages; text is indexed for PDFs of up to ${maxPages} pages. The file is stored and can be downloaded` };
      case 'timeout': return { kind: 'unsupported', reason: `Reading the PDF's text took longer than ${Math.round(timeoutMs / 1000)} seconds, so it is not indexed. The file is stored and can be downloaded` };
      case 'memory': return { kind: 'unsupported', reason: 'Reading the PDF\'s text needs more memory than text extraction may use, so it is not indexed. The file is stored and can be downloaded' };
      default: throw new Error(reply.message);
    }
  } finally {
    clearTimeout(timer);
    worker.removeAllListeners();
    worker.on('error', () => undefined);
    await worker.terminate();
  }
}

export class KnowledgeTooLargeError extends Error {
  override name = 'KnowledgeTooLargeError';
}

/**
 * Split text into HiveMem source chunks along Markdown headings and paragraphs. Keys are
 * positional (c0001, …) so an edit supersedes the chunks that changed and retires the rest.
 */
export function chunkText(text: string, maxChars = 4_000): KnowledgeChunk[] {
  const blocks = text.replace(/\r\n?/g, '\n').split(/\n{2,}/).map(block => block.trim()).filter(Boolean);
  const chunks: Array<{ heading: string | null; content: string }> = [];
  let heading: string | null = null;
  let current = '';
  const flush = () => { if (current.trim()) chunks.push({ heading, content: current.trim() }); current = ''; };
  for (const block of blocks) {
    const match = /^#{1,6}\s+(.+)$/m.exec(block.split('\n')[0] ?? '');
    if (match) { flush(); heading = match[1]!.trim().slice(0, 200); }
    for (let start = 0; start < block.length; start += maxChars) {
      const piece = block.slice(start, start + maxChars);
      if (current && current.length + piece.length + 2 > maxChars) flush();
      current = current ? `${current}\n\n${piece}` : piece;
    }
  }
  flush();
  if (chunks.length > HIVEMEM_MAX_CHUNKS) throw new KnowledgeTooLargeError(`The text needs ${chunks.length} chunks; HiveMem accepts at most ${HIVEMEM_MAX_CHUNKS} per source`);
  let total = 0;
  return chunks.map((chunk, index) => {
    const bytes = Buffer.byteLength(chunk.content);
    if (bytes > HIVEMEM_MAX_CHUNK_BYTES) throw new KnowledgeTooLargeError('A chunk exceeds the HiveMem chunk limit');
    total += bytes;
    if (total > HIVEMEM_MAX_SYNC_BYTES) throw new KnowledgeTooLargeError('The text exceeds the 4 MiB HiveMem source limit');
    return { chunk_key: `c${String(index + 1).padStart(4, '0')}`, content: chunk.content, content_hash: chunkHash(chunk.content), heading: chunk.heading };
  });
}
