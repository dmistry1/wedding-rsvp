// Minimal RFC 4180 CSV parse/serialize (quotes, escaped quotes, newlines in
// fields, BOM). Enough for spreadsheets exported from Google Sheets / Excel.

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

/** First row = headers → objects keyed by lowercased, snake_cased headers. */
export function csvToObjects(text: string): Record<string, string>[] {
  const [header, ...rows] = parseCsv(text);
  if (!header) return [];
  const keys = header.map((h) => h.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, ''));
  return rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? '').trim()])));
}

const cell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  // Neutralise formula-looking values so spreadsheets don't execute them
  // (guest-entered text ends up in exports).
  // Phone numbers like "+1 555 0100" are left alone.
  const safe = /^[=+\-@\t]/.test(s) && !/^-?\d/.test(s) && !/^\+[\d\s().-]+$/.test(s) ? `'${s}` : s;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};

export function toCsv(header: string[], rows: unknown[][]): string {
  return [header, ...rows].map((r) => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

export function download(filename: string, content: string, type = 'text/csv;charset=utf-8') {
  // BOM so Excel opens UTF-8 (accents in names) correctly.
  const url = URL.createObjectURL(new Blob(type.startsWith('text/csv') ? ['﻿', content] : [content], { type }));
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
