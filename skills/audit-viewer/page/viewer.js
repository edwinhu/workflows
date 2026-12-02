import * as pdfjsLib from "./pdf.min.mjs";

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  "./pdf.worker.min.mjs",
  import.meta.url,
).href;

const VERDICT_ORDER = [
  "contradicted",
  "rejected",
  "inconclusive",
  "no_fulltext",
  "ungrounded",
  "supported",
  "grounded",
];

const VERDICT_LABELS = {
  supported: "Supported",
  inconclusive: "Inconclusive",
  contradicted: "Contradicted",
  no_fulltext: "No full text",
  grounded: "Grounded",
  rejected: "Rejected",
  ungrounded: "Ungrounded",
};

const REF_STATUS_ORDER = ["major", "minor", "unverified", "correct"];

const REF_STATUS_LABELS = {
  correct: "Correct",
  minor: "Minor inconsistency",
  major: "Major inconsistency",
  unverified: "Unverified",
};

const MARKS = new Set(["fix", "fine", "dismiss"]);

const MARK_LABELS = {
  fix: "Needs fix",
  fine: "Fine",
  dismiss: "Dismiss",
};

const WORD_RE = /[^\s\p{P}\p{S}]+/gu;

const state = {
  findingsDoc: null,
  docsMap: {},
  docById: new Map(),
  refById: new Map(),
  findingById: new Map(),

  db: null,
  user: null,
  sample: null,
  myUserId: null,
  myDisplayName: null,

  allReviewerMarks: new Map(), // userId -> { [findingId]: { mark, note, at } }
  myMarks: {},
  latestOwnMarks: {}, // latest snapshot of marks/<self> from db
  myMarksLoaded: false,
  myMarksLoadFailed: false,
  saveQueue: Promise.resolve(),
  draftNotes: new Map(), // findingId -> unsaved note string
  profileCache: new Map(), // userId -> displayName
  pendingProfiles: new Set(),

  activeTab: "findings",
  verdictFilter: "all",
  refStatusFilter: "all",
  hideReviewed: false,
  selectedFindingId: null,
  selectedPassageIdx: 0,
  selectedRefId: null,

  pdfMode: "anchor", // "anchor" | "source"
  currentDocId: null,
  currentPage: 1,
  currentNumPages: 0,
  currentHighlight: null, // { docId, page, match?, box? }
  zoom: 1.0,

  sampleAnswers: new Map(),
  sampleSeq: 0,
  sampleBusy: false,

  pdfDocCache: new Map(), // `${docId}:${url}` -> Promise<PDFDocumentProxy>
  pageTextCache: new Map(), // `${docId}:${pageNum}` -> Promise<TextContent>
  renderSeq: 0,
  activeRenderTask: null,
  activeTextLayer: null,
};

const el = {
  pdfPane: document.getElementById("pdf-pane"),
  toManuscript: document.getElementById("to-manuscript"),
  pdfLabel: document.getElementById("pdf-label"),
  pdfStatus: document.getElementById("pdf-status"),
  docTitle: document.getElementById("doc-title"),
  pagePrev: document.getElementById("page-prev"),
  pageInd: document.getElementById("page-ind"),
  pageNext: document.getElementById("page-next"),
  zoomOut: document.getElementById("zoom-out"),
  zoomInd: document.getElementById("zoom-ind"),
  zoomIn: document.getElementById("zoom-in"),
  themeToggle: document.getElementById("theme-toggle"),
  pdfViewport: document.getElementById("pdf-viewport"),
  pdfEmpty: document.getElementById("pdf-empty"),
  pdfPageWrap: document.getElementById("pdf-page-wrap"),
  pdfCanvas: document.getElementById("pdf-canvas"),
  pdfTextLayer: document.getElementById("pdf-text-layer"),
  pdfBoxLayer: document.getElementById("pdf-box-layer"),
  splitDivider: document.getElementById("split-divider"),

  tabFindings: document.getElementById("tab-findings"),
  tabReferences: document.getElementById("tab-references"),
  tabFindingsCount: document.getElementById("tab-findings-count"),
  tabReferencesCount: document.getElementById("tab-references-count"),
  viewerIdentity: document.getElementById("viewer-identity"),
  panelFindings: document.getElementById("panel-findings"),
  panelReferences: document.getElementById("panel-references"),

  filter: document.getElementById("filter"),
  hideReviewed: document.getElementById("hide-reviewed"),
  stepper: document.getElementById("stepper"),
  stepPrev: document.getElementById("step-prev"),
  stepNext: document.getElementById("step-next"),
  findingsList: document.getElementById("findings-list"),

  detailEmpty: document.getElementById("detail-empty"),
  detailContent: document.getElementById("detail-content"),
  detailKind: document.getElementById("detail-kind"),
  detailVerdict: document.getElementById("detail-verdict"),
  detailId: document.getElementById("detail-id"),
  detailFindingLabel: document.getElementById("detail-finding-label"),
  detailFinding: document.getElementById("detail-finding"),
  detailRefs: document.getElementById("detail-refs"),
  detailQuoteBlock: document.getElementById("detail-quote-block"),
  detailQuote: document.getElementById("detail-quote"),
  detailAnchorMeta: document.getElementById("detail-anchor-meta"),
  detailRationaleBlock: document.getElementById("detail-rationale-block"),
  detailRationale: document.getElementById("detail-rationale"),
  detailPassagesBlock: document.getElementById("detail-passages-block"),
  detailPassageLabel: document.getElementById("detail-passage-label"),
  passagePager: document.getElementById("passage-pager"),
  passagePrev: document.getElementById("passage-prev"),
  passageInd: document.getElementById("passage-ind"),
  passageNext: document.getElementById("passage-next"),
  detailPassageText: document.getElementById("detail-passage-text"),
  toSource: document.getElementById("to-source"),

  authNotice: document.getElementById("auth-notice"),
  saveStatus: document.getElementById("save-status"),
  markFix: document.getElementById("mark-fix"),
  markFine: document.getElementById("mark-fine"),
  markDismiss: document.getElementById("mark-dismiss"),
  note: document.getElementById("note"),
  disputedBadge: document.getElementById("disputed-badge"),
  reviewers: document.getElementById("reviewers"),

  sampleSection: document.getElementById("sample-section"),
  actRecheck: document.getElementById("act-recheck"),
  actExplain: document.getElementById("act-explain"),
  actFootnote: document.getElementById("act-footnote"),
  sampleOutWrap: document.getElementById("sample-out-wrap"),
  sampleOut: document.getElementById("sample-out"),
  sampleSave: document.getElementById("sample-save"),

  refFilter: document.getElementById("ref-filter"),
  referencesList: document.getElementById("references-list"),
};

function isValidMark(value) {
  return typeof value === "string" && MARKS.has(value);
}

function sanitizeMarks(rawMarks) {
  const out = {};
  if (!rawMarks || typeof rawMarks !== "object" || Array.isArray(rawMarks)) {
    return out;
  }
  for (const [findingId, entry] of Object.entries(rawMarks)) {
    if (!entry || typeof entry !== "object" || !isValidMark(entry.mark)) {
      continue;
    }
    const cleaned = {
      mark: entry.mark,
      note: typeof entry.note === "string" ? entry.note : "",
    };
    if (typeof entry.at === "string" && entry.at) {
      cleaned.at = entry.at;
    }
    out[findingId] = cleaned;
  }
  return out;
}

function canReview() {
  return Boolean(
    state.db &&
      typeof state.db.doc === "function" &&
      state.myUserId &&
      state.myMarksLoaded,
  );
}

function safeClone(val) {
  if (val == null || typeof val !== "object") return val;
  try {
    return structuredClone(val);
  } catch {
    try {
      return JSON.parse(JSON.stringify(val));
    } catch {
      return val;
    }
  }
}

function readSnapData(snap) {
  if (!snap) return null;
  const raw = typeof snap.data === "function" ? snap.data() : snap.data;
  return safeClone(raw);
}

function isSafeHttpUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

async function tryUse(name) {
  if (!window.claude || typeof window.claude.use !== "function") return null;
  try {
    return (await window.claude.use(name)) ?? null;
  } catch {
    return null;
  }
}

/* ==================== Text Normalization & Quote Matching ==================== */

function normalizeChunk(str) {
  return str
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[\p{P}\p{S}]+/gu, "")
    .toLowerCase();
}

