import { degrees, PDFDocument, PDFFont, PDFPage, rgb, StandardFonts, type RGB } from "pdf-lib";

/** Otherwell brand: warm ivory ground, deep forest type, muted sage accents. */
export const BRAND = {
  ivory: rgb(0.969, 0.953, 0.918), // #F7F3EA
  forest: rgb(0.122, 0.227, 0.18), // #1F3A2E
  sage: rgb(0.561, 0.647, 0.549), // #8FA58C
  sageLight: rgb(0.86, 0.885, 0.84),
  ink2: rgb(0.32, 0.38, 0.35),
  white: rgb(1, 1, 1),
  alert: rgb(0.62, 0.22, 0.16),
};

export interface Fonts {
  serif: PDFFont;
  serifBold: PDFFont;
  serifItalic: PDFFont;
  sans: PDFFont;
  sansBold: PDFFont;
}

export interface Column {
  header: string;
  width: number; // fraction of content width
  align?: "left" | "right";
}

export interface TableRow {
  cells: string[];
  bold?: boolean;
  muted?: boolean;
  shade?: boolean;
  rule?: boolean;
}

const PAGE_W = 612; // US Letter
const PAGE_H = 792;
const M = { top: 72, bottom: 64, left: 60, right: 60 };

export class Layout {
  doc!: PDFDocument;
  fonts!: Fonts;
  page!: PDFPage;
  y = 0;
  pages: PDFPage[] = [];
  private charsets = new Map<PDFFont, Set<number>>();
  readonly width = PAGE_W - M.left - M.right;
  readonly left = M.left;

  constructor(
    private header: { title: string; ref: string },
    private watermark: string | null,
  ) {}

  static async create(header: { title: string; ref: string }, watermark: string | null, meta: { title: string; subject: string }) {
    const l = new Layout(header, watermark);
    l.doc = await PDFDocument.create();
    l.doc.setTitle(meta.title);
    l.doc.setSubject(meta.subject);
    l.doc.setAuthor("Otherwell Studio");
    l.doc.setCreator("Otherwell Studio OS");
    l.doc.setProducer("Otherwell Studio OS (pdf-lib)");
    l.fonts = {
      serif: await l.doc.embedFont(StandardFonts.TimesRoman),
      serifBold: await l.doc.embedFont(StandardFonts.TimesRomanBold),
      serifItalic: await l.doc.embedFont(StandardFonts.TimesRomanItalic),
      sans: await l.doc.embedFont(StandardFonts.Helvetica),
      sansBold: await l.doc.embedFont(StandardFonts.HelveticaBold),
    };
    l.newPage();
    return l;
  }

  /** Standard fonts are WinAnsi: replace anything they cannot draw. */
  clean(s: string, font: PDFFont): string {
    let set = this.charsets.get(font);
    if (!set) {
      set = new Set(font.getCharacterSet());
      this.charsets.set(font, set);
    }
    const mapped = s
      .replace(/[→]/g, "->")
      .replace(/[≤]/g, "<=")
      .replace(/[≥]/g, ">=")
      .replace(/[   ]/g, " ")
      .replace(/[\r\t]/g, " ");
    let out = "";
    for (const ch of mapped) {
      const cp = ch.codePointAt(0)!;
      out += ch === "\n" || set.has(cp) ? ch : "?";
    }
    return out;
  }

  newPage() {
    this.page = this.doc.addPage([PAGE_W, PAGE_H]);
    this.pages.push(this.page);
    this.page.drawRectangle({ x: 0, y: 0, width: PAGE_W, height: PAGE_H, color: BRAND.ivory });
    if (this.watermark) {
      const f = this.fonts.sansBold;
      const text = this.clean(this.watermark, f);
      const size = 46;
      this.page.drawText(text, {
        x: PAGE_W / 2 - (f.widthOfTextAtSize(text, size) * Math.cos(Math.PI / 5)) / 2,
        y: PAGE_H / 2 - 120,
        size,
        font: f,
        color: BRAND.sageLight,
        rotate: degrees(36),
        opacity: 0.55,
      });
    }
    this.y = PAGE_H - M.top;
  }

