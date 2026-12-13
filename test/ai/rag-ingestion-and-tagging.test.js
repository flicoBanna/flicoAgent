const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { IncomingMessage, ServerResponse } = require('node:http');
const { Duplex } = require('node:stream');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const zlib = require('node:zlib');
const { createHash } = require('node:crypto');
const { NestFactory } = require('@nestjs/core');

const { AppModule } = require('../../dist/app.module');
const { RequestValidationPipe } = require('../../dist/common/validation/request-validation.pipe');
const { agentRequestSignature } = require('../../dist/ai/access/request-signature');
const { readZipEntries } = require('../../dist/ai/rag/internal/zip-reader');
const {
  parseDocumentBuffer,
  parseDocxBuffer,
  parsePdfBuffer,
  parseXlsxBuffer,
} = require('../../dist/ai/rag/internal/document-parser');
const {
  LlmTagger,
  RuleTagger,
  runTaggingPipeline,
  validateTagRule,
} = require('../../dist/ai/rag/internal/tagger');
const { resolveRagOptions } = require('../../dist/ai/rag/internal/load-rag-config');
const { RetrieverService } = require('../../dist/ai/rag/retriever.service');
const { directoryRagSource, resolveRagSource } = require('../../dist/ai/rag/rag-source');
const { FileVectorStore } = require('../../dist/ai/store/reference/file-vector.store');
const { MysqlVectorStore } = require('../../dist/ai/store/reference/mysql-vector.store');
const { QdrantVectorStore } = require('../../dist/ai/store/reference/qdrant-vector.store');

// ============================================================================
// Pure Node.js Test Fixture Builders (ZIP / DOCX / XLSX / PDF)
// ============================================================================

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(files, compress = true) {
  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const { name, content } of files) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const method = compress ? 8 : 0;
    const dataBuf = compress ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const crc = crc32(rawBuf);

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);

    locals.push(local, dataBuf);
    centrals.push(central);
    offset += local.length + dataBuf.length;
  }

  const centralSize = centrals.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...locals, ...centrals, eocd]);
}

function createSampleDocx() {
  const documentXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Refund Policy &amp; SLA</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>Enterprise customers receive refund processing within 3 business days.</w:t></w:r>
    </w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Tier</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>SLA</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:p><w:r><w:t>VIP</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>99.95%</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`;

  const coreXml = `<?xml version="1.0" encoding="UTF-8"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
  xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>Enterprise Refund Handbook</dc:title>
  <dc:creator>Finance Ops</dc:creator>
  <cp:keywords>billing, sla-guide</cp:keywords>
</cp:coreProperties>`;

  return buildZip([
    { name: 'word/document.xml', content: documentXml },
    { name: 'docProps/core.xml', content: coreXml },
  ]);
}

function createSampleXlsx() {
  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"
  xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Pricing" sheetId="1" r:id="rId1"/>
    <sheet name="Limits" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Target="worksheets/sheet2.xml"/>
</Relationships>`;
  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si><t>Plan</t></si>
  <si><t>PriceUSD</t></si>
  <si><t>Pro</t></si>
  <si><t>Metric</t></si>
  <si><t>Quota</t></si>
</sst>`;
  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="inlineStr"><is><t>Notes</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>2</v></c>
      <c r="B2"><v>49</v></c>
      <c r="C2" t="inlineStr"><is><t>Includes priority support</t></is></c>
    </row>
  </sheetData>
</worksheet>`;
  const sheet2Xml = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>3</v></c>
      <c r="B1" t="s"><v>4</v></c>
    </row>
    <row r="2">
      <c r="A2" t="inlineStr"><is><t>QPS</t></is></c>
      <c r="B2"><v>120</v></c>
    </row>
  </sheetData>
</worksheet>`;

  return buildZip([
    { name: 'xl/workbook.xml', content: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', content: relsXml },
    { name: 'xl/sharedStrings.xml', content: sharedStringsXml },
    { name: 'xl/worksheets/sheet1.xml', content: sheet1Xml },
    { name: 'xl/worksheets/sheet2.xml', content: sheet2Xml },
  ]);
}

function createSamplePdf({ compressed = true, withCmap = false } = {}) {
  const parts = ['%PDF-1.4\n'];
  parts.push('1 0 obj\n<< /Title (Security Compliance Guide) /Author (SecOps) /Keywords (security, compliance) >>\nendobj\n');

  if (withCmap) {
    const cmap = [
      'begincmap',
      '2 beginbfchar',
      '<0001> <5B89>', // 安
      '<0002> <5168>', // 全
      'endbfchar',
      '1 beginbfrange',
      '<0003> <0004> <0041>', // A, B
      'endbfrange',
      'endcmap',
    ].join('\n');
    const cmapBuf = zlib.deflateSync(Buffer.from(cmap, 'latin1'));
    parts.push(`2 0 obj\n<< /Filter /FlateDecode /Length ${cmapBuf.length} >>\nstream\n`);
    parts.push(cmapBuf);
    parts.push('\nendstream\nendobj\n');
  }

  const contentStream = withCmap
    ? 'BT\n/F1 12 Tf\n<00010002> Tj\n0 -14 Td\n[(Audit ) -200 (Policy ) <00030004>] TJ\nET'
    : 'BT\n/F1 12 Tf\n(Zero Trust Architecture) Tj\n0 -16 Td\n[(All API requests ) -200 (require HMAC)] TJ\nET';

  if (compressed) {
    const deflated = zlib.deflateSync(Buffer.from(contentStream, 'latin1'));
    parts.push(`3 0 obj\n<< /Filter /FlateDecode /Length ${deflated.length} >>\nstream\n`);
    parts.push(deflated);
    parts.push('\nendstream\nendobj\n');
  } else {
    parts.push(`3 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream\nendobj\n`);
  }
  parts.push('%%EOF\n');
  return Buffer.concat(parts.map(p => (Buffer.isBuffer(p) ? p : Buffer.from(p, 'latin1'))));
}

function makeConfig(values) {
  return {
    get(key) {
      if (!key) return values;
      return key.split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), values);
    },
  };
}

function deterministicEmbedder() {
  return {
    async embed(texts) {
      return texts.map((text) => {
        const lower = String(text || '').toLowerCase();
        return [
          lower.includes('refund') || lower.includes('pricing') || lower.includes('billing') ? 1 : 0.1,
          lower.includes('security') || lower.includes('hmac') || lower.includes('安全') ? 1 : 0.1,
          lower.includes('hr') || lower.includes('leave') || lower.includes('年假') ? 1 : 0.1,
          Math.max(0.1, Math.min(1, lower.length / 500)),
        ];
      });
    },
  };
}

async function dispatch(app, method, url, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    let raw = '';
    const socket = new Duplex({
      read() {},
      write(chunk, _enc, cb) {
        raw += chunk;
        cb();
      },
    });
    socket.remoteAddress = '127.0.0.1';
    const req = new IncomingMessage(socket);
    const normalizedHeaders = Object.fromEntries(
      Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]),
    );
    if (body) {
      normalizedHeaders['content-length'] = String(Buffer.byteLength(body));
    }
    Object.assign(req, {
      method,
      url,
      headers: normalizedHeaders,
      httpVersion: '1.1',
      rawBody: Buffer.from(body),
    });
    req.complete = true;

    const res = new ServerResponse(req);
    const timeout = setTimeout(() => reject(new Error(`No response for ${method} ${url}`)), 6000);
    res.assignSocket(socket);
    res.useChunkedEncodingByDefault = false;
    res.on('error', reject);
    res.on('finish', () => {
      clearTimeout(timeout);
      const sep = raw.indexOf('\r\n\r\n');
      const rawBody = sep === -1 ? raw : raw.slice(sep + 4);
      let parsed;
      try { parsed = rawBody ? JSON.parse(rawBody) : undefined; } catch { parsed = rawBody; }
      resolve({ status: res.statusCode, body: parsed });
    });

    app.getHttpAdapter().getInstance()(req, res);
    req.push(body || null);
    if (body) req.push(null);
  });
}

async function withMockFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const body = typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined;
    const reply = await handler({
      method: (init.method || 'GET').toUpperCase(),
      url: String(url),
      body,
    });
    const status = reply.status ?? 200;
    const payload = reply.body ?? { result: null };
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
      body: { cancel: async () => undefined },
    };
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function signedHeaders(keyId, secret, method, path, body = '') {
  const timestamp = String(Date.now());
  const nonce = `n-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  const sign = agentRequestSignature(secret, keyId, method, path, timestamp, nonce, body).toString('hex');
  return {
    'content-type': 'application/json',
    'x-agent-key-id': keyId,
    'x-agent-nonce': nonce,
    s_t: timestamp,
    s_sign: sign,
  };
}

// ============================================================================
// Test Suites
// ============================================================================

