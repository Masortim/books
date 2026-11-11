// Generates small, valid book files for the smoke test. No dependencies.
import zlib from 'node:zlib';

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) c = crcTable[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** A PNG with a colour gradient (thumbnailers do better with some detail). */
export function makePng(width, height, [r, g, b]) {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // RGB
  const rowLength = 1 + width * 3;
  const raw = Buffer.alloc(rowLength * height);
  for (let y = 0; y < height; y++) {
    const offset = y * rowLength;
    for (let x = 0; x < width; x++) {
      raw[offset + 1 + x * 3] = (r + x) & 0xff;
      raw[offset + 2 + x * 3] = (g + y) & 0xff;
      raw[offset + 3 + x * 3] = (b + x + y) & 0xff;
    }
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** entries: [{ name, data, store? }] */
export function makeZip(entries) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const body = entry.store ? data : zlib.deflateRawSync(data);
    const crc = crc32(data);
    const method = entry.store ? 0 : 8;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0x21, 12); // 1980-01-01
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, body);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(20, 4);
    record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0x0800, 8);
    record.writeUInt16LE(method, 10);
    record.writeUInt16LE(0x21, 14);
    record.writeUInt32LE(crc, 16);
    record.writeUInt32LE(body.length, 20);
    record.writeUInt32LE(data.length, 24);
    record.writeUInt16LE(name.length, 28);
    record.writeUInt32LE(offset, 42);
    central.push(record, name);
    offset += local.length + name.length + body.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directory, end]);
}

const xml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function stableNumber(text) {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.codePointAt(0)) | 0;
  return Math.abs(hash);
}

export function makeEpub({ title, author, language = 'en', description = '' }) {
  const id = `urn:uuid:00000000-0000-4000-8000-${String(stableNumber(title)).padStart(12, '0').slice(0, 12)}`;
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="pub-id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="pub-id">${id}</dc:identifier>
    <dc:title>${xml(title)}</dc:title>
    <dc:creator>${xml(author)}</dc:creator>
    <dc:language>${xml(language)}</dc:language>
    ${description ? `<dc:description>${xml(description)}</dc:description>` : ''}
    <meta property="dcterms:modified">2024-01-01T00:00:00Z</meta>
    <meta name="cover" content="cover-image"/>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="chapter1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="chapter2.xhtml" media-type="application/xhtml+xml"/>
    <item id="cover-image" href="images/cover.png" media-type="image/png" properties="cover-image"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>`;
  const chapter = (number) => `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="${xml(language)}"><head><title>${xml(title)}</title></head>
<body><h1>${xml(title)} - ${number}</h1>${Array.from({ length: 30 }, (_, i) => `<p>${xml(author)}: ${xml(title)}. (${i + 1})</p>`).join('\n')}</body></html>`;
  const nav = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>nav</title></head>
<body><nav epub:type="toc"><ol><li><a href="chapter1.xhtml">1</a></li><li><a href="chapter2.xhtml">2</a></li></ol></nav></body></html>`;
  return makeZip([
    { name: 'mimetype', data: 'application/epub+zip', store: true },
    {
      name: 'META-INF/container.xml',
      data: '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    },
    { name: 'OEBPS/content.opf', data: opf },
    { name: 'OEBPS/nav.xhtml', data: nav },
    { name: 'OEBPS/chapter1.xhtml', data: chapter(1) },
    { name: 'OEBPS/chapter2.xhtml', data: chapter(2) },
    { name: 'OEBPS/images/cover.png', data: makePng(300, 450, [40, 90, 160]), store: true },
  ]);
}

/** Windows-1251, as far as Russian text needs it. Many FB2 files in the wild use this encoding. */
function encodeCp1251(text) {
  const out = Buffer.alloc(text.length);
  let length = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    let byte = 0x3f;
    if (code < 0x80) byte = code;
    else if (code >= 0x410 && code <= 0x44f) byte = code - 0x410 + 0xc0;
    else if (code === 0x401) byte = 0xa8;
    else if (code === 0x451) byte = 0xb8;
    else if (code === 0x2014) byte = 0x97;
    out[length++] = byte;
  }
  return out.subarray(0, length);
}

export function makeFb2({ title, firstName, lastName, encoding = 'utf-8' }) {
  const cover = makePng(200, 300, [150, 60, 60]);
  const text = `<?xml version="1.0" encoding="${encoding}"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
<description>
<title-info>
<genre>prose_classic</genre>
<author><first-name>${xml(firstName)}</first-name><last-name>${xml(lastName)}</last-name></author>
<book-title>${xml(title)}</book-title>
<annotation><p>${xml(title)}</p></annotation>
<coverpage><image l:href="#cover.png"/></coverpage>
<lang>ru</lang>
</title-info>
<document-info><author><nickname>smoke</nickname></author><date value="2024-01-01">2024</date><id>smoke-${stableNumber(title)}</id><version>1.0</version></document-info>
</description>
<body>
<title><p>${xml(title)}</p></title>
<section><title><p>1</p></title>${Array.from({ length: 20 }, (_, i) => `<p>${xml(title)} - ${xml(lastName)} (${i + 1})</p>`).join('\n')}</section>
</body>
<binary id="cover.png" content-type="image/png">${cover.toString('base64')}</binary>
</FictionBook>`;
  return encoding.toLowerCase() === 'windows-1251' ? encodeCp1251(text) : Buffer.from(text, 'utf8');
}

/** A one-page PDF with a title and author in its document information. */
export function makePdf({ title, author }) {
  // UTF-16BE with a byte order mark, hex encoded, so that non-Latin text survives.
  const pdfString = (value) => `<${Buffer.from(`\ufeff${value}`, 'utf16le').swap16().toString('hex').toUpperCase()}>`;
  const content = 'BT /F1 24 Tf 72 720 Td (Portable smoke test) Tj ET\n0.2 0.4 0.8 rg 72 400 300 250 re f\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Title ${pdfString(title)} /Author ${pdfString(author)} /Producer (smoke) >>`,
  ];
  let out = '%PDF-1.4\n%\xe2\xe3\xcf\xd3\n';
  const offsets = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) out += `${String(offset).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

export function makeCbz(pages = 3) {
  return makeZip(Array.from({ length: pages }, (_, index) => ({ name: `page-${String(index + 1).padStart(3, '0')}.png`, data: makePng(240, 360, [(index + 1) * 60, 120, 200 - index * 40]), store: true })));
}
