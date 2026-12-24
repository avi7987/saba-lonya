import "server-only";
import { ROOT } from "@/content/family";
import { store, type StoredMemory } from "./store";
import { enqueuePage } from "./knowledge";
import { chooseDate, estimatePhoto } from "./vision";

/** Run something after the response has been sent (Cloudflare), or right away (development). */
export async function later(task: Promise<unknown>) {
  try {
    const { getCloudflareContext } = await import("@opennextjs/cloudflare");
    const { ctx } = await getCloudflareContext({ async: true });
    if (ctx?.waitUntil) {
      ctx.waitUntil(task.catch((e) => console.warn("[later]", e)));
      return;
    }
  } catch {}
  await task.catch((e) => console.warn("[later]", e));
}

/**
 * Estimate dates (and categories) for a memory's photos and videos that the family did not date.
 * Uses each file's small preview; `only` limits it to one file (the moderation page's button).
 */
export async function analyzeMemory(id: string, opts: { only?: string; force?: boolean } = {}) {
  const m = await store.get(id);
  if (!m) return undefined;
  const results = new Map<string, Awaited<ReturnType<typeof estimatePhoto>>>();
  for (const f of m.files) {
    if (opts.only && f.name !== opts.only) continue;
    if (f.kind === "audio") continue;
    // a photo the family dated is still looked at once, to notice a page of writing
    if (!opts.force && f.date?.source === "user" && f.aiTriedAt) continue;
    const src = f.thumb ?? (f.kind === "image" && f.size < 2_000_000 ? f.name : undefined);
    if (!src) continue;
    const bytes = await store.readFile(id, src);
    if (!bytes) continue;
    results.set(f.name, await estimatePhoto(bytes, { rosaInPhoto: m.people?.includes(ROOT) }));
  }
  const tried = new Date().toISOString();
  if (!results.size) return m;
  // pages of writing found among the pictures are read, translated and looked at for what they tell
  for (const [name, est] of results) if (est?.document && !m.files.find((f) => f.name === name)?.page) await enqueuePage(id, name);
  return store.update(id, (cur: StoredMemory) => ({
    ...cur,
    files: cur.files.map((f) => {
      if (!results.has(f.name)) return f;
      const est = results.get(f.name)!;
      if (!est) return { ...f, aiTriedAt: tried };
      if (!est.date) return { ...f, aiTriedAt: tried, page: est.document || f.page };
      const user = opts.force ? undefined : f.date?.source === "user" ? f.date : undefined;
      const exif = f.date?.source === "exif" ? f.date : undefined;
      return { ...f, aiTriedAt: tried, page: est.document || f.page, faces: est.faces ?? f.faces, date: chooseDate(user, exif, est) ?? f.date, category: f.category ?? est?.category };
    }),
  }));
}

/**
 * Photos shared before the computer counted the people in them are counted now, a couple at a
 * time (from the questions' background work), so "who is in it" is asked only where someone may
 * be unnamed.
 */
export async function countFaces(limit = 2) {
  let n = 0;
  for (const m of await store.list()) {
    if (n >= limit) break;
    if (m.status === "rejected") continue;
    for (const f of m.files) {
      if (n >= limit) break;
      if (f.kind !== "image" || f.page || f.deleteRequest || typeof f.faces === "number" || f.facesTriedAt) continue;
      const src = f.thumb ?? (f.size < 2_000_000 ? f.name : undefined);
      const bytes = src ? await store.readFile(m.id, src) : undefined;
      n++;
      const est = bytes ? await estimatePhoto(bytes) : null;
      const tried = new Date().toISOString();
      await store.update(m.id, (cur) => ({ ...cur, files: cur.files.map((x) => (x.name === f.name ? { ...x, faces: est?.faces ?? x.faces, facesTriedAt: tried } : x)) }));
    }
  }
}
