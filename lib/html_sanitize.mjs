import { ProtocolError } from './wire.mjs';

const ATTACHMENT_DATA_URI = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/i;
const INLINE_IMAGE_DATA_URI = /^data:image\/(?:png|jpeg|gif|webp|svg\+xml)(?:;charset=[a-z0-9-]+)?(?:;base64)?,[A-Za-z0-9+/=%._~-]+$/i;
const FORBIDDEN_INPUT_KEYS = new Set(['path', 'file', 'filePath', 'file_path', 'url', 'uri', 'src', 'href']);
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

function decodeHtmlEntities(value) {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#([0-9]+);?/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&colon;/gi, ':')
    .replace(/&sol;/gi, '/')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'");
}

function normalizeUrlValue(raw) {
  // Strip ASCII control characters and surrounding whitespace (browsers ignore tabs/newlines inside schemes)
  return decodeHtmlEntities(raw).replace(/[\u0000-\u0020]+/g, '').trim();
}

export function validateImageDataUri(uri) {
  if (typeof uri !== 'string' || !uri) {
    throw new ProtocolError('Image attachment must be a data:image/(png|jpeg|gif|webp);base64,... URI');
  }
  if (Buffer.byteLength(uri) > MAX_ATTACHMENT_BYTES) {
    throw new ProtocolError('Image attachment exceeds maximum allowed size');
  }
  const match = ATTACHMENT_DATA_URI.exec(uri.trim());
  if (!match) {
    throw new ProtocolError('Only base64 data:image/(png|jpeg|gif|webp) attachments are allowed; external URLs and local file paths are rejected');
  }
  return { mediaType: match[1].toLowerCase(), base64: match[2], dataUri: uri.trim() };
}

function assertSafeResourceUrl(rawValue, context) {
  const normalized = normalizeUrlValue(rawValue);
  if (!normalized || normalized.startsWith('#')) return;

  if (/^data:/i.test(normalized)) {
    if (!INLINE_IMAGE_DATA_URI.test(normalized)) {
      throw new ProtocolError(`Disallowed data: URI in inline HTML (${context}); only inline data:image/* URIs are allowed`);
    }
    return;
  }

  if (/^(?:javascript|vbscript):/i.test(normalized)) {
    throw new ProtocolError(`Disallowed script URI in inline HTML (${context})`);
  }

  if (/^file:/i.test(normalized)) {
    throw new ProtocolError(`Local file:// URLs are forbidden in inline HTML (${context})`);
  }

  if (/^(?:https?:)?\/\//i.test(normalized)) {
    throw new ProtocolError(`External URLs are forbidden in inline HTML (${context}); use inline data: images only`);
  }

  // Reject local file paths (absolute, relative, Windows drive paths, or bare relative asset paths)
  if (/^(?:\/|\.{1,2}[\\/]|[a-zA-Z]:[\\/]|~\/)/.test(normalized) || !/^[a-z][a-z0-9+.-]*:/i.test(normalized)) {
    throw new ProtocolError(`Local file paths are forbidden in inline HTML (${context}); HTML must be self-contained with data: images only`);
  }

  throw new ProtocolError(`Unsupported URL scheme in inline HTML (${context})`);
}

function validateSrcset(rawValue) {
  // Split comma-separated candidates while preserving commas inside data: URIs
  const text = rawValue.trim();
  if (!text) return;
  let rest = text;
  while (rest.length > 0) {
    rest = rest.trimStart();
    if (!rest) break;
    if (/^data:/i.test(rest)) {
      // data: URI contains one comma separating header and payload; candidate ends at whitespace or next comma after payload
      const spaceIdx = rest.search(/\s/);
      const url = spaceIdx === -1 ? rest : rest.slice(0, spaceIdx);
      assertSafeResourceUrl(url, 'srcset');
      const commaAfter = spaceIdx === -1 ? -1 : rest.indexOf(',', spaceIdx);
      rest = commaAfter === -1 ? '' : rest.slice(commaAfter + 1);
    } else {
      const commaIdx = rest.indexOf(',');
      const candidate = (commaIdx === -1 ? rest : rest.slice(0, commaIdx)).trim();
      const url = candidate.split(/\s+/)[0];
      if (url) assertSafeResourceUrl(url, 'srcset');
      rest = commaIdx === -1 ? '' : rest.slice(commaIdx + 1);
    }
  }
}

export function validateInlineHtml(payload) {
  let html;
  if (typeof payload === 'string') {
    html = payload;
  } else if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    for (const key of Object.keys(payload)) {
      if (FORBIDDEN_INPUT_KEYS.has(key) && payload[key] !== undefined && payload[key] !== null) {
        throw new ProtocolError(`Inline HTML payload must not reference external or local '${key}'; pass inline 'html' only`);
      }
    }
    html = payload.html ?? payload.content;
  }

  if (typeof html !== 'string' || !html.trim()) {
    throw new ProtocolError('Inline HTML payload requires a non-empty inline html string');
  }
  if (Buffer.byteLength(html) > MAX_HTML_BYTES) {
    throw new ProtocolError('Inline HTML payload exceeds maximum allowed size');
  }

  // Strip HTML comments before attribute scanning so commented-out tags don't confuse parsers
  const stripped = html.replace(/<!--[\s\S]*?-->/g, '');

  // Check resource-loading attributes: src, poster, data, xlink:href, srcset
  const attrPattern = /\b(src|srcset|poster|data|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  for (const match of stripped.matchAll(attrPattern)) {
    const attrName = match[1].toLowerCase();
    const attrValue = match[2] ?? match[3] ?? match[4] ?? '';
    if (attrName === 'srcset') {
      validateSrcset(attrValue);
    } else {
      assertSafeResourceUrl(attrValue, attrName);
    }
  }

  // Check href on <link>, <base>, <image>, <use>, <feImage> (external/local resource loads)
  const tagHrefPattern = /<(link|base|image|use|feimage)\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  for (const match of stripped.matchAll(tagHrefPattern)) {
    const tagName = match[1].toLowerCase();
    const attrValue = match[2] ?? match[3] ?? match[4] ?? '';
    assertSafeResourceUrl(attrValue, `<${tagName} href>`);
  }

  // Check <a href> / <area href> for file://, local paths, and javascript:
  const anchorHrefPattern = /<(a|area)\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;
  for (const match of stripped.matchAll(anchorHrefPattern)) {
    const normalized = normalizeUrlValue(match[2] ?? match[3] ?? match[4] ?? '');
    if (/^(?:file:|javascript:|vbscript:)/i.test(normalized)) {
      throw new ProtocolError(`Disallowed href URI in inline HTML (<${match[1].toLowerCase()}>)`);
    }
    if (/^(?:\/|\.{1,2}[\\/]|[a-zA-Z]:[\\/]|~\/)/.test(normalized)) {
      throw new ProtocolError(`Local file paths are forbidden in inline HTML (<${match[1].toLowerCase()} href>)`);
    }
  }

  // Check CSS url(...) references (both in <style> blocks and style="..." attributes)
  const cssUrlPattern = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi;
  for (const match of stripped.matchAll(cssUrlPattern)) {
    const urlValue = match[1] ?? match[2] ?? match[3] ?? '';
    assertSafeResourceUrl(urlValue, 'CSS url()');
  }

  // Check CSS @import rules
  const cssImportPattern = /@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^\s;)]+))/gi;
  for (const match of stripped.matchAll(cssImportPattern)) {
    const urlValue = match[1] ?? match[2] ?? match[3] ?? '';
    assertSafeResourceUrl(urlValue, 'CSS @import');
  }

  return { ok: true, html };
}
