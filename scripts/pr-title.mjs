#!/usr/bin/env node
// PR titles become the squash commit subject on main, and release tooling and
// changelogs read that subject, so the title follows Conventional Commits.
import path from "node:path";
import { pathToFileURL } from "node:url";

// The types in main's history (feat, fix, chore, docs, refactor, test, perf,
// measure, style, ci, build), plus revert.
const TYPES = [
  "build",
  "chore",
  "ci",
  "docs",
  "feat",
  "fix",
  "measure",
  "perf",
  "refactor",
  "revert",
  "style",
  "test",
];
const TITLE = new RegExp(`^(${TYPES.join("|")})(\\([a-z0-9][a-z0-9._/-]*\\))?!?: \\S.*$`);

/** @returns {string[]} */
export function prTitleErrors(title) {
  if (typeof title === "string" && TITLE.test(title)) return [];
  return [
    `PR title ${JSON.stringify(title ?? "")} is not a Conventional Commit — rename the PR to "<type>(<scope>): <subject>", ` +
      `where <type> is one of ${TYPES.join(", ")}, <scope> is optional, and "!" before the colon marks a breaking change`,
  ];
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  // The title arrives through the environment, never interpolated into the shell.
  const title = process.env.PR_TITLE;
  const errors =
    title === undefined
      ? ["PR_TITLE is not set — pass the pull request title in the PR_TITLE environment variable"]
      : prTitleErrors(title);
  for (const error of errors) console.error(error);
  if (!errors.length) console.log("PR title is a Conventional Commit");
  process.exitCode = errors.length ? 1 : 0;
}
