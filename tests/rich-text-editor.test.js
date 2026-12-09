const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

function makeNode(nodeName, { attrs = {}, style = {}, children = [], text = '' } = {}) {
  if (nodeName === '#text') {
    return { nodeType: 3, nodeName: '#text', textContent: text };
  }
  return {
    nodeType: 1,
    nodeName: nodeName.toUpperCase(),
    style,
    childNodes: children,
    get textContent() {
      return children.map((c) => c.textContent ?? '').join('');
    },
    getAttribute(name) {
      return attrs[name] ?? null;
    },
  };
}

test('whatsappFormat.js: parses and serializes WhatsApp Markdown cleanly', async () => {
  const modUrl = pathToFileURL(path.resolve(__dirname, '../public/js/modules/whatsappFormat.js')).href;
  const wf = await import(modUrl);

  // 1. Empty string returns '' (required for CSS :empty placeholder)
  assert.equal(wf.whatsappToEditorHtml(''), '');

  // 2. Inline formats + underscore/variable/URL protection
  const sample = 'Halo *Budi*, cek _jadwal_ di {{sapaan_waktu}} ~lama~ `RM-01` https://rsud.local/file_v2_final.pdf';
  const html = wf.whatsappToEditorHtml(sample);
  assert.ok(html.includes('<strong>Budi</strong>'));
  assert.ok(html.includes('<em>jadwal</em>'));
  assert.ok(html.includes('<del>lama</del>'));
  assert.ok(html.includes('<code>RM-01</code>'));
  assert.ok(html.includes('{{sapaan_waktu}}'), 'Must not parse underscore inside {{sapaan_waktu}}');
  assert.ok(!html.includes('<em>waktu</em>'));
  assert.ok(html.includes('https://rsud.local/file_v2_final.pdf'), 'Must protect underscores inside URLs');

  // 3. Nested inline formatting
  const nestedHtml = wf.whatsappToEditorHtml('*tebal _miring_* dan *_kombinasi_*');
  assert.ok(nestedHtml.includes('<strong>tebal <em>miring</em></strong>'));
  assert.ok(nestedHtml.includes('<strong><em>kombinasi</em></strong>'));

  // 4. Blocks: codeblock, blockquote, bullet list, numbered list
  const blockMd = [
    '> Kutipan pertama',
    '> Kutipan kedua',
    '',
    '- Poin satu',
    '- Poin dua',
    '1. Langkah A',
    '2. Langkah B',
    '```',
    'const kode = 123;',
    '```',
  ].join('\n');
  const blockHtml = wf.whatsappToEditorHtml(blockMd);
  assert.ok(blockHtml.includes('<blockquote>Kutipan pertama<br>Kutipan kedua</blockquote>'));
  assert.ok(blockHtml.includes('<ul><li>Poin satu</li><li>Poin dua</li></ul>'));
  assert.ok(blockHtml.includes('<ol><li>Langkah A</li><li>Langkah B</li></ol>'));
  assert.ok(blockHtml.includes('<pre data-wa-block="code"><code>const kode = 123;</code></pre>'));

  // 5. Line starting with *bold* is NOT mistaken for bullet list
  const starBold = wf.whatsappToEditorHtml('*Penting* hadir tepat waktu');
  assert.ok(starBold.startsWith('<p><strong>Penting</strong>'));
  assert.ok(!starBold.includes('<ul>'));

  // 6. Variant-aware --- separator
  const varHtml = wf.whatsappToEditorHtml('Varian 1\n---\nVarian 2', { variantAware: true });
  assert.ok(varHtml.includes('<p data-wa-variant-sep="1">---</p>'));

  // 7. XSS escaping
  const xssHtml = wf.whatsappToEditorHtml('<script>alert(1)</script> *<img src=x onerror=alert(1)>*');
  assert.ok(!xssHtml.includes('<script>'));
  assert.ok(!xssHtml.includes('<img'));
  assert.ok(xssHtml.includes('&lt;script&gt;'));

  // 8. Preview HTML supports lists, quotes, codeblocks & protects XSS
  const previewHtml = wf.whatsappToPreviewHtml('> Halo *RSUD*\n- Poli Anak\n1. Daftar');
  assert.ok(previewHtml.includes('<blockquote'));
  assert.ok(previewHtml.includes('<strong>RSUD</strong>'));
  assert.ok(previewHtml.includes('<ul'));
  assert.ok(previewHtml.includes('<ol'));

  // 9. Text stats
  assert.deepEqual(wf.computeTextStats('Halo dunia\nBaris dua'), { chars: 20, words: 4, lines: 2 });
  assert.deepEqual(wf.computeTextStats(''), { chars: 0, words: 0, lines: 0 });
});