function extractWordTokens(str, itemIdx) {
  const tokens = [];
  WORD_RE.lastIndex = 0;
  let match;
  while ((match = WORD_RE.exec(str)) !== null) {
    const word = normalizeChunk(match[0]);
    if (word.length > 0) {
      tokens.push({
        word,
        itemIdx,
        startChar: match.index,
        endChar: match.index + match[0].length,
      });
    }
  }
  return tokens;
}

function normalizeAlnum(str) {
  return str
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .toLowerCase();
}

function getTextItems(textContent) {
  const out = [];
  for (const item of textContent.items || []) {
    if (typeof item.str === "string") {
      out.push(item);
    }
  }
  return out;
}

function findWordSequenceInItems(items, quoteWords) {
  if (quoteWords.length === 0) return null;
  const pageTokens = [];
  for (let i = 0; i < items.length; i++) {
    const toks = extractWordTokens(items[i].str, i);
    for (const tok of toks) pageTokens.push(tok);
  }
  const n = pageTokens.length;
  const m = quoteWords.length;
  if (n < m) return null;

  for (let start = 0; start <= n - m; start++) {
    if (pageTokens[start].word !== quoteWords[0]) continue;
    let ok = true;
    for (let j = 1; j < m; j++) {
      if (pageTokens[start + j].word !== quoteWords[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const first = pageTokens[start];
      const last = pageTokens[start + m - 1];
      return {
        startItem: first.itemIdx,
        startChar: first.startChar,
        endItem: last.itemIdx,
        endChar: last.endChar,
      };
    }
  }
  return null;
}

function findAlnumSequenceInItems(items, quoteAlnum) {
  if (!quoteAlnum) return null;
  let chars = "";
  const map = [];
  for (let i = 0; i < items.length; i++) {
    const str = items[i].str;
    const lastCode = str.length > 0 ? str.charCodeAt(str.length - 1) : -1;
    const effectiveLen =
      items[i].hasEOL && (lastCode === 0x2d || lastCode === 0xad)
        ? str.length - 1
        : str.length;
    for (let c = 0; c < effectiveLen; c++) {
      const cp = str.codePointAt(c);
      const step = cp !== undefined && cp > 0xffff ? 2 : 1;
      const ch = str.slice(c, c + step);
      const norm = normalizeAlnum(ch);
      for (let k = 0; k < norm.length; k++) {
        chars += norm[k];
        map.push({ itemIdx: i, startChar: c, endChar: c + step });
      }
      if (step === 2) c++;
    }
  }
  const idx = chars.indexOf(quoteAlnum);
  if (idx < 0) return null;
  const first = map[idx];
  const last = map[idx + quoteAlnum.length - 1];
  return {
    startItem: first.itemIdx,
    startChar: first.startChar,
    endItem: last.itemIdx,
    endChar: last.endChar,
  };
}

function findFuzzyWindowInItems(items, quoteWords) {
  if (quoteWords.length < 4) return null;
  const pageTokens = [];
  for (let i = 0; i < items.length; i++) {
    const toks = extractWordTokens(items[i].str, i);
    for (const tok of toks) pageTokens.push(tok);
  }
  const n = pageTokens.length;
  const m = quoteWords.length;
  if (n < 4) return null;

  const minAnchor = Math.min(4, m);
  for (let qStart = 0; qStart <= Math.min(2, m - minAnchor); qStart++) {
    for (let p = 0; p <= n - minAnchor; p++) {
      if (pageTokens[p].word !== quoteWords[qStart]) continue;
      let matched = 0;
      let qi = qStart;
      let pi = p;
      let lastMatchedPi = p;
      const maxSpan = Math.min(n, p + Math.ceil(m * 1.45) + 4);
      while (qi < m && pi < maxSpan) {
        if (pageTokens[pi].word === quoteWords[qi]) {
          matched++;
          lastMatchedPi = pi;
          qi++;
          pi++;
        } else {
          // Allow small insertion (e.g. footnote superscript) in PDF text
          let foundAhead = -1;
          for (let look = 1; look <= 3 && pi + look < maxSpan; look++) {
            if (pageTokens[pi + look].word === quoteWords[qi]) {
              foundAhead = pi + look;
              break;
            }
          }
          if (foundAhead >= 0) {
            pi = foundAhead;
          } else {
            qi++;
          }
        }
      }
      if (matched >= Math.max(4, Math.ceil(m * 0.72))) {
        const first = pageTokens[p];
        const last = pageTokens[lastMatchedPi];
        return {
          startItem: first.itemIdx,
          startChar: first.startChar,
          endItem: last.itemIdx,
          endChar: last.endChar,
        };
      }
    }
  }
  return null;
}

/* ==================== PDF Loading & Rendering ==================== */

function getDefaultDocId() {
  const docs = state.findingsDoc?.documents ?? [];
  const manuscript = docs.find((d) => d.role === "manuscript");
  return manuscript?.id ?? docs[0]?.id ?? null;
}

function getDocLabel(docId) {
  return state.docById.get(docId)?.label ?? docId ?? "";
}

function getDocUrl(docId) {
  const url = docId ? state.docsMap[docId] : null;
  return typeof url === "string" && url.trim().length > 0 ? url : null;
}

function loadPdfDocument(docId, url) {
  const key = `${docId}:${url}`;
  let cached = state.pdfDocCache.get(key);
  if (!cached) {
    const loadingTask = pdfjsLib.getDocument({
      url,
      isEvalSupported: false,
    });
    cached = loadingTask.promise.catch((err) => {
      state.pdfDocCache.delete(key);
      throw err;
    });
    state.pdfDocCache.set(key, cached);
  }
  return cached;
}

async function getPageTextContent(docId, pdfDoc, pageNum) {
  const key = `${docId}:${pageNum}`;
  let cached = state.pageTextCache.get(key);
  if (!cached) {
    cached = pdfDoc
      .getPage(pageNum)
      .then((page) => page.getTextContent())
      .catch((err) => {
        state.pageTextCache.delete(key);
        throw err;
      });
    state.pageTextCache.set(key, cached);
  }
  return cached;
}

function buildCandidatePages(hintPage, numPages) {
  const pages = [];
  const validHint =
    Number.isInteger(hintPage) && hintPage >= 1 && hintPage <= numPages;
  if (validHint) pages.push(hintPage);
  for (let p = 1; p <= numPages; p++) {
    if (!validHint || p !== hintPage) pages.push(p);
  }
  return pages;
}

async function locateQuoteInPdf(docId, pdfDoc, quote, hintPage) {
  const quoteWords = extractWordTokens(quote, 0).map((t) => t.word);
  const quoteAlnum = normalizeAlnum(quote);
  if (quoteWords.length === 0 && !quoteAlnum) return null;

  const candidates = buildCandidatePages(hintPage, pdfDoc.numPages);
  const cachedItems = new Map();

  // Pass 1: exact normalized word sequence, hint page first
  for (const p of candidates) {
    const tc = await getPageTextContent(docId, pdfDoc, p);
    const items = getTextItems(tc);
    cachedItems.set(p, items);
    const match = findWordSequenceInItems(items, quoteWords);
    if (match) return { page: p, match };
  }

  // Pass 2: kerning/hyphen-resilient alphanumeric sequence
  if (quoteAlnum) {
    for (const p of candidates) {
      const items = cachedItems.get(p) ?? [];
      const match = findAlnumSequenceInItems(items, quoteAlnum);
      if (match) return { page: p, match };
    }
  }

  // Pass 3: windowed word match (handles embedded superscripts / minor diffs)
  if (quoteWords.length >= 4) {
    for (const p of candidates) {
      const items = cachedItems.get(p) ?? [];
      const match = findFuzzyWindowInItems(items, quoteWords);
      if (match) return { page: p, match };
    }
  }

  return null;
}

function updatePdfToolbar() {
  el.pdfLabel.textContent = getDocLabel(state.currentDocId);
  const hasPdf = state.currentNumPages > 0;
  el.pageInd.textContent = hasPdf
    ? `Page ${state.currentPage} / ${state.currentNumPages}`
    : "Page — / —";
  el.pagePrev.disabled = !hasPdf || state.currentPage <= 1;
  el.pageNext.disabled = !hasPdf || state.currentPage >= state.currentNumPages;
  el.zoomInd.textContent = `${Math.round(state.zoom * 100)}%`;

  const finding = state.selectedFindingId
    ? state.findingById.get(state.selectedFindingId)
    : null;
  const manuscriptId = finding?.anchor?.doc ?? getDefaultDocId();
  const showReturn =
    state.pdfMode === "source" ||
    Boolean(manuscriptId && state.currentDocId && state.currentDocId !== manuscriptId);
  el.toManuscript.hidden = !showReturn;
}

function showNoPdf(docId, message = "No PDF for this document") {
  state.currentDocId = docId;
  state.currentPage = 1;
  state.currentNumPages = 0;
  state.currentHighlight = null;
  el.pdfStatus.textContent = "";
  el.pdfPageWrap.hidden = true;
  el.pdfEmpty.textContent = message;
  el.pdfEmpty.hidden = false;
  el.pdfTextLayer.replaceChildren();
  el.pdfBoxLayer.replaceChildren();
  updatePdfToolbar();
}

function cancelActiveRender() {
  if (state.activeRenderTask) {
    try {
      state.activeRenderTask.cancel();
    } catch {
      // ignore cancellation error
    }
    state.activeRenderTask = null;
  }
  if (state.activeTextLayer) {
    try {
      state.activeTextLayer.cancel();
    } catch {
      // ignore cancellation error
    }
    state.activeTextLayer = null;
  }
}

function applyTextHighlights(textLayer, match) {
  if (!match) return;
  const divs = textLayer.textDivs;
  const strs = textLayer.textContentItemsStr;
  let firstHl = null;

  for (let i = match.startItem; i <= match.endItem; i++) {
    const span = divs[i];
    if (!span || !span.isConnected) continue;
    const raw = strs[i] ?? span.textContent ?? "";
    if (!raw) continue;

    let s = i === match.startItem ? Math.max(0, match.startChar) : 0;
    let e = i === match.endItem ? Math.min(raw.length, match.endChar) : raw.length;
    if (s >= e) continue;

    // Expand across leading/trailing non-word characters (such as trailing period)
    if (s > 0 && extractWordTokens(raw.slice(0, s), 0).length === 0) {
      s = 0;
    }
    if (e < raw.length && extractWordTokens(raw.slice(e), 0).length === 0) {
      e = raw.length;
    }

    if (s === 0 && e === raw.length) {
      span.classList.add("hl", "active");
      if (!firstHl) firstHl = span;
    } else {
      span.textContent = "";
      if (s > 0) {
        span.appendChild(document.createTextNode(raw.slice(0, s)));
      }
      const seg = document.createElement("span");
      seg.className = "hl active hl-seg";
      seg.textContent = raw.slice(s, e);
      span.appendChild(seg);
      if (e < raw.length) {
        span.appendChild(document.createTextNode(raw.slice(e)));
      }
      if (!firstHl) firstHl = seg;
    }
  }

  if (firstHl && typeof firstHl.scrollIntoView === "function") {
    firstHl.scrollIntoView({ block: "center", inline: "nearest" });
  }
}

function applyBoxHighlight(box) {
  el.pdfBoxLayer.replaceChildren();
  if (!box) return;
  const rect = document.createElement("div");
  rect.className = "box-hl hl active";
  rect.style.left = `${box.x * 100}%`;
  rect.style.top = `${box.y * 100}%`;
  rect.style.width = `${box.width * 100}%`;
  rect.style.height = `${box.height * 100}%`;
  el.pdfBoxLayer.appendChild(rect);
  if (typeof rect.scrollIntoView === "function") {
    rect.scrollIntoView({ block: "center", inline: "nearest" });
  }
}

async function renderPdfPage(docId, pageNum, highlight, seq) {
  const url = getDocUrl(docId);
  if (!url) {
    if (seq === state.renderSeq) showNoPdf(docId);
    return;
  }

  let pdfDoc;
  try {
    pdfDoc = await loadPdfDocument(docId, url);
  } catch {
    if (seq === state.renderSeq) showNoPdf(docId, "No PDF for this document");
    return;
  }
  if (seq !== state.renderSeq) return;

  const clampedPage = Math.max(1, Math.min(pageNum, pdfDoc.numPages));
  const page = await pdfDoc.getPage(clampedPage);
  if (seq !== state.renderSeq) return;

  const baseViewport = page.getViewport({ scale: 1 });
  const availWidth = Math.max(320, (el.pdfViewport.clientWidth || 760) - 36);
  const fitScale = Math.min(1.5, Math.max(0.7, availWidth / baseViewport.width));
  const scale = fitScale * state.zoom;
  const viewport = page.getViewport({ scale });
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  el.pdfEmpty.hidden = true;
  el.pdfPageWrap.hidden = false;

  const cssW = Math.floor(viewport.width);
  const cssH = Math.floor(viewport.height);
  el.pdfPageWrap.style.width = `${cssW}px`;
  el.pdfPageWrap.style.height = `${cssH}px`;

  const canvas = el.pdfCanvas;
  canvas.width = Math.floor(viewport.width * dpr);
  canvas.height = Math.floor(viewport.height * dpr);
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;

  cancelActiveRender();

  const renderTask = page.render({
    canvas,
    viewport,
    transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
  });
  state.activeRenderTask = renderTask;

  try {
    await renderTask.promise;
  } catch (err) {
    if (err?.name === "RenderingCancelledException") return;
    throw err;
  } finally {
    if (state.activeRenderTask === renderTask) {
      state.activeRenderTask = null;
    }
  }
  if (seq !== state.renderSeq) return;

  const textContent = await getPageTextContent(docId, pdfDoc, clampedPage);
  if (seq !== state.renderSeq) return;

  el.pdfTextLayer.replaceChildren();
  el.pdfBoxLayer.replaceChildren();
  el.pdfTextLayer.style.setProperty("--scale-factor", String(viewport.scale));
  el.pdfTextLayer.style.setProperty("--user-unit", "1");
  el.pdfTextLayer.style.setProperty(
    "--total-scale-factor",
    String(viewport.scale),
  );
  el.pdfTextLayer.style.setProperty("--scale-round-x", "1px");
  el.pdfTextLayer.style.setProperty("--scale-round-y", "1px");

  const textLayer = new pdfjsLib.TextLayer({
    textContentSource: textContent,
    container: el.pdfTextLayer,
    viewport,
  });
  state.activeTextLayer = textLayer;
  try {
    await textLayer.render();
  } catch (err) {
    if (err?.name === "AbortException") return;
    throw err;
  } finally {
    if (state.activeTextLayer === textLayer) {
      state.activeTextLayer = null;
    }
  }
  if (seq !== state.renderSeq) return;

  if (highlight && highlight.docId === docId && highlight.page === clampedPage) {
    if (highlight.box) {
      applyBoxHighlight(highlight.box);
    } else if (highlight.match) {
      applyTextHighlights(textLayer, highlight.match);
    }
  }

  state.currentDocId = docId;
  state.currentPage = clampedPage;
  state.currentNumPages = pdfDoc.numPages;
  state.currentHighlight = highlight ?? null;
  updatePdfToolbar();
}

async function navigateToAnchor(anchor, mode) {
  const seq = ++state.renderSeq;
  state.pdfMode = mode;
  el.pdfStatus.textContent = "";
  cancelActiveRender();
  el.pdfTextLayer.replaceChildren();
  el.pdfBoxLayer.replaceChildren();

  const docId = anchor?.doc ?? getDefaultDocId();
  if (!docId) {
    showNoPdf(null);
    return;
  }

  const url = getDocUrl(docId);
  if (!url) {
    showNoPdf(docId);
    return;
  }

  let pdfDoc;
  try {
    pdfDoc = await loadPdfDocument(docId, url);
  } catch {
    if (seq === state.renderSeq) showNoPdf(docId, "No PDF for this document");
    return;
  }
  if (seq !== state.renderSeq) return;

  // Box anchor: draw rectangle on page with no text search
  if (anchor?.box) {
    const pageNum = Math.max(
      1,
      Math.min(anchor.page ?? 1, pdfDoc.numPages),
    );
    await renderPdfPage(
      docId,
      pageNum,
      { docId, page: pageNum, box: anchor.box },
      seq,
    );
    return;
  }

  // Quote anchor: search hint page first, then all pages
  if (typeof anchor?.quote === "string" && anchor.quote.trim().length > 0) {
    const located = await locateQuoteInPdf(
      docId,
      pdfDoc,
      anchor.quote,
      anchor.page ?? null,
    );
    if (seq !== state.renderSeq) return;

    if (located) {
      await renderPdfPage(
        docId,
        located.page,
        { docId, page: located.page, match: located.match },
        seq,
      );
      return;
    }

    el.pdfStatus.textContent = "Quote not found in PDF";
  }

  const fallbackPage = Math.max(
    1,
    Math.min(anchor?.page ?? 1, pdfDoc.numPages),
  );
  await renderPdfPage(docId, fallbackPage, null, seq);
}

async function openDocumentPage(docId, pageNum, mode) {
  const seq = ++state.renderSeq;
  state.pdfMode = mode;
  el.pdfStatus.textContent = "";
  cancelActiveRender();
  el.pdfTextLayer.replaceChildren();
  el.pdfBoxLayer.replaceChildren();
  const hl =
    state.currentHighlight &&
    state.currentHighlight.docId === docId &&
    state.currentHighlight.page === pageNum
      ? state.currentHighlight
      : null;
  await renderPdfPage(docId, pageNum, hl, seq);
}

/* ==================== Findings & Filtering ==================== */

function getVisibleFindings() {
  const all = state.findingsDoc?.findings ?? [];
  return all.filter((f) => {
    if (state.verdictFilter !== "all" && f.verdict !== state.verdictFilter) {
      return false;
    }
    if (state.hideReviewed && state.myMarks[f.id]) {
      return false;
    }
    return true;
  });
}

function renderFilterBar() {
  const all = state.findingsDoc?.findings ?? [];
  const counts = new Map();
  for (const f of all) {
    counts.set(f.verdict, (counts.get(f.verdict) ?? 0) + 1);
  }

  const frag = document.createDocumentFragment();

  const allBtn = document.createElement("button");
  allBtn.type = "button";
  allBtn.className = `filter-pill${state.verdictFilter === "all" ? " active" : ""}`;
  allBtn.dataset.verdict = "all";
  const allLbl = document.createElement("span");
  allLbl.textContent = "All ";
  const allCnt = document.createElement("span");
  allCnt.className = "filter-count";
  allCnt.textContent = String(all.length);
  allBtn.append(allLbl, allCnt);
  allBtn.addEventListener("click", () => {
    state.verdictFilter = "all";
    renderFindingsArea();
  });
  frag.appendChild(allBtn);

  const presentVerdicts = [
    ...VERDICT_ORDER.filter((v) => counts.has(v)),
    ...[...counts.keys()].filter((v) => !VERDICT_ORDER.includes(v)),
  ];

  for (const verdict of presentVerdicts) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `filter-pill${state.verdictFilter === verdict ? " active" : ""}`;
    btn.dataset.verdict = verdict;
    const lbl = document.createElement("span");
    lbl.textContent = `${VERDICT_LABELS[verdict] ?? verdict} `;
    const cnt = document.createElement("span");
    cnt.className = "filter-count";
    cnt.textContent = String(counts.get(verdict));
    btn.append(lbl, cnt);
    btn.addEventListener("click", () => {
      state.verdictFilter = verdict;
      renderFindingsArea();
    });
    frag.appendChild(btn);
  }

  el.filter.replaceChildren(frag);
}

function renderStepper(visible) {
  const n = visible.length;
  const idx = state.selectedFindingId
    ? visible.findIndex((f) => f.id === state.selectedFindingId)
    : -1;

  if (n === 0) {
    el.stepper.textContent = "0 of 0";
  } else if (idx >= 0) {
    el.stepper.textContent = `${idx + 1} of ${n}`;
  } else {
    el.stepper.textContent = `– of ${n}`;
  }

  el.stepPrev.disabled = n === 0 || idx <= 0;
  el.stepNext.disabled = n === 0 || (idx >= 0 && idx >= n - 1);
}

function renderFindingsList(visible) {
  const frag = document.createDocumentFragment();
  if (visible.length === 0) {
    const empty = document.createElement("div");
    empty.className = "list-empty";
    empty.textContent = state.hideReviewed
      ? "All matching findings have been reviewed."
      : "No findings match this filter.";
    frag.appendChild(empty);
    el.findingsList.replaceChildren(frag);
    return;
  }

  for (const f of visible) {
    const row = document.createElement("button");
    row.type = "button";
    row.className = `finding-row${f.id === state.selectedFindingId ? " selected" : ""}`;
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(f.id === state.selectedFindingId));
    row.dataset.findingId = f.id;

    const textEl = document.createElement("div");
    textEl.className = "finding-row-text";
    const displayQuote =
      typeof f.anchor?.quote === "string" && f.anchor.quote.trim().length > 0
        ? f.anchor.quote
        : f.finding;
    textEl.textContent = displayQuote;

    const meta = document.createElement("div");
    meta.className = "finding-row-meta";

    const badges = document.createElement("div");
    badges.className = "finding-row-badges";

    const vBadge = document.createElement("span");
    vBadge.className = `verdict-badge verdict-${f.verdict}`;
    vBadge.textContent = VERDICT_LABELS[f.verdict] ?? f.verdict;
    badges.appendChild(vBadge);

    const myEntry = state.myMarks[f.id];
    if (myEntry && isValidMark(myEntry.mark)) {
      const mPill = document.createElement("span");
      mPill.className = `mark-pill mark-pill-${myEntry.mark}`;
      mPill.textContent = MARK_LABELS[myEntry.mark];
      badges.appendChild(mPill);
    }

    meta.appendChild(badges);
    row.append(textEl, meta);

    row.addEventListener("click", () => {
      selectFinding(f.id);
    });
    frag.appendChild(row);
  }

  el.findingsList.replaceChildren(frag);
}

