import "server-only";
import { profile } from "@/content";
import { MODELS, base64, budgetLeft, chat, parseJson, runAi } from "./ai";
import { indexMemory } from "./semantic";
import { factStore, jobStore, store, textStore, type FactSource, type StoredFact, type StoredJob, type StoredMemory, type StoredText } from "./store";

/*
  What the site learns from what the family shares.

  Every new memory leaves a little background work: read the words in a photographed letter or
  recipe, write down what is said in a recording, and then look for facts about Lonya's life in all
  of it. A fact is kept only together with the exact words it came from, and it stays a suggestion
  until the site's owner checks it. Nothing found by the computer is shown as certain.
*/

/** kinds whose pictures are usually pages of writing; in other kinds, pages are noticed one by one */
const TYPES_TO_READ = new Set(["letter", "recipe", "story"]);

/** kinds that are pages of writing by definition (a story's pictures may be photos: each is checked) */
const PAGE_TYPES = new Set(["letter", "recipe"]);

/** does this memory have pages of writing to read? */
export const readsPages = (m: Pick<StoredMemory, "type" | "files">) => m.files.some((f) => f.kind === "image" && !f.deleteRequest && (f.page || PAGE_TYPES.has(m.type ?? "")));

/** the pictures of a memory that are (or may be) pages of writing, in their order */
const pageFiles = (m: StoredMemory) => m.files.filter((f) => f.kind === "image" && !f.deleteRequest && (f.page || TYPES_TO_READ.has(m.type ?? "")));

/** a picture turned out to be a page of writing: read it, then look at the memory again */
export async function enqueuePage(memoryId: string, file: string) {
  await enqueue("ocr", memoryId, file);
  // with more than one page, they are put in order once read (a single page is left as it is)
  await enqueue("order", memoryId);
  await enqueue("facts", memoryId);
  await enqueue("index", memoryId);
}
const MAX_AUDIO = 20 * 1024 * 1024;
const MAX_IMAGE = 2_500_000;
const CATEGORIES: StoredFact["category"][] = ["origin", "family", "home", "work", "events", "traits", "food", "other"];