test('whatsappFormat.js: DOM -> WhatsApp serializer handles Word/Google Docs quirks and round-trips', async () => {
  const modUrl = pathToFileURL(path.resolve(__dirname, '../public/js/modules/whatsappFormat.js')).href;
  const wf = await import(modUrl);

  // Empty <p><br></p> sentinel -> ''
  const emptyRoot = makeNode('div', {
    children: [makeNode('p', { children: [makeNode('br')] })],
  });
  assert.equal(wf.editorHtmlToWhatsApp(emptyRoot), '');

  // Spaces inside bold pushed outside delimiter + nbsp normalized
  const spacedBold = makeNode('div', {
    children: [
      makeNode('p', {
        children: [
          makeNode('strong', { children: [makeNode('#text', { text: 'Halo\u00A0' })] }),
          makeNode('#text', { text: 'semua' }),
        ],
      }),
    ],
  });
  assert.equal(wf.editorHtmlToWhatsApp(spacedBold), '*Halo* semua');

  // Google Docs <b style="font-weight:normal"> wrapper is NOT bolded
  const docsWrap = makeNode('div', {
    children: [
      makeNode('b', {
        style: { fontWeight: 'normal' },
        attrs: { style: 'font-weight:normal' },
        children: [
          makeNode('p', {
            children: [
              makeNode('#text', { text: 'Paragraf biasa dan ' }),
              makeNode('span', {
                style: { fontWeight: '700', fontStyle: 'italic' },
                children: [makeNode('#text', { text: 'tebal miring' })],
              }),
            ],
          }),
        ],
      }),
    ],
  });
  assert.equal(wf.editorHtmlToWhatsApp(docsWrap), 'Paragraf biasa dan *_tebal miring_*');

  // Blockquote, UL, OL, PRE serialization
  const richRoot = makeNode('div', {
    children: [
      makeNode('blockquote', {
        children: [makeNode('#text', { text: 'Catatan 1' }), makeNode('br'), makeNode('#text', { text: 'Catatan 2' })],
      }),
      makeNode('ul', {
        children: [
          makeNode('li', { children: [makeNode('#text', { text: 'Satu' })] }),
          makeNode('li', { children: [makeNode('#text', { text: 'Dua' })] }),
        ],
      }),
      makeNode('ol', {
        children: [makeNode('li', { children: [makeNode('#text', { text: 'Pertama' })] })],
      }),
      makeNode('pre', {
        children: [makeNode('code', { children: [makeNode('#text', { text: 'RM-123\n' })] })],
      }),
    ],
  });
  assert.equal(
    wf.editorHtmlToWhatsApp(richRoot),
    '> Catatan 1\n> Catatan 2\n- Satu\n- Dua\n1. Pertama\n```\nRM-123\n```'
  );

  // sanitizePastedHtmlToWhatsApp with mock DOMParser
  const prevParser = globalThis.DOMParser;
  globalThis.DOMParser = class MockDOMParser {
    parseFromString() {
      return {
        body: makeNode('body', {
          children: [
            makeNode('h2', { children: [makeNode('#text', { text: 'Jadwal Poli' })] }),
            makeNode('p', {
              children: [
                makeNode('#text', { text: 'Kunjungi ' }),
                makeNode('a', {
                  attrs: { href: 'https://rsud.local/jadwal' },
                  children: [makeNode('#text', { text: 'Portal RSUD' })],
                }),
              ],
            }),
          ],
        }),
      };
    }
  };
  try {
    const pasted = wf.sanitizePastedHtmlToWhatsApp('<h2>Jadwal Poli</h2><p>Kunjungi <a href="https://rsud.local/jadwal">Portal RSUD</a></p>', 'fallback');
    assert.equal(pasted, '*Jadwal Poli*\nKunjungi Portal RSUD (https://rsud.local/jadwal)');
  } finally {
    globalThis.DOMParser = prevParser;
  }
});

