// The Global Document API — generate real office/image documents (PDF, DOCX,
// XLSX, PPTX, JPG, PNG) with ZERO vendored libraries in the .aip app.
//
// The OS bundles the browser-pure generators (jspdf, xlsx/SheetJS, docx,
// pptxgenjs) and builds the file bytes in the host context, so an app that
// needs a PDF/Word/Excel/PowerPoint/image no longer has to vendor a library
// into its own folder, figure out the right UMD build, or fight window.print()
// (which is blocked in the sandboxed iframe — the sandbox has no allow-modals).
// The app calls window.chatoss.documents.generate({ ... }), receives the bytes
// (base64 — survives the postMessage bridge intact), and writes them to disk
// with window.chatoss.files.saveDialog() + writeFile().
//
// This is a pure convenience: it touches no machine resources and no network —
// the bytes stay in the app's sandbox until the app itself writes them via the
// (separately-gated) File API. So "documents" is a declare-only, low-risk
// capability (see lib/capabilities.ts); an app that can already write files
// gains nothing sensitive by also generating them here.
//
// Supported document types and their content shapes:
//
//   pdf   — { title?, blocks?: DocumentBlock[], paragraphs?: string[], text?: string }
//           A page-flowing PDF. `blocks` carries headings, rich paragraphs
//           (bold/italic/underline runs), and bullet/numbered lists so formatted
//           content matches the creator/preview. `paragraphs`/`text` are the
//           plain-text fallback — `paragraphs` is one entry per paragraph;
//           `text` is split into paragraphs on line breaks (a single "\n" or a
//           blank-line run), so a creator's newline-separated lines stay
//           separate in the export. Use `blocks` for any rich content.
//   docx  — { title?, blocks?: DocumentBlock[], paragraphs?: string[], text?: string }
//           A Word document. `blocks` maps to Word headings, runs, and lists;
//           `paragraphs`/`text` are plain body text.
//   xlsx  — { sheets?: { name?: string, rows: (string|number|boolean|null)[][] }[] }
//           One or more worksheets of plain rows (arrays of cells). The common
//           "export a table to Excel" call.
//   pptx  — { title?, slides?: { title?: string, bullets?: string[] }[] }
//           A deck with one slide per entry; each slide has an optional title
//           and a bullet list.
//   jpg   — { image: string }   // image = a data URL or http(s) URL the OS fetches
//   png   — { image: string }   //   and re-encodes to the requested format
//
// Every generator returns { bytesB64 } (base64 of the raw file bytes) so the
// result crosses the postMessage bridge intact; the app writes it with the File
// API: writeFile(path, base64ToBytes(result.bytesB64)) — or, since writeFile
// accepts an ArrayBuffer/Uint8Array, the proxy/base64ToBytes helper. Apps get
// the bytes either way; the Docs/aiGuide show the ready-made save helper.

import { bytesToBase64, base64ToBytes } from './aip';
import type * as DocxTypes from 'docx';

// ── Lazy library loaders ─────────────────────────────────────────────────────
// The four office generators are heavy (~400KB minified each); load them only
// the first time an app actually generates that document type, not on every
// ChatOSS startup. Each loader memoizes its module so repeated calls share one
// dynamic import. The image path needs no library (canvas + atob only).
let jspdfPromise: Promise<typeof import('jspdf')> | null = null;
const loadJsPDF = () => (jspdfPromise ??= import('jspdf'));
let docxPromise: Promise<typeof import('docx')> | null = null;
const loadDocx = () => (docxPromise ??= import('docx'));
let xlsxPromise: Promise<typeof import('xlsx')> | null = null;
const loadXLSX = () => (xlsxPromise ??= import('xlsx'));
let pptxPromise: Promise<typeof import('pptxgenjs')> | null = null;
const loadPptxGenJS = () => (pptxPromise ??= import('pptxgenjs'));

// ── Types ────────────────────────────────────────────────────────────────────

export type DocumentType = 'pdf' | 'docx' | 'xlsx' | 'pptx' | 'jpg' | 'png';