const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[֑-ׇ̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/* ---------- the queue ---------- */

async function enqueue(type: StoredJob["type"], memoryId: string, file?: string) {
  const open = await jobStore.list("pending");
  if (open.some((j) => j.type === type && j.memoryId === memoryId && j.file === file)) return;
  await jobStore.create({ type, memoryId, file, attempts: 0 }, [], "pending");
}

/** what a memory needs: its letters read, its recordings written down, then its facts found */
export async function enqueueMemory(m: StoredMemory) {
  for (const f of m.files) {
    if (f.deleteRequest) continue;
    // recordings, and videos whose soundtrack was taken out when they were shared
    if (f.kind === "audio" || (f.kind === "video" && f.sound)) await enqueue("transcribe", m.id, f.name);
    if (f.kind === "image" && (f.page || TYPES_TO_READ.has(m.type ?? ""))) await enqueue("ocr", m.id, f.name);
  }
  if (pageFiles(m).length > 1) await enqueue("order", m.id);
  await enqueue("facts", m.id);
  await enqueue("index", m.id);
}

/** people were tagged: what the answers know about this memory is refreshed (no new facts needed) */
export async function enqueueIndex(memoryId: string) {
  await enqueue("index", memoryId);
}

/** after the family told more about a photo, look at the memory again */
export async function enqueueFacts(memoryId: string) {
  await enqueue("facts", memoryId);
  await enqueue("index", memoryId);
}

const ORDER: Record<StoredJob["type"], number> = { ocr: 0, transcribe: 0, order: 0.5, translate: 1, facts: 1, index: 2 };

/**
 * Do some of the waiting work. Stops when the day's share of the AI allowance is used; what is
 * left stays in the queue for the next time (a later upload, or the owner opening the page).
 */
/**
 * When what goes into the search changes (e.g. the people tagged in a memory were added to it),
 * every memory is indexed again, once.
 */
const INDEX_VERSION = "2";
async function refreshIndexOnce() {
  if ((await store.getMeta("index-version").catch(() => undefined)) === INDEX_VERSION) return;
  await store.setMeta("index-version", INDEX_VERSION);
  for (const m of await store.list()) if (m.status !== "rejected") await enqueue("index", m.id);
}

/**
 * Pages handled by an earlier model are done again, once, by the better one: read again (unless
 * the owner corrected the words), translated again (unless the owner wrote the translation), and
 * looked at again for what they tell.
 */
const PAGES_VERSION = "3";
async function translateOnce() {
  if ((await store.getMeta("pages-version").catch(() => undefined)) === PAGES_VERSION) return;
  await store.setMeta("pages-version", PAGES_VERSION);
  const texts = await textStore.list("approved");
  for (const m of await store.list()) {
    if (m.status === "rejected" || !m.files.some((f) => f.kind === "image" && (f.page || TYPES_TO_READ.has(m.type ?? "")))) continue;
    for (const f of m.files) {
      if (f.kind !== "image" || f.deleteRequest || !(f.page || TYPES_TO_READ.has(m.type ?? ""))) continue;
      const owner = (source: string) => texts.some((t) => t.memoryId === m.id && t.file === f.name && t.source === source && t.by === "owner");
      if (!owner("ocr")) await enqueue("ocr", m.id, f.name);
      else if (!owner("translation")) await enqueue("translate", m.id, f.name);
    }
    await enqueue("facts", m.id);
    await enqueue("index", m.id);
  }
}

/**
 * Puts back pages that dropped out of a memory's list of files (an earlier reordering lost them):
 * the pages' words were read and kept, and the files themselves are still in storage, so each
 * one comes back as a page, and the letter is put in order and translated again.
 */
async function repairPages() {
  const texts = (await textStore.list("approved")).filter((t) => t.source === "ocr" && t.file);
  const byMemory = new Map<string, Set<string>>();
  for (const t of texts) byMemory.set(t.memoryId, (byMemory.get(t.memoryId) ?? new Set()).add(t.file!));
  for (const [id, names] of byMemory) {
    const m = await store.get(id);
    if (!m || m.status === "rejected") continue;
    const missing = [...names].filter((n) => !m.files.some((f) => f.name === n));
    if (!missing.length) continue;
    const stored = await store.storedFiles?.(id);
    const back = missing.flatMap((n) => {
      const s = stored?.find((x) => x.name === n);
      return s ? [{ name: n, kind: "image" as const, size: s.size, page: true }] : [];
    });
    if (!back.length) continue;
    await store.update(id, (cur) => ({ ...cur, files: [...cur.files.filter((f) => !back.some((b) => b.name === f.name)), ...back], pageOrder: undefined }));
    console.warn("[repair] pages put back", id, back.length);
    await enqueue("order", id);
    for (const n of names) await enqueue("translate", id, n);
    await enqueue("facts", id);
  }
}

/** letters of several pages that were left in the order they were picked get another try, once */
const ORDER_VERSION = "1";
async function orderOnce() {
  if ((await store.getMeta("order-version").catch(() => undefined)) === ORDER_VERSION) return;
  await store.setMeta("order-version", ORDER_VERSION);
  for (const m of await store.list()) if (m.status !== "rejected" && !m.pageOrder && pageFiles(m).length > 1) await enqueue("order", m.id);
}

/** pages translated before the translation knew famous names and wrote notes: translated and looked at again, once */
const NOTES_VERSION = "1";
async function notesOnce() {
  if ((await store.getMeta("notes-version").catch(() => undefined)) === NOTES_VERSION) return;
  await store.setMeta("notes-version", NOTES_VERSION);
  const texts = await textStore.list("approved");
  for (const t of texts) if (t.source === "translation" && t.by !== "owner" && t.file) await enqueue("translate", t.memoryId, t.file);
  for (const id of new Set(texts.filter((t) => t.source === "about").map((t) => t.memoryId))) await enqueue("facts", id);
}

/** mostly Hebrew letters: nothing to translate */
export function isHebrew(text: string) {
  const he = (text.match(/[\u05d0-\u05ea]/g) ?? []).length;
  const all = (text.match(/\p{L}/gu) ?? []).length;
  return all > 0 && he / all > 0.5;
}

export async function runJobs(opts: { memoryId?: string; limit?: number; until?: number } = {}) {
  await refreshIndexOnce().catch(() => {});
  await translateOnce().catch(() => {});
  await notesOnce().catch(() => {});
  await orderOnce().catch(() => {});
  await repairPages().catch((e) => console.warn("[repair]", e));
  const jobs = (await jobStore.list("pending"))
    .filter((j) => !opts.memoryId || j.memoryId === opts.memoryId)
    .sort((a, b) => ORDER[a.type] - ORDER[b.type] || a.createdAt.localeCompare(b.createdAt));
  let done = 0;
  for (const j of jobs.slice(0, opts.limit ?? 6)) {
    // out of time for this round: the rest waits for the next one
    if (opts.until && Date.now() > opts.until) break;
    // a memory's facts wait until its letters and recordings are read
    if (j.type !== "ocr" && j.type !== "transcribe" && jobs.some((o) => o.memoryId === j.memoryId && ORDER[o.type] < ORDER[j.type] && o.status === "pending" && o.id !== j.id)) continue;
    const budget = j.type === "transcribe" ? "speech" : j.type === "index" ? "embed" : "background";
    if ((await budgetLeft(budget)) <= 0) break;
    let ok: boolean | "skip" = false;
    let error: string | undefined;
    try {
      ok =
        j.type === "ocr" ? await readImage(j) : j.type === "transcribe" ? await transcribe(j) : j.type === "order" ? await orderPages(j) : j.type === "translate" ? await translate(j) : j.type === "index" ? await indexMemory(j.memoryId) : await findFacts(j.memoryId);
    } catch (e) {
      error = String((e as Error)?.message ?? e).slice(0, 200);
    }
    if (ok) {
      await jobStore.setStatus(j.id, "approved");
      j.status = "approved";
      done++;
    } else {
      const attempts = j.attempts + 1;
      await jobStore.update(j.id, (cur) => ({ ...cur, attempts, error: error ?? cur.error }));
      if (attempts >= 3) await jobStore.setStatus(j.id, "rejected");
      // probably out of allowance for today
      if (!error) break;
    }
  }
  return done;
}

/* ---------- reading and listening ---------- */

async function saveText(j: { memoryId: string; file?: string }, source: StoredText["source"], text: string, model?: string, by?: StoredText["by"]) {
  const old = (await textStore.list()).filter((t) => t.memoryId === j.memoryId && t.file === j.file && t.source === source && t.status !== "rejected");
  for (const o of old) await textStore.setStatus(o.id, "rejected");
  await textStore.create({ memoryId: j.memoryId, file: j.file, source, text: text.slice(0, 20000), model, by }, [], "approved");
}

/** what the owner wrote or corrected stays: the computer does not write over it */
async function ownerText(memoryId: string, file: string | undefined, source: StoredText["source"]) {
  // the owner's words and a careful reading are both kept from the free model's work
  return (await textStore.list("approved")).find((t) => t.memoryId === memoryId && t.file === file && t.source === source && (t.by === "owner" || t.by === "careful"));
}

/**
 * The owner corrects (or writes) a page's words or their Hebrew translation. A corrected original
 * is translated again unless the owner wrote the translation too; the facts are looked for again.
 */
export async function saveOwnerText(memoryId: string, file: string, source: "ocr" | "translation", text: string) {
  const clean = text.trim();
  if (clean) await saveText({ memoryId, file }, source, clean, undefined, "owner");
  else for (const t of (await textStore.list("approved")).filter((t) => t.memoryId === memoryId && t.file === file && t.source === source)) await textStore.setStatus(t.id, "rejected");
  if (source === "ocr" && clean && !isHebrew(clean) && !(await ownerText(memoryId, file, "translation"))) await enqueue("translate", memoryId, file);
  if (source === "ocr") await enqueue("facts", memoryId);
  await enqueue("index", memoryId);
}

/** the words in a photographed letter, recipe or document, in their own language */
async function readImage(j: StoredJob): Promise<boolean | "skip"> {
  const m = await store.get(j.memoryId);
  const f = m?.files.find((x) => x.name === j.file);
  if (!m || !f) return "skip";
  if (await ownerText(m.id, f.name, "ocr")) return "skip";
  // the original, if it is small enough to send, keeps small handwriting readable
  const src = f.size <= MAX_IMAGE ? f.name : f.thumb;
  const bytes = src ? await store.readFile(m.id, src) : undefined;
  if (!bytes) return "skip";
  const mime = /\.png$/i.test(src!) ? "image/png" : /\.webp$/i.test(src!) ? "image/webp" : "image/jpeg";
  const text = await chat("background", [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: `Copy out all the text in this image exactly as written (handwritten or printed), in its original language (often Hebrew or Russian), keeping line breaks. Include EVERYTHING on the page: page numbers (also Roman numerals like I, II, III, and numbers in a corner or at the top), headings, notes in the margins, dates and signatures. Do not translate, summarise or add anything. Where a word cannot be read, write [?]. If there is no text, or the picture is a photograph of people, places or things rather than a page of writing (even if a few words, like a sign or a label, can be seen), answer exactly: NO_TEXT`,
        },
        { type: "image_url", image_url: { url: `data:${mime};base64,${base64(bytes)}` } },
      ],
    },
  ], { maxTokens: 3000, temperature: 0, model: MODELS.pages, think: false });
  if (text === null) return false;
  const clean = text.replace(/^\s*```\w*\n?|\n?```\s*$/g, "").trim();
  if (!clean || /^NO_TEXT/.test(clean) || clean.length < 12) return true;
  // it is a page of writing: marked so, it is shown with its words wherever it appears
  if (!f.page) await store.update(m.id, (cur) => ({ ...cur, files: cur.files.map((x) => (x.name === f.name ? { ...x, page: true } : x)) }));
  await saveText(j, "ocr", clean, MODELS.pages);
  if (!isHebrew(clean)) await enqueue("translate", j.memoryId, j.file);
  return true;
}