test('emojiCatalog.js: offline emoji categories and search work cleanly', async () => {
  const modUrl = pathToFileURL(path.resolve(__dirname, '../public/js/modules/emojiCatalog.js')).href;
  const ec = await import(modUrl);

  assert.ok(Array.isArray(ec.EMOJI_CATEGORIES) && ec.EMOJI_CATEGORIES.length >= 4);
  const docHits = ec.searchEmojiCatalog('dokter');
  assert.ok(Array.isArray(docHits) && docHits.length > 0);
  const schedHits = ec.searchEmojiCatalog('jadwal');
  assert.ok(Array.isArray(schedHits) && schedHits.length > 0);
  assert.deepEqual(ec.searchEmojiCatalog('katatidakada_xyz'), []);
  assert.equal(ec.searchEmojiCatalog(''), null);
});

test('Frontend RichTextEditor contracts: HTML targets, plain technical inputs, CSS & module compliance', () => {
  const rootDir = path.resolve(__dirname, '..');
  const html = fs.readFileSync(path.join(rootDir, 'public', 'index.html'), 'utf8');
  const builtCss = fs.readFileSync(path.join(rootDir, 'public', 'vendor', 'tailwind.min.css'), 'utf8');

  // 1. All target message/text compositing textareas opt in via data-rich-editor
  const richTargets = [
    'singleMessageBody',
    'bulkMessageBody',
    'campMessageBody',
    'schedMessageBody',
    'inboxReplyInput',
    'templateBodyInput',
    'templateVariantsInput',
    'arReplyInput',
    'integTestMessage',
    'waStatusTextInput',
  ];
  for (const id of richTargets) {
    const re = new RegExp(`<textarea[^>]*\\bid="${id}"[^>]*data-rich-editor="(?:full|compact)"`, 'i');
    assert.ok(re.test(html), `Expected #${id} to have data-rich-editor="full|compact"`);
  }

  // 2. Technical CSV/JSON/URL inputs must NOT opt into rich editor
  const plainTargets = [
    'bulkRecipientsInput',
    'campCsvInput',
    'contactImportTextarea',
    'batchWaNumbersInput',
    'singleMediaUrl',
    'bulkMediaUrl',
    'flowStepsJsonInput',
    'hmacVerifyPayload',
    'integInterActionJson',
  ];
  for (const id of plainTargets) {
    const tagMatch = html.match(new RegExp(`<textarea[^>]*\\bid="${id}"[^>]*>`, 'i'));
    assert.ok(tagMatch, `Missing plain textarea #${id}`);
    assert.equal(tagMatch[0].includes('data-rich-editor'), false, `Plain textarea #${id} must not have data-rich-editor`);
  }

  // 3. Legacy toolbar IDs preserved for backward contract tests
  for (const tid of ['singleFormatToolbar', 'bulkFormatToolbar', 'campFormatToolbar', 'schedFormatToolbar']) {
    assert.ok(html.includes(`id="${tid}"`), `Missing legacy toolbar id #${tid}`);
  }

  // 4. Built Tailwind CSS contains all RTE styles
  for (const cls of ['.app-rte-shell', '.app-rte-visual', '.app-rte-raw', '.app-rte-findbar', '.app-rte-fullscreen', '.app-format-toolbar']) {
    const searchCls = cls === '.app-rte-fullscreen' ? '.app-rte-shell.is-fullscreen' : cls;
    assert.ok(builtCss.includes(searchCls), `Built CSS missing ${searchCls}`);
  }

  // 5. Dynamic flow step prompt uses compact rich editor
  const automationSrc = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', 'automation.js'), 'utf8');
  assert.ok(automationSrc.includes('data-rich-editor="compact" data-step-field="prompt"'));

  // 6. Strict project UI rules across new modules
  for (const rel of ['whatsappFormat.js', 'emojiCatalog.js', 'richTextEditor.js']) {
    const src = fs.readFileSync(path.join(rootDir, 'public', 'js', 'modules', rel), 'utf8');
    assert.equal(src.includes('\u2014'), false, `Forbidden em-dash in ${rel}`);
    assert.equal(src.includes('text-[10px]'), false, `Forbidden text-[10px] in ${rel}`);
    assert.equal(src.includes('min-h-[32px]'), false, `Forbidden min-h-[32px] in ${rel}`);
  }
});