/** A worksheet of plain rows for an XLSX document. */
export interface SpreadsheetSheet {
    /** Sheet tab name (defaults to "Sheet1", "Sheet2", …). */
    name?: string;
    /** Rows of cells. Each cell is a string, number, boolean, or null. */
    rows: (string | number | boolean | null)[][];
}

/** A slide in a PPTX deck. */
export interface PresentationSlide {
    /** Optional slide title. */
    title?: string;
    /** Bullet points on the slide. */
    bullets?: string[];
}

/**
 * A styled run of inline text inside a paragraph. A paragraph is an array of
 * runs; each run carries its own text + optional bold/italic/underline. This
 * is how inline formatting (e.g. **bold** words in a sentence) survives the
 * trip from a rich creator/preview UI into the exported PDF/DOCX. A plain
 * string is accepted everywhere a run is and is treated as a normal run.
 */
export type TextRun = string | {
    /** The text of this run. */
    text: string;
    /** Bold this run. */
    bold?: boolean;
    /** Italicize this run. */
    italic?: boolean;
    /** Underline this run. */
    underline?: boolean;
};

/** A list (bulleted or numbered). */
export interface DocumentList {
    /** "bullet" (default) or "number". */
    type?: 'bullet' | 'number';
    /** Each item is itself a paragraph (runs[] or plain string). */
    items?: (string | TextRun[])[];
}

/** A single structured block of a PDF/DOCX body. */
export type DocumentBlock =
    | { type: 'heading'; level?: 1 | 2 | 3; text: string }
    | { type: 'paragraph'; runs?: TextRun[] }
    | { type: 'list'; list: DocumentList };

/**
 * The content spec for generate(). Each document type accepts its own shape.
 *
 * For PDF/DOCX there are TWO content shapes:
 *  - **Structured (preferred for formatted content):** `blocks` — an ordered
 *    list of heading / paragraph(runs) / list blocks. This is what carries
 *    bold/italic/underline/headings/lists from your creator/preview into the
 *    exported file, so "what you see is what you get".
 *  - **Plain text (simplest):** `paragraphs: string[]` or `text: string` —
 *    every paragraph becomes one unformatted body line (no inline styling).
 *
 * `blocks` takes precedence when present; otherwise `paragraphs`/`text` are
 * used. Mixing is allowed but `blocks` fully describes the body.
 */
export interface DocumentContent {
    /** PDF / DOCX: the document title (PDF metadata / Word heading). */
    title?: string;
    /** PDF / DOCX: structured body blocks (headings, rich paragraphs, lists).
     *  Preferred when the source content has any formatting. Takes precedence
     *  over paragraphs/text. */
    blocks?: DocumentBlock[];
    /** PDF / DOCX: body paragraphs as plain strings, flowed across pages. */
    paragraphs?: string[];
    /** PDF / DOCX: a single text blob (split into paragraphs on line breaks —
     *  a single "\n" or a blank-line run each end a paragraph, so the export
     *  shows the same line structure the app's editor/preview shows).
     *  Convenience — paragraphs takes precedence over text. */
    text?: string;
    /** XLSX: one or more worksheets of rows. */
    sheets?: SpreadsheetSheet[];
    /** PPTX: the slides of the deck. */
    slides?: PresentationSlide[];
    /** JPG / PNG: the source image as a data URL or http(s) URL. */
    image?: string;
}

export interface GenerateOptions {
    /** The document type to produce. */
    type: DocumentType;
    /** The content spec (shape depends on `type` — see DocumentContent). */
    content: DocumentContent;
}

export interface GenerateResult {
    /** The raw file bytes as base64 — survives the postMessage bridge intact.
     *  Decode with base64ToBytes (re-exported from window.chatoss too) and pass
     *  to files.writeFile, or use the documents.save() helper. */
    bytesB64: string;
    /** Suggested file extension (without the dot), e.g. "pdf". */
    ext: string;
    /** Suggested MIME type for the file. */
    mimeType: string;
}

/** Decode a base64 string to a Uint8Array (re-exported for app convenience). */
export { base64ToBytes };

// ── Helpers ──────────────────────────────────────────────────────────────────