/**
 * A letter of several pages, read: put its pages in their order, from what they say (page numbers,
 * a heading on the first, a sentence that goes on from one page to the next, a signature and date
 * on the last). Pages arranged by hand are left as they were.
 */
async function orderPages(j: StoredJob): Promise<boolean | "skip"> {
  const m = await store.get(j.memoryId);
  if (!m) return "skip";
  if (m.pageOrder && m.pageOrder.by !== "ai") return "skip";
  const texts = (await textStore.list("approved")).filter((t) => t.memoryId === m.id && t.source === "ocr");
  const pages = pageFiles(m).filter((f) => texts.some((t) => t.file === f.name));
  if (pages.length < 2) return true;
  const label = (i: number) => String.fromCharCode(65 + i);
  const listed = pages
    .map((f, i) => {
      const t = texts.find((x) => x.file === f.name)!.text;
      const lines = t.split("\n").filter((x) => x.trim());
      return `=== PAGE ${label(i)} ===\nFIRST LINE: ${lines[0] ?? ""}\nLAST LINE: ${lines[lines.length - 1] ?? ""}\nFULL TEXT:\n${t.length > 2400 ? `${t.slice(0, 1200)}\n[…]\n${t.slice(-1200)}` : t}`;
    })
    .join("\n\n");
  const answer = await chat(
    "background",
    [
      {
        role: "system",
        content: `These are the pages of ONE letter, poem or greeting by grandfather Lonya, photographed in an unknown order and read by a computer (reading mistakes are possible). Work out their right order from: page numbers written on them (also Roman numerals, or numbers at the top), a title or opening on the first page, a sentence or stanza that continues from the end of one page to the start of another, and a signature, date or place at the end of the last page.
Strong signs: a title or a dedication ("Моей ... !") opens the first page; a date and place ("август 1996 — Карловы Вары") close the last page; a numbered page goes before a higher number. A page that starts in the middle of a sentence or with a small letter is not the first. Give your best order even if you are not completely sure.
Reply with ONLY a JSON object: {"order": ["the page letters, first to last"], "sure": true or false, "reason_he": "one short Hebrew sentence: how you could tell"}`,
      },
      { role: "user", content: listed },
    ],
    { maxTokens: 12000, temperature: 0, model: MODELS.pages }
  );
  if (answer === null) return false;
  const r = parseJson<{ order?: unknown; sure?: unknown; reason_he?: unknown }>(answer);
  const order = Array.isArray(r?.order) ? r.order.map((x) => String(x).trim().toUpperCase().replace(/[^A-Z]/g, "")) : [];
  const idx = order.map((x) => x.charCodeAt(0) - 65);
  // a full, clean arrangement only; otherwise the pages stay as they were shared
  if (idx.length !== pages.length || new Set(idx).size !== idx.length || idx.some((n) => !(n >= 0 && n < pages.length))) return true;
  const sorted = idx.map((n) => pages[n].name);
  const said = typeof r?.reason_he === "string" ? r.reason_he.trim().slice(0, 200) : "";
  // a guess it was not sure of is still used (better than the order they happened to be picked in), and said so
  const reason = r?.sure === false ? `${said}${said ? " " : ""}(לא בטוח: כדאי לבדוק)` : said || undefined;
  const moved = sorted.some((n, i) => n !== pages[i].name);
  await store.update(m.id, (cur) => {
    // the pages take the places pages had, in their new order; other files stay where they were
    const queue = [...sorted];
    const files = cur.files.map((f) => {
      if (!sorted.includes(f.name)) return f;
      const next = queue.shift();
      return cur.files.find((x) => x.name === next) ?? f;
    });
    return { ...cur, files, pageOrder: { by: "ai", reason } };
  });
  // pages translated while still out of order are translated again, each with its real neighbours
  if (moved) {
    const done = await textStore.list("approved");
    for (const f of pages) if (done.some((t) => t.memoryId === m.id && t.file === f.name && t.source === "translation" && t.by !== "owner")) await enqueue("translate", m.id, f.name);
    await enqueue("facts", m.id);
  }
  return true;
}

