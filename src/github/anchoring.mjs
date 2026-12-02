/**
 * Diff anchoring.
 *
 * GitHub accepts an inline review comment only on a line that appears in that file's diff, and a
 * range comment only when both ends sit in one hunk. `GET /pulls/N/files` is the only trustworthy
 * source of that: `git diff -U0` disagrees on rename-detected files, where unchanged lines carry no
 * hunk. So anchoring is derived from the API's own `patch` text.
 */

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parse one file's `patch` into hunks with absolute old/new line numbers. */
export function parsePatch(patch) {
  if (!patch) return [];
  const hunks = [];
  let current = null;
  let oldLine = 0;
  let newLine = 0;

  for (const raw of String(patch).split("\n")) {
    const header = HUNK_RE.exec(raw);
    if (header) {
      current = { oldStart: Number(header[1]), newStart: Number(header[3]), lines: [] };
      hunks.push(current);
      oldLine = current.oldStart;
      newLine = current.newStart;
      continue;
    }
    if (!current) continue;
    const marker = raw[0];
    if (marker === " ") {
      current.lines.push({ type: "ctx", text: raw.slice(1), oldLine: oldLine++, newLine: newLine++ });
    } else if (marker === "+") {
      current.lines.push({ type: "add", text: raw.slice(1), newLine: newLine++ });
    } else if (marker === "-") {
      current.lines.push({ type: "del", text: raw.slice(1), oldLine: oldLine++ });
    }
    // "\\ No newline at end of file" and anything else carry no line number.
  }
  return hunks;
}

/**
 * Commentable RIGHT-side line numbers per hunk, as contiguous runs.
 * A run is [{from, to, hunkIndex}] ordered by `from`.
 */
export function commentableRuns(patch) {
  const runs = [];
  parsePatch(patch).forEach((hunk, hunkIndex) => {
    let open = null;
    for (const line of hunk.lines) {
      if (line.type === "del") continue; // LEFT side only, not commentable on RIGHT
      if (open && line.newLine === open.to + 1) {
        open.to = line.newLine;
        continue;
      }
      open = { from: line.newLine, to: line.newLine, hunkIndex };
      runs.push(open);
    }
  });
  return runs;
}