function renderFindingsArea() {
  const visible = getVisibleFindings();
  renderFilterBar();
  renderStepper(visible);
  renderFindingsList(visible);
}

function stepFinding(delta) {
  const visible = getVisibleFindings();
  if (visible.length === 0) return;
  const idx = state.selectedFindingId
    ? visible.findIndex((f) => f.id === state.selectedFindingId)
    : -1;
  let nextIdx;
  if (idx < 0) {
    nextIdx = delta >= 0 ? 0 : visible.length - 1;
  } else {
    nextIdx = Math.max(0, Math.min(visible.length - 1, idx + delta));
  }
  const target = visible[nextIdx];
  if (target) {
    selectFinding(target.id);
    const rowEl = el.findingsList.querySelector(
      `[data-finding-id="${CSS.escape(target.id)}"]`,
    );
    if (rowEl && typeof rowEl.scrollIntoView === "function") {
      rowEl.scrollIntoView({ block: "nearest" });
    }
  }
}

/* ==================== Detail Pane ==================== */

function formatRefChipLabel(refId) {
  const ref = state.refById.get(refId);
  const linkedDoc = (state.findingsDoc?.documents ?? []).find(
    (d) => d.refId === refId,
  );
  if (linkedDoc?.label) return linkedDoc.label;
  if (!ref) return refId;
  const firstAuthor = ref.authors?.[0] ?? "";
  const parts = [firstAuthor, ref.year].filter(Boolean);
  return parts.length > 0 ? parts.join(" ") : ref.title || refId;
}