/** the owner puts the pages of a letter in order: kept as they set it, and translated again with the right pages beside each */
export async function setPageOrder(memoryId: string, names: string[]) {
  const m = await store.get(memoryId);
  if (!m) return false;
  const pages = pageFiles(m).map((f) => f.name);
  if (names.length !== pages.length || !pages.every((n) => names.includes(n))) return false;
  await store.update(memoryId, (cur) => {
    const queue = [...names];
    const files = cur.files.map((f) => {
      if (!names.includes(f.name)) return f;
      const next = queue.shift();
      return cur.files.find((x) => x.name === next) ?? f;
    });
    return { ...cur, files, pageOrder: { by: "owner" } };
  });
  const texts = await textStore.list("approved");
  for (const n of names) if (!texts.some((t) => t.memoryId === memoryId && t.file === n && t.source === "translation" && t.by === "owner") && texts.some((t) => t.memoryId === memoryId && t.file === n && t.source === "ocr")) await enqueue("translate", memoryId, n);
  await enqueue("facts", memoryId);
  return true;
}

/**
 * A page's words in Hebrew, by the larger model (better Hebrew). Kept line by line, so a poem
 * stays a poem; what could not be read stays [?]. Shown as a computer's translation.
 */
async function translate(j: StoredJob): Promise<boolean | "skip"> {
  if (await ownerText(j.memoryId, j.file, "translation")) return "skip";
  const all = (await textStore.list("approved")).filter((t) => t.memoryId === j.memoryId && t.source === "ocr");
  const original = all.find((t) => t.file === j.file)?.text;
  if (!original || isHebrew(original)) return "skip";
  // a letter of several pages: the end of the page before and the start of the page after, so a
  // sentence that runs over the page is translated as one
  const m = await store.get(j.memoryId);
  const order = m ? pageFiles(m).map((f) => f.name) : [];
  const at = order.indexOf(j.file ?? "");
  const textOf = (k: number) => (k >= 0 && k < order.length ? all.find((t) => t.file === order[k])?.text : undefined);
  const before = textOf(at - 1)?.split("\n").slice(-8).join("\n");
  const after = textOf(at + 1)?.split("\n").slice(0, 8).join("\n");
  const context = [
    before && `END OF THE PAGE BEFORE (context only, do not translate it):\n${before}`,
    after && `START OF THE PAGE AFTER (context only, do not translate it):\n${after}`,
  ].filter(Boolean);
  const answer = await chat(
    "background",
    [
      {
        role: "system",
        content: `You translate family papers of grandfather Lonya (letters, poems, greetings, mostly in Russian) into natural, warm modern Hebrew.
Rules:
- The goal: that a Hebrew reader today understands exactly what he wrote, in Hebrew that sounds as if it was written in Hebrew. Translate by meaning, not word by word: rebuild each sentence in natural Hebrew word order and phrasing, and use the Hebrew expression where Russian has its own. No rhymes needed.
- Keep his stanzas and roughly his lines (a sentence may move between two lines when Hebrew reads better). Lonya writes about himself in the masculine; get every Hebrew gender and number right.
- Before answering, read your Hebrew once more as a Hebrew editor: anything that sounds translated, stiff or unclear, rewrite.
- Keep family names as names, written in Hebrew letters (Циля → צילה, Динка → דינקה), and keep dates and numbers as they are. "в/ч" is a military unit (יחידה צבאית).
- Well-known people and places (poets, writers, cities, rivers) take their usual Hebrew spelling, as in a Hebrew encyclopedia (Есенин → יסנין, Маяковский → מאיאקובסקי, Пушкин → פושקין, Днестр → דניסטר).
- Idioms and set phrases are translated by what they mean in Hebrew, not word for word.
- Where the text has [?], keep [?]. Do not guess missing words, do not explain, summarise or add anything.
- Reply with the Hebrew translation only.`,
      },
      { role: "user", content: context.length ? `${context.join("\n\n")}\n\nTHE PAGE TO TRANSLATE (page ${at + 1} of ${order.length}):\n${original}` : original },
    ],
    // it thinks the poem through first (most of the time goes there), then translates faithfully
    { maxTokens: 9000, temperature: 0.2, model: MODELS.pages }
  );
  if (answer === null) return false;
  const he = answer.replace(/^```\w*\n?|\n?```$/g, "").trim();
  if (he && isHebrew(he)) await saveText(j, "translation", he, MODELS.pages);
  return true;
}

