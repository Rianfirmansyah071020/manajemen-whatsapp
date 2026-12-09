/**
 * Bidirectional WhatsApp Markdown <-> Safe Editor HTML converter,
 * smart paste sanitizer, and rich bubble preview renderer.
 * Pure, dependency-free, and safe for both Browser and Node.js test environments.
 */

const BLOCK_CODE_FENCE_RE = /^```([^\n]*)$/;
const QUOTE_LINE_RE = /^>\s?(.*)$/;
const BULLET_LINE_RE = /^(?:[-*]|\u2022)\s+(.*)$/;
const NUMBERED_LINE_RE = /^\d+\.\s+(.*)$/;

export function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeNewlines(raw) {
  return String(raw ?? '').replace(/\r\n?/g, '\n');
}

const WORD_CHAR_RE = /^[\p{L}\p{N}]/u;

function readPrevChar(str, idx) {
  if (idx <= 0) return '';
  const code = str.charCodeAt(idx - 1);
  if (code >= 0xdc00 && code <= 0xdfff && idx >= 2) {
    return str.slice(idx - 2, idx);
  }
  return str[idx - 1];
}

function readNextChar(str, idx) {
  if (idx + 1 >= str.length) return '';
  const cp = str.codePointAt(idx + 1);
  return cp === undefined ? '' : String.fromCodePoint(cp);
}

function isBoundaryBefore(ch) {
  if (!ch) return true;
  return !WORD_CHAR_RE.test(ch);
}

function isBoundaryAfter(ch) {
  if (!ch) return true;
  return !WORD_CHAR_RE.test(ch);
}

/**
 * Finds the earliest valid WhatsApp inline delimiter pair (*, _, ~) in `str`
 * while respecting WhatsApp word-boundary rules and skipping placeholder tokens.
 */
function findNextInlineDelimiter(str) {
  const markers = [
    { ch: '*', tag: 'strong' },
    { ch: '_', tag: 'em' },
    { ch: '~', tag: 'del' },
  ];

  let best = null;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    const spec = markers.find((m) => m.ch === ch);
    if (!spec) continue;
    const prev = readPrevChar(str, i);
    const next = readNextChar(str, i);
    if (!isBoundaryBefore(prev)) continue;
    if (!next || /\s/.test(next) || next === ch) continue;

    // Locate matching closing marker on the same line.
    for (let j = i + 1; j < str.length; j += 1) {
      if (str[j] !== ch) continue;
      const beforeClose = readPrevChar(str, j);
      const afterClose = readNextChar(str, j);
      if (!beforeClose || /\s/.test(beforeClose)) continue;
      if (!isBoundaryAfter(afterClose)) continue;
      const inner = str.slice(i + 1, j);
      if (!inner || inner.includes('\n')) continue;
      if (!best || i < best.start) {
        best = { start: i, end: j + 1, inner, tag: spec.tag };
      }
      break;
    }
  }
  return best;
}

/**
 * Parses inline WhatsApp formatting (`code`, *bold*, _italic_, ~strike~)
 * while protecting {{variables}}, {spintax|options}, `inline code`, and URLs.
 */
export function parseInlineWhatsApp(rawLine) {
  const line = String(rawLine ?? '');
  if (!line) return '';

  const tokens = [];
  const stashToken = (html) => {
    const idx = tokens.length;
    tokens.push(html);
    return `\uE200T${idx}\uE201`;
  };

  let shielded = line;
  // 1. Inline triple-backtick or single-backtick code spans.
  shielded = shielded.replace(/```([^`\n]+)```/g, (_m, code) =>
    stashToken(`<code>${escapeHtml(code)}</code>`)
  );
  shielded = shielded.replace(/`([^`\n]+)`/g, (_m, code) =>
    stashToken(`<code>${escapeHtml(code)}</code>`)
  );
  // 2. Dynamic variables {{var}} / {{var|fallback}} (must not parse internal underscores).
  shielded = shielded.replace(/\{\{[^{}\n]+\}\}/g, (m) => stashToken(escapeHtml(m)));
  // 3. Spintax {a|b}.
  shielded = shielded.replace(/\{[^{}\n]+\|[^{}\n]*\}/g, (m) => stashToken(escapeHtml(m)));
  // 4. URLs (http/https) so underscores or tildes in URLs remain untouched.
  shielded = shielded.replace(/https?:\/\/[^\s<>]+/gi, (url) => stashToken(escapeHtml(url)));

  const restoreEscaped = (chunk) =>
    escapeHtml(chunk).replace(/\uE200T(\d+)\uE201/g, (_m, idxStr) => tokens[Number(idxStr)] ?? '');

  const renderSegment = (seg) => {
    let cursor = 0;
    let html = '';
    while (cursor < seg.length) {
      const rest = seg.slice(cursor);
      const match = findNextInlineDelimiter(rest);
      if (!match) {
        html += restoreEscaped(rest);
        break;
      }
      if (match.start > 0) {
        html += restoreEscaped(rest.slice(0, match.start));
      }
      html += `<${match.tag}>${renderSegment(match.inner)}</${match.tag}>`;
      cursor += match.end;
    }
    return html;
  };

  return renderSegment(shielded);
}

function splitMarkdownBlocks(rawText) {
  const lines = normalizeNewlines(rawText).split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Multi-line fenced code block ``` ... ```
    const fenceMatch = line.match(BLOCK_CODE_FENCE_RE);
    if (fenceMatch) {
      const restOfFirst = fenceMatch[1] || '';
      const inlineFenceClose = restOfFirst.endsWith('```') && restOfFirst.length >= 3;
      if (inlineFenceClose) {
        blocks.push({ type: 'codeblock', content: restOfFirst.slice(0, -3) });
        i += 1;
        continue;
      }
      let endIdx = -1;
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() === '```' || lines[j].endsWith('```')) {
          endIdx = j;
          break;
        }
      }
      if (endIdx !== -1) {
        const innerLines = [];
        if (restOfFirst) innerLines.push(restOfFirst);
        for (let k = i + 1; k < endIdx; k += 1) {
          innerLines.push(lines[k]);
        }
        const closingLine = lines[endIdx];
        if (closingLine.trim() !== '```') {
          innerLines.push(closingLine.slice(0, -3));
        }
        blocks.push({ type: 'codeblock', content: innerLines.join('\n') });
        i = endIdx + 1;
        continue;
      }
    }

    // Blockquote lines (> ...)
    if (QUOTE_LINE_RE.test(line)) {
      const quoteLines = [];
      while (i < lines.length && QUOTE_LINE_RE.test(lines[i])) {
        const m = lines[i].match(QUOTE_LINE_RE);
        quoteLines.push(m ? m[1] : '');
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // Bullet list lines (- item or * item)
    if (BULLET_LINE_RE.test(line)) {
      const items = [];
      while (i < lines.length && BULLET_LINE_RE.test(lines[i])) {
        const m = lines[i].match(BULLET_LINE_RE);
        items.push(m ? m[1] : '');
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // Numbered list lines (1. item)
    if (NUMBERED_LINE_RE.test(line)) {
      const items = [];
      while (i < lines.length && NUMBERED_LINE_RE.test(lines[i])) {
        const m = lines[i].match(NUMBERED_LINE_RE);
        items.push(m ? m[1] : '');
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    blocks.push({ type: 'paragraph', line });
    i += 1;
  }

  return blocks;
}

/**
 * Converts raw WhatsApp Markdown text into safe HTML suitable for a contenteditable editor.
 * Returns '' for an empty string so CSS `:empty::before` placeholders work cleanly.
 */
export function whatsappToEditorHtml(rawText, { variantAware = false } = {}) {
  const normalized = normalizeNewlines(rawText);
  if (!normalized) return '';

  const blocks = splitMarkdownBlocks(normalized);
  return blocks
    .map((b) => {
      if (b.type === 'codeblock') {
        return `<pre data-wa-block="code"><code>${escapeHtml(b.content)}</code></pre>`;
      }
      if (b.type === 'blockquote') {
        const inner = b.lines.map((l) => (l ? parseInlineWhatsApp(l) : '<br>')).join('<br>');
        return `<blockquote>${inner || '<br>'}</blockquote>`;
      }
      if (b.type === 'ul') {
        return `<ul>${b.items.map((item) => `<li>${item ? parseInlineWhatsApp(item) : '<br>'}</li>`).join('')}</ul>`;
      }
      if (b.type === 'ol') {
        return `<ol>${b.items.map((item) => `<li>${item ? parseInlineWhatsApp(item) : '<br>'}</li>`).join('')}</ol>`;
      }
      if (variantAware && b.line.trim() === '---') {
        return '<p data-wa-variant-sep="1">---</p>';
      }
      if (!b.line) {
        return '<p><br></p>';
      }
      return `<p>${parseInlineWhatsApp(b.line)}</p>`;
    })
    .join('');
}

/**
 * Converts raw WhatsApp Markdown text into safe, styled HTML for live message bubble previews.
 */
export function whatsappToPreviewHtml(rawText, { inlineCodeClass = 'px-1 py-0.5 rounded bg-black/15 font-mono text-xs' } = {}) {
  const normalized = normalizeNewlines(rawText);
  if (!normalized) return '';

  const blocks = splitMarkdownBlocks(normalized);
  const styleInline = (line) =>
    parseInlineWhatsApp(line).replace(/<code>/g, `<code class="${escapeHtml(inlineCodeClass)}">`);

  return blocks
    .map((b) => {
      if (b.type === 'codeblock') {
        return `<pre class="my-1 p-2 rounded-lg bg-black/20 font-mono text-xs overflow-x-auto whitespace-pre-wrap">${escapeHtml(b.content)}</pre>`;
      }
      if (b.type === 'blockquote') {
        const inner = b.lines.map((l) => (l ? styleInline(l) : '')).join('<br>');
        return `<blockquote class="my-1 border-l-2 border-current/60 pl-2.5 opacity-90">${inner}</blockquote>`;
      }
      if (b.type === 'ul') {
        const lis = b.items.map((it) => `<li>${styleInline(it)}</li>`).join('');
        return `<ul class="list-disc pl-5 my-1 space-y-0.5">${lis}</ul>`;
      }
      if (b.type === 'ol') {
        const lis = b.items.map((it) => `<li>${styleInline(it)}</li>`).join('');
        return `<ol class="list-decimal pl-5 my-1 space-y-0.5">${lis}</ol>`;
      }
      if (!b.line) return '<div class="h-2"></div>';
      return `<p class="leading-relaxed">${styleInline(b.line)}</p>`;
    })
    .join('');
}

function wrapDelimiterKeepingOuterSpace(rawInner, delimiter) {
  const text = String(rawInner ?? '');
  if (!text) return '';
  const leadMatch = text.match(/^\s*/);
  const trailMatch = text.match(/\s*$/);
  const lead = leadMatch ? leadMatch[0] : '';
  const trail = trailMatch ? trailMatch[0] : '';
  const core = text.slice(lead.length, text.length - trail.length);
  if (!core) return text;
  // Handle multi-line selection gracefully by wrapping each non-empty line separately.
  if (core.includes('\n')) {
    const wrappedLines = core
      .split('\n')
      .map((ln) => {
        const lm = ln.match(/^\s*/)?.[0] || '';
        const tm = ln.match(/\s*$/)?.[0] || '';
        const c = ln.slice(lm.length, ln.length - tm.length);
        return c ? `${lm}${delimiter}${c}${delimiter}${tm}` : ln;
      })
      .join('\n');
    return `${lead}${wrappedLines}${trail}`;
  }
  return `${lead}${delimiter}${core}${delimiter}${trail}`;
}

function getInlineNodeFormatFlags(node) {
  const name = String(node?.nodeName || '').toUpperCase();
  const style = node?.style || {};
  const attrStyle = typeof node?.getAttribute === 'function' ? String(node.getAttribute('style') || '') : '';
  const fontWeight = String(style.fontWeight || '').toLowerCase();
  const fontStyle = String(style.fontStyle || '').toLowerCase();
  const textDeco = String(style.textDecorationLine || style.textDecoration || '').toLowerCase();

  let isBold = name === 'STRONG' || name === 'B';
  if (name === 'B' && (fontWeight === 'normal' || fontWeight === '400' || fontWeight === 'lighter' || /font-weight\s*:\s*(normal|400|lighter)/i.test(attrStyle))) {
    isBold = false;
  }
  if (!isBold && (fontWeight === 'bold' || fontWeight === 'bolder' || Number(fontWeight) >= 600 || /font-weight\s*:\s*(bold|bolder|[6-9]\d{2})/i.test(attrStyle))) {
    isBold = true;
  }

  let isItalic = name === 'EM' || name === 'I';
  if (name === 'I' && (fontStyle === 'normal' || /font-style\s*:\s*normal/i.test(attrStyle))) {
    isItalic = false;
  }
  if (!isItalic && (fontStyle === 'italic' || fontStyle === 'oblique' || /font-style\s*:\s*(italic|oblique)/i.test(attrStyle))) {
    isItalic = true;
  }

  let isStrike = name === 'DEL' || name === 'S' || name === 'STRIKE';
  if (!isStrike && (textDeco.includes('line-through') || /text-decoration(?:-line)?\s*:[^;]*line-through/i.test(attrStyle))) {
    isStrike = true;
  }

  const isCode = name === 'CODE';
  return { isBold, isItalic, isStrike, isCode };
}

function serializeInlineChildren(node, opts = {}) {
  const children = Array.from(node?.childNodes || []);
  let out = '';
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i];
    if (child.nodeType === 3) {
      out += String(child.textContent ?? '').replace(/\u00A0/g, ' ');
      continue;
    }
    if (child.nodeType !== 1) continue;
    const tag = String(child.nodeName || '').toUpperCase();
    if (tag === 'BR') {
      // Ignore single synthetic trailing <br> inside block elements when followed by nothing.
      const isLast = i === children.length - 1;
      if (isLast && opts.ignoreTrailingBr && out.length > 0) {
        continue;
      }
      out += '\n';
      continue;
    }

    if (tag === 'A' && typeof child.getAttribute === 'function') {
      const href = String(child.getAttribute('href') || '').trim();
      const label = serializeInlineChildren(child, opts);
      if (href && /^https?:\/\//i.test(href) && label && !label.includes(href)) {
        out += `${label} (${href})`;
      } else {
        out += label || href;
      }
      continue;
    }

    let inner = serializeInlineChildren(child, { ...opts, ignoreTrailingBr: false });
    const flags = getInlineNodeFormatFlags(child);
    if (flags.isCode) {
      if (inner.includes('\n')) {
        inner = `\`\`\`\n${inner.replace(/\n$/, '')}\n\`\`\``;
      } else if (inner.trim()) {
        inner = wrapDelimiterKeepingOuterSpace(inner, '`');
      }
    } else {
      if (flags.isStrike) inner = wrapDelimiterKeepingOuterSpace(inner, '~');
      if (flags.isItalic) inner = wrapDelimiterKeepingOuterSpace(inner, '_');
      if (flags.isBold) inner = wrapDelimiterKeepingOuterSpace(inner, '*');
    }
    out += inner;
  }
  return out;
}

const BLOCK_TAGS = new Set([
  'P',
  'DIV',
  'PRE',
  'BLOCKQUOTE',
  'UL',
  'OL',
  'LI',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'TR',
  'SECTION',
  'ARTICLE',
]);

function isEffectivelyEmptyBlockChildren(node) {
  const kids = Array.from(node?.childNodes || []);
  if (kids.length === 0) return true;
  if (kids.length === 1 && String(kids[0].nodeName || '').toUpperCase() === 'BR') return true;
  return kids.every((k) => k.nodeType === 3 && !String(k.textContent || ''));
}

function serializeBlockNode(node, { headingAsBold = false } = {}) {
  const tag = String(node?.nodeName || '').toUpperCase();
  if (tag === 'PRE') {
    const rawCode = String(node.textContent ?? '').replace(/\u00A0/g, ' ').replace(/\r\n?/g, '\n').replace(/\n$/, '');
    return `\`\`\`\n${rawCode}\n\`\`\``;
  }
  if (tag === 'BLOCKQUOTE') {
    const nestedBlocks = Array.from(node.childNodes || []).filter(
      (c) => c.nodeType === 1 && BLOCK_TAGS.has(String(c.nodeName || '').toUpperCase())
    );
    const raw = nestedBlocks.length > 0
      ? serializeBlockContainer(node, { headingAsBold })
      : serializeInlineChildren(node, { ignoreTrailingBr: true });
    return raw
      .split('\n')
      .map((ln) => (ln ? `> ${ln}` : '>'))
      .join('\n');
  }
  if (tag === 'UL' || tag === 'OL') {
    const items = Array.from(node.childNodes || []).filter(
      (c) => c.nodeType === 1 && String(c.nodeName || '').toUpperCase() === 'LI'
    );
    return items
      .map((li, idx) => {
        const prefix = tag === 'OL' ? `${idx + 1}. ` : '- ';
        const liText = serializeInlineChildren(li, { ignoreTrailingBr: true }).replace(/\n+$/, '');
        return `${prefix}${liText}`;
      })
      .join('\n');
  }
  if (tag === 'TR') {
    const cells = Array.from(node.childNodes || [])
      .filter((c) => c.nodeType === 1 && ['TD', 'TH'].includes(String(c.nodeName || '').toUpperCase()))
      .map((c) => serializeInlineChildren(c, { ignoreTrailingBr: true }).trim())
      .filter(Boolean);
    return cells.join(' | ');
  }
  if (tag === 'DIV' || tag === 'P' || tag === 'SECTION' || tag === 'ARTICLE' || /^H[1-6]$/.test(tag)) {
    const hasChildBlocks = Array.from(node.childNodes || []).some(
      (c) => c.nodeType === 1 && BLOCK_TAGS.has(String(c.nodeName || '').toUpperCase())
    );
    if (hasChildBlocks) {
      return serializeBlockContainer(node, { headingAsBold });
    }
    if (isEffectivelyEmptyBlockChildren(node)) {
      return '';
    }
    let text = serializeInlineChildren(node, { ignoreTrailingBr: true });
    if (headingAsBold && /^H[1-6]$/.test(tag) && text.trim() && !/^\*.*\*$/.test(text.trim())) {
      text = wrapDelimiterKeepingOuterSpace(text, '*');
    }
    return text;
  }
  return serializeInlineChildren(node, { ignoreTrailingBr: true });
}

function serializeBlockContainer(container, opts = {}) {
  const lines = [];
  let inlineBuffer = [];

  const flushInlineBuffer = () => {
    if (inlineBuffer.length === 0) return;
    const fakeParent = { childNodes: inlineBuffer };
    const text = serializeInlineChildren(fakeParent, { ignoreTrailingBr: false });
    inlineBuffer = [];
    if (text !== '' || lines.length === 0) {
      lines.push(text);
    }
  };

  for (const child of Array.from(container?.childNodes || [])) {
    if (child.nodeType === 3) {
      inlineBuffer.push(child);
      continue;
    }
    if (child.nodeType !== 1) continue;
    const tag = String(child.nodeName || '').toUpperCase();
    if (['SCRIPT', 'STYLE', 'META', 'LINK', 'NOSCRIPT', 'SVG'].includes(tag)) continue;

    if (BLOCK_TAGS.has(tag)) {
      flushInlineBuffer();
      lines.push(serializeBlockNode(child, opts));
    } else if (tag === 'TABLE') {
      flushInlineBuffer();
      const rows = [];
      const collectRows = (el) => {
        for (const kid of Array.from(el.childNodes || [])) {
          if (kid.nodeType !== 1) continue;
          const kt = String(kid.nodeName || '').toUpperCase();
          if (kt === 'TR') rows.push(serializeBlockNode(kid, opts));
          else collectRows(kid);
        }
      };
      collectRows(child);
      if (rows.length > 0) lines.push(rows.join('\n'));
    } else {
      inlineBuffer.push(child);
    }
  }
  flushInlineBuffer();

  return lines.join('\n');
}

/**
 * Converts a contenteditable DOM root (or mock DOM tree) back to clean WhatsApp Markdown.
 */
export function editorHtmlToWhatsApp(rootEl) {
  if (!rootEl) return '';
  const kids = Array.from(rootEl.childNodes || []);
  if (kids.length === 0) return '';
  if (
    kids.length === 1 &&
    ((kids[0].nodeType === 1 && String(kids[0].nodeName || '').toUpperCase() === 'BR') ||
      (kids[0].nodeType === 1 &&
        ['P', 'DIV'].includes(String(kids[0].nodeName || '').toUpperCase()) &&
        isEffectivelyEmptyBlockChildren(kids[0])))
  ) {
    return '';
  }

  let md = serializeBlockContainer(rootEl, { headingAsBold: false });
  // Remove single browser-injected trailing newline at the very end of contenteditable if empty sentinel.
  if (md === '\n') return '';
  return md;
}

/**
 * Cleans pasted HTML (Word, Google Docs, Web) into crisp WhatsApp Markdown.
 * Falls back cleanly to plainText if htmlString is empty or DOMParser is unavailable.
 */
export function sanitizePastedHtmlToWhatsApp(htmlString, plainFallback = '') {
  const rawHtml = String(htmlString || '').trim();
  const cleanPlain = normalizeNewlines(plainFallback).replace(/\u00A0/g, ' ');
  if (!rawHtml) return cleanPlain;

  const ParserCtor = typeof DOMParser !== 'undefined' ? DOMParser : globalThis.DOMParser;
  if (typeof ParserCtor !== 'function') {
    return cleanPlain || rawHtml.replace(/<[^>]+>/g, '');
  }

  try {
    const stripped = rawHtml
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<script[\s\S]*?<\/script>/gi, '');
    const doc = new ParserCtor().parseFromString(stripped, 'text/html');
    const body = doc?.body;
    if (!body) return cleanPlain;

    const md = serializeBlockContainer(body, { headingAsBold: true })
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return md || cleanPlain;
  } catch {
    return cleanPlain;
  }
}

export function computeTextStats(rawText) {
  const str = normalizeNewlines(rawText);
  const chars = str.length;
  const trimmed = str.trim();
  const words = trimmed ? trimmed.split(/\s+/).filter(Boolean).length : 0;
  const lines = str ? str.split('\n').length : 0;
  return { chars, words, lines };
}

if (typeof window !== 'undefined') {
  window.GwWhatsappFormat = {
    escapeHtml,
    parseInlineWhatsApp,
    whatsappToEditorHtml,
    whatsappToPreviewHtml,
    editorHtmlToWhatsApp,
    sanitizePastedHtmlToWhatsApp,
    computeTextStats,
  };
}
