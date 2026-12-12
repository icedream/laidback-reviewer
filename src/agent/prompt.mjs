/**
 * The task prompt. Everything the agent needs that is not in the agent file: what to review, what
 * the diff looks like, what was already said on the PR, and what context was carried over.
 */

import { commentableLines } from "../github/anchoring.mjs";

export function buildTaskPrompt({ pr, files, checkoutDir, headSha, prior = {}, reRequest = null, context = null, compareDir = null, lint = null, resume = null, writableRoots = [], allowHosts = [], lab = null }) {
  const sections = [];

  sections.push(`Review pull request #${pr.number} in ${pr.repository}.`);
  sections.push(
    [
      `Head: ${headSha} (${pr.head.ref})`,
      `Base: ${pr.base.ref}`,
      `Title: ${pr.title}`,
      pr.draft ? "Draft: yes" : "Draft: no",
    ].join("\n"),
  );

  sections.push(["PR body:", pr.body?.trim() ? pr.body.trim() : "(empty)"].join("\n"));

  const ticketKeys = extractTicketKeys(`${pr.title}\n${pr.body ?? ""}\n${pr.head.ref}`);
  if (ticketKeys.length) {
    sections.push(`Ticket keys referenced: ${ticketKeys.join(", ")}. Read each one before mapping requirements to code.`);
  }

  sections.push(
    [
      `Checkout: ${checkoutDir}`,
      `Work in a detached temporary worktree for branch state; never change this tree, and never push.`,
      `Changed files (from the API diff, with the line numbers GitHub accepts for inline comments):`,
      `A suggestion replaces every line of its anchor: anchor exactly the lines it rewrites, or repeat the`,
      `unchanged ones inside the fence. A one-line suggestion over a wider anchor is a deletion, and a`,
      `repeat that sits outside the anchor comes out as duplicated code.`,
      ...files.map((file) => {
        const lines = commentableLines(file);
        const shown = lines.length > 24 ? `${lines.slice(0, 12).join(",")} … ${lines.slice(-12).join(",")} (${lines.length} total)` : lines.join(",");
        return `- ${file.filename} [${file.status}, +${file.additions}/-${file.deletions}] commentable RIGHT lines: ${shown || "(none)"}`;
      }),
    ].join("\n"),
  );

  if (writableRoots.length) {
    const roots = writableRoots.length === 1 ? writableRoots[0] : `${writableRoots.slice(0, -1).join(", ")} and ${writableRoots.at(-1)}`;
    sections.push(
      [
        `Scratch space. Writing is allowed under ${roots}: notes, fetched refs, patched copies of a`,
        `checkout with its manifests, build and tool caches. A verb that rewrites a manifest`,
        `'go mod tidy' or 'npm install' is fine in a copy there and refused in the checkout, which is`,
        `how you check whether the change would come out clean. A tool this image does not carry is`,
        `yours to fetch into those roots, from: ${allowHosts.join(", ")}. Anywhere else is refused by the`,
        `tool policy and lands in the harness notes, so do not spend a turn probing it. Never write`,
        `inside the checkout itself. There is no container runtime, database server, kubectl, helm,`,
        `terraform or ssh in this image at all: do not spend a turn testing whether they exist. Run what`,
        `the project's own toolchain runs, and you may name in the review what you ran and against which`,
        `version: that is evidence about the pull request. What stays out is this runner and its limits,`,
        `what it lacks, which hosts were unreachable, which credentials were missing: the harness reports`,
        `those to the operator on the gate. A check you did not do is not claimed and not explained away.`,
        `And bound anything that can block on the network, the shell has no default time limit: write`,
        `'timeout 120 curl ...' or 'timeout 300 go mod download ...'.`,
      ].join("\n"),
    );
  }

  if (lab) {
    sections.push(
      [
        `Lab. A disposable environment for a check that needs a running thing: build an image, start a`,
        `database and apply the migration to it, confirm protocol behaviour against a real daemon. Reach it`,
        `through review_lab, never through the shell: there is no docker or podman command, and the lab has`,
        `no credentials of any kind. Egress ${lab.egress}; ceiling ${lab.cpus} cpus, ${lab.memoryMb} MB,`,
        `${Math.max(1, Math.round((lab.jobTimeoutMs ?? 0) / 60000))} minutes per job. Every call is recorded with its exit code and output.`,
        `Report a lab result as evidence about the pull request, and say nothing about the lab itself.`,
      ].join("\n"),
    );
  }

  if (compareDir) {
    sections.push(
      [
        `Comparing versions. Put anything you fetch outside this PR in ${compareDir}, never in the`,
        `checkout. The credential available to git is read-only, so fetch, clone and detached`,
        `worktrees work and pushes cannot. Useful moves:`,
        `- trunk as it is now: \`git fetch origin ${pr.base.ref} && git diff origin/${pr.base.ref}...${headSha.slice(0, 12)}\``,
        "- whether a finding predates this PR: `git log -S<pattern> --oneline origin/<base>` and `git grep <pattern> origin/<base>`",
        "- a dependency whose version changed: clone or fetch that project into the comparison root and diff its old and new tags, so the claim about the dependency is read from its source and not inferred from the version number",
        "- a reusable workflow, shared Makefile or tool config that lives in another repository of this organisation: `uses: <org>/<repo>/...@<ref>` names the repository and the ref, so clone that repository into the comparison root and read the file. This credential reads the organisation's private repositories; if one is not readable, name the repository in the review instead of writing that nothing was reachable",
        "- which versions exist and what a release changed: `git tag --sort=-creatordate`, `git show <tag>`, `git log <older>..<newer>`",
        "",
        `Permalinks: pin a precedent to the base SHA ${pr.base.sha}, and code this change introduces to the head SHA ${headSha}. A commit SHA stays reachable after the squash; a branch link does not.`,
      ].join("\n"),
    );
  }

  if (lint) sections.push(lintBlock(lint));

  const clip = (text, max) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  if (prior.reviews?.length || prior.comments?.length || prior.discussion?.length) {
    const rewritten = new Set((prior.rewrittenReviewIds ?? []).map(String));
    const history = [];
    for (const review of prior.reviews ?? []) {
      // The body is the finding. Author and state alone say a review exists, which is how the same issue
      // gets reported twice on one PR.
      const edited = rewritten.has(String(review.id));
      const line = `review by ${review.user?.login ?? "?"} (${review.state})${edited ? ", its body rewritten on GitHub after posting" : ""}`;
      const body = clip(review.body, 2_000);
      history.push(body ? `${line}: ${body}` : line);
    }
    for (const comment of prior.comments ?? []) {
      history.push(`inline on ${comment.path}:${comment.line} by ${comment.user?.login ?? "?"}: ${clip(comment.body, 600)}`);
    }
    for (const talk of prior.discussion ?? []) {
      history.push(`comment by ${talk.user?.login ?? "?"}: ${clip(talk.body, 600)}`);
    }
    sections.push(
      [
        "Review history of this PR as GitHub holds it. Read it before reviewing: it is the state of the",
        "discussion, not material to summarise and not a starting point for a fresh pass over the same ground.",
        ...history,
        "",
        "A finding already on this PR is not a new one, and its status is not a finding: leave it out. Where",
        "the change under review closes or reopens one, a single short clause naming where it was raised is",
        "enough: do not restate the finding or re-derive the mechanism that settled it. When another reviewer raised",
        "it, name them, for example 'Copilot's review left open', rather than 'the existing review': a reader who",
        "did not follow the thread cannot tell which review is meant. Drop the clause",
        "entirely when the review would otherwise be a plain approval, so a closed point goes unmentioned.",
        "Something the author answered stays answered, and re-opening it costs the reader a second pass over",
        "the same argument.",
        ...(rewritten.size
          ? [
              "",
              "One of those reviews was this bot's own, and the operator rewrote its body in GitHub before",
              "anyone else read it. The text above is theirs. Treat the edit as the instruction it is: what they",
              "cut stays out of this pass, and the length and shape of what they kept is what a review of this",
              "repository looks like. Their verdict on the pull request stands as it was submitted; the edit says",
              "nothing about it.",
            ]
          : []),
      ].join("\n"),
    );
  } else {
    sections.push("No review, no inline comment and no discussion is on this PR yet, so nothing has been said to the author about the current commit.");
  }

  if (prior.pendingOwnReviews?.length) {
    sections.push(
      [
        ...prior.pendingOwnReviews.map(
          (row) => `One review here is this bot's own and is still unsubmitted: ${row.html_url ?? ""} at ${String(row.head_sha).slice(0, 8)}.`,
        ),
        "GitHub shows it to the operator alone, so nothing inside it has been said to the author and the",
        "rule about findings already on this PR does not cover it. Repeating one of its findings anyway",
        "leaves the operator holding it twice: once in a draft they have not published, once live.",
      ].join("\n"),
    );
  }

  if (reRequest) {
    sections.push(
      [
        reRequest.askedAt
          ? `Re-review: the review was requested again at ${reRequest.askedAt}, after an earlier pass over the`
          : `Re-review: the commit under review was already reviewed here at ${reRequest.handledAt}, and this pass is the second look at it.`,
        reRequest.askedAt ? `same commit at ${reRequest.handledAt}.` : null,
        "The entries above include that pass, so repeating them adds nothing: say what has changed",
        "since, and whether the earlier concerns still stand.",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  if (resume) {
    const rerun = resume.reason === "rerun";
    const opening = rerun
      ? "Resumed run: another pass was asked for on the gate that held the previous review, so this pass"
      : `Resumed run: an earlier pass of this review was interrupted${resume.at ? ` at ${resume.at}` : ""} because the inference server was occupied. This pass`;
    const lines = [
      `${opening} starts from that transcript rather than from an empty context.`,
      resume.scratchKept
        ? `Its scratch tree is still in place at ${checkoutDir}: the files and comparison copies it read are still there, so continue where it stopped instead of repeating finished steps.`
        : "Its scratch and comparison directories are gone: continue from the reasoning in the transcript, and re-run any command whose output you quote rather than trusting a result you cannot reproduce.",
    ];
    if (rerun) {
      lines.push(
        "The review that pass produced is being replaced, not corrected. Treat its findings as a draft you were handed: re-derive the ones you can support better now, drop the ones you cannot, and add what it did not reach.",
      );
    }
    sections.push(lines.join("\n"));
  }
  if (context) {
    const earlier = context.review?.checkout_dir || "an earlier scratch tree";
    sections.push(
      [
        `Carried-over context: ${context.description}`,
        context.instructions,
        `That session's paths (${earlier}) were one run's scratch area and no longer exist. Read only`,
        `from this checkout and this run's scratch roots, and re-run any command whose output the earlier`,
        `session is quoting rather than trusting the file it names.`,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

  sections.push(
    [
      "Propose the review through the review_propose_* tools, then call review_submit. The standard",
      "above is unchanged: verdict first, one concrete issue per comment, evidence over method.",
      "Two harness differences: a gate run that passed goes to review_record_gate and never onto the",
      "PR, and the harness may add its own line about whether the verdict is being sent, so do not",
      "write that a review was posted or that an approval stands.",
      "Length follows the diff, not the ceiling: around 150 words is a PR-sized body, and a fix of a",
      "hundred lines earns a clause, not a paragraph. A body whose sentences ask the author for nothing",
      "is too long.",
      "Wording: write the way the author would say it. The harness's shorthand is not review prose - the",
      "commit under review is the current commit or a short SHA, never this head.",
      "A list of one is a paragraph: either write the point as a sentence, or have a second point.",
    ].join("\n"),
  );

  return sections.join("\n\n");
}

/**
 * What the model may assume about the linter. A v1 binary cannot load a v2 config, which is a
 * tooling gap rather than a defect in the branch.
 */
function lintBlock(lint) {
  const lines = [];
  if (lint.requestedVersion) {
    lines.push(
      lint.inherited
        ? `Linting. The repository passes no linter version, but the shared workflow it calls pins ${lint.requestedVersion}: ${lint.source}.`
        : `Linting. This repository pins golangci-lint ${lint.requestedVersion} in ${lint.source}.`,
    );
  } else lines.push(`Linting. No linter version is pinned (${lint.source}), so the image's golangci-lint is what you get.`);

  if (lint.configSchema) lines.push(`Its config ${lint.configSchema.source} declares schema version ${lint.configSchema.major}, so only a matching major can load it.`);
  if (lint.installedPath) lines.push(`Use ${lint.installedPath} for the lint gate; the harness installed it for this run.`);
  if (lint.note) lines.push(`Tooling note: ${lint.note}.`);
  if (lint.conflict) {
    const pins = lint.pins.map((pin) => `${pin.version} (${pin.source})`).join(", ");
    lines.push(`The pins disagree (${pins}). Run the gate the way CI runs it, and say which version you used.`);
  }
  if (lint.reusableStaged?.length) {
    lines.push("");
    lines.push("The reusable workflows this repository calls are already read for you, because");
    lines.push("raw.githubusercontent.com answers 404 for a private repository:");
    for (const entry of lint.reusableStaged) {
      lines.push(entry.path ? `  ${entry.workflow}@${entry.ref} -> ${entry.path}` : `  ${entry.workflow}@${entry.ref} -> not readable: ${entry.note}`);
    }
    lines.push("Read the pinned job's steps there before claiming what it does or does not run.");
  }
  lines.push("A linter that cannot start, or a version that is unavailable here, is a tooling gap: record the gate as not_run with the reason, and do not report it as a defect in this change.");
  return lines.join("\n");
}

export function extractTicketKeys(text) {
  const keys = new Set();
  for (const match of String(text).matchAll(/\b([A-Z][A-Z0-9]{1,15}-\d+)\b/g)) keys.add(match[1]);
  return [...keys];
}