/** what is said in a recording */
async function transcribe(j: StoredJob): Promise<boolean | "skip"> {
  const m = await store.get(j.memoryId);
  const f = m?.files.find((x) => x.name === j.file);
  if (!m || !f) return "skip";
  // a video is heard through its soundtrack
  const sound = f.kind === "video" ? f.sound : f.name;
  const size = f.kind === "video" ? (f.soundSize ?? 0) : f.size;
  if (!sound) return "skip";
  if (size > MAX_AUDIO) throw new Error("too long to transcribe");
  const bytes = await store.readFile(m.id, sound);
  if (!bytes) return "skip";
  const res = await runAi<{ text?: string }>("speech", MODELS.speech, { audio: base64(bytes) });
  if (!res) return false;
  const text = (res.text ?? "").trim();
  if (text) await saveText(j, "transcript", text, MODELS.speech);
  return true;
}

/* ---------- facts ---------- */

export type Raw = { statement_he?: string; statement_ru?: string; category?: string; year?: number | null; place?: string | null; quote?: string };

/** everything written about one memory: the words, what the family added, letters and recordings */
async function corpus(m: StoredMemory) {
  const parts: { kind: FactSource["kind"]; file?: string; text: string }[] = [];
  const head = [m.title, m.body].filter(Boolean).join("\n");
  if (head.trim()) parts.push({ kind: "memory", text: head });
  for (const f of m.files)
    for (const n of f.notes ?? []) {
      const t = [n.what, n.place && `מקום: ${n.place}`, n.when && `מתי: ${n.when}`, n.who && `מי: ${n.who}`].filter(Boolean).join(". ");
      if (t) parts.push({ kind: "note", file: f.name, text: t });
    }
  const at = (file?: string) => m.files.findIndex((f) => f.name === file);
  const read = (await textStore.list("approved")).filter((t) => t.memoryId === m.id && t.source !== "translation" && t.source !== "about").sort((a, b) => at(a.file) - at(b.file));
  for (const t of read) parts.push({ kind: t.source as "ocr" | "transcript", file: t.file, text: t.text });
  return parts;
}

/** What one page or memory is and tells: shown beside it as "what we learned here". */
export type About = {
  kind?: string;
  to?: string | null;
  date?: string | null;
  place?: string | null;
  summary_he?: string;
  summary_ru?: string;
  people?: string[];
  places?: string[];
  /** what a Hebrew reader may need explained: famous names, Soviet-era words, lost wordplay */
  notes_he?: string[];
  notes_ru?: string[];
};