describe('E11 RAG 多格式解析、增量入库、异步重建与智能打标体系', () => {
  describe('1. 零依赖 ZIP 与多格式文档解析器 (PDF / DOCX / XLSX / CSV / HTML / Custom)', () => {
    it('解析 DOCX 标题、正文、表格与 core.xml 元数据', async () => {
      const docx = createSampleDocx();
      const parsed = await parseDocumentBuffer(docx, { docId: 'docs/refund.docx' });
      assert.equal(parsed.format, 'docx');
      assert.ok(parsed.text.includes('# Refund Policy & SLA'));
      assert.ok(parsed.text.includes('3 business days'));
      assert.ok(parsed.text.includes('| Tier | SLA |'));
      assert.ok(parsed.text.includes('| VIP | 99.95% |'));
      assert.equal(parsed.metadata.title, 'Enterprise Refund Handbook');
      assert.equal(parsed.metadata.author, 'Finance Ops');
      assert.deepEqual(parsed.metadata.keywords, ['billing', 'sla-guide']);
    });

    it('解析 XLSX 多工作表、共享字符串、数字与内联字符串为 Markdown 表格', async () => {
      const xlsx = createSampleXlsx();
      const parsed = parseXlsxBuffer(xlsx);
      assert.equal(parsed.format, 'xlsx');
      assert.deepEqual(parsed.metadata.sheets, ['Pricing', 'Limits']);
      assert.ok(parsed.text.includes('## Pricing'));
      assert.ok(parsed.text.includes('| Plan | PriceUSD | Notes |'));
      assert.ok(parsed.text.includes('| Pro | 49 | Includes priority support |'));
      assert.ok(parsed.text.includes('## Limits'));
      assert.ok(parsed.text.includes('| QPS | 120 |'));
    });

    it('解析 PDF（未压缩、FlateDecode 压缩与 ToUnicode CMap 中文解码及 /Info 元数据）', () => {
      const plainPdf = createSamplePdf({ compressed: false, withCmap: false });
      const r1 = parsePdfBuffer(plainPdf);
      assert.equal(r1.format, 'pdf');
      assert.ok(r1.text.includes('Zero Trust Architecture'));
      assert.ok(r1.text.includes('All API requests'));
      assert.ok(r1.text.includes('require HMAC'));
      assert.equal(r1.metadata.title, 'Security Compliance Guide');
      assert.deepEqual(r1.metadata.keywords, ['security', 'compliance']);

      const cmapPdf = createSamplePdf({ compressed: true, withCmap: true });
      const r2 = parsePdfBuffer(cmapPdf);
      assert.ok(r2.text.includes('安全'));
      assert.ok(r2.text.includes('Audit'));
      assert.ok(r2.text.includes('Policy AB'));
    });

    it('解析 CSV / TSV 与 HTML（去除 script/style 并提取 title 与 keywords）', async () => {
      const csvBuf = Buffer.from('Name,Note\n"Alice","Hello, ""World"""\nBob,OK\n', 'utf8');
      const csvParsed = await parseDocumentBuffer(csvBuf, { filename: 'team.csv' });
      assert.equal(csvParsed.format, 'csv');
      assert.ok(csvParsed.text.includes('| Name | Note |'));
      assert.ok(csvParsed.text.includes('| Alice | Hello, "World" |'));

      const htmlBuf = Buffer.from(
        '<html><head><title>API Guide</title><meta name="keywords" content="api, rest"><style>body{color:red}</style></head>'
        + '<body><h1>Auth</h1><script>alert(1)</script><p>Use HMAC &amp; SHA256.</p></body></html>',
        'utf8',
      );
      const htmlParsed = await parseDocumentBuffer(htmlBuf, { filename: 'guide.html' });
      assert.equal(htmlParsed.format, 'html');
      assert.equal(htmlParsed.metadata.title, 'API Guide');
      assert.deepEqual(htmlParsed.metadata.keywords, ['api', 'rest']);
      assert.ok(htmlParsed.text.includes('# Auth'));
      assert.ok(htmlParsed.text.includes('Use HMAC & SHA256.'));
      assert.equal(htmlParsed.text.includes('alert(1)'), false);
    });

    it('拒绝 ZIP 路径穿越、超条目限制、超大文件，并支持自定义解析器覆盖', async () => {
      const evilZip = buildZip([{ name: '../escape.xml', content: 'bad' }]);
      assert.throws(() => readZipEntries(evilZip), /Unsafe ZIP entry path/);

      const manyZip = buildZip([
        { name: 'a.txt', content: '1' },
        { name: 'b.txt', content: '2' },
        { name: 'c.txt', content: '3' },
      ]);
      assert.throws(() => readZipEntries(manyZip, { maxEntries: 2 }), /maximum entry limit/);

      await assert.rejects(
        () => parseDocumentBuffer(Buffer.alloc(1024), { filename: 'big.txt' }, { maxFileSizeBytes: 128 }),
        /exceeds maximum allowed size/,
      );

      const customParsed = await parseDocumentBuffer(
        Buffer.from('raw-binary'),
        { docId: 'scan.pdf' },
        {
          byExtension: {
            '.pdf': async () => ({ text: 'OCR extracted text', format: 'pdf', metadata: { ocr: true } }),
          },
        },
      );
      assert.equal(customParsed.text, 'OCR extracted text');
      assert.equal(customParsed.metadata.ocr, true);
    });
  });

  describe('2. 规则打标器 (RuleTagger) 与 LLM 自动打标签 (LlmTagger)', () => {
    it('RuleTagger 支持多条件匹配、doc/chunk 粒度区分与安全校验', () => {
      const tagger = new RuleTagger([
        {
          id: 'r-prefix',
          docIdPrefix: 'finance/',
          formats: ['pdf', 'docx'],
          tags: ['finance-doc'],
          scope: 'doc',
        },
        {
          id: 'r-chunk-sla',
          keywords: ['SLA', '99.95%'],
          matchMode: 'all',
          tags: ['sla', 'vip'],
          scope: 'chunk',
        },
        {
          id: 'r-heading',
          headingPatterns: ['退款'],
          tags: ['refund'],
          scope: 'chunk',
        },
        {
          id: 'r-disabled',
          keywords: ['SLA'],
          tags: ['should-not-appear'],
          enabled: false,
        },
      ]);

      const output = tagger.tag({
        docId: 'finance/handbook.docx',
        format: 'docx',
        text: 'General intro. Enterprise SLA is 99.95%.',
        docMetadata: { department: 'finance' },
        chunks: [
          { index: 0, text: 'General intro without metrics', meta: { heading: '退款流程' } },
          { index: 1, text: 'Enterprise SLA is guaranteed at 99.95%.', meta: { heading: '服务等级' } },
        ],
      });

      assert.deepEqual(output.docTags, ['finance-doc']);
      assert.deepEqual(output.chunkTags[0], ['refund']);
      assert.deepEqual(output.chunkTags[1], ['sla', 'vip']);
      assert.deepEqual(output.matchedRules.doc, ['r-prefix']);
      assert.deepEqual(output.matchedRules.chunks[0], ['r-heading']);
      assert.deepEqual(output.matchedRules.chunks[1], ['r-chunk-sla']);

      // 校验规则防原型污染
      assert.throws(
        () => validateTagRule(JSON.parse('{"tags":["x"],"metadata":{"__proto__":"bad"}}')),
        /Invalid metadata key/,
      );
      assert.throws(() => validateTagRule({ tags: [], keywords: ['a'] }), /non-empty tags/);
    });

    it('LlmTagger 支持 doc + chunk 批量打标、strictTaxonomy 词表过滤与异常降级', async () => {
      const calls = [];
      const mockLlm = {
        async chat(messages) {
          calls.push(messages);
          const payload = JSON.parse(messages[1].content);
          if (payload.content) {
            return { output: '```json\n{"tags": ["security", "unlisted-tag", "compliance"]}\n```' };
          }
          return {
            output: JSON.stringify({
              chunks: payload.chunks.map(c => ({
                index: c.index,
                tags: c.index === 0 ? ['security', 'bogus'] : ['compliance'],
              })),
            }),
          };
        },
      };
      const config = makeConfig({
        ai: {
          llm: {
            default: 'tagger-llm',
            models: { 'tagger-llm': { use: mockLlm } },
          },
          rag: {
            tagging: {
              llm: {
                enabled: true,
                level: 'both',
                taxonomy: ['security', 'compliance', 'billing'],
                strictTaxonomy: true,
                chunkBatchSize: 2,
              },
            },
          },
        },
      });
      const ragOpts = resolveRagOptions(config);
      const llmTagger = new LlmTagger(config, ragOpts.tagging.llm, false);

      const res = await llmTagger.tag({
        docId: 'sec/policy.md',
        format: 'md',
        text: 'Security compliance requirements for all services.',
        chunks: [
          { index: 0, text: 'Zero trust security model' },
          { index: 1, text: 'SOC2 compliance checklist' },
          { index: 2, text: 'Annual audit compliance review' },
        ],
      });

      // 1 doc call + 2 chunk batch calls (batchSize=2 for 3 chunks)
      assert.equal(calls.length, 3);
      assert.deepEqual(res.docTags, ['security', 'compliance']);
      assert.deepEqual(res.chunkTags[0], ['security']);
      assert.deepEqual(res.chunkTags[1], ['compliance']);
      assert.deepEqual(res.chunkTags[2], ['compliance']);

      // 异常降级 fallbackOnError=true 不阻断
      const brokenConfig = makeConfig({
        ai: {
          llm: { default: 'broken', models: { broken: { use: { async chat() { throw new Error('upstream 503'); } } } } },
          rag: { tagging: { llm: { enabled: true, fallbackOnError: true } } },
        },
      });
      const brokenOpts = resolveRagOptions(brokenConfig);
      const safeTagger = new LlmTagger(brokenConfig, brokenOpts.tagging.llm);
      const safeOut = await safeTagger.tag({ docId: 'a.md', text: 'hello', chunks: [] });
      assert.deepEqual(safeOut.docTags, []);
    });

    it('runTaggingPipeline 串联 frontmatter / parser / rule / llm / manual 并精确追踪来源', async () => {
      const config = makeConfig({
        ai: {
          llm: {
            default: 'mock',
            models: {
              mock: {
                use: {
                  async chat() {
                    return { output: JSON.stringify({ tags: ['llm-topic'] }) };
                  },
                },
              },
            },
          },
          rag: {
            tagging: {
              rules: [{ id: 'r1', keywords: ['refund'], tags: ['rule-billing'], scope: 'chunk' }],
              llm: { enabled: true, level: 'doc' },
            },
          },
        },
      });
      const ragOpts = resolveRagOptions(config);
      const res = await runTaggingPipeline(
        config,
        ragOpts.tagging,
        {
          docId: 'policy.docx',
          format: 'docx',
          text: 'Refund policy details',
          chunks: [{ index: 0, text: 'Refund policy details' }],
        },
        {
          frontmatterTags: ['fm-tag'],
          parserKeywords: ['parser-kw'],
          manualTags: ['manual-vip'],
        },
      );

      assert.equal(res.applied, true);
      assert.deepEqual(res.docTags, ['fm-tag', 'parser-kw', 'llm-topic', 'manual-vip']);
      assert.equal(res.docTagSources['fm-tag'], 'frontmatter');
      assert.equal(res.docTagSources['parser-kw'], 'parser');
      assert.equal(res.docTagSources['llm-topic'], 'llm');
      assert.equal(res.docTagSources['manual-vip'], 'manual');
      assert.deepEqual(res.chunkTags[0], ['fm-tag', 'parser-kw', 'llm-topic', 'manual-vip', 'rule-billing']);
      assert.equal(res.chunkTagSources[0]['rule-billing'], 'rule');
    });
  });

  describe('3. 三套 VectorStore 驱动支持 replaceDocument / listChunks / updateChunksMeta', () => {
    it('FileVectorStore 原子替换单文档、列出切片与原地改标', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'flico-e11-file-'));
      try {
        const store = new FileVectorStore(join(dir, 'vec.json'));
        const root = '/kb';
        await store.syncDirectory(root, [
          { id: 'c1', docId: 'a.md', root, text: 'doc a v1', embedding: [1, 0], meta: { tags: ['old'] } },
          { id: 'c2', docId: 'b.md', root, text: 'doc b', embedding: [0, 1], meta: { tags: ['keep'] } },
        ], new Set());

        await store.replaceDocument(root, 'a.md', [
          { id: 'c1-v2', docId: 'a.md', root, text: 'doc a v2', embedding: [1, 0], meta: { tags: ['new'] } },
        ]);

        const docs = await store.documents(root);
        assert.deepEqual(docs, [{ docId: 'a.md', chunks: 1 }, { docId: 'b.md', chunks: 1 }]);

        const updated = await store.updateChunksMeta(root, [
          { id: 'c1-v2', meta: { tags: ['new', 'manual-tag'] } },
        ]);
        assert.equal(updated, 1);

        const filtered = await store.listChunks(root, { filter: { tags: ['manual-tag'] } });
        assert.equal(filtered.length, 1);
        assert.equal(filtered[0].id, 'c1-v2');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('MysqlVectorStore 支持 replaceDocument / listChunks / updateChunksMeta', async () => {
      const rows = [];
      function createQueryBuilder(table) {
        const state = { where: [], whereRaw: [], updates: null };
        const matches = (row) => {
          for (const [col, val] of state.where) {
            if (row[col] !== val) return false;
          }
          for (const raw of state.whereRaw) {
            const meta = row.metadata ? JSON.parse(row.metadata) : {};
            const kind = meta.kind || 'rag';
            if (raw.includes("<> 'wiki'") && kind === 'wiki') return false;
            if (raw.includes("= 'wiki'") && kind !== 'wiki') return false;
          }
          return true;
        };
        const api = {
          where(col, val) {
            if (typeof col === 'string') state.where.push([col, val]);
            return api;
          },
          whereRaw(sql) {
            state.whereRaw.push(sql);
            return api;
          },
          select() { return api; },
          orderBy() { return api; },
          async insert(items) {
            if (table === 'flico_rag_chunks') {
              const list = Array.isArray(items) ? items : [items];
              rows.push(...list.map(r => ({ ...r })));
            }
          },
          async del() {
            if (table !== 'flico_rag_chunks') return 0;
            let count = 0;
            for (let i = rows.length - 1; i >= 0; i--) {
              if (matches(rows[i])) {
                rows.splice(i, 1);
                count++;
              }
            }
            return count;
          },
          async update(patch) {
            let count = 0;
            for (const row of rows) {
              if (matches(row)) {
                Object.assign(row, patch);
                count++;
              }
            }
            return count;
          },
          then(resolve) {
            resolve(rows.filter(matches).map(r => ({ ...r })));
          },
        };
        return api;
      }

      const fakeKnex = Object.assign((table) => createQueryBuilder(table), {
        client: { dialect: 'mysql' },
        raw: async () => undefined,
        transaction: async (fn) => fn(fakeKnex),
      });

      const store = new MysqlVectorStore(fakeKnex, 'ns-1');
      await store.replaceDocument('root-1', 'doc1.md', [
        { id: 'm1', docId: 'doc1.md', text: 'mysql chunk', embedding: [1, 0], meta: { tags: ['v1'] } },
      ]);
      await store.replaceDocument('root-1', 'doc2.md', [
        { id: 'm2', docId: 'doc2.md', text: 'other doc', embedding: [0, 1], meta: { tags: ['other'] } },
      ]);
      const listed = await store.listChunks('root-1', { docId: 'doc1.md' });
      assert.equal(listed.length, 1);
      assert.equal(listed[0].id, 'm1');

      const affected = await store.updateChunksMeta('root-1', [
        { id: 'm1', meta: { tags: ['v1', 'tagged'] } },
      ]);
      assert.equal(affected, 1);
      const tagged = await store.listChunks('root-1', { filter: { tags: ['tagged'] } });
      assert.equal(tagged.length, 1);
      assert.equal(tagged[0].id, 'm1');
    });

    it('QdrantVectorStore 支持 replaceDocument / listChunks / updateChunksMeta', async () => {
      const collections = new Map();
      const aliases = new Map();

      await withMockFetch(async ({ method, url, body }) => {
        const parsed = new URL(url);
        const p = parsed.pathname;
        const ok = (result) => ({ status: 200, body: { result } });

        if (method === 'GET' && p === '/aliases') {
          return ok({
            aliases: [...aliases.entries()].map(([alias_name, collection_name]) => ({ alias_name, collection_name })),
          });
        }
        if (method === 'POST' && p === '/collections/aliases') {
          for (const act of body.actions || []) {
            if (act.delete_alias) aliases.delete(act.delete_alias.alias_name);
            if (act.create_alias) aliases.set(act.create_alias.alias_name, act.create_alias.collection_name);
          }
          return ok(true);
        }
        const resolveCol = (name) => collections.get(aliases.get(name) || name);
        const colMatch = /^\/collections\/([^/]+)(?:\/(.*))?$/.exec(p);
        if (colMatch) {
          const name = colMatch[1];
          const sub = colMatch[2] || '';
          if (method === 'PUT' && !sub) {
            collections.set(name, new Map());
            return ok(true);
          }
          if (method === 'DELETE' && !sub) {
            collections.delete(name);
            return ok(true);
          }
          if (method === 'PUT' && sub === 'index') return ok(true);
          if (method === 'PUT' && sub === 'points') {
            const col = resolveCol(name);
            for (const pt of body.points || []) col.set(pt.id, pt);
            return ok({ status: 'completed' });
          }
          if (method === 'POST' && sub === 'points/delete') {
            const col = resolveCol(name);
            if (col) {
              const docId = body.filter?.should?.[0]?.must?.[0]?.match?.value
                || body.filter?.must?.[0]?.match?.value;
              for (const [id, pt] of col) {
                if (pt.payload.docId === docId) col.delete(id);
              }
            }
            return ok({ status: 'completed' });
          }
          if (method === 'POST' && sub === 'points/scroll') {
            const col = resolveCol(name);
            const pts = col ? [...col.values()] : [];
            return ok({ points: pts, next_page_offset: null });
          }
          if (method === 'GET' && sub.startsWith('points/')) {
            const ptId = sub.slice('points/'.length);
            const col = resolveCol(name);
            const pt = col ? col.get(ptId) : null;
            if (!pt) return { status: 404, body: { result: null } };
            return ok(pt);
          }
          if (method === 'POST' && sub === 'points/payload') {
            const col = resolveCol(name);
            for (const id of body.points || []) {
              const pt = col?.get(id);
              if (pt) pt.payload = { ...pt.payload, ...body.payload };
            }
            return ok({ status: 'completed' });
          }
        }
        return { status: 404, body: { result: null } };
      }, async () => {
        const store = new QdrantVectorStore('http://qdrant.local:6333', 'test-ns', 2);
        await store.replaceDocument('root-q', 'a.md', [
          { id: 'q1', docId: 'a.md', text: 'hello qdrant', embedding: [1, 0], meta: { tags: ['init'] } },
        ]);
        const updated = await store.updateChunksMeta('root-q', [
          { id: 'q1', meta: { tags: ['init', 'online'] } },
        ]);
        assert.equal(updated, 1);

        const listed = await store.listChunks('root-q', { filter: { tags: ['online'] } });
        assert.equal(listed.length, 1);
        assert.equal(listed[0].id, 'q1');
      });
    });
  });

  describe('4. NestJS HTTP 端到端集成（多格式上传、增量入库、异步重建、在线打标 API 与前端客户端）', () => {
    it('完整打通多格式上传、自动打标、异步重建进度、文档/切片在线改标、ACL 防越权与配置脱敏', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'flico-e11-e2e-'));
      const fixturesDir = join(workDir, 'fixtures');
      const vectorFile = join(workDir, 'vector.json');
      const traceDir = join(workDir, 'trace');

      await writeFile(join(workDir, '.keep'), '');
      const { mkdir } = require('node:fs/promises');
      await mkdir(fixturesDir, { recursive: true });
      await writeFile(join(fixturesDir, 'existing.pdf'), createSamplePdf({ compressed: true, withCmap: true }));
      await writeFile(join(fixturesDir, 'pricing.xlsx'), createSampleXlsx());

      const secretAdmin = 'admin-secret-e11-123456';
      const secretReader = 'reader-secret-e11-123456';
      const secretTenantB = 'tenantb-secret-e11-123456';

      const llmCalls = [];
      const mockLlm = {
        async chat(messages) {
          llmCalls.push(messages);
          const payload = JSON.parse(messages[1].content);
          if (payload.content) {
            return { output: JSON.stringify({ tags: ['llm-auto', 'enterprise'] }) };
          }
          return {
            output: JSON.stringify({
              chunks: (payload.chunks || []).map(c => ({ index: c.index, tags: ['llm-chunk'] })),
            }),
          };
        },
      };

      const app = await NestFactory.create(
        AppModule.register({
          ai: {
            llm: {
              default: 'tag-model',
              models: { 'tag-model': { use: mockLlm } },
            },
            embedding: {
              default: 'det',
              models: { det: { use: deterministicEmbedder() } },
            },
            store: {
              trace: traceDir,
              vector: vectorFile,
            },
            rag: {
              fixtures: { path: fixturesDir },
              chunk: { strategy: 'markdown', size: 600, overlap: 50 },
              acl: { enforceScope: true, publicScopeValue: 'public' },
              tagging: {
                rules: [
                  { id: 'rule-pdf-sec', formats: ['pdf'], keywords: ['安全', 'Audit'], tags: ['sec-rule'], scope: 'doc' },
                  { id: 'rule-vip-sla', keywords: ['99.95%'], tags: ['vip-sla'], scope: 'chunk' },
                ],
                llm: {
                  enabled: true,
                  level: 'doc',
                  taxonomy: ['llm-auto', 'enterprise', 'billing', 'llm-chunk'],
                  strictTaxonomy: false,
                },
              },
            },
            access: {
              keys: {
                adminA: { secret: secretAdmin, scope: 'tenant-a', ragRead: true, ingest: true },
                readerA: { secret: secretReader, scope: 'tenant-a', ragRead: true, ingest: false },
                adminB: { secret: secretTenantB, scope: 'tenant-b', ragRead: true, ingest: true },
              },
            },
          },
        }),
        { rawBody: true, logger: false },
      );
      app.useGlobalPipes(new RequestValidationPipe());
      await app.init();

      const reqAs = (keyId, secret, method, path, bodyObj) => {
        const body = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
        return dispatch(app, method, path, signedHeaders(keyId, secret, method, path, body), body);
      };

      try {
        // 1) 异步重建：解析 fixtures 中的 PDF + XLSX，同时触发规则打标 + LLM 自动打标
        const asyncRes = await reqAs('adminA', secretAdmin, 'POST', '/api/ai/rag/rebuild/async');
        assert.equal(asyncRes.status, 202);
        const jobId = asyncRes.body.data.jobId;
        assert.ok(jobId);

        let finalJob = null;
        for (let i = 0; i < 60; i++) {
          const poll = await reqAs('readerA', secretReader, 'GET', `/api/ai/rag/rebuild/jobs/${jobId}`);
          assert.equal(poll.status, 200);
          finalJob = poll.body.data;
          if (finalJob.status === 'succeeded' || finalJob.status === 'failed') break;
          await delay(20);
        }
        assert.equal(finalJob.status, 'succeeded');
        assert.equal(finalJob.progress, 100);
        assert.equal(finalJob.result.ingested, 2);
        assert.deepEqual(finalJob.result.succeeded.sort(), ['existing.pdf', 'pricing.xlsx']);

        // 任务列表接口
        const jobsRes = await reqAs('readerA', secretReader, 'GET', '/api/ai/rag/rebuild/jobs');
        assert.equal(jobsRes.status, 200);
        assert.ok(jobsRes.body.data.some(j => j.jobId === jobId));

        // 2) 开启 enforceScope 时，未标注租户的静态文档对 tenant-a 不可见（ACL 严格隔离）
        const unscopedPlainDocsRes = await reqAs('adminA', secretAdmin, 'GET', '/api/ai/rag/documents');
        assert.equal(unscopedPlainDocsRes.status, 200);
        assert.deepEqual(unscopedPlainDocsRes.body.data, []);

        // 3) POST /api/ai/rag/documents：只读权限被 403 拒绝；跨 scope 伪造被 403 拒绝
        const forbiddenUpload = await reqAs('readerA', secretReader, 'POST', '/api/ai/rag/documents', {
          docId: 'blocked.md',
          content: 'no permission',
        });
        assert.equal(forbiddenUpload.status, 403);

        const spoofScopeUpload = await reqAs('adminA', secretAdmin, 'POST', '/api/ai/rag/documents', {
          docId: 'spoof.md',
          content: 'try spoof',
          metadata: { scope: 'tenant-b' },
        });
        assert.equal(spoofScopeUpload.status, 403);

        // 4) 单文档 Base64 上传 DOCX（增量入库 + 规则打标 + LLM 打标 + 人工标签 + 持久化源文件）
        const docxBase64 = createSampleDocx().toString('base64');
        const uploadRes = await reqAs('adminA', secretAdmin, 'POST', '/api/ai/rag/documents', {
          docId: 'policies/refund.docx',
          contentBase64: docxBase64,
          filename: 'refund.docx',
          metadata: { department: 'finance' },
          tags: ['manual-priority'],
          autoTag: { rules: true, llm: true },
          persistSource: true,
        });
        assert.equal(uploadRes.status, 201);
        const up = uploadRes.body.data;
        assert.equal(up.docId, 'policies/refund.docx');
        assert.equal(up.format, 'docx');
        assert.ok(up.chunks >= 1);
        assert.equal(up.persistedSource, true);
        // 包含 parser keywords + rule + llm + manual 标签
        assert.ok(up.tags.includes('billing'));
        assert.ok(up.tags.includes('vip-sla'));
        assert.ok(up.tags.includes('llm-auto'));
        assert.ok(up.tags.includes('manual-priority'));
        assert.equal(up.tagSources['manual-priority'], 'manual');
        assert.equal(up.tagSources['llm-auto'], 'llm');
        // 确认源文件已落盘
        const persistedBuf = await readFile(join(fixturesDir, 'policies/refund.docx'));
        assert.equal(persistedBuf.length, Buffer.from(docxBase64, 'base64').length);

        // 5) GET /api/ai/rag/documents 默认保持精确 2 字段向后兼容且严格按租户隔离；?includeMeta=true 同步隔离
        const plainDocsA = await reqAs('readerA', secretReader, 'GET', '/api/ai/rag/documents');
        assert.equal(plainDocsA.status, 200);
        assert.equal(plainDocsA.body.data.length, 1);
        assert.deepEqual(Object.keys(plainDocsA.body.data[0]).sort(), ['chunks', 'docId']);
        assert.equal(plainDocsA.body.data[0].docId, 'policies/refund.docx');

        const plainDocsB = await reqAs('adminB', secretTenantB, 'GET', '/api/ai/rag/documents');
        assert.equal(plainDocsB.status, 200);
        assert.deepEqual(plainDocsB.body.data, []);

        const metaDocsA = await reqAs('readerA', secretReader, 'GET', '/api/ai/rag/documents?includeMeta=true');
        assert.equal(metaDocsA.status, 200);
        const refundDoc = metaDocsA.body.data.find(d => d.docId === 'policies/refund.docx');
        assert.ok(refundDoc);
        assert.equal(refundDoc.format, 'docx');
        assert.ok(refundDoc.tags.includes('vip-sla'));

        // tenant-b 不可见 tenant-a 的文档
        const metaDocsB = await reqAs('adminB', secretTenantB, 'GET', '/api/ai/rag/documents?includeMeta=true');
        assert.equal(metaDocsB.status, 200);
        assert.equal(metaDocsB.body.data.find(d => d.docId === 'policies/refund.docx'), undefined);

        // 6) 在线文档级手动打标 PATCH /api/ai/rag/documents/tags（add -> remove）并立即生效于检索过滤！
        const addDocTagRes = await reqAs('adminA', secretAdmin, 'PATCH', '/api/ai/rag/documents/tags', {
          docId: 'policies/refund.docx',
          mode: 'add',
          tags: ['online-reviewed'],
        });
        assert.equal(addDocTagRes.status, 200);
        assert.ok(addDocTagRes.body.data.tags.includes('online-reviewed'));
        assert.equal(addDocTagRes.body.data.tagSources['online-reviewed'], 'manual');

        // 无需重新向量化即可按新标签精准检索命中
        const previewByNewTag = await reqAs('readerA', secretReader, 'POST', '/api/ai/rag/preview', {
          query: 'enterprise refund SLA',
          topK: 3,
          filter: { tags: ['online-reviewed'] },
        });
        assert.equal(previewByNewTag.status, 201);
        assert.equal(previewByNewTag.body.data.hits.length, 1);
        assert.equal(previewByNewTag.body.data.hits[0].docId, 'policies/refund.docx');

        // 7) 切片列表 & 在线切片级手动打标 PATCH /api/ai/rag/chunks/tags
        const chunksRes = await reqAs('readerA', secretReader, 'GET', '/api/ai/rag/chunks?docId=policies%2Frefund.docx');
        assert.equal(chunksRes.status, 200);
        assert.ok(chunksRes.body.data.items.length >= 1);
        const chunkId = chunksRes.body.data.items[0].id;

        const chunkTagRes = await reqAs('adminA', secretAdmin, 'PATCH', '/api/ai/rag/chunks/tags', {
          chunkId,
          mode: 'add',
          tags: ['chunk-hotspot'],
        });
        assert.equal(chunkTagRes.status, 200);
        assert.equal(chunkTagRes.body.data.updatedChunks, 1);
        assert.ok(chunkTagRes.body.data.chunks[0].tags.includes('chunk-hotspot'));

        // tenant-b 尝试给 tenant-a 的切片改标 -> 返回 404（ACL 隔离）
        const crossTenantTagRes = await reqAs('adminB', secretTenantB, 'PATCH', '/api/ai/rag/chunks/tags', {
          chunkId,
          mode: 'add',
          tags: ['hijack'],
        });
        assert.equal(crossTenantTagRes.status, 404);

        // 8) 在线自动打标 POST /api/ai/rag/tags/auto（临时规则 Dry Run 预览 -> 真实应用 + LLM 切片打标）
        const dryRunRes = await reqAs('adminA', secretAdmin, 'POST', '/api/ai/rag/tags/auto', {
          docId: 'policies/refund.docx',
          engine: 'rules',
          rules: [{ id: 'adhoc-1', keywords: ['business days'], tags: ['adhoc-sla-days'], scope: 'chunk' }],
          dryRun: true,
        });
        assert.equal(dryRunRes.status, 201);
        assert.equal(dryRunRes.body.data.dryRun, true);
        assert.equal(dryRunRes.body.data.updatedChunks, 0);
        assert.ok(dryRunRes.body.data.documents[0].addedTags.includes('adhoc-sla-days'));

        // Dry run 未写入
        const afterDryChunk = await reqAs('readerA', secretReader, 'GET', `/api/ai/rag/chunk?id=${encodeURIComponent(chunkId)}`);
        assert.equal(afterDryChunk.body.data.meta.tags.includes('adhoc-sla-days'), false);

        // 正式应用临时规则 + LLM chunk 级打标
        const applyAutoRes = await reqAs('adminA', secretAdmin, 'POST', '/api/ai/rag/tags/auto', {
          docId: 'policies/refund.docx',
          engine: 'both',
          level: 'chunk',
          rules: [{ id: 'adhoc-1', keywords: ['business days'], tags: ['adhoc-sla-days'], scope: 'chunk' }],
          dryRun: false,
        });
        assert.equal(applyAutoRes.status, 201);
        assert.ok(applyAutoRes.body.data.updatedChunks >= 1);
        assert.ok(applyAutoRes.body.data.documents[0].finalTags.includes('adhoc-sla-days'));
        assert.ok(applyAutoRes.body.data.documents[0].finalTags.includes('llm-chunk'));

        // 9) 标签总览 GET /api/ai/rag/tags 与规则查询 GET /api/ai/rag/tagging/rules
        const tagsRes = await reqAs('readerA', secretReader, 'GET', '/api/ai/rag/tags');
        assert.equal(tagsRes.status, 200);
        assert.ok(tagsRes.body.data.tags.some(t => t.tag === 'adhoc-sla-days' && t.chunks >= 1));
        assert.equal(tagsRes.body.data.tagging.rules.length, 2);

        const rulesRes = await reqAs('readerA', secretReader, 'GET', '/api/ai/rag/tagging/rules');
        assert.equal(rulesRes.status, 200);
        assert.equal(rulesRes.body.data.llm.enabled, true);
        assert.equal(rulesRes.body.data.rules.length, 2);

        // 10) GET /api/ai/agent/config 返回脱敏后的 rag.tagging 摘要
        const ts = String(Date.now());
        const legacySign = createHash('md5').update(`klx05hb3n1c9ujp8uhxbs2ikkiowp212_${ts}`).digest('hex');
        const cfgRes = await dispatch(app, 'GET', '/api/ai/agent/config', { s_t: ts, s_sign: legacySign }, '');
        assert.equal(cfgRes.status, 200);
        const ragCfg = cfgRes.body.data ? cfgRes.body.data.rag : cfgRes.body.rag;
        assert.deepEqual(ragCfg.tagging, {
          enabled: true,
          rulesCount: 2,
          llmEnabled: true,
          llmLevel: 'doc',
          taxonomyCount: 4,
        });
      } finally {
        await app.close();
        await rm(workDir, { recursive: true, force: true });
      }
    });

    it('前端 ai-client.js 暴露全套 E11 上传、异步重建与在线打标 API 方法', async () => {
      const modUrl = pathToFileURL(join(__dirname, '../../app/pages/ai-studio/api/ai-client.js')).href;
      const { aiApi } = await import(modUrl);
      const expectedMethods = [
        'listRagDocuments',
        'upsertRagDocument',
        'updateRagDocumentTags',
        'rebuildRagAsync',
        'listRagRebuildJobs',
        'getRagRebuildJob',
        'listRagChunks',
        'updateRagChunksTags',
        'listRagTags',
        'getRagTaggingRules',
        'autoTagRag',
      ];
      for (const name of expectedMethods) {
        assert.equal(typeof aiApi[name], 'function', `aiApi.${name} should be a function`);
      }
    });

    it('E11 修复回归：MySQL 原文源无损保存并重建二进制 DOCX/XLSX（兼容 body_blob 列与无 blob 列旧表）', async () => {
      const docxBuf = createSampleDocx();
      const xlsxBuf = createSampleXlsx();

      const makeFakeMysqlRagDb = (hasBlobCol) => {
        const rows = new Map();
        const db = (table) => {
          assert.equal(table, 'flico_rag_documents');
          let cond = {};
          const builder = {
            where(a, b) {
              if (typeof a === 'string') cond[a] = b;
              else Object.assign(cond, a);
              return builder;
            },
            select() {
              return builder;
            },
            orderBy() {
              return Promise.resolve(
                [...rows.values()]
                  .filter(r => (!cond.collection || r.collection === cond.collection))
                  .sort((x, y) => x.doc_id.localeCompare(y.doc_id))
                  .map(r => (hasBlobCol ? { ...r } : { collection: r.collection, doc_id: r.doc_id, body: r.body })),
              );
            },
            async first() {
              const key = `${cond.collection}:${cond.doc_id}`;
              return rows.get(key) ?? undefined;
            },
            async insert(row) {
              rows.set(`${row.collection}:${row.doc_id}`, { ...row });
            },
            async update(patch) {
              const key = `${cond.collection}:${cond.doc_id}`;
              const prev = rows.get(key);
              if (prev) rows.set(key, { ...prev, ...patch });
            },
          };
          return builder;
        };
        db.client = { dialect: 'mysql2' };
        db.schema = {
          async hasColumn(table, col) {
            return table === 'flico_rag_documents' && col === 'body_blob' && hasBlobCol;
          },
        };
        return db;
      };

      for (const hasBlobCol of [true, false]) {
        const fakeDb = makeFakeMysqlRagDb(hasBlobCol);
        const cfg = makeConfig({ ai: { rag: { source: { driver: 'mysql', collection: 'office-col' } } } });
        const source = resolveRagSource(cfg, fakeDb);

        await source.saveDocument('handbook.docx', docxBuf);
        await source.saveDocument('pricing.xlsx', xlsxBuf);
        await source.saveDocument('plain.md', '# Hello Plain\nBody text');

        const docs = await source.documents();
        assert.equal(docs.length, 3);

        const docxDoc = docs.find(d => d.docId === 'handbook.docx');
        const parsedDocx = await docxDoc.readParsed();
        assert.equal(parsedDocx.format, 'docx');
        assert.ok(parsedDocx.text.includes('Refund Policy & SLA'));
        assert.ok(parsedDocx.text.includes('3 business days'));
        assert.ok((await docxDoc.read()).includes('Refund Policy & SLA'));

        const xlsxDoc = docs.find(d => d.docId === 'pricing.xlsx');
        const parsedXlsx = await xlsxDoc.readParsed();
        assert.equal(parsedXlsx.format, 'xlsx');
        assert.ok(parsedXlsx.text.includes('Pricing'));

        const mdDoc = docs.find(d => d.docId === 'plain.md');
        assert.equal(await mdDoc.read(), '# Hello Plain\nBody text');
      }
    });

    it('G01 + G06 修复回归：RAG 列表/删除/同名覆盖严格租户隔离，persistSource 持久化元数据与手动标签且重建后不丢失', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'flico-g01-g06-'));
      const fixturesDir = join(workDir, 'fixtures');
      const vectorFile = join(workDir, 'vector.json');
      const traceDir = join(workDir, 'trace');
      const { mkdir } = require('node:fs/promises');
      await mkdir(fixturesDir, { recursive: true });

      const secretA = 'g01-secret-tenant-a-123';
      const secretB = 'g01-secret-tenant-b-456';

      const app = await NestFactory.create(
        AppModule.register({
          ai: {
            embedding: {
              default: 'det',
              models: { det: { use: deterministicEmbedder() } },
            },
            store: {
              trace: traceDir,
              vector: vectorFile,
            },
            rag: {
              fixtures: { path: fixturesDir },
              chunk: { strategy: 'markdown', size: 600, overlap: 50 },
              acl: { enforceScope: true },
            },
            access: {
              keys: {
                tenantA: { secret: secretA, scope: 'tenant-a', ragRead: true, ingest: true },
                tenantB: { secret: secretB, scope: 'tenant-b', ragRead: true, ingest: true },
              },
            },
          },
        }),
        { rawBody: true, logger: false },
      );
      app.useGlobalPipes(new RequestValidationPipe());
      await app.init();

      const reqAs = (keyId, secret, method, path, bodyObj) => {
        const body = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
        return dispatch(app, method, path, signedHeaders(keyId, secret, method, path, body), body);
      };

      try {
        // 1) A 与 B 各自上传文档（带部门元数据、手动标签并持久化源文件）
        const upA = await reqAs('tenantA', secretA, 'POST', '/api/ai/rag/documents', {
          docId: 'policy/shared.md',
          content: '# Tenant A Refund Policy\nTenant A refund SLA is 3 days.',
          metadata: { department: 'finance', owner: 'team-a' },
          tags: ['manual-a', 'billing'],
          persistSource: true,
        });
        assert.equal(upA.status, 201);
        assert.equal(upA.body.data.persistedSource, true);

        const upB = await reqAs('tenantB', secretB, 'POST', '/api/ai/rag/documents', {
          docId: 'policy/secret-b.md',
          content: '# Tenant B Secret Policy\nTenant B security handbook.',
          metadata: { department: 'legal', owner: 'team-b' },
          tags: ['manual-b'],
          persistSource: true,
        });
        assert.equal(upB.status, 201);

        // 2) G01：A 无法列出 B 的文档名（即使不带 includeMeta）
        const listA = await reqAs('tenantA', secretA, 'GET', '/api/ai/rag/documents');
        assert.equal(listA.status, 200);
        assert.deepEqual(listA.body.data.map(d => d.docId), ['policy/shared.md']);

        const listB = await reqAs('tenantB', secretB, 'GET', '/api/ai/rag/documents');
        assert.equal(listB.status, 200);
        assert.deepEqual(listB.body.data.map(d => d.docId), ['policy/secret-b.md']);

        // 3) G01：A 无法删除 B 的文档
        const crossDelete = await reqAs('tenantA', secretA, 'DELETE', '/api/ai/rag/documents', {
          docId: 'policy/secret-b.md',
        });
        assert.equal(crossDelete.status, 404);
        const listBAfterCrossDel = await reqAs('tenantB', secretB, 'GET', '/api/ai/rag/documents');
        assert.deepEqual(listBAfterCrossDel.body.data.map(d => d.docId), ['policy/secret-b.md']);

        // 4) G01：A 无法使用相同 docId 覆盖 B 的索引或原文，B 也无法覆盖 A 的索引
        const crossOverwriteByA = await reqAs('tenantA', secretA, 'POST', '/api/ai/rag/documents', {
          docId: 'policy/secret-b.md',
          content: 'hijacked by A',
          persistSource: true,
        });
        assert.equal(crossOverwriteByA.status, 403);

        const crossOverwriteByB = await reqAs('tenantB', secretB, 'POST', '/api/ai/rag/documents', {
          docId: 'policy/shared.md',
          content: 'hijacked by B',
        });
        assert.equal(crossOverwriteByB.status, 403);

        // 确认 B 的原文与索引毫发无损
        const previewB = await reqAs('tenantB', secretB, 'POST', '/api/ai/rag/preview', {
          query: 'Tenant B security handbook',
          topK: 3,
        });
        assert.equal(previewB.status, 201);
        assert.equal(previewB.body.data.hits.length, 1);
        assert.match(previewB.body.data.hits[0].text, /Tenant B security handbook/);

        // 5) G06 + K03：重建索引后，上传时的租户 scope、部门元数据与手动标签必须完整保留；
        //    且租户 A 触发同步重建时，响应中仅暴露本租户可见文档，绝不泄漏租户 B 的私有文件名
        const rebuildRes = await reqAs('tenantA', secretA, 'POST', '/api/ai/rag/rebuild');
        assert.equal(rebuildRes.status, 201);
        assert.deepEqual(rebuildRes.body.data.succeeded, ['policy/shared.md']);
        assert.ok(!JSON.stringify(rebuildRes.body).includes('policy/secret-b.md'));

        const listAAfterRebuild = await reqAs('tenantA', secretA, 'GET', '/api/ai/rag/documents?includeMeta=true');
        assert.equal(listAAfterRebuild.status, 200);
        assert.equal(listAAfterRebuild.body.data.length, 1);
        assert.equal(listAAfterRebuild.body.data[0].docId, 'policy/shared.md');
        assert.equal(listAAfterRebuild.body.data[0].meta.scope, 'tenant-a');
        assert.equal(listAAfterRebuild.body.data[0].meta.department, 'finance');
        assert.ok(listAAfterRebuild.body.data[0].tags.includes('manual-a'));
        assert.equal(listAAfterRebuild.body.data[0].tagSources['manual-a'], 'manual');

        const previewAAfterRebuild = await reqAs('tenantA', secretA, 'POST', '/api/ai/rag/preview', {
          query: 'Tenant A refund SLA',
          topK: 3,
          filter: { department: 'finance', tags: ['manual-a'] },
        });
        assert.equal(previewAAfterRebuild.status, 201);
        assert.equal(previewAAfterRebuild.body.data.hits.length, 1);
        assert.equal(previewAAfterRebuild.body.data.hits[0].docId, 'policy/shared.md');

        const listBAfterRebuild = await reqAs('tenantB', secretB, 'GET', '/api/ai/rag/documents?includeMeta=true');
        assert.equal(listBAfterRebuild.status, 200);
        assert.equal(listBAfterRebuild.body.data.length, 1);
        assert.equal(listBAfterRebuild.body.data[0].docId, 'policy/secret-b.md');
        assert.equal(listBAfterRebuild.body.data[0].meta.department, 'legal');
        assert.ok(listBAfterRebuild.body.data[0].tags.includes('manual-b'));

        // 6) G06 MySQL 源回归：有 meta_json 列与无 meta_json 旧表均完整保留上传元数据与手动标签
        for (const hasMetaCol of [true, false]) {
          const rows = new Map();
          const fakeDb = (table) => {
            assert.equal(table, 'flico_rag_documents');
            const cond = {};
            const builder = {
              where(a, b) {
                if (typeof a === 'string') cond[a] = b;
                else Object.assign(cond, a);
                return builder;
              },
              select() { return builder; },
              orderBy() {
                return Promise.resolve(
                  [...rows.values()]
                    .filter(r => (!cond.collection || r.collection === cond.collection))
                    .sort((x, y) => x.doc_id.localeCompare(y.doc_id))
                    .map(r => (hasMetaCol ? { ...r } : { collection: r.collection, doc_id: r.doc_id, body: r.body, body_blob: r.body_blob })),
                );
              },
              async first() {
                return rows.get(`${cond.collection}:${cond.doc_id}`);
              },
              async insert(row) {
                rows.set(`${row.collection}:${row.doc_id}`, { ...row });
              },
              async update(patch) {
                const key = `${cond.collection}:${cond.doc_id}`;
                const prev = rows.get(key);
                if (prev) rows.set(key, { ...prev, ...patch });
              },
            };
            return builder;
          };
          fakeDb.client = { dialect: 'mysql2' };
          fakeDb.schema = {
            async hasColumn(table, col) {
              if (table !== 'flico_rag_documents') return false;
              if (col === 'body_blob') return true;
              if (col === 'meta_json') return hasMetaCol;
              return false;
            },
          };

          const mysqlSource = resolveRagSource(
            makeConfig({ ai: { rag: { source: { driver: 'mysql', collection: 'meta-col' } } } }),
            fakeDb,
          );
          await mysqlSource.saveDocument('dept/doc.md', '# Policy\nBody', {
            metadata: { scope: 'tenant-a', department: 'finance' },
            tags: ['manual-mysql'],
          });
          await mysqlSource.saveDocument('dept/file.docx', createSampleDocx(), {
            metadata: { scope: 'tenant-a', department: 'finance' },
            tags: ['docx-manual'],
          });

          const mysqlDocs = await mysqlSource.documents();
          assert.equal(mysqlDocs.length, 2);
          const md = mysqlDocs.find(d => d.docId === 'dept/doc.md');
          assert.equal(await md.read(), '# Policy\nBody');
          assert.deepEqual(await md.readMetadata(), {
            metadata: { scope: 'tenant-a', department: 'finance' },
            tags: ['manual-mysql'],
          });
          const docx = mysqlDocs.find(d => d.docId === 'dept/file.docx');
          assert.ok((await docx.readParsed()).text.includes('Refund Policy & SLA'));
          assert.deepEqual(await docx.readMetadata(), {
            metadata: { scope: 'tenant-a', department: 'finance' },
            tags: ['docx-manual'],
          });
        }
      } finally {
        await app.close();
        await rm(workDir, { recursive: true, force: true });
      }
    });

    it('H02 修复回归：RAG 原文保存失败时不发布新索引，且索引写入失败时自动回滚原文', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'flico-h02-rag-'));
      const docsDir = join(workDir, 'docs');
      const vectorPath = join(workDir, 'vector.json');
      await mkdir(docsDir, { recursive: true });

      const app = await NestFactory.create(AppModule.register({
        ai: {
          embedding: {
            default: 'det',
            models: { det: { use: deterministicEmbedder() } },
          },
          store: {
            trace: join(workDir, 'trace'),
            memory: join(workDir, 'memory'),
            vector: vectorPath,
          },
          rag: {
            fixtures: { path: docsDir },
            acl: { enforceScope: true },
          },
        },
      }), { logger: false, rawBody: true, abortOnError: false });

      try {
        await app.init();
        const retriever = app.get(RetrieverService);

        // 1) 上传初始版本 v1
        await retriever.upsertDocument(
          {
            docId: 'policy/refund.md',
            content: 'Version1 original refund window is 7 days.',
            persistSource: true,
            metadata: { department: 'finance' },
            tags: ['v1-tag'],
          },
          { scope: 'tenant-a' },
        );
        const initialRes = await retriever.preview(undefined, 'refund window', 3, { scope: 'tenant-a' });
        assert.equal(initialRes.hits.length, 1);
        assert.ok(initialRes.hits[0].text.includes('Version1 original'));

        // 2) 注入原文存储保存失败 -> 调用抛错，但已发布的索引与原文均须保持 v1
        const origSaveDocument = retriever.source.saveDocument.bind(retriever.source);
        retriever.source.saveDocument = async () => {
          throw new Error('simulated source disk full');
        };
        await assert.rejects(
          () => retriever.upsertDocument(
            {
              docId: 'policy/refund.md',
              content: 'Version2 unpublished refund window is 30 days.',
              persistSource: true,
              metadata: { department: 'finance' },
              tags: ['v2-tag'],
            },
            { scope: 'tenant-a' },
          ),
          /simulated source disk full/,
        );
        retriever.source.saveDocument = origSaveDocument;

        const resAfterSourceFailure = await retriever.preview(undefined, 'refund window', 3, { scope: 'tenant-a' });
        assert.equal(resAfterSourceFailure.hits.length, 1);
        assert.ok(resAfterSourceFailure.hits[0].text.includes('Version1 original'), '原文保存失败后不得发布新索引');
        assert.ok(!resAfterSourceFailure.hits[0].text.includes('Version2 unpublished'));
        const sourceAfterFailure = await readFile(join(docsDir, 'policy/refund.md'), 'utf8');
        assert.ok(sourceAfterFailure.includes('Version1 original'));

        // 3) 注入向量索引替换失败 -> 调用抛错，且已写入的原文与元数据回滚回 v1
        const origReplace = retriever.vectorStore.replaceDocument.bind(retriever.vectorStore);
        retriever.vectorStore.replaceDocument = async () => {
          throw new Error('simulated vector store write failure');
        };
        await assert.rejects(
          () => retriever.upsertDocument(
            {
              docId: 'policy/refund.md',
              content: 'Version3 rolled back content',
              persistSource: true,
              metadata: { department: 'legal' },
              tags: ['v3-tag'],
            },
            { scope: 'tenant-a' },
          ),
          /simulated vector store write failure/,
        );
        const sourceAfterVectorFailure = await readFile(join(docsDir, 'policy/refund.md'), 'utf8');
        assert.ok(sourceAfterVectorFailure.includes('Version1 original'), '索引写入失败时原有文档必须回滚到旧版本');
        const metaAfterVectorFailure = await retriever.source.readDocumentMetadata('policy/refund.md');
        assert.equal(metaAfterVectorFailure.metadata.department, 'finance');
        assert.deepEqual(metaAfterVectorFailure.tags, ['v1-tag']);

        // 新建文档在向量写入失败时也应回滚删除残留原文
        await assert.rejects(
          () => retriever.upsertDocument(
            {
              docId: 'policy/brand-new.md',
              content: 'New doc that fails indexing',
              persistSource: true,
            },
            { scope: 'tenant-a' },
          ),
          /simulated vector store write failure/,
        );
        const orphanSnapshot = await retriever.source.readDocumentSnapshot('policy/brand-new.md');
        assert.equal(orphanSnapshot, null, '新建文档索引失败时必须清理未发布原文');
        retriever.vectorStore.replaceDocument = origReplace;
      } finally {
        await app.close();
        await rm(workDir, { recursive: true, force: true });
      }
    });

    it('跨实例重建跳过扫描后已更新的文档，保留最新原文和切片', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'flico-rebuild-'));
      try {
        const dir = join(workDir, 'docs');
        await mkdir(dir);
        await writeFile(join(dir, 'policy.md'), 'old policy');
        const file = join(workDir, 'vectors.json');
        const source = directoryRagSource(dir);
        const writer = new RetrieverService(new FileVectorStore(file), makeConfig({
          ai: { embedding: { use: deterministicEmbedder() } },
        }), source);
        const store = new FileVectorStore(file);
        const reader = new RetrieverService(store, makeConfig({
          ai: {
            embedding: {
              use: {
                async embed(texts) {
                  await writer.upsertDocument({ docId: 'policy.md', content: 'new policy', persistSource: true });
                  return deterministicEmbedder().embed(texts);
                },
              },
            },
          },
        }), source);
        const result = await reader.rebuild();
        assert.deepEqual(result.skipped, ['policy.md']);
        assert.equal(await readFile(join(dir, 'policy.md'), 'utf8'), 'new policy');
        assert.deepEqual((await store.listChunks(source.key)).map(item => item.text), ['new policy']);
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    });

    it('空目录扫描后并发新增的文档不会被空快照清除', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'flico-empty-'));
      try {
        const store = new FileVectorStore(join(dir, 'vectors.json'));
        const config = makeConfig({ ai: { embedding: { use: deterministicEmbedder() } } });
        const writer = new RetrieverService(store, config, directoryRagSource(dir));
        const reader = new RetrieverService(store, config, {
          key: dir,
          async documents() {
            await writer.upsertDocument({ docId: 'new.md', content: 'new doc' });
            return [];
          },
        });
        await reader.rebuild();
        assert.deepEqual((await store.listChunks(dir)).map(item => item.text), ['new doc']);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('J03 修复回归：多检索实例共享向量存储或文件索引并发上传同名新 docId 时严格互斥，禁止后写入租户覆盖先写入租户', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'flico-j03-rag-'));
      try {
        const docsDir1 = join(workDir, 'docs-shared-store');
        const vectorFile1 = join(workDir, 'vector-shared.json');
        await mkdir(docsDir1, { recursive: true });

        const delayedEmbedder = {
          async embed(texts) {
            await delay(25);
            return deterministicEmbedder().embed(texts);
          },
        };
        const cfg1 = makeConfig({
          ai: {
            embedding: { default: 'det', models: { det: { use: delayedEmbedder } } },
            rag: {
              fixtures: { path: docsDir1 },
              acl: { enforceScope: true },
            },
          },
        });

        // 1) 两个独立 RetrieverService 共享同一个 FileVectorStore，并发上传同一新 docId
        const sharedStore = new FileVectorStore(vectorFile1);
        const sharedSource = directoryRagSource(docsDir1);
        const retrieverA = new RetrieverService(sharedStore, cfg1, sharedSource);
        const retrieverB = new RetrieverService(sharedStore, cfg1, sharedSource);

        const [resA, resB] = await Promise.allSettled([
          retrieverA.upsertDocument(
            { docId: 'race/shared.md', content: 'Tenant A confidential policy', persistSource: true },
            { scope: 'tenant-a' },
          ),
          retrieverB.upsertDocument(
            { docId: 'race/shared.md', content: 'Tenant B competing policy', persistSource: true },
            { scope: 'tenant-b' },
          ),
        ]);

        const fulfilled1 = [resA, resB].filter(r => r.status === 'fulfilled');
        const rejected1 = [resA, resB].filter(r => r.status === 'rejected');
        assert.equal(fulfilled1.length, 1, '同名新文档并发上传仅允许先获取锁的租户成功');
        assert.equal(rejected1.length, 1, '后进入的跨租户上传必须被拒绝');
        assert.match(rejected1[0].reason.message, /cannot be overwritten outside caller access scope/);

        const winnerScope = resA.status === 'fulfilled' ? 'tenant-a' : 'tenant-b';
        const loserScope = winnerScope === 'tenant-a' ? 'tenant-b' : 'tenant-a';
        const winnerDocs = await retrieverA.listDocuments(undefined, { scope: winnerScope });
        const loserDocs = await retrieverB.listDocuments(undefined, { scope: loserScope });
        assert.deepEqual(winnerDocs.map(d => d.docId), ['race/shared.md']);
        assert.deepEqual(loserDocs, []);

        // 2) 两个完全独立的 FileVectorStore 实例共享同一磁盘 vector.json，同样保持跨实例互斥与最新状态可见
        const docsDir2 = join(workDir, 'docs-two-stores');
        const vectorFile2 = join(workDir, 'vector-two-instances.json');
        await mkdir(docsDir2, { recursive: true });
        const cfg2 = makeConfig({
          ai: {
            embedding: { default: 'det', models: { det: { use: delayedEmbedder } } },
            rag: {
              fixtures: { path: docsDir2 },
              acl: { enforceScope: true },
            },
          },
        });
        const independentStoreA = new FileVectorStore(vectorFile2);
        const independentStoreB = new FileVectorStore(vectorFile2);
        const indRetA = new RetrieverService(independentStoreA, cfg2, directoryRagSource(docsDir2));
        const indRetB = new RetrieverService(independentStoreB, cfg2, directoryRagSource(docsDir2));

        const [indResA, indResB] = await Promise.allSettled([
          indRetA.upsertDocument(
            { docId: 'race/two-instances.md', content: 'Instance A doc' },
            { scope: 'tenant-a' },
          ),
          indRetB.upsertDocument(
            { docId: 'race/two-instances.md', content: 'Instance B doc' },
            { scope: 'tenant-b' },
          ),
        ]);
        assert.equal([indResA, indResB].filter(r => r.status === 'fulfilled').length, 1);
        assert.equal([indResA, indResB].filter(r => r.status === 'rejected').length, 1);

        // 3) 未实现 withDocumentLock 的自定义共享 VectorStore：通过共享存储兜底锁同样防止并发覆盖
        const customRecords = new Map();
        const customStore = {
          async upsert(records) {
            for (const r of records) customRecords.set(r.id, r);
          },
          async replaceDocument(root, docId, records) {
            await delay(20);
            for (const [id, rec] of customRecords) {
              if (rec.root === root && rec.docId === docId) customRecords.delete(id);
            }
            for (const r of records) customRecords.set(r.id, { ...r, root });
          },
          async listChunks(root, opts = {}) {
            return [...customRecords.values()]
              .filter(r => r.root === root && (!opts.docId || r.docId === opts.docId))
              .map(({ id, docId, text, meta }) => ({ id, docId, text, meta }));
          },
          async query() {
            return [];
          },
        };
        const customRetA = new RetrieverService(customStore, cfg2, directoryRagSource(docsDir2));
        const customRetB = new RetrieverService(customStore, cfg2, directoryRagSource(docsDir2));
        const [cResA, cResB] = await Promise.allSettled([
          customRetA.upsertDocument({ docId: 'race/custom.md', content: 'Custom A' }, { scope: 'tenant-a' }),
          customRetB.upsertDocument({ docId: 'race/custom.md', content: 'Custom B' }, { scope: 'tenant-b' }),
        ]);
        assert.equal([cResA, cResB].filter(r => r.status === 'fulfilled').length, 1);
        assert.equal([cResA, cResB].filter(r => r.status === 'rejected').length, 1);
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    });

    it('K02 修复回归：QdrantVectorStore 文档锁在独立多进程及跨主机 Qdrant 服务端均严格互斥（峰值并发 = 1）', async () => {
      const { spawn } = require('node:child_process');
      const workDir = await mkdtemp(join(tmpdir(), 'flico-k02-qdrant-'));

      try {
        // 1) 两个独立 Node 子进程对相同 Qdrant URL、命名空间、文档并发加锁 -> 临界区峰值严格为 1
        const logFile = join(workDir, 'events.log');
        const localLockDir = join(workDir, 'local-locks');
        const workerScript = join(workDir, 'qdrant-lock-worker.cjs');
        const storeModulePath = join(__dirname, '../../dist/ai/store/reference/qdrant-vector.store.js');
        await writeFile(workerScript, [
          "const { appendFileSync } = require('node:fs');",
          `const { QdrantVectorStore } = require(${JSON.stringify(storeModulePath)});`,
          'const workerId = process.argv[2];',
          'const logFile = process.argv[3];',
          'const localLockDir = process.argv[4];',
          'const url = process.argv[5];',
          '(async () => {',
          "  const store = new QdrantVectorStore(url, 'k02-ns', 4, undefined, { localLockDir });",
          "  await store.withDocumentLock('root-k02', 'shared-doc.md', async () => {",
          '    appendFileSync(logFile, `enter:${workerId}\\n`);',
          '    await new Promise(r => setTimeout(r, 80));',
          '    appendFileSync(logFile, `exit:${workerId}\\n`);',
          '  });',
          '})().catch((err) => { console.error(err); process.exit(1); });',
        ].join('\n'), 'utf8');

        const runWorker = (id, url, lockDir) => new Promise((resolve, reject) => {
          const child = spawn(process.execPath, [workerScript, id, logFile, lockDir, url], { stdio: 'pipe' });
          let stderr = '';
          child.stderr.on('data', d => { stderr += d.toString(); });
          child.on('exit', code => {
            if (code === 0) resolve();
            else reject(new Error(`Worker ${id} exited ${code}: ${stderr}`));
          });
        });

        await Promise.all([
          runWorker('p1', 'http://127.0.0.1:19999', localLockDir),
          runWorker('p2', 'http://127.0.0.1:19999', localLockDir),
        ]);

        const lines = (await readFile(logFile, 'utf8')).trim().split('\n').filter(Boolean);
        assert.equal(lines.length, 4);
        let active = 0;
        let peak = 0;
        for (const line of lines) {
          if (line.startsWith('enter:')) active++;
          else if (line.startsWith('exit:')) active--;
          if (active > peak) peak = active;
        }
        assert.equal(peak, 1, `Two separate Node processes must never overlap in critical section (events=${lines.join(',')})`);

        // 2) 模拟跨主机（不同 localLockDir）通过 Qdrant 服务端锁集合（PUT 200 / 409 + 租约过期回收）互斥
        const lockCollections = new Map();
        let conflictCount = 0;
        const mockUrl = 'http://qdrant-dist.local:6333';

        await withMockFetch(async ({ method, url, body }) => {
          const urlObj = new URL(url);
          const m = /^\/collections\/([^/]+)(?:\/(.*))?$/.exec(urlObj.pathname);
          if (!m) return { status: 404, body: { result: null } };
          const colName = m[1];
          const sub = m[2] || '';
          if (method === 'PUT' && !sub) {
            if (lockCollections.has(colName)) {
              conflictCount++;
              return { status: 409, body: { status: { error: 'Collection already exists' } } };
            }
            lockCollections.set(colName, new Map());
            return { status: 200, body: { result: true } };
          }
          if (method === 'DELETE' && !sub) {
            const existed = lockCollections.delete(colName);
            return { status: existed ? 200 : 404, body: { result: existed } };
          }
          if (method === 'PUT' && sub === 'points') {
            const col = lockCollections.get(colName);
            if (!col) return { status: 404, body: { result: null } };
            for (const pt of body?.points || []) col.set(pt.id, pt);
            return { status: 200, body: { result: { status: 'completed' } } };
          }
          if (method === 'GET' && sub.startsWith('points/')) {
            const col = lockCollections.get(colName);
            const pt = col?.get(sub.slice('points/'.length));
            if (!pt) return { status: 404, body: { result: null } };
            return { status: 200, body: { result: pt } };
          }
          return { status: 404, body: { result: null } };
        }, async () => {
          const host1Store = new QdrantVectorStore(mockUrl, 'k02-dist', 4, undefined, {
            localLockDir: join(workDir, 'host-1-locks'),
            lockTtlMs: 2_000,
            lockTimeoutMs: 5_000,
          });
          const host2Store = new QdrantVectorStore(mockUrl, 'k02-dist', 4, undefined, {
            localLockDir: join(workDir, 'host-2-locks'),
            lockTtlMs: 2_000,
            lockTimeoutMs: 5_000,
          });

          let remoteActive = 0;
          let remotePeak = 0;
          await Promise.all([
            host1Store.withDocumentLock('root-dist', 'shared.md', async () => {
              remoteActive++;
              remotePeak = Math.max(remotePeak, remoteActive);
              await delay(70);
              remoteActive--;
            }),
            host2Store.withDocumentLock('root-dist', 'shared.md', async () => {
              remoteActive++;
              remotePeak = Math.max(remotePeak, remoteActive);
              await delay(70);
              remoteActive--;
            }),
          ]);
          assert.equal(remotePeak, 1, 'Cross-host Qdrant distributed lock must prevent concurrent entry');
          assert.ok(conflictCount >= 1, 'Second host should observe Qdrant 409 conflict and wait');
          assert.equal(lockCollections.size, 0, 'Lock collection must be cleaned up after release');

          // 3) 僵尸过期锁自动回收验证
          const expiredHash = createHash('sha256')
            .update(`${mockUrl}\0${host1Store.alias('root-dist')}\0stale.md`)
            .digest('hex')
            .slice(0, 32);
          const expiredCol = `flico-rag-lock-${expiredHash}`;
          lockCollections.set(expiredCol, new Map([
            ['00000000-0000-0000-0000-000000000001', {
              id: '00000000-0000-0000-0000-000000000001',
              payload: { owner: 'crashed-host', expiresAt: Date.now() - 1000 },
            }],
          ]));
          let ranAfterReclaim = false;
          await host2Store.withDocumentLock('root-dist', 'stale.md', async () => {
            ranAfterReclaim = true;
          });
          assert.equal(ranAfterReclaim, true);
          assert.equal(lockCollections.size, 0);
        });
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    });

    it('K03 修复回归：RAG 重建任务列表、单任务查询与同步重建均严格按租户隔离，A 不得看到 B 的任务或私有文件名', async () => {
      const workDir = await mkdtemp(join(tmpdir(), 'flico-k03-rag-'));
      const fixturesDir = join(workDir, 'fixtures');
      const vectorFile = join(workDir, 'vector.json');
      const traceDir = join(workDir, 'trace');
      await mkdir(fixturesDir, { recursive: true });

      const secretA = 'k03-secret-a';
      const secretB = 'k03-secret-b';
      const secretAdmin = 'k03-secret-admin';

      const app = await NestFactory.create(
        AppModule.register({
          ai: {
            embedding: { default: 'det', models: { det: { use: deterministicEmbedder() } } },
            store: { trace: traceDir, vector: vectorFile },
            rag: {
              fixtures: { path: fixturesDir },
              acl: { enforceScope: true },
            },
            access: {
              keys: {
                tenantA: { secret: secretA, scope: 'tenant-a', ragRead: true, ingest: true },
                tenantB: { secret: secretB, scope: 'tenant-b', ragRead: true, ingest: true },
                adminKey: { secret: secretAdmin, scope: 'admin', admin: true, ragRead: true, ingest: true },
              },
            },
          },
        }),
        { rawBody: true, logger: false },
      );
      app.useGlobalPipes(new RequestValidationPipe());
      await app.init();

      const reqAs = (keyId, secret, method, path, bodyObj) => {
        const body = bodyObj === undefined ? '' : JSON.stringify(bodyObj);
        return dispatch(app, method, path, signedHeaders(keyId, secret, method, path, body), body);
      };

      try {
        // 1) 租户 B 上传私有文档并触发异步重建
        const upB = await reqAs('tenantB', secretB, 'POST', '/api/ai/rag/documents', {
          docId: 'private-b/salary-plan.md',
          content: 'Confidential tenant B compensation plan.',
          persistSource: true,
        });
        assert.equal(upB.status, 201);

        const jobBStart = await reqAs('tenantB', secretB, 'POST', '/api/ai/rag/rebuild/async');
        assert.equal(jobBStart.status, 202);
        const jobBId = jobBStart.body.data.jobId;

        let jobBFinal;
        for (let i = 0; i < 60; i++) {
          const poll = await reqAs('tenantB', secretB, 'GET', `/api/ai/rag/rebuild/jobs/${jobBId}`);
          assert.equal(poll.status, 200);
          jobBFinal = poll.body.data;
          if (jobBFinal.status === 'succeeded' || jobBFinal.status === 'failed') break;
          await delay(15);
        }
        assert.equal(jobBFinal.status, 'succeeded');
        assert.deepEqual(jobBFinal.result.succeeded, ['private-b/salary-plan.md']);

        // 2) 租户 A 文档列表为空，且查询重建任务列表与单任务接口均不得看到 B 的任务与文件名
        const docsA = await reqAs('tenantA', secretA, 'GET', '/api/ai/rag/documents');
        assert.equal(docsA.status, 200);
        assert.deepEqual(docsA.body.data, []);

        const jobsA = await reqAs('tenantA', secretA, 'GET', '/api/ai/rag/rebuild/jobs');
        assert.equal(jobsA.status, 200);
        assert.deepEqual(jobsA.body.data, [], '租户 A 不得看到租户 B 的重建任务');
        assert.ok(!JSON.stringify(jobsA.body).includes('salary-plan.md'));

        const crossJobA = await reqAs('tenantA', secretA, 'GET', `/api/ai/rag/rebuild/jobs/${jobBId}`);
        assert.equal(crossJobA.status, 404, '租户 A 查询租户 B 的重建任务 ID 必须返回 404');

        // 3) 即使租户 A 自己触发异步重建或同步重建，结果中也不得泄露 B 的私有文件名
        const jobAStart = await reqAs('tenantA', secretA, 'POST', '/api/ai/rag/rebuild/async');
        assert.equal(jobAStart.status, 202);
        const jobAId = jobAStart.body.data.jobId;

        let jobAFinal;
        for (let i = 0; i < 60; i++) {
          const poll = await reqAs('tenantA', secretA, 'GET', `/api/ai/rag/rebuild/jobs/${jobAId}`);
          assert.equal(poll.status, 200);
          jobAFinal = poll.body.data;
          assert.ok(!JSON.stringify(jobAFinal).includes('salary-plan.md'));
          if (jobAFinal.status === 'succeeded' || jobAFinal.status === 'failed') break;
          await delay(15);
        }
        assert.equal(jobAFinal.status, 'succeeded');
        assert.deepEqual(jobAFinal.result.succeeded, []);

        const syncRebuildA = await reqAs('tenantA', secretA, 'POST', '/api/ai/rag/rebuild');
        assert.equal(syncRebuildA.status, 201);
        assert.deepEqual(syncRebuildA.body.data.succeeded, []);
        assert.ok(!JSON.stringify(syncRebuildA.body).includes('salary-plan.md'));

        // 确认 B 的索引在重建后依然完好可读
        const docsB = await reqAs('tenantB', secretB, 'GET', '/api/ai/rag/documents');
        assert.equal(docsB.status, 200);
        assert.deepEqual(docsB.body.data.map(d => d.docId), ['private-b/salary-plan.md']);

        // 4) 管理员视角仍可审阅全部重建任务
        const adminJobs = await reqAs('adminKey', secretAdmin, 'GET', '/api/ai/rag/rebuild/jobs');
        assert.equal(adminJobs.status, 200);
        assert.equal(adminJobs.body.data.length, 2);
      } finally {
        await app.close();
        await rm(workDir, { recursive: true, force: true });
      }
    });
  });
});
