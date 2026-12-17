import { closeSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { extname, isAbsolute, join, resolve, sep } from 'node:path';
import { inflateRawSync, inflateSync } from 'node:zlib';

const DEFAULT_MAX_TEXT_FILE_BYTES = 256 * 1024;
const DEFAULT_MAX_BINARY_FILE_BYTES = 192 * 1024;
const DEFAULT_MAX_TOTAL_INLINE_CHARS = 512 * 1024;
const MIN_TRUNCATED_TEXT_BYTES = 4096;

const ATTACHED_FILE_LINE_RE = /^\[Attached file "([^"\r\n]+)" is saved at: ([^\r\n\]]+)\][ \t]*$/gm;
const T3_CONTEXT_BLOCK_RE = /<t3_context\b[^>]*>([\s\S]*?)<\/t3_context>/g;
const T3_FILE_CONTEXT_RE = /<context\b[^>]*\bkind="file"[^>]*>([\s\S]*?)<\/context>/g;

function escapeAttr(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function parseT3FileContextMetadata(text) {
  const byName = new Map();
  const byAttachmentId = new Map();

  for (const ctxMatch of text.matchAll(T3_CONTEXT_BLOCK_RE)) {
    const inner = ctxMatch[1];
    for (const fileMatch of inner.matchAll(T3_FILE_CONTEXT_RE)) {
      const meta = {};
      for (const rawLine of fileMatch[1].split(/\r?\n/)) {
        const idx = rawLine.indexOf(':');
        if (idx <= 0) continue;
        const key = rawLine.slice(0, idx).trim();
        const val = rawLine.slice(idx + 1).trim();
        if (key && val) meta[key] = val;
      }
      if (meta.name) byName.set(meta.name, meta);
      if (meta.attachmentId) byAttachmentId.set(meta.attachmentId, meta);
    }
  }
  return { byName, byAttachmentId };
}

function resolveContainedAttachmentPath(rawPath, realAttachmentsRoot) {
  if (!realAttachmentsRoot || typeof rawPath !== 'string' || !isAbsolute(rawPath)) {
    return null;
  }
  let lstat;
  try {
    lstat = lstatSync(rawPath);
  } catch {
    return null;
  }
  if (!lstat.isFile()) {
    return null;
  }
  let realTarget;
  try {
    realTarget = realpathSync(rawPath);
  } catch {
    return null;
  }
  const prefix = realAttachmentsRoot.endsWith(sep) ? realAttachmentsRoot : `${realAttachmentsRoot}${sep}`;
  if (!realTarget.startsWith(prefix)) {
    return null;
  }
  return { realPath: realTarget, sizeBytes: lstat.size };
}

function readBoundedFile(filePath, maxBytes) {
  const fd = openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxBytes);
    let offset = 0;
    while (offset < maxBytes) {
      const n = readSync(fd, buffer, offset, maxBytes - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function isPdfBuffer(buf, filename, mimeType) {
  if (typeof mimeType === 'string' && mimeType.toLowerCase().split(';')[0].trim() === 'application/pdf') {
    return true;
  }
  if (extname(filename).toLowerCase() === '.pdf') {
    return true;
  }
  return buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-';
}

const PE_MAGIC = Buffer.from([0x4d, 0x5a]);
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03]);
const ZIP_EMPTY_MAGIC = Buffer.from([0x50, 0x4b, 0x05]);
const ZIP_SPANNED_MAGIC = Buffer.from([0x50, 0x4b, 0x07]);
const GZIP_MAGIC = Buffer.from([0x1f, 0x8b]);
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);
const BINARY_MAGIC_PREFIXES = [
  PE_MAGIC,
  ELF_MAGIC,
  ZIP_MAGIC,
  ZIP_EMPTY_MAGIC,
  ZIP_SPANNED_MAGIC,
  GZIP_MAGIC,
  PNG_MAGIC,
  JPEG_MAGIC,
];

function hasBinaryMagic(buf) {
  return BINARY_MAGIC_PREFIXES.some((sig) => buf.subarray(0, sig.length).equals(sig));
}

function tryDecodeUtf8Text(buf) {
  if (buf.length === 0) return '';
  if (hasBinaryMagic(buf)) return null;
  if (buf.includes(0x00)) return null;

  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return null;
  }

  let controlCount = 0;
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    const b = buf[i];
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c) {
      controlCount += 1;
    }
  }
  if (sampleLen > 0 && controlCount / sampleLen > 0.05) {
    return null;
  }
  return text;
}

