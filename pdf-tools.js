import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { createWorker } from 'tesseract.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const PDF_MAX_PAGES = 10;
export const PDF_MAX_FILE_BYTES = 20 * 1024 * 1024;
export const PDF_SESSION_TTL_MS = 15 * 60 * 1000;
export const PDF_MIN_CONFIDENCE = 35;

const PDF_OCR_LANGS = 'uzb+rus+eng';
const PDF_TESS_LANG_PATH = path.join(__dirname, 'assets', 'tessdata');
const PDF_OCR_CACHE = path.join(os.tmpdir(), 'pdf-ocr-cache');
const PDF_FONT_REGULAR = path.join(__dirname, 'assets', 'fonts', 'NotoSans-Regular.ttf');

// OCR bir vaqtda bitta ishlasin: xotira tejaladi
let pdfOcrQueue = Promise.resolve();

// Rasm yoki rasm-fayldan fileId ni oladi; rasm bo'lmasa null
export function extractPdfImage(msg) {
  if (Array.isArray(msg.photo) && msg.photo.length) {
    const p = msg.photo[msg.photo.length - 1];
    if (p && p.file_id) return { fileId: p.file_id, kind: 'photo' };
  }
  const d = msg.document;
  if (!d || !d.file_id) return null;
  const mime = (d.mime_type || '').toLowerCase();
  if (!mime.startsWith('image/')) return null;
  if (!/^image\/(jpeg|jpg|png)$/.test(mime)) return { error: 'format' };
  if (d.file_size && d.file_size > PDF_MAX_FILE_BYTES) return { error: 'big' };
  return { fileId: d.file_id, kind: 'document' };
}

export function cleanOcrText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\f/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[ʻʼ‘’`´]/g, "'")
    .replace(/'{2,}/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function cleanPdfName(raw) {
  let n = String(raw || '').replace(/\.pdf\s*$/i, '');
  n = n.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  n = n.replace(/^\.+/, '').trim();
  if (n.length > 60) n = n.slice(0, 60).trim();
  return n;
}

export async function downloadTelegramFile(bot, fileId) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const link = await bot.getFileLink(fileId);
      const res = await fetch(link, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) throw new Error("bo'sh fayl");
      return buf;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 800));
    }
  }
  throw lastErr;
}

// OCR navbat bilan ishlaydi: har safar yangi worker ochiladi va ishdan keyin yopiladi
export function pdfOcr(buffer) {
  const run = async () => {
    fs.mkdirSync(PDF_OCR_CACHE, { recursive: true });
    const worker = await createWorker(PDF_OCR_LANGS, 1, {
      langPath: PDF_TESS_LANG_PATH,
      cachePath: PDF_OCR_CACHE,
      gzip: true,
      logger: () => {},
    });
    try {
      const { data } = await worker.recognize(buffer);
      return { text: cleanOcrText(data.text || ''), confidence: Number(data.confidence) || 0 };
    } finally {
      await worker.terminate().catch(() => {});
    }
  };
  const job = pdfOcrQueue.then(run, run);
  pdfOcrQueue = job.then(() => {}, () => {});
  return job;
}

// Rasmlarni har biri alohida A4 betga sig'dirib PDF yasaydi (mini ilova uchun)
export function buildImagePdf(images, title) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
        autoFirstPage: false,
        info: { Title: title || 'Hujjat', Creator: 'Rasmdan PDF' },
      });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      const pw = 595.28;
      const ph = 841.89;
      const pad = 18;
      for (const img of images) {
        doc.addPage({ size: 'A4', margin: 0 });
        const pic = doc.openImage(img.buf);
        const scale = Math.min((pw - 2 * pad) / pic.width, (ph - 2 * pad) / pic.height);
        const w = pic.width * scale;
        const h = pic.height * scale;
        doc.image(pic, (pw - w) / 2, (ph - h) / 2, { width: w, height: h });
      }
      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

// Har bir rasm matni alohida betga yoziladi; matn sig'masa PDF avtomatik keyingi betga o'tadi
export function buildPdf(pagesText, title) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 56, bottom: 56, left: 56, right: 56 },
        info: { Title: title, Creator: 'Rasmdan PDF' },
      });
      const chunks = [];
      doc.on('data', (c) => chunks.push(c));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
      doc.registerFont('pdf-regular', PDF_FONT_REGULAR);
      for (let i = 0; i < pagesText.length; i++) {
        if (i > 0) doc.addPage();
        doc.font('pdf-regular').fontSize(12).fillColor('#111111');
        doc.text(pagesText[i], 56, 56, { width: 595.28 - 112, align: 'left', lineGap: 5 });
      }
      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}