/**
 * Is the quote really in the text? Models shorten quotes ("Smolensk ... 1963") or join lines with
 * " / ": each piece must be there. Otherwise nearly all its words must be, so a stray letter does
 * not throw away a good fact.
 */
function grounded(quote: string, text: string) {
  const t = norm(text);
  const pieces = quote.split(/\.\.\.|…|\s\/\s|\n/).map(norm).filter((x) => x.length >= 3);
  if (pieces.length && pieces.every((x) => t.includes(x))) return true;
  const words = norm(quote).split(" ").filter((w) => w.length > 1);
  if (words.length < 3) return false;
  const have = new Set(t.split(" "));
  return words.filter((w) => have.has(w)).length / words.length >= 0.85;
}

/** find facts in one memory; each must come with words that really appear in it */
export async function findFacts(memoryId: string): Promise<boolean | "skip"> {
  const m = await store.get(memoryId);
  if (!m || m.status === "rejected") return "skip";
  const parts = await corpus(m);
  // a few words (a caption, a title) are too little to learn facts from
  if (parts.reduce((n, p) => n + p.text.trim().length, 0) < 40) return true;
  const numbered = parts.map((p, i) => `[${i + 1}] (${p.kind})\n${p.text}`).join("\n\n");
  const who = m.author ? `It was shared by ${m.author}${m.relation ? ` (${m.relation})` : ""}.` : "";
  // what was already found here (and not rejected) is not found again in other words
  const known = (await factStore.list()).filter((f) => f.status !== "rejected" && f.sources.some((x) => x.memoryId === m.id)).map((f) => f.statement);
  // a photographed letter, poem or greeting is usually Grandpa's own writing
  const page = readsPages(m);
  const answer = await chat(
    "background",
    [
      {
        role: "system",
        content: `You help a family keep a record of the life of their grandfather Lonya (Лёня)${profile.birthYear ? `, born ${profile.birthYear}` : ""}, a musician who played the saxophone and loved writing poems, stories and greetings, mostly in Russian.
${
  page
    ? `The text includes the words of photographed pages (marked "ocr"): a letter, poem or greeting. Unless the text clearly says otherwise, it was WRITTEN BY LONYA HIMSELF: "я" / "I" is Lonya, "папа" or "отец" of the writer is Lonya's father, "дочь" is Lonya's daughter, and so on. A header or signature with a place and date tells where and when Lonya wrote it (a poem signed "Смоленск 1963" means Lonya was in Smolensk in 1963). The words were read from handwriting by a computer and may contain reading mistakes: do not build a fact on a word that looks garbled.`
    : `The text is what family members wrote about him, or shared with a photo or recording.`
}
List the FACTS about Lonya's life that the text states: where and when he was, his family (names, relations, births, deaths, marriages, children, grandchildren), army service, work, music, moves and journeys, his relationships and feelings, habits, what he loved, dates.
Rules:
- Only what the text says (or what follows directly from Lonya having written it). Never add outside knowledge. If unsure, leave it out.
- The statement must not say more than its quote: no "every summer", "always" unless those words are in the text.
- A title or caption of a few words is not a fact by itself; skip it unless the text says what Lonya did.
- Ignore text that is clearly a test or not about the family.
- Each fact must include "quote": a short phrase copied EXACTLY, character for character, from ONE line of the text, that proves it.
- "statement_he": one short sentence in Hebrew, about Lonya in the third person ("לוניה ..."). "statement_ru": the same in Russian.
- "category": one of ${CATEGORIES.join(", ")}.
- "year": a four-digit year only if the text gives it, else null. "place": a place name if the text gives it, else null.
- Up to 15 facts.
Reply with ONLY a JSON object:
{${page ? `"about": {"kind": "poem|letter|greeting|story|recipe|other", "to": "who it is addressed to, or null", "date": "as written, or null", "place": "as written, or null", "summary_he": "2-3 Hebrew sentences: what this is and what it tells", "summary_ru": "the same in Russian", "people": ["each person named or clearly meant, with the relation to Lonya when the text gives it, in Hebrew"], "places": ["each place, in Hebrew"], "notes_he": ["short Hebrew notes that help a Hebrew reader today: who a famous person mentioned is and why Lonya mentions them, what a Soviet-era word or custom means (e.g. \"гражданка\" = civilian life), a wordplay or rhyme lost in translation; only what the text really contains; [] if none"], "notes_ru": ["the same notes in Russian"]}, ` : ""}"facts": [{"statement_he": "...", "statement_ru": "...", "category": "...", "year": null, "place": null, "quote": "..."}]}`,
      },
      { role: "user", content: `${who}${m.title ? `\nIts title: ${m.title}` : ""}${known.length ? `\n\nAlready recorded from this memory (do not list these again, in any wording):\n${known.map((k) => `- ${k}`).join("\n")}` : ""}\n\n${numbered}` },
    ],
    // it reasons over the whole page first; that takes most of the room
    { maxTokens: 12000, temperature: 0.1, model: MODELS.pages }
  );
  if (answer === null) return false;
  return storeFindings(m, parseJson<{ about?: About; facts?: Raw[] } | Raw[]>(answer), page, parts, MODELS.pages);
}