const splitParagraphs = (content: DocumentContent): string[] => {
    if (Array.isArray(content.paragraphs) && content.paragraphs.length > 0) {
        return content.paragraphs.map((p) => String(p ?? ''));
    }
    if (typeof content.text === 'string' && content.text.trim()) {
        // Split into paragraphs. We split on any line break (a single "\n" or a
        // blank-line run), because a creator UI that captures what the user
        // typed in a <textarea> naturally emits one "\n" per visual line — and
        // the exported file must show the SAME line structure the app's
        // editor/preview shows. Splitting on blank lines only (the old
        // behavior) glued single-newline-separated lines into ONE paragraph,
        // so the export looked nothing like the preview (#1 document bug).
        return content.text
            .split(/\n+/)
            .map((p) => p.replace(/\s+\n/g, '\n').trim())
            .filter(Boolean);
    }
    return [];
};

/**
 * Coerce a TextRun to its { text, bold, italic, underline } object form.
 * A bare string is treated as a plain (unstyled) run.
 */
const normalizeRun = (run: TextRun): { text: string; bold?: boolean; italic?: boolean; underline?: boolean } =>
    typeof run === 'string' ? { text: run } : { text: String(run.text ?? ''), bold: run.bold, italic: run.italic, underline: run.underline };

/**
 * Normalize a list item, which may be a plain string or an array of runs,
 * into an array of run objects.
 */
const normalizeItem = (item: string | TextRun[]): { text: string; bold?: boolean; italic?: boolean; underline?: boolean }[] =>
    typeof item === 'string' ? [{ text: item }] : (Array.isArray(item) ? item : []).map(normalizeRun);

/**
 * Produce the ordered, normalized body blocks for a PDF/DOCX. `blocks` (the
 * structured, formatted shape) takes precedence; otherwise the plain-text
 * `paragraphs`/`text` shapes are flattened into unstyled paragraph blocks so
 * both generators share ONE rendering path. The title is NOT included here —
 * each generator renders the title itself (it doubles as PDF metadata / a
 * Word H1).
 */
const bodyBlocks = (content: DocumentContent): DocumentBlock[] => {
    if (Array.isArray(content.blocks) && content.blocks.length > 0) {
        return content.blocks;
    }
    // Plain-text fallback: each paragraph becomes one unstyled paragraph block.
    return splitParagraphs(content).map((text) => ({ type: 'paragraph', runs: [{ text }] }));
};

/** Heading font size (pt) per level, for the PDF renderer. */
const headingSize: Record<number, number> = { 1: 18, 2: 15, 3: 13 };

// ── Generators ───────────────────────────────────────────────────────────────

/** A page-flowing PDF that preserves headings, inline bold/italic/underline,
 *  and bullet/numbered lists from the content's blocks (plain-text content is
 *  rendered as unstyled paragraphs). */
