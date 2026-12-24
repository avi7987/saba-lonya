import "server-only";
import { ROOT } from "@/content/family";
import { sortYear } from "@/lib/photoDate";
import { factStore, store } from "./store";
import { chat, parseJson } from "./ai";
import { nearest } from "./semantic";
import { treeState } from "./treeEdit";

/*
  "Grandma asks": small cards that ask a visitor one thing the site does not know yet. The questions
  come from what is missing: photos with no date or nobody tagged, questions she could not answer,
  people in the tree without a birth year, and questions the owner wrote. Answers go where the rest
  of the site's knowledge goes (a suggested fact for the owner to check, a memory, a photo note).
*/

export type QuizCard =
  | { id: string; kind: "photo-when" | "photo-who"; src: string; memoryId: string; file: string; year?: number }
  | { id: string; kind: "fact"; text: string; textRu?: string; from: "owner" | "asked" }
  | { id: string; kind: "born"; personId: string; name: string; gender?: string };

const OPEN = "quiz-open";
const OWN = "quiz-questions";
const OFF = "quiz-off";
const DONE = "quiz-answered";
const WHO_NAME = "grandfather Lonya";
const MAX_OPEN = 40;

/** what he would ask if the owner has not written questions of their own */
export const DEFAULT_QUESTIONS = [
  "איפה נולדתי, ובאיזה בית גדלתי?",
  "באיזו שנה עליתי לארץ, ואיך זה היה?",
  "איך התחלתי לנגן על סקסופון?",
  "באיזו להקה או באילו מקומות ניגנתי?",
  "איזה שיר אתם הכי זוכרים שניגנתי?",
  "איך נפגשתי עם סבתא?",
  "במה עבדתי במשך השנים?",
  "איזו עצה שלי אתם זוכרים עד היום?",
];
const DEFAULT_RU = [
  "Где я родился и в каком доме вырос?",
  "В каком году я приехал в Израиль и как это было?",
  "Как я начал играть на саксофоне?",
  "В каком оркестре или где я играл?",
  "Какую мою мелодию вы помните больше всего?",
  "Как я познакомился с бабушкой?",
  "Кем я работал все эти годы?",
  "Какой мой совет вы помните до сих пор?",
];


/** a short stable id for a line of text, so "already answered" holds across visits */
export function hashId(s: string) {
  let h = 5381;
  for (const c of s.normalize("NFC")) h = ((h << 5) + h + c.charCodeAt(0)) | 0;
  return (h >>> 0).toString(36);
}