/**
 * Keeps what was found in one memory: what it is ("about") and the facts, each only with words that
 * really appear in it. Used for the computer's own look, and for the careful reading (see careful.ts).
 */
export async function storeFindings(m: StoredMemory, parsed: { about?: About; facts?: Raw[] } | Raw[] | null, page: boolean, parts?: Awaited<ReturnType<typeof corpus>>, model?: string) {
  parts ??= await corpus(m);
  if (!parsed) return true;
  const raw = Array.isArray(parsed) ? parsed : Array.isArray(parsed.facts) ? parsed.facts : [];
  const about = !Array.isArray(parsed) ? parsed.about : undefined;
  if (page && about && typeof about === "object") {
    const str = (v: unknown, n: number) => (typeof v === "string" && v.trim() && v.trim() !== "null" ? v.trim().slice(0, n) : undefined);
    const list = (v: unknown, n = 120) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.trim().slice(0, n)).slice(0, 20) : undefined);
    const clean: About = { kind: str(about.kind, 20), to: str(about.to, 120), date: str(about.date, 60), place: str(about.place, 120), summary_he: str(about.summary_he, 800), summary_ru: str(about.summary_ru, 800), people: list(about.people), places: list(about.places), notes_he: list(about.notes_he, 300), notes_ru: list(about.notes_ru, 300) };
    if (clean.summary_he || clean.summary_ru) await saveText({ memoryId: m.id }, "about", JSON.stringify(clean), model);
  }

  const existing = await factStore.list();
  for (const r of raw.slice(0, 15)) {
    const statement = typeof r.statement_he === "string" ? r.statement_he.trim().slice(0, 300) : "";
    const quote = typeof r.quote === "string" ? r.quote.trim().slice(0, 400) : "";
    if (!statement || quote.length < 4) continue;
    // the quote has to be in the text; otherwise the fact is not grounded and is dropped
    const from = parts.find((p) => grounded(quote, p.text));
    if (!from) continue;
    const source: FactSource = { memoryId: m.id, file: from.file, kind: from.kind, quote };
    const year = Number(r.year);
    const fact = {
      statement,
      statementRu: typeof r.statement_ru === "string" ? r.statement_ru.trim().slice(0, 300) : undefined,
      category: CATEGORIES.includes(r.category as StoredFact["category"]) ? (r.category as StoredFact["category"]) : "other",
      year: Number.isInteger(year) && year > 1850 && year <= new Date().getFullYear() ? year : undefined,
      place: typeof r.place === "string" && r.place.trim() && r.place.trim() !== "null" ? r.place.trim().slice(0, 80) : undefined,
    };
    // the same fact found again only gains a source
    const same = existing.find((e) => e.status !== "rejected" && norm(e.statement) === norm(statement));
    if (same) {
      if (!same.sources.some((s) => s.memoryId === m.id && norm(s.quote ?? "") === norm(quote))) await factStore.update(same.id, (cur) => ({ ...cur, sources: [...cur.sources, source] }));
      continue;
    }
    const made = await factStore.create({ ...fact, sources: [source], by: "ai" }, [], "pending");
    existing.push(made);
  }
  return true;
}

/** the facts of one decade (verified first), for the life story */
export async function factsOfDecade(decade: number, include: ("approved" | "pending")[] = ["approved"]) {
  return (await factStore.list()).filter((f) => include.includes(f.status as "approved" | "pending") && f.year && Math.floor(f.year / 10) * 10 === decade).sort((a, b) => (a.year ?? 0) - (b.year ?? 0));
}

export async function queueState() {
  const all = await jobStore.list();
  return {
    waiting: all.filter((j) => j.status === "pending").length,
    failed: all.filter((j) => j.status === "rejected").map((j) => ({ id: j.id, type: j.type, memoryId: j.memoryId, error: j.error })),
    budget: { background: await budgetLeft("background"), speech: await budgetLeft("speech"), embed: await budgetLeft("embed") },
  };
}

/* ---------- careful reading (Claude, through the owner's own Claude Code subscription) ---------- */

/*
  The free model reads handwriting poorly. A scheduled Claude Code task (on the owner's own
  subscription, once a night or when the owner presses the button) takes the pages that were not
  yet read carefully, reads and translates them, and sends back the words, the Hebrew, the pages'
  order, what the memory is and the facts in it. What it sends is marked "careful": the free
  model's work never writes over it, and only the owner's own correction does.
*/

const kept = (t: StoredText) => t.by === "owner" || t.by === "careful";

/**
 * The way the careful reading translates. When it changes (2: natural Hebrew by meaning, not word
 * by word), pages translated the older way are translated again; their words and facts are kept.
 */
export const CAREFUL_STYLE = 2;
const translationCurrent = (t: StoredText) => t.by === "owner" || (t.by === "careful" && t.model === `claude:${CAREFUL_STYLE}`);

