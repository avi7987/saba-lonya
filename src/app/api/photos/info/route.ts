import { NextResponse } from "next/server";
import { LIMITS } from "@/lib/limits";
import { cleanDate, formatDate } from "@/lib/photoDate";
import { rateLimited } from "@/server/auth";
import { store, type FileNote } from "@/server/store";
import { resolvePeople } from "@/server/people";
import { markAnswered } from "@/server/quiz";
import { enqueueFacts, runJobs } from "@/server/knowledge";
import { later } from "@/server/analyze";

export const runtime = "nodejs";

const text = (v: unknown, n: number) => (typeof v === "string" ? v.trim().slice(0, n) || undefined : undefined);

/**
 * "Tell us more about this photo": who is in it, when, where, what happened.
 * Every answer is kept as its own attributed note. A date only fills in a photo that has none
 * (or only a machine estimate). People are tagged from the tree or the shared list of names.
 */
export async function POST(req: Request) {
  if (rateLimited(req, 30, 10 * 60 * 1000, "info")) return NextResponse.json({ error: "rate" }, { status: 429 });
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const memoryId = text(b.memoryId, 80);
  const file = text(b.file, 120);
  const m = memoryId ? await store.get(memoryId) : undefined;
  const f = m?.files.find((x) => x.name === file);
  if (!m || m.status === "rejected" || !f) return NextResponse.json({ error: "not found" }, { status: 404 });

  // tagged people: entries of the tree or of the shared list; new names join the list
  const people = (await resolvePeople(b.people, b.newPeople, text(b.by, LIMITS.name))).slice(0, 30);

  const year = Number(b.year);
  const decade = Number(b.decade);
  const date = Number.isInteger(year) && year > 0 ? cleanDate({ year }, "user") : Number.isInteger(decade) && decade > 0 ? cleanDate({ from: decade, to: decade + 9 }, "user") : undefined;
  // someone who signs their name may correct a date already given; the earlier one stays in the note
  const by = text(b.by, LIMITS.name);
  const fixing = !!date && !!f.date && f.date.source !== "ai" && b.fix === true && !!by && by.length >= 2;
  const canDate = !f.date || f.date.source === "ai" || fixing;

  const note: FileNote = {
    at: new Date().toISOString(),
    by,
    people: people.length ? people : undefined,
    who: text(b.who, 300),
    when: date ? formatDate(date, "he") : text(b.when, 80),
    was: fixing ? formatDate(f.date!, "he") : undefined,
    place: text(b.place, 160),
    what: text(b.what, 2000),
  };
  if (!note.people && !note.who && !note.when && !note.place && !note.what) return NextResponse.json({ error: "empty" }, { status: 422 });

  const updated = await store.update(m.id, (cur) => ({
    ...cur,
    files: cur.files.map((x) =>
      x.name !== f.name
        ? x
        : {
            ...x,
            date: date && canDate ? date : x.date,
            people: people.length ? Array.from(new Set([...(x.people ?? []), ...people])) : x.people,
            notes: [...(x.notes ?? []), note].slice(-30),
          }
    ),
  }));
  // what the family told may hold facts about Rosa's life
  if (note.what || note.place) {
    await enqueueFacts(m.id);
    await later(runJobs({ memoryId: m.id }));
  }
  // someone named the people in it: "who is in this photo" is not asked about it again
  if (people.length) await markAnswered(`pp-${m.id}-${f.name}`).catch(() => {});
  return NextResponse.json({ ok: true, dated: !!(date && canDate), file: updated?.files.find((x) => x.name === f.name) });
}