  ensure(h: number) {
    if (this.y - h < M.bottom) this.newPage();
  }

  space(h: number) {
    this.y -= h;
  }

  wrap(text: string, font: PDFFont, size: number, maxW: number): string[] {
    const lines: string[] = [];
    for (const para of this.clean(text, font).split("\n")) {
      const words = para.split(/ +/);
      let cur = "";
      for (const w of words) {
        const trial = cur ? `${cur} ${w}` : w;
        if (font.widthOfTextAtSize(trial, size) <= maxW) {
          cur = trial;
          continue;
        }
        if (cur) lines.push(cur);
        // Break a single over-long word.
        let word = w;
        while (font.widthOfTextAtSize(word, size) > maxW && word.length > 1) {
          let k = word.length - 1;
          while (k > 1 && font.widthOfTextAtSize(word.slice(0, k), size) > maxW) k--;
          lines.push(word.slice(0, k));
          word = word.slice(k);
        }
        cur = word;
      }
      lines.push(cur);
    }
    return lines;
  }

  text(
    s: string,
    o: { font?: PDFFont; size?: number; color?: RGB; x?: number; width?: number; align?: "left" | "right" | "center"; leading?: number; keep?: boolean } = {},
  ): number {
    const font = o.font ?? this.fonts.sans;
    const size = o.size ?? 9.5;
    const width = o.width ?? this.width;
    const x0 = o.x ?? this.left;
    const leading = o.leading ?? size * 1.38;
    const lines = this.wrap(s, font, size, width);
    if (o.keep) this.ensure(lines.length * leading);
    for (const line of lines) {
      this.ensure(leading);
      const w = font.widthOfTextAtSize(line, size);
      const x = o.align === "right" ? x0 + width - w : o.align === "center" ? x0 + (width - w) / 2 : x0;
      this.page.drawText(line, { x, y: this.y - size, size, font, color: o.color ?? BRAND.forest });
      this.y -= leading;
    }
    return lines.length * leading;
  }

  eyebrow(s: string) {
    this.ensure(40);
    this.text(s.toUpperCase(), { font: this.fonts.sansBold, size: 7.5, color: BRAND.sage });
    this.space(2);
  }

  heading(s: string, size = 17) {
    // Keep a heading with at least a few lines of what follows it.
    this.ensure(size * 2.6 + 90);
    this.space(6);
    this.text(s, { font: this.fonts.serif, size, leading: size * 1.2 });
    this.space(4);
    this.rule(BRAND.sage, 0.6);
    this.space(10);
  }

  sub(s: string) {
    this.ensure(46);
    this.space(4);
    this.text(s, { font: this.fonts.serifBold, size: 11.5 });
    this.space(2);
  }

  para(s: string, o: { size?: number; color?: RGB; italic?: boolean } = {}) {
    if (!s.trim()) return;
    this.text(s, { size: o.size ?? 9.5, color: o.color, font: o.italic ? this.fonts.serifItalic : this.fonts.sans });
    this.space(6);
  }

  rule(color = BRAND.sageLight, thickness = 0.5) {
    this.page.drawLine({ start: { x: this.left, y: this.y }, end: { x: this.left + this.width, y: this.y }, thickness, color });
  }

  keyValues(pairs: [string, string][], cols = 2) {
    const colW = this.width / cols;
    for (let i = 0; i < pairs.length; i += cols) {
      this.ensure(30);
      const top = this.y;
      let lowest = top;
      pairs.slice(i, i + cols).forEach(([k, v], j) => {
        this.y = top;
        this.text(k.toUpperCase(), { x: this.left + j * colW, width: colW - 12, font: this.fonts.sansBold, size: 6.8, color: BRAND.sage });
        this.text(v || "—", { x: this.left + j * colW, width: colW - 12, font: this.fonts.sans, size: 9.5 });
        lowest = Math.min(lowest, this.y);
      });
      this.y = lowest - 6;
    }
  }