function formatAnchorMeta(anchor) {
  if (!anchor) return "";
  const parts = [];
  const docLabel = getDocLabel(anchor.doc);
  if (docLabel) parts.push(docLabel);
  if (anchor.page != null) parts.push(`Page ${anchor.page}`);
  if (anchor.line != null) parts.push(`Line ${anchor.line}`);
  if (anchor.cell) {
    const c = anchor.cell;
    const cellParts = [];
    if (c.sheet_name) cellParts.push(c.sheet_name);
    cellParts.push(`row ${c.row_index}`);
    if (c.column != null) cellParts.push(`col ${c.column}`);
    parts.push(`Cell (${cellParts.join(", ")})`);
  }
  if (anchor.box) {
    parts.push("Region box");
  }
  return parts.join(" · ");
}

function renderPassageDetail(finding) {
  const passages = finding.sourcePassages ?? [];
  if (passages.length === 0) {
    el.detailPassagesBlock.hidden = true;
    el.toSource.disabled = true;
    return;
  }

  el.detailPassagesBlock.hidden = false;
  const idx = Math.max(
    0,
    Math.min(state.selectedPassageIdx, passages.length - 1),
  );
  state.selectedPassageIdx = idx;
  const passage = passages[idx];

  const srcLabel = getDocLabel(passage.anchor?.doc);
  el.detailPassageLabel.textContent = srcLabel
    ? `Quoted from ${srcLabel}`
    : "Source evidence";
  el.detailPassageText.textContent = passage.text;

  el.passagePager.hidden = passages.length <= 1;
  el.passageInd.textContent = `${idx + 1} / ${passages.length}`;
  el.passagePrev.disabled = idx <= 0;
  el.passageNext.disabled = idx >= passages.length - 1;
  el.toSource.disabled = false;
}