const generatePdf = async (content: DocumentContent): Promise<Uint8Array> => {
    const { jsPDF } = await loadJsPDF();
    const doc = new jsPDF({ unit: 'pt', format: 'a4' });
    if (content.title) {
        doc.setProperties({ title: content.title });
    }
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();
    const margin = 48; // ~0.67in
    const maxWidth = pageWidth - margin * 2;
    let y = margin;

    const ensureSpace = (need: number) => {
        if (y + need > pageHeight - margin) {
            doc.addPage();
            y = margin;
        }
    };

    if (content.title) {
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(20);
        const titleLines = doc.splitTextToSize(content.title, maxWidth) as string[];
        for (const line of titleLines) {
            ensureSpace(28);
            doc.text(line, margin, y);
            y += 28;
        }
        y += 12;
    }

    const blocks = bodyBlocks(content);
    const bodyLine = 18;
    for (const block of blocks) {
        if (block.type === 'heading') {
            const level = (block.level ?? 1) as 1 | 2 | 3;
            const size = headingSize[level] ?? headingSize[1];
            doc.setFont('helvetica', 'bold');
            doc.setFontSize(size);
            const lines = doc.splitTextToSize(String(block.text ?? ''), maxWidth) as string[];
            for (const line of lines) {
                ensureSpace(size + 6);
                doc.text(line, margin, y);
                y += size + 6;
            }
            y += 8;
        } else if (block.type === 'paragraph') {
            const runs = (block.runs ?? []).map(normalizeRun).filter((r) => r.text.length > 0);
            if (runs.length === 0) {
                ensureSpace(bodyLine);
                y += bodyLine;
                continue;
            }
            // Render each run with its style, wrapping at the right margin.
            // jsPDF text() with { baselines } segments lets us style inline.
            // An embedded "\n" in a run's text is treated as a hard line
            // break (not glued onto the current line), so a paragraph that
            // carries a newline renders it as a newline in the PDF too —
            // matching what the app's editor/preview shows.
            let x = margin;
            const renderRun = (r: { text: string; bold?: boolean; italic?: boolean; underline?: boolean }) => {
                doc.setFont('helvetica', r.bold && r.italic ? 'bolditalic' : r.bold ? 'bold' : r.italic ? 'italic' : 'normal');
                doc.setFontSize(12);
                // Split on newlines first: each "\n" forces a new line.
                const segments = r.text.split('\n');
                for (let s = 0; s < segments.length; s++) {
                    if (s > 0) {
                        // Hard line break.
                        x = margin;
                        ensureSpace(bodyLine);
                        y += bodyLine;
                    }
                    const words = segments[s].split(' ');
                    for (let i = 0; i < words.length; i++) {
                        const word = words[i] + (i < words.length - 1 ? ' ' : '');
                        const wWidth = doc.getTextWidth(word);
                        if (x + wWidth > margin + maxWidth) {
                            // Wrap to next line.
                            x = margin;
                            ensureSpace(bodyLine);
                            y += bodyLine;
                        }
                        doc.text(word, x, y);
                        if (r.underline) {
                            doc.setLineWidth(0.6);
                            doc.line(x, y + 1, x + wWidth, y + 1);
                        }
                        x += wWidth;
                    }
                }
            };
            // First line of the paragraph.
            ensureSpace(bodyLine);
            for (const r of runs) renderRun(r);
            y += bodyLine;
            y += bodyLine * 0.4; // paragraph spacing
        } else if (block.type === 'list') {
            const list = block.list ?? {};
            const numbered = list.type === 'number';
            const items = (list.items ?? []).map(normalizeItem);
            doc.setFont('helvetica', 'normal');
            doc.setFontSize(12);
            items.forEach((itemRuns, idx) => {
                const marker = numbered ? `${idx + 1}. ` : '•  ';
                const markerWidth = doc.getTextWidth(marker);
                let x = margin;
                ensureSpace(bodyLine);
                doc.text(marker, x, y);
                x += markerWidth;
                const runs = itemRuns.filter((r) => r.text.length > 0);
                for (const r of runs) {
                    doc.setFont('helvetica', r.bold && r.italic ? 'bolditalic' : r.bold ? 'bold' : r.italic ? 'italic' : 'normal');
                    // An embedded "\n" is a hard line break (hanging indented).
                    const segments = r.text.split('\n');
                    for (let s = 0; s < segments.length; s++) {
                        if (s > 0) {
                            x = margin + markerWidth; // hanging indent
                            ensureSpace(bodyLine);
                            y += bodyLine;
                        }
                        const words = segments[s].split(' ');
                        for (let i = 0; i < words.length; i++) {
                            const word = words[i] + (i < words.length - 1 ? ' ' : '');
                            const wWidth = doc.getTextWidth(word);
                            if (x + wWidth > margin + maxWidth) {
                                x = margin + markerWidth; // hanging indent for wrapped lines
                                ensureSpace(bodyLine);
                                y += bodyLine;
                            }
                            doc.text(word, x, y);
                            if (r.underline) {
                                doc.setLineWidth(0.6);
                                doc.line(x, y + 1, x + wWidth, y + 1);
                            }
                            x += wWidth;
                        }
                    }
                }
                y += bodyLine;
            });
            y += bodyLine * 0.4; // list spacing
        }
    }

    // jsPDF's arraybuffer output is the file bytes.
    return new Uint8Array(doc.output('arraybuffer') as ArrayBuffer);
};