  /** A table that breaks across pages and repeats its header on each page. */
  table(columns: Column[], rows: TableRow[], o: { size?: number } = {}) {
    const size = o.size ?? 8.6;
    const pad = 4;
    const leading = size * 1.32;
    const xs: number[] = [];
    let acc = this.left;
    for (const c of columns) {
      xs.push(acc);
      acc += c.width * this.width;
    }
    const drawHeader = () => {
      const h = size + pad * 2 + 2;
      this.page.drawRectangle({ x: this.left, y: this.y - h, width: this.width, height: h, color: BRAND.forest });
      columns.forEach((c, i) => {
        const w = c.width * this.width - pad * 2;
        const t = this.clean(c.header.toUpperCase(), this.fonts.sansBold);
        const tw = this.fonts.sansBold.widthOfTextAtSize(t, size - 1.4);
        const x = c.align === "right" ? xs[i]! + pad + w - tw : xs[i]! + pad;
        this.page.drawText(t, { x, y: this.y - h + pad + 2, size: size - 1.4, font: this.fonts.sansBold, color: BRAND.ivory });
      });
      this.y -= h;
    };
    this.ensure(size * 6);
    drawHeader();
    for (const row of rows) {
      const font = row.bold ? this.fonts.sansBold : this.fonts.sans;
      const wrapped = row.cells.map((cell, i) => this.wrap(cell ?? "", font, size, columns[i]!.width * this.width - pad * 2));
      const lines = Math.max(...wrapped.map((w) => w.length), 1);
      const h = lines * leading + pad * 2 - 2;
      if (this.y - h < M.bottom) {
        this.newPage();
        drawHeader();
      }
      if (row.shade) this.page.drawRectangle({ x: this.left, y: this.y - h, width: this.width, height: h, color: BRAND.sageLight, opacity: 0.55 });
      if (row.rule) this.page.drawLine({ start: { x: this.left, y: this.y }, end: { x: this.left + this.width, y: this.y }, thickness: 0.8, color: BRAND.forest });
      wrapped.forEach((ls, i) => {
        const c = columns[i]!;
        const w = c.width * this.width - pad * 2;
        ls.forEach((line, k) => {
          const tw = font.widthOfTextAtSize(line, size);
          const x = c.align === "right" ? xs[i]! + pad + w - tw : xs[i]! + pad;
          this.page.drawText(line, { x, y: this.y - pad - size - k * leading + 1.5, size, font, color: row.muted ? BRAND.ink2 : BRAND.forest });
        });
      });
      this.y -= h;
      this.page.drawLine({ start: { x: this.left, y: this.y }, end: { x: this.left + this.width, y: this.y }, thickness: 0.35, color: BRAND.sageLight });
    }
    this.space(12);
  }

  /** Running header/footer with "Page X of Y", added once the page count is known. */
  async finish(footerNote: string): Promise<Uint8Array> {
    const total = this.pages.length;
    this.pages.forEach((p, i) => {
      const f = this.fonts.sans;
      const fb = this.fonts.sansBold;
      p.drawText("OTHERWELL STUDIO", { x: M.left, y: PAGE_H - 40, size: 7.5, font: fb, color: BRAND.forest });
      const ref = this.clean(`${this.header.title}  ·  ${this.header.ref}`, f);
      p.drawText(ref, { x: PAGE_W - M.right - f.widthOfTextAtSize(ref, 7.5), y: PAGE_H - 40, size: 7.5, font: f, color: BRAND.ink2 });
      p.drawLine({ start: { x: M.left, y: PAGE_H - 48 }, end: { x: PAGE_W - M.right, y: PAGE_H - 48 }, thickness: 0.5, color: BRAND.sage });
      const num = `Page ${i + 1} of ${total}`;
      const note = this.clean(footerNote, f);
      p.drawText(note, { x: M.left, y: 36, size: 7, font: f, color: BRAND.ink2 });
      p.drawText(num, { x: PAGE_W - M.right - f.widthOfTextAtSize(num, 7.5), y: 36, size: 7.5, font: f, color: BRAND.forest });
    });
    return this.doc.save();
  }
}