function renderReviewControls(finding, preserveFocusedNote = false) {
  const allowed = canReview();
  el.authNotice.hidden = allowed;
  if (!allowed) {
    if (!state.db || !state.myUserId) {
      el.authNotice.textContent = "Review marks require sign-in.";
    } else if (state.myMarksLoadFailed) {
      el.authNotice.textContent =
        "Review marks could not be loaded; editing is disabled.";
    } else {
      el.authNotice.textContent =
        "Review marks could not be loaded yet; editing is disabled.";
    }
  }
  el.markFix.disabled = !allowed;
  el.markFine.disabled = !allowed;
  el.markDismiss.disabled = !allowed;
  el.note.disabled = !allowed;

  const entry = finding ? state.myMarks[finding.id] : null;
  const currentMark = isValidMark(entry?.mark) ? entry.mark : null;

  el.markFix.setAttribute("aria-pressed", String(currentMark === "fix"));
  el.markFine.setAttribute("aria-pressed", String(currentMark === "fine"));
  el.markDismiss.setAttribute(
    "aria-pressed",
    String(currentMark === "dismiss"),
  );

  if (finding && !(preserveFocusedNote && document.activeElement === el.note)) {
    const draft = state.draftNotes.get(finding.id);
    el.note.value = entry ? (entry.note ?? "") : (draft ?? "");
  }
}

function renderReviewers() {
  const findingId = state.selectedFindingId;
  el.reviewers.replaceChildren();
  el.disputedBadge.hidden = true;

  if (!findingId) return;

  const entries = [];
  for (const [reviewerId, marksMap] of state.allReviewerMarks.entries()) {
    const item = marksMap?.[findingId];
    if (item && isValidMark(item.mark)) {
      entries.push({ reviewerId, ...item });
    }
  }

  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "reviewers-empty";
    empty.textContent = "No marks yet.";
    el.reviewers.appendChild(empty);
    return;
  }

  const hasFix = entries.some((e) => e.mark === "fix");
  const hasOther = entries.some(
    (e) => e.mark === "fine" || e.mark === "dismiss",
  );
  el.disputedBadge.hidden = !(hasFix && hasOther);

  entries.sort((a, b) => {
    if (a.reviewerId === state.myUserId) return -1;
    if (b.reviewerId === state.myUserId) return 1;
    return a.reviewerId.localeCompare(b.reviewerId);
  });

  const frag = document.createDocumentFragment();
  for (const item of entries) {
    const row = document.createElement("div");
    row.className = "reviewer-row";

    const head = document.createElement("div");
    head.className = "reviewer-row-head";

    const nameEl = document.createElement("span");
    nameEl.className = "reviewer-name";
    nameEl.textContent =
      state.profileCache.get(item.reviewerId) ?? item.reviewerId;

    const pill = document.createElement("span");
    pill.className = `mark-pill mark-pill-${item.mark}`;
    pill.textContent = MARK_LABELS[item.mark] ?? item.mark;

    head.append(nameEl, pill);

    if (item.at) {
      const timeEl = document.createElement("span");
      timeEl.className = "reviewer-time";
      timeEl.textContent = item.at;
      head.appendChild(timeEl);
    }

    row.appendChild(head);

    if (typeof item.note === "string" && item.note.trim().length > 0) {
      const noteP = document.createElement("p");
      noteP.className = "reviewer-note";
      noteP.textContent = item.note;
      row.appendChild(noteP);
    }

    frag.appendChild(row);
  }

  el.reviewers.appendChild(frag);
}

function renderSampleSection(finding) {
  if (!state.sample) {
    el.sampleSection.hidden = true;
    return;
  }
  el.sampleSection.hidden = false;
  const answer = finding ? (state.sampleAnswers.get(finding.id) ?? "") : "";
  if (answer) {
    el.sampleOutWrap.hidden = false;
    el.sampleOut.textContent = answer;
    el.sampleSave.disabled = !canReview() || !answer.trim();
  } else {
    el.sampleOutWrap.hidden = true;
    el.sampleOut.textContent = "";
    el.sampleSave.disabled = true;
  }
}

function renderDetail(finding) {
  if (!finding) {
    el.detailEmpty.hidden = false;
    el.detailContent.hidden = true;
    return;
  }

  el.detailEmpty.hidden = true;
  el.detailContent.hidden = false;

  el.detailKind.textContent = finding.kind === "field" ? "Field" : "Claim";
  el.detailVerdict.className = `verdict-badge verdict-${finding.verdict}`;
  el.detailVerdict.textContent =
    VERDICT_LABELS[finding.verdict] ?? finding.verdict;
  el.detailId.textContent = finding.id;

  el.detailFindingLabel.textContent =
    finding.kind === "field" ? "Extracted field" : "Attributed claim";
  el.detailFinding.textContent = finding.finding;

  const refFrag = document.createDocumentFragment();
  for (const refId of finding.refIds ?? []) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "ref-chip";
    chip.textContent = formatRefChipLabel(refId);
    chip.addEventListener("click", () => {
      state.selectedRefId = refId;
      switchTab("references");
      renderReferencesArea();
      const card = el.referencesList.querySelector(
        `[data-ref-id="${CSS.escape(refId)}"]`,
      );
      if (card && typeof card.scrollIntoView === "function") {
        card.scrollIntoView({ block: "center" });
      }
    });
    refFrag.appendChild(chip);
  }
  el.detailRefs.replaceChildren(refFrag);

  const hasQuote =
    typeof finding.anchor?.quote === "string" &&
    finding.anchor.quote.trim().length > 0;
  const anchorMeta = formatAnchorMeta(finding.anchor);
  if (hasQuote || anchorMeta) {
    el.detailQuoteBlock.hidden = false;
    el.detailQuote.hidden = !hasQuote;
    el.detailQuote.textContent = hasQuote ? finding.anchor.quote : "";
    el.detailAnchorMeta.textContent = anchorMeta;
  } else {
    el.detailQuoteBlock.hidden = true;
  }

  if (finding.rationale && finding.rationale.trim().length > 0) {
    el.detailRationaleBlock.hidden = false;
    el.detailRationale.textContent = finding.rationale;
  } else {
    el.detailRationaleBlock.hidden = true;
  }

  renderPassageDetail(finding);
  el.saveStatus.textContent = "";
  renderReviewControls(finding, false);
  renderReviewers();
  renderSampleSection(finding);
}

function selectFinding(findingId) {
  const finding = state.findingById.get(findingId);
  if (!finding) return;

  state.selectedFindingId = findingId;
  state.selectedPassageIdx = 0;

  const visible = getVisibleFindings();
  renderStepper(visible);
  renderFindingsList(visible);
  renderDetail(finding);

  navigateToAnchor(finding.anchor, "anchor").catch((err) => {
    console.warn("PDF anchor navigation error:", err);
  });
}

/* ==================== References Tab ==================== */