/** A Word .docx that preserves headings, inline bold/italic/underline runs,
 *  and bullet/numbered lists from the content's blocks (plain-text content is
 *  rendered as unstyled paragraphs). */
const generateDocx = async (content: DocumentContent): Promise<Uint8Array> => {
    const docx = await loadDocx();
    const blocks = bodyBlocks(content);

    // Detect whether any numbered list is used so we only declare the
    // numbering config when needed (Word shows an empty list style otherwise).
    const hasNumbered = blocks.some((b) => b.type === 'list' && b.list?.type === 'number');
    const NUMBERING_REF = 'docx-numbered-list';

    const children: DocxTypes.Paragraph[] = [];
    if (content.title) {
        children.push(
            new docx.Paragraph({
                text: content.title,
                heading: docx.HeadingLevel.HEADING_1,
            }),
        );
    }

    const runFor = (r: { text: string; bold?: boolean; italic?: boolean; underline?: boolean }) =>
        new docx.TextRun({
            text: r.text,
            bold: r.bold === true ? true : undefined,
            italics: r.italic === true ? true : undefined,
            underline: r.underline === true ? { type: 'single' } : undefined,
        });

    for (const block of blocks) {
        if (block.type === 'heading') {
            const level = (block.level ?? 1) as 1 | 2 | 3;
            const heading =
                level === 1
                    ? docx.HeadingLevel.HEADING_1
                    : level === 2
                        ? docx.HeadingLevel.HEADING_2
                        : docx.HeadingLevel.HEADING_3;
            children.push(new docx.Paragraph({ text: String(block.text ?? ''), heading }));
        } else if (block.type === 'paragraph') {
            const runs = (block.runs ?? []).map(normalizeRun).filter((r) => r.text.length > 0);
            if (runs.length === 0) {
                children.push(new docx.Paragraph({ text: '' }));
            } else {
                children.push(new docx.Paragraph({ children: runs.map(runFor) }));
            }
        } else if (block.type === 'list') {
            const list = block.list ?? {};
            const numbered = list.type === 'number';
            const items = (list.items ?? []).map(normalizeItem);
            for (const itemRuns of items) {
                const runs = itemRuns.filter((r) => r.text.length > 0);
                const itemChildren = runs.length > 0 ? runs.map(runFor) : [new docx.TextRun({ text: '' })];
                if (numbered) {
                    children.push(
                        new docx.Paragraph({
                            children: itemChildren,
                            numbering: { reference: NUMBERING_REF, level: 0 },
                        }),
                    );
                } else {
                    children.push(new docx.Paragraph({ children: itemChildren, bullet: { level: 0 } }));
                }
            }
        }
    }

    if (children.length === 0) {
        children.push(new docx.Paragraph({ text: '' }));
    }

    const document = new docx.Document({
        ...(hasNumbered
            ? {
                  numbering: {
                      config: [
                          {
                              reference: NUMBERING_REF,
                              levels: [
                                  {
                                      level: 0,
                                      format: docx.LevelFormat.DECIMAL,
                                      text: '%1.',
                                      alignment: docx.AlignmentType.START,
                                  },
                              ],
                          },
                      ],
                  },
              }
            : {}),
        sections: [{ properties: {}, children }],
    });
    // Packer.toBlob runs in the browser (uses fflate internally); pull bytes.
    const blob = await docx.Packer.toBlob(document);
    return new Uint8Array(await blob.arrayBuffer());
};

/** An Excel .xlsx with one or more worksheets of plain rows. */
const generateXlsx = async (content: DocumentContent): Promise<Uint8Array> => {
    const XLSX = await loadXLSX();
    const sheets = Array.isArray(content.sheets) && content.sheets.length > 0 ? content.sheets : [];
    const workbook = XLSX.utils.book_new();
    if (sheets.length === 0) {
        // An empty workbook is invalid; always emit at least one sheet.
        XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([[]]), 'Sheet1');
    } else {
        sheets.forEach((sheet, i) => {
            const name = (sheet.name && String(sheet.name).trim()) || `Sheet${i + 1}`;
            const worksheet = XLSX.utils.aoa_to_sheet(sheet.rows ?? []);
            XLSX.utils.book_append_sheet(workbook, worksheet, name);
        });
    }
    const arrayBuffer = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    return new Uint8Array(arrayBuffer);
};