/** pages of writing not read carefully (or by the owner) yet, a memory at a time */
export async function pendingPages(limit = 20) {
  const texts = await textStore.list("approved");
  const out: { memoryId: string; title?: string; author: string; type?: string; arranged: boolean; retranslate: boolean; pages: { file: string; position: number; url: string; draft?: string; read?: string }[] }[] = [];
  let count = 0;
  for (const m of await store.list()) {
    if (m.status === "rejected" || !readsPages(m)) continue;
    const pages = pageFiles(m).filter((f) => f.page || m.type === "letter" || m.type === "recipe");
    const mine = texts.filter((t) => t.memoryId === m.id);
    const readWell = (name: string) => mine.find((t) => t.file === name && t.source === "ocr" && kept(t));
    const done = (name: string) => {
      const o = readWell(name);
      return !!o && (isHebrew(o.text) || mine.some((t) => t.file === name && t.source === "translation" && translationCurrent(t)));
    };
    // every page already read carefully: only its translation is due again (the new way)
    const retranslate = pages.every((f) => !!readWell(f.name));
    if (!pages.length || pages.every((f) => done(f.name))) continue;
    out.push({
      memoryId: m.id,
      title: m.title,
      author: m.author,
      type: m.type,
      arranged: !!m.pageOrder && m.pageOrder.by !== "ai",
      retranslate,
      pages: pages.map((f, i) => {
        const well = readWell(f.name);
        // when read carefully already, the words themselves are given: only the Hebrew is written anew
        return { file: f.name, position: i + 1, url: `/api/files/memories/${m.id}/${f.name}`, draft: well ? undefined : mine.find((t) => t.file === f.name && t.source === "ocr")?.text, read: well?.text };
      }),
    });
    count += pages.length;
    if (count >= limit) break;
  }
  return out;
}

export type CarefulResult = {
  memoryId: string;
  pages: { file: string; original?: string; he?: string }[];
  /** the pages' file names, first to last (ignored when arranged by hand) */
  order?: string[];
  orderReason?: string;
  about?: About;
  facts?: Raw[];
};

/** keeps a careful reading of one memory's pages */
export async function saveCareful(r: CarefulResult) {
  const m = await store.get(r.memoryId);
  if (!m || m.status === "rejected") return { ok: false, error: "not found" };
  const texts = (await textStore.list("approved")).filter((t) => t.memoryId === m.id);
  const owner = (file: string, source: StoredText["source"]) => texts.some((t) => t.file === file && t.source === source && t.by === "owner");
  const names = new Set(m.files.filter((f) => f.kind === "image").map((f) => f.name));
  let saved = 0;
  for (const p of r.pages ?? []) {
    if (!names.has(p.file)) continue;
    const original = typeof p.original === "string" ? p.original.trim().slice(0, 20000) : "";
    const he = typeof p.he === "string" ? p.he.trim().slice(0, 20000) : "";
    if (original && !owner(p.file, "ocr")) await saveText({ memoryId: m.id, file: p.file }, "ocr", original, "claude", "careful");
    if (he && !owner(p.file, "translation")) await saveText({ memoryId: m.id, file: p.file }, "translation", he, `claude:${CAREFUL_STYLE}`, "careful");
    if (original || he) saved++;
  }
  // the pages are pages of writing (whatever kind of memory they were shared as)
  const touched = new Set((r.pages ?? []).map((p) => p.file));
  await store.update(m.id, (cur) => ({ ...cur, files: cur.files.map((f) => (touched.has(f.name) ? { ...f, page: true } : f)) }));

  // their order, unless someone arranged them by hand
  const fresh = await store.get(m.id);
  if (fresh && Array.isArray(r.order) && (!fresh.pageOrder || fresh.pageOrder.by === "ai")) {
    const pages = pageFiles(fresh).map((f) => f.name);
    const order = r.order.filter((n) => typeof n === "string");
    if (order.length === pages.length && pages.every((n) => order.includes(n))) {
      await store.update(m.id, (cur) => {
        const queue = [...order];
        const files = cur.files.map((f) => {
          if (!order.includes(f.name)) return f;
          const next = queue.shift();
          return cur.files.find((x) => x.name === next) ?? f;
        });
        return { ...cur, files, pageOrder: { by: "ai", reason: typeof r.orderReason === "string" ? r.orderReason.slice(0, 200) : undefined } };
      });
    }
  }

  // the free model's waiting work on this memory is no longer needed, and its unchecked guesses give way
  for (const j of await jobStore.list("pending")) if (j.memoryId === m.id && j.type !== "index" && j.type !== "transcribe") await jobStore.setStatus(j.id, "rejected");
  if (r.facts?.length || r.about) {
    for (const f of await factStore.list("pending")) if (f.by === "ai" && f.sources.length && f.sources.every((s) => s.memoryId === m.id)) await factStore.setStatus(f.id, "rejected");
    const latest = await store.get(m.id);
    if (latest) await storeFindings(latest, { about: r.about, facts: r.facts ?? [] }, true, undefined, "claude");
  }
  await enqueue("index", m.id);
  await store.setMeta("careful-last", new Date().toISOString());
  return { ok: true, saved };
}
