import { writeFileSync } from "node:fs";

function escapePdfString(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

/**
 * Write a minimal valid PDF 1.4 file with Helvetica text (one Tj per line).
 * `pages` is an array of pages, where each page is an array of text lines.
 */
export function makePdf(path: string, pages: string[][]): void {
  const chunks: Buffer[] = [];
  let offset = 0;
  const push = (s: string) => {
    const buf = Buffer.from(s, "latin1");
    chunks.push(buf);
    offset += buf.length;
  };

  push("%PDF-1.4\n");

  const offsets: number[] = [0]; // 1-indexed object offsets; index 0 unused

  const pageCount = pages.length;
  // Object 1: Catalog
  // Object 2: Pages
  // Object 3: Font (Helvetica)
  // For page i (0-based):
  //   Content stream: 4 + 2*i
  //   Page dict:      5 + 2*i
  const pageObjIds: number[] = [];
  for (let i = 0; i < pageCount; i++) {
    pageObjIds.push(5 + 2 * i);
  }

  const writeObj = (id: number, body: string) => {
    offsets[id] = offset;
    push(`${id} 0 obj\n${body}\nendobj\n`);
  };

  writeObj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  writeObj(
    2,
    `<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageCount} >>`,
  );
  writeObj(3, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");

  for (let i = 0; i < pageCount; i++) {
    const contentId = 4 + 2 * i;
    const pageId = 5 + 2 * i;
    const lines = pages[i] ?? [];
    const ops: string[] = ["BT", "/F1 12 Tf"];
    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
      const y = 720 - lineIdx * 18;
      ops.push(`1 0 0 1 72 ${y} Tm (${escapePdfString(lines[lineIdx])}) Tj`);
    }
    ops.push("ET");
    const stream = ops.join("\n") + "\n";
    const streamLen = Buffer.byteLength(stream, "latin1");

    writeObj(
      contentId,
      `<< /Length ${streamLen} >>\nstream\n${stream}endstream`,
    );
    writeObj(
      pageId,
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
  }

  const totalObjs = 3 + pageCount * 2;
  const xrefOffset = offset;
  push(`xref\n0 ${totalObjs + 1}\n`);
  push("0000000000 65535 f \n");
  for (let id = 1; id <= totalObjs; id++) {
    push(`${String(offsets[id]).padStart(10, "0")} 00000 n \n`);
  }
  push(
    `trailer\n<< /Size ${totalObjs + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );

  writeFileSync(path, Buffer.concat(chunks));
}
