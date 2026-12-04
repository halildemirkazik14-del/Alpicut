// Voice cues arrive in clip-relative seconds; existing cues keep their track offset.
export function mergeVoiceCues(existing, incoming, { start, duration, offset = 0 }) {
  const occupied = existing
    .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end) && c.end > c.start)
    .map((c) => [c.start, c.end]).sort((a, b) => a[0] - b[0]);
  const delta = start - offset;
  const limit = (t) => Math.max(0, Math.min(duration, t));
  const added = [];
  let ix = 0;
  for (const c of [...incoming].sort((a, b) => a.start - b.start)) {
    const s = limit(c.start) + delta, e = limit(c.end) + delta;
    if (!(e > s)) continue;
    while (ix < occupied.length && occupied[ix][1] <= s) ix++;
    // Older manual/SRT captions take precedence; do not alter them.
    if (occupied[ix]?.[0] < e || (added.length && added.at(-1).end > s)) continue;
    const words = (c.words || []).map((w) => ({ ...w, s: Math.max(s, limit(w.s) + delta), e: Math.min(e, limit(w.e) + delta) }))
      .filter((w) => w.e > w.s);
    added.push({ ...c, start: s, end: e, words });
  }
  return { added, cues: [...existing, ...added].sort((a, b) => a.start - b.start) };
}