function renderReferencesArea() {
  const refs = state.findingsDoc?.references ?? [];
  const counts = new Map();
  for (const r of refs) {
    counts.set(r.status, (counts.get(r.status) ?? 0) + 1);
  }

  const filterFrag = document.createDocumentFragment();
  const allBtn = document.createElement("button");
  allBtn.type = "button";
  allBtn.className = `filter-pill${state.refStatusFilter === "all" ? " active" : ""}`;
  allBtn.textContent = `All ${refs.length}`;
  allBtn.addEventListener("click", () => {
    state.refStatusFilter = "all";
    renderReferencesArea();
  });
  filterFrag.appendChild(allBtn);

  for (const st of REF_STATUS_ORDER) {
    if (!counts.has(st)) continue;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `filter-pill${state.refStatusFilter === st ? " active" : ""}`;
    btn.textContent = `${REF_STATUS_LABELS[st] ?? st} ${counts.get(st)}`;
    btn.addEventListener("click", () => {
      state.refStatusFilter = st;
      renderReferencesArea();
    });
    filterFrag.appendChild(btn);
  }
  el.refFilter.replaceChildren(filterFrag);

  const visibleRefs = refs.filter(
    (r) => state.refStatusFilter === "all" || r.status === state.refStatusFilter,
  );
  const listFrag = document.createDocumentFragment();

  if (visibleRefs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "list-empty";
    empty.textContent =
      refs.length === 0
        ? "No references in this audit."
        : "No references match this filter.";
    listFrag.appendChild(empty);
    el.referencesList.replaceChildren(listFrag);
    return;
  }

  visibleRefs.forEach((ref, i) => {
    const card = document.createElement("article");
    card.className = `ref-card${ref.id === state.selectedRefId ? " selected" : ""}`;
    card.dataset.refId = ref.id;

    const idxEl = document.createElement("div");
    idxEl.className = "ref-idx";
    idxEl.textContent = String(i + 1);

    const body = document.createElement("div");
    body.className = "ref-body";

    const titleEl = document.createElement("div");
    titleEl.className = "ref-title";
    titleEl.textContent = ref.title || ref.id;

    const metaParts = [
      (ref.authors ?? []).join(", "),
      ref.year,
      ref.venue,
    ].filter(Boolean);
    const metaEl = document.createElement("div");
    metaEl.className = "ref-meta";
    metaEl.textContent = metaParts.join(" · ");

    const footer = document.createElement("div");
    footer.className = "ref-footer";

    const stBadge = document.createElement("span");
    stBadge.className = `status-badge status-${ref.status}`;
    stBadge.textContent = REF_STATUS_LABELS[ref.status] ?? ref.status;
    footer.appendChild(stBadge);

    const linkedDoc = (state.findingsDoc?.documents ?? []).find(
      (d) => d.refId === ref.id,
    );
    if (linkedDoc) {
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "btn btn-accent-subtle";
      openBtn.textContent = "Open source PDF";
      openBtn.addEventListener("click", () => {
        openDocumentPage(linkedDoc.id, 1, "source").catch((err) => {
          console.warn("Open source PDF error:", err);
        });
      });
      footer.appendChild(openBtn);
    }

    if (ref.url && isSafeHttpUrl(ref.url)) {
      const link = document.createElement("a");
      link.className = "ref-link";
      link.href = ref.url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Source link";
      footer.appendChild(link);
    } else if (ref.doi) {
      const doiUrl = `https://doi.org/${encodeURIComponent(ref.doi)}`;
      const link = document.createElement("a");
      link.className = "ref-link";
      link.href = doiUrl;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = `DOI: ${ref.doi}`;
      footer.appendChild(link);
    }

    body.append(titleEl);
    if (metaParts.length > 0) body.append(metaEl);
    body.append(footer);

    if (Array.isArray(ref.discrepancies) && ref.discrepancies.length > 0) {
      const ul = document.createElement("ul");
      ul.className = "ref-discrepancies";
      for (const d of ref.discrepancies) {
        const li = document.createElement("li");
        li.textContent = d;
        ul.appendChild(li);
      }
      body.appendChild(ul);
    }

    card.append(idxEl, body);
    listFrag.appendChild(card);
  });

  el.referencesList.replaceChildren(listFrag);
}

function switchTab(tab) {
  state.activeTab = tab;
  const isFindings = tab === "findings";
  el.tabFindings.classList.toggle("active", isFindings);
  el.tabFindings.setAttribute("aria-selected", String(isFindings));
  el.panelFindings.hidden = !isFindings;

  el.tabReferences.classList.toggle("active", !isFindings);
  el.tabReferences.setAttribute("aria-selected", String(!isFindings));
  el.panelReferences.hidden = isFindings;
}

/* ==================== DB Marks & Profile Resolution ==================== */

async function resolveProfiles(ids) {
  if (!state.user || typeof state.user.profiles !== "function") return;
  const missing = ids.filter(
    (id) => id && !state.profileCache.has(id) && !state.pendingProfiles.has(id),
  );
  if (missing.length === 0) return;

  for (const id of missing) state.pendingProfiles.add(id);
  try {
    const res = await state.user.profiles(missing);
    if (res instanceof Map) {
      for (const [id, prof] of res.entries()) {
        if (prof?.name) state.profileCache.set(id, String(prof.name));
      }
    } else if (Array.isArray(res)) {
      for (const prof of res) {
        if (prof?.id && prof?.name) {
          state.profileCache.set(String(prof.id), String(prof.name));
        }
      }
    } else if (res && typeof res === "object") {
      for (const [id, prof] of Object.entries(res)) {
        if (prof && typeof prof === "object" && prof.name) {
          state.profileCache.set(id, String(prof.name));
        }
      }
    }
  } catch (err) {
    console.warn("Profile resolution error:", err);
  } finally {
    for (const id of missing) state.pendingProfiles.delete(id);
  }
  renderReviewers();
}

function handleMarksSnapshot(snap) {
  if (!snap || !Array.isArray(snap.docs)) return;
  const nextAll = new Map();
  const reviewerIds = [];

  for (const docSnap of snap.docs) {
    const reviewerId = docSnap?.id;
    if (!reviewerId) continue;
    reviewerIds.push(reviewerId);
    const data = readSnapData(docSnap);
    const marks = sanitizeMarks(data?.marks);
    nextAll.set(reviewerId, marks);
  }

  state.allReviewerMarks = nextAll;
  if (state.myUserId) {
    const ownMarks = nextAll.get(state.myUserId) ?? {};
    state.latestOwnMarks = safeClone(ownMarks);
    state.myMarks = safeClone(ownMarks);
    state.myMarksLoaded = true;
    state.myMarksLoadFailed = false;
    el.hideReviewed.disabled = !canReview();
  }

  resolveProfiles(reviewerIds);

  const visible = getVisibleFindings();
  renderStepper(visible);
  renderFindingsList(visible);

  if (state.selectedFindingId) {
    const finding = state.findingById.get(state.selectedFindingId);
    renderReviewControls(finding, true);
    renderReviewers();
    renderSampleSection(finding);
  }
}

function handleMarksSnapshotError(err) {
  console.warn("Marks snapshot error:", err);
  if (!state.myMarksLoaded) {
    state.myMarksLoadFailed = true;
    el.hideReviewed.disabled = !canReview();
    if (state.selectedFindingId) {
      const finding = state.findingById.get(state.selectedFindingId);
      renderReviewControls(finding, true);
      renderSampleSection(finding);
    }
  }
}

async function saveMyMark(findingId, mark, noteText) {
  if (!canReview() || !findingId) return;
  if (mark !== null && !isValidMark(mark)) return;

  const at = new Date().toISOString();
  const optimisticMarks = safeClone(state.myMarks);
  if (mark === null) {
    delete optimisticMarks[findingId];
    state.draftNotes.delete(findingId);
  } else {
    optimisticMarks[findingId] = {
      mark,
      note: noteText,
      at,
    };
    state.draftNotes.set(findingId, noteText);
  }

  state.myMarks = optimisticMarks;
  state.allReviewerMarks.set(state.myUserId, safeClone(optimisticMarks));

  const finding = state.findingById.get(findingId);
  renderReviewControls(finding, true);
  renderReviewers();
  const visible = getVisibleFindings();
  renderStepper(visible);
  renderFindingsList(visible);

  el.saveStatus.textContent = "Saving…";

  const runSave = async () => {
    try {
      const docRef = state.db.doc(`marks/${state.myUserId}`);
      let baseMarks = safeClone(state.latestOwnMarks);
      if (typeof docRef.get === "function") {
        const latestSnap = await docRef.get();
        baseMarks = latestSnap?.exists
          ? sanitizeMarks(readSnapData(latestSnap)?.marks)
          : {};
      }

      const nextMarks = safeClone(baseMarks);
      if (mark === null) {
        delete nextMarks[findingId];
      } else {
        nextMarks[findingId] = {
          mark,
          note: noteText,
          at,
        };
      }

      // Write strictly to this reviewer's own document marks/<self>
      await docRef.set({ marks: nextMarks });
      state.latestOwnMarks = safeClone(nextMarks);
      state.myMarks = safeClone(nextMarks);
      state.allReviewerMarks.set(state.myUserId, safeClone(nextMarks));
      if (state.selectedFindingId === findingId) {
        el.saveStatus.textContent = "Saved";
      }
    } catch (err) {
      console.warn("Failed to save mark:", err);
      state.myMarks = safeClone(state.latestOwnMarks);
      state.allReviewerMarks.set(
        state.myUserId,
        safeClone(state.latestOwnMarks),
      );
      const curFinding = state.selectedFindingId
        ? state.findingById.get(state.selectedFindingId)
        : null;
      renderReviewControls(curFinding, true);
      renderReviewers();
      const vis = getVisibleFindings();
      renderStepper(vis);
      renderFindingsList(vis);
      if (state.selectedFindingId === findingId) {
        el.saveStatus.textContent = "Save failed";
      }
    }
  };

  state.saveQueue = state.saveQueue.then(runSave, runSave);
  return state.saveQueue;
}