function findFile(files, path) {
  const wanted = String(path || "").trim();
  const exact = files.find((f) => f.filename === wanted);
  if (exact) return exact;
  const byPrevious = files.find((f) => f.previous_filename === wanted);
  if (byPrevious) return byPrevious;
  const normalized = wanted.replace(/^\.\//, "");
  return files.find((f) => f.filename === normalized) ?? null;
}

/** Post-image text of every RIGHT-side line in one file's patch, keyed by new line number. */
function rightSideTexts(patch) {
  const texts = new Map();
  for (const hunk of parsePatch(patch)) {
    for (const line of hunk.lines) {
      if (line.type !== "del") texts.set(line.newLine, line.text ?? "");
    }
  }
  return texts;
}

function withinRun(runs, line) {
  return runs.find((run) => line >= run.from && line <= run.to) ?? null;
}

function nearestRun(runs, line) {
  let best = null;
  let bestDistance = Infinity;
  for (const run of runs) {
    const distance = line < run.from ? run.from - line : line > run.to ? line - run.to : 0;
    if (distance < bestDistance) {
      best = run;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * Anchor one proposed comment.
 *
 * Returns { status: "ok" | "adjusted" | "dropped", comment, note }.
 * `comment` is ready for the reviews API: path, side, start_side, line, and start_line only when
 * the range survived. Notes are kept for the local artifact, never shown to the author as a new
 * finding.
 */
export function anchorComment(proposed, files) {
  const file = findFile(files, proposed.path);
  if (!file) {
    return { status: "dropped", note: `path not in diff: ${proposed.path}` };
  }
  if (!file.patch) {
    return { status: "dropped", note: `no patch for ${file.filename} (${file.status ?? "unchanged"})` };
  }

  const runs = commentableRuns(file.patch);
  if (!runs.length) {
    return { status: "dropped", note: `no RIGHT-side lines in ${file.filename}` };
  }

  const requestedEnd = proposed.line;
  const requestedStart = proposed.start_line ?? proposed.line;
  if (!Number.isInteger(requestedEnd) || requestedEnd < 1) {
    return { status: "dropped", note: `invalid line for ${file.filename}: ${proposed.line}` };
  }
  if (requestedStart > requestedEnd) {
    return { status: "dropped", note: `start_line ${requestedStart} after line ${requestedEnd} in ${file.filename}` };
  }

  const comment = {
    path: file.filename,
    side: "RIGHT",
    body: proposed.body,
  };

  if (requestedStart === requestedEnd) {
    const run = withinRun(runs, requestedEnd);
    if (run) {
      comment.line = requestedEnd;
      return { status: "ok", comment };
    }
    const near = nearestRun(runs, requestedEnd);
    comment.line = Math.min(Math.max(requestedEnd, near.from), near.to);
    return {
      status: "adjusted",
      comment,
      note: `${file.filename}:${requestedEnd} is not in the diff, anchored to ${comment.line}`,
    };
  }

  const startRun = withinRun(runs, requestedStart);
  const endRun = withinRun(runs, requestedEnd);
  if (startRun && endRun && startRun.hunkIndex === endRun.hunkIndex) {
    comment.start_line = requestedStart;
    comment.start_side = "RIGHT";
    comment.line = requestedEnd;
    return { status: "ok", comment };
  }

  // The span is not fully commentable, or crosses hunks. Keep the commentable part nearest the end
  // the reviewer pointed at, so the surviving comment still sits where they said the issue was.
  const overlaps = runs.filter((run) => run.to >= requestedStart && run.from <= requestedEnd);
  if (overlaps.length === 0) {
    const near = nearestRun(runs, requestedEnd);
    comment.line = Math.min(Math.max(requestedEnd, near.from), near.to);
    return {
      status: "adjusted",
      comment,
      note: `${file.filename}:${requestedStart}-${requestedEnd} is outside the diff, anchored to ${comment.line}`,
    };
  }

  const chosen = overlaps.filter((run) => run.from <= requestedEnd).pop() ?? overlaps[0];
  comment.start_line = Math.max(chosen.from, requestedStart);
  comment.start_side = "RIGHT";
  comment.line = Math.min(chosen.to, requestedEnd);
  if (comment.start_line === comment.line) delete comment.start_line;
  return {
    status: "adjusted",
    comment,
    note: `${file.filename}:${requestedStart}-${requestedEnd} spans uncommitted lines, narrowed to ${comment.start_line ? `${comment.start_line}-` : ""}${comment.line}`,
  };
}

/** Line numbers GitHub would accept for one file, for prompts and tests. */
export function commentableLines(file) {
  return commentableRuns(file.patch).flatMap((run) => {
    const lines = [];
    for (let line = run.from; line <= run.to; line += 1) lines.push(line);
    return lines;
  });
}

/**
 * Check a suggestion block against the range it is anchored to.
 *
 * GitHub replaces every anchored line with the fenced text, and context lines are commentable, so a
 * one-line fix anchored over a four-line range silently deletes three clauses the reviewer never
 * mentioned. A suggestion is only safe when it is at least as wide as its anchor, or when it matches
 * the changed lines of that anchor exactly.
 *
 * A block wide enough still has to start where the anchor starts: see alignEchoedContext.
 *
 * Returns { status: "ok" | "fitted" | "widened" | "dropped", comment, note }. `comment` is a copy and
 * the fence is appended for every status but "dropped".
 */
export function fitSuggestionAnchor({ comment, suggestion, files }) {
  const from = comment.start_line ?? comment.line;
  const span = from <= comment.line ? comment.line - from + 1 : 1;
  const lines = String(suggestion ?? "").replace(/\s+$/, "").split("\n");
  if (span <= lines.length) return alignEchoedContext({ comment, lines, files });

  const file = findFile(files, comment.path);
  const added = parsePatch(file?.patch ?? "")
    .flatMap((hunk) => hunk.lines)
    .filter((line) => line.type === "add" && line.newLine >= from && line.newLine <= comment.line)
    .map((line) => line.newLine);

  // The text stands for the changed lines and nothing else: narrow the anchor to them.
  const contiguous = added.length > 0 && added.every((line, index) => line === added[0] + index);
  if (contiguous && added.length === lines.length) {
    const fitted = { ...comment, start_line: added[0], line: added.at(-1) };
    if (fitted.start_line === fitted.line) delete fitted.start_line;
    return {
      status: "fitted",
      comment: fitted,
      note: `${comment.path}:${from}-${comment.line} spans ${span} lines for a ${lines.length}-line suggestion, narrowed to ${fitted.start_line ? `${fitted.start_line}-` : ""}${fitted.line}`,
    };
  }

  return {
    status: "dropped",
    comment,
    note: `${comment.path}:${from}-${comment.line} spans ${span} lines, the ${lines.length}-line suggestion covers ${added.length} changed line(s) of them, so applying it would delete code the finding does not mention`,
  };
}

/**
 * Line up a block that is at least as wide as its anchor.
 *
 * The block was meant for a wider range than it was anchored to whenever it opens or closes by
 * repeating the lines beside that range: a struct field commented on its closing brace comes out
 * declared twice, which is what a live review did to a Go type. Widen the anchor over the repeated
 * lines, which re-emits them unchanged and is the whole of what the block asked for. That needs the
 * wider range to be one commentable anchor; where it is not, the finding posts without the fence.
 */
function alignEchoedContext({ comment, lines, files }) {
  const from = comment.start_line ?? comment.line;
  const to = comment.line;
  // anchorComment refuses a reversed range, so this only covers a hand-built comment.
  const span = Math.max(1, to - from + 1);
  const patch = findFile(files, comment.path)?.patch ?? "";
  const texts = rightSideTexts(patch);

  const room = lines.length - span;
  const above = echoAbove(lines, from, texts, room);
  const below = echoBelow(lines, to, texts, room - above);

  const echoed = above + below;
  if (!echoed) return { status: "ok", comment };

  const where = above && below ? `${above} line(s) above and ${below} below` : `${echoed} line(s) ${above ? "above" : "below"}`;
  const widened = { ...comment, start_line: from - above, line: to + below };
  if (widened.start_line === widened.line) delete widened.start_line;
  const runs = commentableRuns(patch);
  const startRun = withinRun(runs, widened.start_line ?? widened.line);
  const endRun = withinRun(runs, widened.line);
  if (startRun && endRun && startRun.hunkIndex === endRun.hunkIndex) {
    return {
      status: "widened",
      comment: widened,
      note: `${comment.path}:${from}-${to} repeats ${where} its anchor, which applying the block would duplicate, widened to ${widened.start_line ?? widened.line}-${widened.line}`,
    };
  }

  return {
    status: "dropped",
    comment,
    note: `${comment.path}:${from}-${to} repeats ${where} its anchor, which applying the block would duplicate, and ${from - above}-${to + below} is not one commentable range`,
  };
}

/**
 * Longest prefix of the block that repeats the `count` lines straight above the anchor. A single line
 * rarely matches on its own — a struct field block opens with the comment above the field — so the
 * longest fit is taken, not the first.
 */
function echoAbove(lines, from, texts, room) {
  for (let count = Math.min(room, from - 1); count >= 1; count -= 1) {
    if (lines.slice(0, count).every((text, index) => texts.get(from - count + index) === text)) return count;
  }
  return 0;
}

/** Longest suffix of the block that repeats the `count` lines straight below the anchor. */
function echoBelow(lines, to, texts, room) {
  for (let count = room; count >= 1; count -= 1) {
    if (lines.slice(lines.length - count).every((text, index) => texts.get(to + 1 + index) === text)) return count;
  }
  return 0;
}
