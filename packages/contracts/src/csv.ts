// CSV for contact import and export, shared by the browser (reading a file)
// and the server (writing the export). Comma or semicolon separated, quotes
// doubled inside quoted cells, CRLF or LF line ends.

// A spreadsheet treats a cell starting with one of these as a formula.
const FORMULA_START = /^[=+\-@\t\r]/;

// A value made safe to open in a spreadsheet: a leading apostrophe stops a
// formula. `raw` cells (an E.164 phone) are left as they are.
export function safeCell(value: string, raw = false): string {
  return !raw && FORMULA_START.test(value) ? "'" + value : value;
}

// The inverse of safeCell, so an exported file imports back unchanged.
export function unsafeCell(value: string): string {
  return value.length > 1 && value[0] === "'" && FORMULA_START.test(value[1])
    ? value.slice(1)
    : value;
}

function quote(value: string): string {
  return /[",;\r\n]/.test(value) ? '"' + value.replace(/"/g, '""') + '"' : value;
}

export function toCsv(rows: string[][]): string {
  // A byte order mark makes spreadsheet apps read the file as UTF-8.
  return "﻿" + rows.map((r) => r.map(quote).join(",")).join("\r\n") + "\r\n";
}

// The separator the header line uses most: comma or semicolon.
function separatorOf(text: string): string {
  const first = text.slice(0, text.search(/\r?\n|$/));
  let commas = 0,
    semis = 0,
    quoted = false;
  for (const ch of first) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === ",") commas++;
    else if (!quoted && ch === ";") semis++;
  }
  return semis > commas ? ";" : ",";
}

export class CsvError extends Error {}

// Parses CSV text into rows of cells. Throws CsvError("UNCLOSED_QUOTE") on a
// quote that never closes. Blank lines are dropped.
export function parseCsv(input: string): string[][] {
  const text = input.replace(/^﻿/, "");
  const sep = separatorOf(text);
  const rows: string[][] = [];
  let row: string[] = [],
    cell = "",
    quoted = false,
    i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else cell += ch;
      i++;
      continue;
    }
    if (ch === '"' && cell === "") quoted = true;
    else if (ch === sep) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      row.push(cell);
      cell = "";
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
      if (ch === "\r" && text[i + 1] === "\n") i++;
    } else cell += ch;
    i++;
  }
  if (quoted) throw new CsvError("UNCLOSED_QUOTE");
  row.push(cell);
  if (row.some((c) => c.trim() !== "")) rows.push(row);
  return rows;
}

export type ImportColumn =
  | "name"
  | "phone"
  | "email"
  | "tags"
  | "leadStatus"
  | "source"
  | "preferredLanguage"
  | "doNotContact"
  | `custom:${string}`
  | "ignore";

const HEADERS: Record<string, ImportColumn> = {
  name: "name",
  nama: "name",
  "full name": "name",
  "nama penuh": "name",
  customer: "name",
  pelanggan: "name",
  phone: "phone",
  "phone number": "phone",
  mobile: "phone",
  "mobile number": "phone",
  telefon: "phone",
  "no telefon": "phone",
  "no. telefon": "phone",
  "nombor telefon": "phone",
  "no hp": "phone",
  whatsapp: "phone",
  email: "email",
  "e-mail": "email",
  "e-mel": "email",
  emel: "email",
  tags: "tags",
  tag: "tags",
  label: "tags",
  labels: "tags",
  "lead status": "leadStatus",
  status: "leadStatus",
  "status prospek": "leadStatus",
  source: "source",
  sumber: "source",
  language: "preferredLanguage",
  bahasa: "preferredLanguage",
  "do not contact": "doNotContact",
  "jangan hubungi": "doNotContact",
  dnc: "doNotContact",
};

// The column a header most likely holds; custom fields match by label.
export function guessColumn(
  header: string,
  fields: { id: string; label: string; archived?: boolean }[],
): ImportColumn {
  const h = header.trim().toLowerCase().replace(/\s+/g, " ");
  if (HEADERS[h]) return HEADERS[h];
  const field = fields.find(
    (f) => !f.archived && f.label.trim().toLowerCase() === h,
  );
  return field ? `custom:${field.id}` : "ignore";
}

// Export header names; guessColumn reads every one of them back.
export const EXPORT_HEADERS = {
  name: "Name",
  phone: "Phone",
  email: "Email",
  tags: "Tags",
  leadStatus: "Lead status",
  source: "Source",
  preferredLanguage: "Language",
  doNotContact: "Do not contact",
} as const;