function unescapePdfLiteralString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= raw.length) break;
    const esc = raw[i];
    if (esc === 'n') out += '\n';
    else if (esc === 'r') out += '\r';
    else if (esc === 't') out += '\t';
    else if (esc === 'b') out += '\b';
    else if (esc === 'f') out += '\f';
    else if (esc === '(' || esc === ')' || esc === '\\') out += esc;
    else if (esc === '\r') {
      if (raw[i + 1] === '\n') i += 1;
    } else if (esc === '\n') {
    } else if (esc >= '0' && esc <= '7') {
      let oct = esc;
      for (let j = 0; j < 2 && i + 1 < raw.length && raw[i + 1] >= '0' && raw[i + 1] <= '7'; j += 1) {
        i += 1;
        oct += raw[i];
      }
      out += String.fromCharCode(parseInt(oct, 8) & 0xff);
    } else {
      out += esc;
    }
  }
  return out;
}

function decodePdfHexString(hex) {
  const clean = hex.replace(/\s+/g, '');
  if (!clean || !/^[0-9a-fA-F]+$/.test(clean)) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const bytes = Buffer.from(padded, 'hex');
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < bytes.length; i += 2) {
      out += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
    }
    return out;
  }
  return bytes.toString('latin1');
}

function extractTextFromPdfContentStream(streamText) {
  const chunks = [];
  let i = 0;
  const len = streamText.length;

  const readLiteralString = () => {
    i += 1;
    let depth = 1;
    const start = i;
    while (i < len && depth > 0) {
      const ch = streamText[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      i += 1;
    }
    return unescapePdfLiteralString(streamText.slice(start, Math.max(start, i - 1)));
  };

  const readHexString = () => {
    i += 1;
    const start = i;
    while (i < len && streamText[i] !== '>') i += 1;
    const raw = streamText.slice(start, i);
    if (i < len) i += 1;
    return decodePdfHexString(raw);
  };

  while (i < len) {
    const ch = streamText[i];
    if (ch === '(') {
      const str = readLiteralString();
      let j = i;
      while (j < len && /\s/.test(streamText[j])) j += 1;
      if (streamText.startsWith('Tj', j) || streamText[j] === "'" || streamText[j] === '"') {
        if (str) chunks.push(str);
      }
      continue;
    }
    if (ch === '<' && streamText[i + 1] !== '<') {
      const str = readHexString();
      let j = i;
      while (j < len && /\s/.test(streamText[j])) j += 1;
      if (streamText.startsWith('Tj', j)) {
        if (str) chunks.push(str);
      }
      continue;
    }
    if (ch === '[') {
      i += 1;
      const parts = [];
      while (i < len && streamText[i] !== ']') {
        if (streamText[i] === '(') {
          parts.push(readLiteralString());
        } else if (streamText[i] === '<' && streamText[i + 1] !== '<') {
          parts.push(readHexString());
        } else if (/[-\d.]/.test(streamText[i])) {
          const numStart = i;
          while (i < len && /[-\d.]/.test(streamText[i])) i += 1;
          const num = Number(streamText.slice(numStart, i));
          if (Number.isFinite(num) && num < -120) parts.push(' ');
        } else {
          i += 1;
        }
      }
      if (i < len && streamText[i] === ']') i += 1;
      let j = i;
      while (j < len && /\s/.test(streamText[j])) j += 1;
      if (streamText.startsWith('TJ', j)) {
        const joined = parts.join('');
        if (joined) chunks.push(joined);
      }
      continue;
    }
    i += 1;
  }

  return chunks
    .join('\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractPdfText(pdfBuffer) {
  const latin1 = pdfBuffer.toString('latin1');
  const extractedParts = [];
  let cursor = 0;

  while (cursor < latin1.length) {
    const streamIdx = latin1.indexOf('stream', cursor);
    if (streamIdx < 0) break;
    let dataStart = streamIdx + 6;
    if (latin1[dataStart] === '\r' && latin1[dataStart + 1] === '\n') dataStart += 2;
    else if (latin1[dataStart] === '\n' || latin1[dataStart] === '\r') dataStart += 1;
    else {
      cursor = dataStart;
      continue;
    }

    const endIdx = latin1.indexOf('endstream', dataStart);
    if (endIdx < 0) break;

    const headerSlice = latin1.slice(Math.max(0, streamIdx - 512), streamIdx);
    const isFlate = /\/FlateDecode\b/.test(headerSlice);
    let rawStream = pdfBuffer.subarray(dataStart, endIdx);
    while (rawStream.length > 0 && (rawStream[rawStream.length - 1] === 0x0a || rawStream[rawStream.length - 1] === 0x0d)) {
      rawStream = rawStream.subarray(0, rawStream.length - 1);
    }

    let decoded = rawStream;
    if (isFlate) {
      try {
        decoded = inflateSync(rawStream);
      } catch {
        try {
          decoded = inflateRawSync(rawStream);
        } catch {
          decoded = null;
        }
      }
    }

    if (decoded && decoded.length > 0) {
      const text = extractTextFromPdfContentStream(decoded.toString('latin1'));
      if (text) extractedParts.push(text);
    }

    cursor = endIdx + 9;
  }

  return extractedParts.join('\n\n').trim();
}

export function formatInlineTextAttachment({
  filename = 'attachment.txt',
  mimeType = 'text/plain',
  text = '',
  maxTextFileBytes = DEFAULT_MAX_TEXT_FILE_BYTES,
} = {}) {
  const safeName = typeof filename === 'string' && filename.trim() ? filename.trim() : 'attachment.txt';
  const safeMime = typeof mimeType === 'string' && mimeType.trim() ? mimeType.trim() : 'text/plain';
  const raw = typeof text === 'string' ? text : '';
  const sizeBytes = Buffer.byteLength(raw, 'utf8');
  const baseAttrs = `name="${escapeAttr(safeName)}" mimeType="${escapeAttr(safeMime)}" sizeBytes="${sizeBytes}" source="t3_attachment"`;
  const truncated = raw.length > maxTextFileBytes;
  const body = truncated ? raw.slice(0, maxTextFileBytes) : raw;
  const truncAttr = truncated ? ' truncated="true"' : '';
  const truncNote = truncated
    ? `\n[Truncated: showing first ${body.length} of ${sizeBytes} bytes]`
    : '';
  return `<attached_file ${baseAttrs} encoding="utf-8"${truncAttr}>\nNote: The T3 host path is not accessible in the remote sandbox. File contents are provided inline below.\n<content>\n${body}${truncNote}\n</content>\n</attached_file>`;
}

export function inlineT3AttachmentFilePath(rawPath, { filename = 'attachment', mimeType = 'application/octet-stream', ...options } = {}) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const safeName = typeof filename === 'string' && filename.trim() ? filename.trim() : 'attachment';
  const safeMime = typeof mimeType === 'string' && mimeType.trim() ? mimeType.trim() : 'application/octet-stream';
  const synthetic = `<t3_context version="1">\n<context kind="file" id="acp_resource_link">\nname: ${safeName}\nmimeType: ${safeMime}\n</context>\n</t3_context>\n[Attached file "${safeName}" is saved at: ${rawPath.trim()}]`;
  const rendered = inlineT3FileAttachments(synthetic, options);
  const start = rendered.indexOf('<attached_file ');
  if (start === -1) return null;
  return rendered.slice(start);
}

export function inlineT3FileAttachments(text, options = {}) {
  if (typeof text !== 'string' || !text.includes('[Attached file "')) {
    return text;
  }

  const t3Home = options.t3Home ?? process.env.T3CODE_HOME ?? process.env.HOME;
  if (!t3Home || !isAbsolute(t3Home)) {
    return text;
  }

  const attachmentsDir = resolve(t3Home, 'userdata', 'attachments');
  let realAttachmentsRoot;
  try {
    realAttachmentsRoot = realpathSync(attachmentsDir);
  } catch {
    return text;
  }

  const maxTextFileBytes = options.maxTextFileBytes ?? DEFAULT_MAX_TEXT_FILE_BYTES;
  const maxBinaryFileBytes = options.maxBinaryFileBytes ?? DEFAULT_MAX_BINARY_FILE_BYTES;
  let remainingBudget = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_INLINE_CHARS;

  const metadata = parseT3FileContextMetadata(text);
  const maxReadBytes = Math.max(maxTextFileBytes, maxBinaryFileBytes);

  return text.replace(ATTACHED_FILE_LINE_RE, (fullMatch, filename, rawPath) => {
    const resolved = resolveContainedAttachmentPath(rawPath.trim(), realAttachmentsRoot);
    if (!resolved) {
      return fullMatch;
    }

    const meta = metadata.byName.get(filename);
    const mimeType = meta?.mimeType ?? 'application/octet-stream';
    const sizeBytes = resolved.sizeBytes;
    const baseAttrs = `name="${escapeAttr(filename)}" mimeType="${escapeAttr(mimeType)}" sizeBytes="${sizeBytes}" source="t3_attachment"`;

    let sample;
    try {
      sample = readBoundedFile(resolved.realPath, Math.min(sizeBytes, maxReadBytes));
    } catch {
      return `<attached_file ${baseAttrs} status="unreadable">\nUnable to read attachment from T3 host store.\n</attached_file>`;
    }

    if (isPdfBuffer(sample, filename, mimeType)) {
      const pdfText = sizeBytes <= maxReadBytes ? extractPdfText(sample) : '';
      const sections = [
        'Note: The T3 host path is not accessible in the remote sandbox. File contents are provided inline below.',
      ];
      let includedAny = false;

      if (pdfText && remainingBudget >= MIN_TRUNCATED_TEXT_BYTES) {
        const cap = Math.min(maxTextFileBytes, remainingBudget);
        const clipped = pdfText.length > cap ? `${pdfText.slice(0, cap)}\n[Truncated extracted PDF text]` : pdfText;
        remainingBudget = Math.max(0, remainingBudget - clipped.length);
        sections.push(`<extracted_text>\n${clipped}\n</extracted_text>`);
        includedAny = true;
      }

      if (sizeBytes <= maxBinaryFileBytes) {
        const b64 = sample.toString('base64');
        if (b64.length <= remainingBudget) {
          remainingBudget = Math.max(0, remainingBudget - b64.length);
          sections.push(`<base64_content>\n${b64}\n</base64_content>`);
          includedAny = true;
        }
      }

      if (!includedAny) {
        return `<attached_file ${baseAttrs} status="too_large">\nPDF file (${sizeBytes} bytes) exceeds the remote sandbox inline attachment limit (${Math.floor(maxBinaryFileBytes / 1024)} KiB) and no text could be extracted within budget.\n</attached_file>`;
      }
      return `<attached_file ${baseAttrs}>\n${sections.join('\n')}\n</attached_file>`;
    }

    const decodedText = tryDecodeUtf8Text(sample);
    if (decodedText !== null) {
      if (remainingBudget < MIN_TRUNCATED_TEXT_BYTES && decodedText.length > remainingBudget) {
        return `<attached_file ${baseAttrs} encoding="utf-8" status="too_large">\nText file (${sizeBytes} bytes) exceeds the remaining remote sandbox inline attachment budget.\n</attached_file>`;
      }
      const truncated = sizeBytes > sample.length || decodedText.length > remainingBudget;
      const cap = Math.min(maxTextFileBytes, remainingBudget);
      const body = decodedText.length > cap ? decodedText.slice(0, cap) : decodedText;
      remainingBudget = Math.max(0, remainingBudget - body.length);
      const truncAttr = truncated ? ' truncated="true"' : '';
      const truncNote = truncated
        ? `\n[Truncated: showing first ${body.length} of ${sizeBytes} bytes]`
        : '';
      return `<attached_file ${baseAttrs} encoding="utf-8"${truncAttr}>\nNote: The T3 host path is not accessible in the remote sandbox. File contents are provided inline below.\n<content>\n${body}${truncNote}\n</content>\n</attached_file>`;
    }

    if (sizeBytes <= maxBinaryFileBytes) {
      const b64 = sample.toString('base64');
      if (b64.length <= remainingBudget) {
        remainingBudget = Math.max(0, remainingBudget - b64.length);
        return `<attached_file ${baseAttrs} encoding="base64">\nNote: The T3 host path is not accessible in the remote sandbox. Binary file contents are provided as base64 below (decode with \`base64 -d\` if needed).\n<base64_content>\n${b64}\n</base64_content>\n</attached_file>`;
      }
    }

    return `<attached_file ${baseAttrs} status="too_large">\nBinary file (${sizeBytes} bytes) exceeds the remote sandbox inline attachment limit (${Math.floor(maxBinaryFileBytes / 1024)} KiB) and cannot be transferred to the remote sandbox.\n</attached_file>`;
  });
}