/* ==================== Sample Actions ==================== */

function buildSamplePrompt(action, finding) {
  const refs = (finding.refIds ?? [])
    .map((id) => state.refById.get(id))
    .filter(Boolean);

  const lines = [];
  if (action === "recheck") {
    lines.push(
      "Re-check this audit finding against the quoted manuscript context and source passage(s). State whether you agree with the verdict, note any nuance or overstatement, and keep your response concise.",
    );
  } else if (action === "explain") {
    lines.push(
      "Explain the discrepancy between the manuscript claim/quote, the reference metadata, and the source passage(s). Be specific about what differs and why it matters.",
    );
  } else {
    lines.push(
      "Draft a corrected footnote or revised citing sentence grounded strictly in the provided source passage(s) and reference metadata. Do not invent facts or citations.",
    );
  }

  lines.push("");
  lines.push(`Document: ${state.findingsDoc?.title ?? ""}`);
  lines.push(`Kind: ${finding.kind}`);
  lines.push(`Verdict: ${finding.verdict}`);
  lines.push(`Finding: ${finding.finding}`);
  lines.push(`Rationale: ${finding.rationale ?? "(none)"}`);
  lines.push(`Manuscript quote: ${finding.anchor?.quote ?? "(none)"}`);

  if (refs.length > 0) {
    lines.push("");
    lines.push("References:");
    for (const r of refs) {
      const meta = [
        r.title,
        (r.authors ?? []).join(", "),
        r.year,
        r.venue,
        r.doi ? `DOI: ${r.doi}` : null,
        r.url ? `URL: ${r.url}` : null,
        `status=${r.status}`,
      ]
        .filter(Boolean)
        .join(" | ");
      lines.push(`- [${r.id}] ${meta}`);
      if (r.discrepancies?.length) {
        lines.push(`  Discrepancies: ${r.discrepancies.join("; ")}`);
      }
    }
  }

  if (finding.sourcePassages?.length) {
    lines.push("");
    lines.push("Source passages:");
    finding.sourcePassages.forEach((p, idx) => {
      const label = getDocLabel(p.anchor?.doc);
      lines.push(`[${idx + 1}] (${label}) ${p.text}`);
    });
  } else {
    lines.push("");
    lines.push("Source passages: (none)");
  }

  return lines.join("\n");
}

async function runSampleAction(action) {
  if (!state.sample || !state.selectedFindingId) return;
  const finding = state.findingById.get(state.selectedFindingId);
  if (!finding) return;

  const seq = ++state.sampleSeq;
  state.sampleBusy = true;
  el.actRecheck.disabled = true;
  el.actExplain.disabled = true;
  el.actFootnote.disabled = true;
  el.sampleOutWrap.hidden = false;
  el.sampleOut.textContent = "Working…";
  el.sampleSave.disabled = true;

  const prompt = buildSamplePrompt(action, finding);
  let streamed = "";

  try {
    const res = await state.sample(prompt, {
      modelTier: "default",
      onText: (ev) => {
        if (seq !== state.sampleSeq) return;
        const text = typeof ev === "string" ? ev : (ev?.text ?? "");
        streamed = text;
        state.sampleAnswers.set(finding.id, text);
        if (state.selectedFindingId === finding.id) {
          el.sampleOutWrap.hidden = false;
          el.sampleOut.textContent = text;
        }
      },
    });
    if (seq !== state.sampleSeq) return;
    const finalText =
      (typeof res === "string" ? res : res?.text) || streamed || "(empty response)";
    state.sampleAnswers.set(finding.id, finalText);
    if (state.selectedFindingId === finding.id) {
      el.sampleOutWrap.hidden = false;
      el.sampleOut.textContent = finalText;
      el.sampleSave.disabled = !canReview() || !finalText.trim();
    }
  } catch (err) {
    if (seq !== state.sampleSeq) return;
    const msg = `Request failed: ${err?.code || err?.message || "unavailable"}`;
    el.sampleOut.textContent = msg;
  } finally {
    if (seq === state.sampleSeq) {
      state.sampleBusy = false;
      el.actRecheck.disabled = false;
      el.actExplain.disabled = false;
      el.actFootnote.disabled = false;
    }
  }
}

/* ==================== Event Wiring ==================== */

function setupSplitResize() {
  let dragging = false;

  el.splitDivider.addEventListener("pointerdown", (e) => {
    dragging = true;
    el.splitDivider.setPointerCapture(e.pointerId);
    e.preventDefault();
  });

  el.splitDivider.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const pct = Math.max(20, Math.min(76, (e.clientY / window.innerHeight) * 100));
    el.pdfPane.style.flexBasis = `${pct}%`;
  });

  const endDrag = () => {
    dragging = false;
  };
  el.splitDivider.addEventListener("pointerup", endDrag);
  el.splitDivider.addEventListener("pointercancel", endDrag);
}

