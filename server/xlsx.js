import zlib from 'node:zlib';
// Small write-only .xlsx builder. Money is written as real numbers so totals and formulas work in Excel.
const esc = s => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const col = i => { let s = ''; for (i++; i; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + (i - 1) % 26) + s; return s; };
function zip(files) {
  const parts = [], dir = []; let off = 0;
  for (const [name, text] of files) {
    const raw = Buffer.from(text), z = zlib.deflateRawSync(raw), n = Buffer.from(name), h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(8, 8); h.writeUInt16LE(0x21, 12); h.writeUInt32LE(zlib.crc32(raw), 14); h.writeUInt32LE(z.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); h.copy(c, 6, 4, 30); c.writeUInt32LE(off, 42);
    parts.push(h, n, z); dir.push(c, n); off += 30 + n.length + z.length;
  }
  const d = Buffer.concat(dir), e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(d.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, d, e]);
}
export function xlsx(title, head, cols, rows, hasTotal) {
  const cell = (x, k, r, c, style) => {
    if (x === null || x === undefined || x === '') return '';
    const ref = col(c) + r;
    if (typeof x === 'number') return `<c r="${ref}" s="${(k === 'm' ? 2 : k === 'p' ? 3 : 0) + (style === 'b' ? 4 : 0)}"><v>${k === 'm' ? x / 100 : k === 'p' ? x / 100 : x}</v></c>`;
    return `<c r="${ref}" t="inlineStr" s="${style === 'h' ? 1 : style === 'b' ? 4 : 0}"><is><t xml:space="preserve">${esc(x)}</t></is></c>`;
  };
  let r = 0; const out = [];
  for (const h of head) { r++; out.push(`<row r="${r}">${h.map((x, c) => cell(x, 't', r, c, r === 1 ? 'b' : '')).join('')}</row>`); }
  r++; const top = r; out.push(`<row r="${r}">${cols.map((h, c) => cell(h[0], 't', r, c, 'h')).join('')}</row>`);
  rows.forEach((x, i) => { r++; const b = hasTotal && i === rows.length - 1 ? 'b' : ''; out.push(`<row r="${r}">${x.map((y, c) => cell(y, cols[c][1], r, c, b)).join('')}</row>`); });
  const widths = cols.map(([h, k], i) => Math.min(60, Math.max(h.length + 2, k === 'm' ? 14 : 8, ...rows.slice(0, 200).map(x => String(x[i] ?? '').length + 2))));
  const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>', M = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main', O = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const xf = (n, f, fi) => `<xf numFmtId="${n}" fontId="${f}" fillId="${fi}" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1"/>`;
  return zip([
    ['[Content_Types].xml', `${X}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`],
    ['_rels/.rels', `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${O}/officeDocument" Target="xl/workbook.xml"/></Relationships>`],
    ['xl/workbook.xml', `${X}<workbook xmlns="${M}" xmlns:r="${O}"><sheets><sheet name="${esc(title.replace(/[\\/?*[\]:]/g, ' ').slice(0, 31))}" sheetId="1" r:id="rId1"/></sheets></workbook>`],
    ['xl/_rels/workbook.xml.rels', `${X}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${O}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${O}/styles" Target="styles.xml"/></Relationships>`],
    ['xl/styles.xml', `${X}<styleSheet xmlns="${M}"><numFmts count="2"><numFmt numFmtId="164" formatCode="&quot;R&quot;\\ #,##0.00;[Red]\\-&quot;R&quot;\\ #,##0.00"/><numFmt numFmtId="165" formatCode="0.0%"/></numFmts><fonts count="3"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF0B0F14"/></patternFill></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="8">${xf(0, 0, 0)}${xf(0, 1, 2)}${xf(164, 0, 0)}${xf(165, 0, 0)}${xf(0, 2, 0)}${xf(0, 2, 0)}${xf(164, 2, 0)}${xf(165, 2, 0)}</cellXfs></styleSheet>`],
    ['xl/worksheets/sheet1.xml', `${X}<worksheet xmlns="${M}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="${top}" topLeftCell="A${top + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols><sheetData>${out.join('')}</sheetData></worksheet>`],
  ]);
}
