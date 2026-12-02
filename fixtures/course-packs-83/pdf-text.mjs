import { spawnSync } from 'node:child_process';

export const SCAN_TEXT_THRESHOLD = 20;

export function extractPdfPages(bytes) {
  const result = spawnSync('pdftotext', ['-layout', '-enc', 'UTF-8', '-', '-'], {
    input: bytes, encoding: 'utf8', timeout: 10_000, maxBuffer: 512_000,
    env: { PATH: process.env.PATH, LC_ALL: 'C' },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`pdftotext failed: ${result.stderr.trim()}`);
  const pages = result.stdout.split('\f');
  if (pages.pop() !== '' || !pages.length) throw new Error('Expected form feed-delimited PDF pages');
  return pages;
}

export function isScan(text) {
  return text.trim().length < SCAN_TEXT_THRESHOLD;
}