/** A PowerPoint .pptx with one slide per entry. */
const generatePptx = async (content: DocumentContent): Promise<Uint8Array> => {
    const PptxGenJS = (await loadPptxGenJS()).default;
    const pptx = new PptxGenJS();
    const slides = Array.isArray(content.slides) ? content.slides : [];
    if (slides.length === 0) {
        pptx.addSlide().addText(content.title || 'Slide', { x: 0.5, y: 0.5, w: '90%', fontSize: 28, bold: true });
    } else {
        for (const slide of slides) {
            const s = pptx.addSlide();
            if (slide.title) {
                s.addText(slide.title, { x: 0.5, y: 0.3, w: '90%', fontSize: 28, bold: true });
            }
            if (Array.isArray(slide.bullets) && slide.bullets.length > 0) {
                s.addText(
                    slide.bullets.map((b) => ({ text: String(b ?? ''), options: { bullet: true } })),
                    { x: 0.5, y: slide.title ? 1.5 : 0.5, w: '90%', fontSize: 18 },
                );
            }
        }
    }
    if (content.title) {
        pptx.title = content.title;
    }
    const arrayBuffer = await pptx.write({ outputType: 'arraybuffer' });
    return new Uint8Array(arrayBuffer as ArrayBuffer);
};

/** Load an image (data URL or http(s) URL) into an HTMLImageElement. */
const loadImage = (src: string): Promise<HTMLImageElement> =>
    new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Could not load the image (check the URL or data URL).'));
        img.src = src;
    });

/** Re-encode an image to JPG or PNG bytes via a canvas. */
const generateImage = async (content: DocumentContent, format: 'jpg' | 'png'): Promise<Uint8Array> => {
    if (!content.image || typeof content.image !== 'string') {
        throw new Error(`An "image" (data URL or http(s) URL) is required for ${format.toUpperCase()} generation.`);
    }
    const img = await loadImage(content.image);
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth || img.width;
    canvas.height = img.naturalHeight || img.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Could not get a canvas 2D context to encode the image.');
    // JPG has no alpha channel; fill white so transparency doesn't turn black.
    if (format === 'jpg') {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
    }
    ctx.drawImage(img, 0, 0);
    const mime = format === 'jpg' ? 'image/jpeg' : 'image/png';
    const dataUrl = canvas.toDataURL(mime, 0.92);
    const comma = dataUrl.indexOf(',');
    if (comma < 0) throw new Error('Image encoding produced no data.');
    return base64ToBytes(dataUrl.slice(comma + 1));
};

// ── Public API ────────────────────────────────────────────────────────────────

const MIME: Record<DocumentType, string> = {
    pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    jpg: 'image/jpeg',
    png: 'image/png',
};

/**
 * Generate a real document file and return its bytes (base64) + metadata.
 * Throws on an unsupported type or missing required content.
 */
export const generateDocument = async (options: GenerateOptions): Promise<GenerateResult> => {
    const type = options?.type as DocumentType | undefined;
    const content = options?.content ?? {};
    let bytes: Uint8Array;
    switch (type) {
        case 'pdf':
            bytes = new Uint8Array(await generatePdf(content));
            break;
        case 'docx':
            bytes = await generateDocx(content);
            break;
        case 'xlsx':
            bytes = await generateXlsx(content);
            break;
        case 'pptx':
            bytes = await generatePptx(content);
            break;
        case 'jpg':
            bytes = await generateImage(content, 'jpg');
            break;
        case 'png':
            bytes = await generateImage(content, 'png');
            break;
        default:
            throw new Error(
                `Unknown document type "${String(type)}". Supported: pdf, docx, xlsx, pptx, jpg, png.`,
            );
    }
    return {
        bytesB64: bytesToBase64(bytes),
        ext: type,
        mimeType: MIME[type],
    };
};