const norm = (s: string) => s.replace(/[\s?？.!,"'״׳]+/g, " ").trim().toLowerCase();

export async function quizOn() {
  return (await store.getMeta(OFF).catch(() => undefined)) !== "1";
}
export async function setQuizOn(on: boolean) {
  await store.setMeta(OFF, on ? "0" : "1");
}

export async function ownQuestions() {
  const v = await store.getMeta(OWN).catch(() => undefined);
  return v === undefined ? DEFAULT_QUESTIONS : v.split(/\n+/).map((x) => x.trim()).filter(Boolean);
}
export async function setOwnQuestions(text: string) {
  const lines = text
    .replace(/[\u0000-\u0009\u000B-\u001F\u007F<>]/g, "")
    .split(/\n+/)
    .map((x) => x.trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, 60);
  await store.setMeta(OWN, lines.join("\n"));
  return lines;
}

/** questions someone asked her that the site could not answer yet, newest first */
export async function openQuestions(): Promise<{ q: string; at: string }[]> {
  try {
    const v = JSON.parse((await store.getMeta(OPEN)) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x?.q === "string") : [];
  } catch {
    return [];
  }
}
async function saveOpen(list: { q: string; at: string }[]) {
  await store.setMeta(OPEN, JSON.stringify(list.slice(0, MAX_OPEN)));
}

/** remember a question she could not answer, so the family is asked it */
export async function rememberOpen(q: string) {
  const text = q.replace(/[\u0000-\u001F\u007F<>]/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
  if (text.length < 6) return;
  const list = await openQuestions();
  if (list.some((x) => norm(x.q) === norm(text))) return;
  await saveOpen([{ q: text, at: new Date().toISOString() }, ...list]);
}

/** the questions someone already answered, on any device: they are not asked again */
async function answeredIds(): Promise<Set<string>> {
  try {
    const v = JSON.parse((await store.getMeta(DONE)) ?? "[]");
    return new Set(Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}
export async function markAnswered(id: string) {
  if (!id) return;
  const done = await answeredIds();
  if (done.has(id)) return;
  done.add(id);
  await store.setMeta(DONE, JSON.stringify([...done].slice(-2000)));
}

/*
  Does the site already know the answer? A question is checked against the verified facts closest
  to it in meaning, and a model says whether one of them answers it. The result is kept until the
  verified facts change, so it is worked out once (in the background), not on every visit.
*/
const KNOWN = "quiz-known";
type KnownCache = { v: string; q: Record<string, boolean> };
async function knownCache(): Promise<KnownCache> {
  try {
    const c = JSON.parse((await store.getMeta(KNOWN)) ?? "null") as KnownCache | null;
    return c && typeof c.v === "string" && c.q ? c : { v: "", q: {} };
  } catch {
    return { v: "", q: {} };
  }
}
async function factsVersion() {
  const ids = (await factStore.list("approved")).map((f) => f.id + (f.reviewedAt ?? "")).sort();
  return hashId(ids.join("|"));
}

/** the questions (by text) that a verified fact already answers, as far as worked out so far */
export async function knownAnswers(): Promise<Set<string>> {
  const c = await knownCache();
  if (c.v !== (await factsVersion())) return new Set();
  return new Set(Object.entries(c.q).filter(([, k]) => k).map(([q]) => q));
}

/** work out, for up to `limit` questions not checked yet, whether a verified fact answers them */
export async function checkKnown(questions: string[], limit = 4) {
  const v = await factsVersion();
  const c = await knownCache();
  const cache: KnownCache = c.v === v ? c : { v, q: {} };
  let n = 0;
  for (const q of questions) {
    if (q in cache.q || n >= limit) continue;
    n++;
    const hits = ((await nearest(q, 4, 0.45)) ?? []).filter((h) => h.kind === "fact");
    if (!hits.length) {
      cache.q[q] = false;
      continue;
    }
    const answer = await chat(
      "background",
      [
        {
          role: "system",
          content: `A family memorial site about ${WHO_NAME} asks visitors questions it does not know the answer to yet. Decide whether the verified facts below already answer the question (fully, the main thing it asks: a year asked needs the year). Reply with ONLY JSON: {"answered": true|false}`,
        },
        { role: "user", content: `Question: ${q}\n\nVerified facts:\n${hits.map((h) => `- ${h.text}`).join("\n")}` },
      ],
      { maxTokens: 60, temperature: 0 }
    );
    if (answer === null) break; // the day's allowance: the rest waits for a later visit
    cache.q[q] = parseJson<{ answered?: boolean }>(answer)?.answered === true;
    // a question someone asked that the site can now answer is no longer kept as open
    if (cache.q[q]) await dropOpen(q).catch(() => {});
  }
  await store.setMeta(KNOWN, JSON.stringify(cache));
}

/** once someone answered it (or the owner removed it), it is no longer asked */
export async function dropOpen(idOrText: string) {
  const list = await openQuestions();
  const next = list.filter((x) => x.q !== idOrText && `a-${hashId(x.q)}` !== idOrText);
  if (next.length !== list.length) await saveOpen(next);
}

const shuffle = <T,>(a: T[]) => {
  const b = [...a];
  for (let i = b.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
};

/** a fresh handful of questions for one visit; the browser leaves out the ones this visitor already answered */
export async function quizCards(want?: string): Promise<QuizCard[]> {
  const memories = (await store.list()).filter((m) => m.status !== "rejected" && !m.deleteRequest);
  const files = memories.flatMap((m) =>
    m.files
      // photos only: a page of writing (a letter, a poem, a story) is not asked "when was this taken" or "who is in it";
      // a picture shared with a story counts only once it was looked at and found to be a photo
      .filter((f) => f.kind !== "audio" && !f.deleteRequest && !f.page && m.type !== "letter" && m.type !== "recipe" && !(m.type === "story" && !f.aiTriedAt) && (f.thumb || f.kind === "image"))
      .map((f) => ({ m, f, tagged: new Set([...(m.people ?? []), ...(f.people ?? [])]) }))
  );
  // who is in it: asked only when someone may be there who is not named yet. On Grandpa's own site
  // one of the people in a photo is taken to be Grandpa, tagged or not: a photo of Grandpa alone, or of
  // Grandpa with everyone else already named, needs no question; a photo with nobody in it neither.
  const askWho = (f: (typeof files)[number]["f"], tagged: Set<string>) => {
    // a place or a thing
    if (f.faces === 0) return false;
    // someone was already named: the rest is Grandpa, and the count of people is not trusted to say otherwise
    if ([...tagged].some((x) => x !== ROOT)) return false;
    // one person: Grandpa
    if (f.faces === 1) return false;
    // tagged as the person alone, and not counted yet: taken as alone
    if (tagged.has(ROOT) && typeof f.faces !== "number") return false;
    return true;
  };
  const done = await answeredIds();
  // what the family already told in answer to a question (also before answers were remembered here)
  const told = new Set((await factStore.list()).flatMap((x) => x.sources.filter((s) => s.kind === "family" && s.quote).map((s) => norm(s.quote!))));
  const bornTold = (name: string) => [...told].some((q) => q.includes(norm(name)));
  const src = (m: { id: string }, f: { thumb?: string; name: string }) => `/api/files/memories/${m.id}/${f.thumb ?? f.name}`;
  const when: QuizCard[] = shuffle(files.filter((x) => !x.f.date || x.f.date.source === "ai"))
    .filter(({ m, f }) => !done.has(`pw-${m.id}-${f.name}`))
    .map(({ m, f }) => ({ id: `pw-${m.id}-${f.name}`, kind: "photo-when", src: src(m, f), memoryId: m.id, file: f.name }));
  const who: QuizCard[] = shuffle(files.filter((x) => x.m.type !== "story" && askWho(x.f, x.tagged)))
    .filter(({ m, f }) => !done.has(`pp-${m.id}-${f.name}`))
    .map(({ m, f }) => ({ id: `pp-${m.id}-${f.name}`, kind: "photo-who", src: src(m, f), memoryId: m.id, file: f.name, year: sortYear(f.date) }));

  const knows = await knownAnswers();
  const asked: QuizCard[] = (await openQuestions()).filter((x) => !told.has(norm(x.q)) && !knows.has(x.q)).map((x) => ({ id: `a-${hashId(x.q)}`, kind: "fact", text: x.q, from: "asked" }));
  const own: QuizCard[] = shuffle((await ownQuestions()).filter((q) => !done.has(`o-${hashId(q)}`) && !told.has(norm(q)) && !knows.has(q))).map((q) => {
    const d = DEFAULT_QUESTIONS.indexOf(q);
    return { id: `o-${hashId(q)}`, kind: "fact", text: q, textRu: d >= 0 ? DEFAULT_RU[d] : undefined, from: "owner" };
  });

  // the closest family first: her children, their partners and her grandchildren, with no birth year yet
  let born: QuizCard[] = [];
  try {
    const { graph: g } = await treeState();
    const real = (id: string) => {
      const p = g.byId.get(id);
      return !!p && !p.virtual && !p.placeholder && !!p.name && !p.pending;
    };
    const kids = g.childrenOf(ROOT);
    const close = [ROOT, ...g.partnersOf(ROOT), ...kids, ...kids.flatMap((k) => g.partnersOf(k)), ...kids.flatMap((k) => g.childrenOf(k))];
    born = Array.from(new Set(close))
      .filter((id) => real(id) && !g.byId.get(id)!.born && !done.has(`b-${id}`) && !bornTold(g.byId.get(id)!.name))
      .map((id) => {
        const p = g.byId.get(id)!;
        return { id: `b-${id}`, kind: "born", personId: id, name: p.name, gender: p.gender };
      });
  } catch {}

  // a question someone sent with a link is always there, even when it would not be in this handful
  const all = [...when, ...who, ...asked, ...own, ...born];
  const sent = want ? all.find((c) => c.id === want) : undefined;
  const some = [...when.slice(0, 30), ...who.slice(0, 30), ...asked, ...own, ...born];
  return sent && !some.includes(sent) ? [sent, ...some] : some;
}