function wireEvents() {
  setupSplitResize();

  el.tabFindings.addEventListener("click", () => switchTab("findings"));
  el.tabReferences.addEventListener("click", () => {
    switchTab("references");
    renderReferencesArea();
  });

  el.hideReviewed.addEventListener("change", () => {
    state.hideReviewed = el.hideReviewed.checked;
    renderFindingsArea();
  });

  el.stepPrev.addEventListener("click", () => stepFinding(-1));
  el.stepNext.addEventListener("click", () => stepFinding(1));

  el.pagePrev.addEventListener("click", () => {
    if (state.currentDocId && state.currentPage > 1) {
      openDocumentPage(state.currentDocId, state.currentPage - 1, state.pdfMode);
    }
  });

  el.pageNext.addEventListener("click", () => {
    if (state.currentDocId && state.currentPage < state.currentNumPages) {
      openDocumentPage(state.currentDocId, state.currentPage + 1, state.pdfMode);
    }
  });

  el.zoomOut.addEventListener("click", () => {
    state.zoom = Math.max(0.6, Math.round((state.zoom - 0.15) * 100) / 100);
    if (state.currentDocId && state.currentNumPages > 0) {
      openDocumentPage(state.currentDocId, state.currentPage, state.pdfMode);
    } else {
      updatePdfToolbar();
    }
  });

  el.zoomIn.addEventListener("click", () => {
    state.zoom = Math.min(2.2, Math.round((state.zoom + 0.15) * 100) / 100);
    if (state.currentDocId && state.currentNumPages > 0) {
      openDocumentPage(state.currentDocId, state.currentPage, state.pdfMode);
    } else {
      updatePdfToolbar();
    }
  });

  el.themeToggle.addEventListener("click", () => {
    const root = document.documentElement;
    const current = root.dataset.theme;
    if (current === "light") {
      root.dataset.theme = "dark";
    } else if (current === "dark") {
      root.dataset.theme = "light";
    } else {
      const prefersLight =
        window.matchMedia &&
        window.matchMedia("(prefers-color-scheme: light)").matches;
      root.dataset.theme = prefersLight ? "dark" : "light";
    }
  });

  el.toSource.addEventListener("click", () => {
    const finding = state.selectedFindingId
      ? state.findingById.get(state.selectedFindingId)
      : null;
    const passage = finding?.sourcePassages?.[state.selectedPassageIdx];
    if (!passage) return;
    navigateToAnchor(passage.anchor, "source").catch((err) => {
      console.warn("Navigate to source error:", err);
    });
  });

  el.toManuscript.addEventListener("click", () => {
    const finding = state.selectedFindingId
      ? state.findingById.get(state.selectedFindingId)
      : null;
    if (finding) {
      navigateToAnchor(finding.anchor, "anchor").catch((err) => {
        console.warn("Return to manuscript error:", err);
      });
    } else {
      const docId = getDefaultDocId();
      if (docId) {
        openDocumentPage(docId, 1, "anchor").catch((err) => {
          console.warn("Return to manuscript error:", err);
        });
      }
    }
  });

  el.passagePrev.addEventListener("click", () => {
    const finding = state.selectedFindingId
      ? state.findingById.get(state.selectedFindingId)
      : null;
    if (!finding || state.selectedPassageIdx <= 0) return;
    state.selectedPassageIdx--;
    renderPassageDetail(finding);
    if (state.pdfMode === "source") {
      const p = finding.sourcePassages[state.selectedPassageIdx];
      if (p) navigateToAnchor(p.anchor, "source").catch(() => {});
    }
  });

  el.passageNext.addEventListener("click", () => {
    const finding = state.selectedFindingId
      ? state.findingById.get(state.selectedFindingId)
      : null;
    if (
      !finding ||
      state.selectedPassageIdx >= (finding.sourcePassages?.length ?? 0) - 1
    ) {
      return;
    }
    state.selectedPassageIdx++;
    renderPassageDetail(finding);
    if (state.pdfMode === "source") {
      const p = finding.sourcePassages[state.selectedPassageIdx];
      if (p) navigateToAnchor(p.anchor, "source").catch(() => {});
    }
  });

  const handleMarkClick = (markValue) => {
    if (!canReview() || !state.selectedFindingId) return;
    const existing = state.myMarks[state.selectedFindingId];
    const nextMark = existing?.mark === markValue ? null : markValue;
    saveMyMark(state.selectedFindingId, nextMark, el.note.value);
  };

  el.markFix.addEventListener("click", () => handleMarkClick("fix"));
  el.markFine.addEventListener("click", () => handleMarkClick("fine"));
  el.markDismiss.addEventListener("click", () => handleMarkClick("dismiss"));

  el.note.addEventListener("input", () => {
    if (state.selectedFindingId) {
      state.draftNotes.set(state.selectedFindingId, el.note.value);
    }
  });

  el.note.addEventListener("change", () => {
    if (!canReview() || !state.selectedFindingId) return;
    const existing = state.myMarks[state.selectedFindingId];
    if (existing?.mark) {
      saveMyMark(state.selectedFindingId, existing.mark, el.note.value);
    }
  });

  el.actRecheck.addEventListener("click", () => runSampleAction("recheck"));
  el.actExplain.addEventListener("click", () => runSampleAction("explain"));
  el.actFootnote.addEventListener("click", () => runSampleAction("footnote"));

  el.sampleSave.addEventListener("click", () => {
    if (!canReview() || !state.selectedFindingId) return;
    const answer = state.sampleAnswers.get(state.selectedFindingId) ?? "";
    if (!answer.trim()) return;
    el.note.value = answer;
    state.draftNotes.set(state.selectedFindingId, answer);
    const existing = state.myMarks[state.selectedFindingId];
    if (existing?.mark) {
      saveMyMark(state.selectedFindingId, existing.mark, answer);
    } else {
      el.note.focus();
    }
  });

  document.addEventListener("keydown", (e) => {
    const target = e.target;
    if (
      target &&
      (target.tagName === "TEXTAREA" ||
        target.tagName === "INPUT" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }
    if (state.activeTab !== "findings") return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      stepFinding(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      stepFinding(-1);
    }
  });
}

/* ==================== Bootstrap ==================== */

async function init() {
  wireEvents();

  const findingsUrl = new URL("./findings.json", import.meta.url);
  const docsUrl = new URL("./docs.json", import.meta.url);

  const [findingsResp, docsResp, db, user, sample] = await Promise.all([
    fetch(findingsUrl),
    fetch(docsUrl).catch(() => null),
    tryUse("db"),
    tryUse("user"),
    tryUse("sample"),
  ]);

  if (!findingsResp.ok) {
    throw new Error(`Failed to load findings.json (${findingsResp.status})`);
  }

  state.findingsDoc = await findingsResp.json();
  if (docsResp && docsResp.ok) {
    try {
      const parsedDocs = await docsResp.json();
      state.docsMap =
        parsedDocs && typeof parsedDocs === "object" && !Array.isArray(parsedDocs)
          ? parsedDocs
          : {};
    } catch {
      state.docsMap = {};
    }
  }

  for (const d of state.findingsDoc.documents ?? []) {
    state.docById.set(d.id, d);
  }
  for (const r of state.findingsDoc.references ?? []) {
    state.refById.set(r.id, r);
  }
  for (const f of state.findingsDoc.findings ?? []) {
    state.findingById.set(f.id, f);
  }

  state.db = db;
  state.user = user;
  state.sample = sample;

  if (user) {
    try {
      const rawId =
        typeof user.id === "function" ? await Promise.resolve(user.id()) : user.id;
      if (typeof rawId === "string" && rawId.length > 0) {
        state.myUserId = rawId;
      }
    } catch {
      state.myUserId = null;
    }

    try {
      if (typeof user.me === "function") {
        const me = await user.me();
        if (me && typeof me === "object") {
          if (!state.myUserId && typeof me.id === "string" && me.id.length > 0) {
            state.myUserId = me.id;
          }
          if (typeof me.name === "string" && me.name.length > 0) {
            state.myDisplayName = me.name;
          }
        }
      }
    } catch {
      // ignore me() error
    }

    if (state.myUserId && state.myDisplayName) {
      state.profileCache.set(state.myUserId, state.myDisplayName);
    }
  }

  document.title = state.findingsDoc.title
    ? `${state.findingsDoc.title} — Audit Viewer`
    : "Audit Viewer";
  el.docTitle.textContent = state.findingsDoc.title ?? "";
  el.tabFindingsCount.textContent = String(
    (state.findingsDoc.findings ?? []).length,
  );
  el.tabReferencesCount.textContent = String(
    (state.findingsDoc.references ?? []).length,
  );
  el.viewerIdentity.textContent = state.myDisplayName
    ? `Signed in as ${state.myDisplayName}`
    : state.db && state.myUserId
      ? `Signed in (${state.myUserId})`
      : "Read-only (sign in to save marks)";

  el.sampleSection.hidden = !state.sample;

  if (state.db) {
    if (state.myUserId && typeof state.db.doc === "function") {
      try {
        const mySnap = await state.db.doc(`marks/${state.myUserId}`).get();
        const ownMarks = mySnap?.exists
          ? sanitizeMarks(readSnapData(mySnap)?.marks)
          : {};
        state.latestOwnMarks = safeClone(ownMarks);
        state.myMarks = safeClone(ownMarks);
        if (mySnap?.exists) {
          state.allReviewerMarks.set(state.myUserId, safeClone(ownMarks));
        }
        state.myMarksLoaded = true;
        state.myMarksLoadFailed = false;
      } catch (err) {
        console.warn("Initial marks read failed:", err);
        state.myMarksLoadFailed = true;
      }
    }
    if (typeof state.db.collection === "function") {
      try {
        state.db
          .collection("marks")
          .onSnapshot(handleMarksSnapshot, handleMarksSnapshotError);
      } catch (err) {
        console.warn("DB snapshot subscription error:", err);
        if (!state.myMarksLoaded) {
          state.myMarksLoadFailed = true;
        }
      }
    } else if (state.myUserId && !state.myMarksLoaded) {
      state.myMarksLoadFailed = true;
    }
  }

  el.hideReviewed.disabled = !canReview();

  renderFindingsArea();
  renderReferencesArea();
  renderDetail(null);

  const defaultDocId = getDefaultDocId();
  state.currentDocId = defaultDocId;
  updatePdfToolbar();

  // Mark ready once findings have rendered
  document.body.dataset.ready = "1";

  // Load default document page 1 in background
  if (defaultDocId) {
    openDocumentPage(defaultDocId, 1, "anchor").catch((err) => {
      console.warn("Initial PDF load error:", err);
    });
  } else {
    showNoPdf(null);
  }
}

init().catch((err) => {
  console.error("Audit viewer failed to initialize:", err);
  el.pdfEmpty.textContent = "Failed to load audit findings.";
  el.pdfEmpty.hidden = false;
});
