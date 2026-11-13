/**
 * Loads the interview question from a link the interviewer shares in the
 * meeting chat, saves current work, and commits the result on a fresh branch.
 *
 * Usage: npm run question "<link>"
 *
 * The link serves a .tar.gz containing project files (e.g. `src/`,
 * `package.json`). Top-level directories in the archive fully REPLACE the
 * local ones; top-level files overwrite. If package.json changes,
 * `npm install` runs automatically before committing.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const url = process.argv[2];
const root = process.cwd();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(msg: string): never {
  console.error(`\n❌ ${msg}`);
  process.exit(1);
}

function run(cmd: string, args: string[]) {
  execFileSync(cmd, args, {
    stdio: "inherit",
    cwd: root,
    shell: process.platform === "win32",
  });
}

function git(args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
}

if (!url) fail('Missing link. Run: npm run question "<link>"');
if (!existsSync(join(root, "package.json")))
  fail("Run this from the project root (the folder with package.json).");

const loaderSource = await readFile(new URL(import.meta.url), "utf8");
const starterPackage: unknown = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
if (!isRecord(starterPackage) || !isRecord(starterPackage.devDependencies) || typeof starterPackage.devDependencies.tsx !== "string") {
  fail("The starter is missing tsx. Clone a fresh copy before loading a question.");
}
const loaderVersion = starterPackage.devDependencies.tsx;

const tmp = await mkdtemp(join(tmpdir(), "ho-question-"));
const tarball = join(tmp, "question.tar.gz");
const staging = join(tmp, "staging");

console.log("⬇️  Downloading question…");
const res = await fetch(url).catch(() => null);
if (!res || !res.ok)
  fail(
    `Could not download (${res ? `HTTP ${res.status}` : "network error"}). ` +
      "The link may have expired — ask your interviewer for a fresh one.",
  );
await mkdir(staging);
await writeFile(tarball, Buffer.from(await res.arrayBuffer()));

console.log("📦 Extracting…");
execFileSync("tar", ["-xzf", tarball, "-C", staging], { stdio: "inherit" });

// Support archives that wrap everything in a single top-level folder.
let contentDir = staging;
let entries = (await readdir(contentDir, { withFileTypes: true })).filter(
  (e) => e.name !== ".git",
);
if (entries.length === 1 && entries[0].isDirectory()) {
  contentDir = join(contentDir, entries[0].name);
  entries = (await readdir(contentDir, { withFileTypes: true })).filter(
    (e) => e.name !== ".git",
  );
}
if (entries.length === 0) fail("Archive was empty. Ask your interviewer.");

const remotes = git(["remote"]).split("\n").filter(Boolean);
const remote = remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : undefined;
if (!remote) fail("Keep the starter's origin remote so new questions can start from the latest main.");

console.log("🔄 Fetching the latest main…");
run("git", ["fetch", remote, "main"]);
const base = git(["rev-parse", "FETCH_HEAD"]);
const suffix = `${Date.now()}-${randomUUID().slice(0, 8)}`;
const savedBranch = `interview/saved-${suffix}`;
const questionBranch = `interview/question-${suffix}`;

if (git(["status", "--porcelain"])) {
  run("git", ["switch", "-c", savedBranch]);
  try {
    run("git", ["add", "-A"]);
    run("git", ["commit", "-m", "chore: save work before next interview question"]);
  } catch {
    fail(`Could not save your work on ${savedBranch}. No new question was loaded. Fix the Git error above, then retry.`);
  }
  if (git(["status", "--porcelain"])) fail(`Could not save all changes. Your work is on ${savedBranch}; resolve them before retrying.`);
  console.log(`💾 Previous work saved locally on ${savedBranch}`);
}
run("git", ["switch", "--no-track", "-c", questionBranch, base]);

console.log(
  `🔁 Applying: ${entries.map((e) => e.name + (e.isDirectory() ? "/" : "")).join(", ")}`,
);
let packageJsonChanged = false;
for (const entry of entries) {
  const from = join(contentDir, entry.name);
  const to = join(root, entry.name);
  if (entry.name === "package.json") packageJsonChanged = true;
  await rm(to, { recursive: true, force: true });
  try {
    await rename(from, to);
  } catch {
    // temp dir can be on a different volume than the project (EXDEV)
    await cp(from, to, { recursive: true });
  }
}
await rm(tmp, { recursive: true, force: true });

await mkdir(join(root, "scripts"), { recursive: true });
await writeFile(join(root, "scripts", "question.mts"), loaderSource);

if (packageJsonChanged) {
  const questionPackage: unknown = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (!isRecord(questionPackage)) fail("The question has an invalid package.json. Ask your interviewer.");
  const scripts = isRecord(questionPackage.scripts) ? questionPackage.scripts : {};
  const devDependencies = isRecord(questionPackage.devDependencies) ? questionPackage.devDependencies : {};
  questionPackage.scripts = { ...scripts, question: "tsx scripts/question.mts" };
  questionPackage.devDependencies = { ...devDependencies, tsx: loaderVersion };
  await writeFile(join(root, "package.json"), JSON.stringify(questionPackage, null, 2) + "\n");
  console.log("📚 package.json changed — running npm install…");
  run("npm", ["install"]);
}

if (git(["status", "--porcelain"])) {
  console.log("💾 Committing…");
  try {
    run("git", ["add", "-A"]);
    run("git", ["commit", "-m", "chore: load interview question"]);
  } catch {
    console.warn(`⚠️ Question loaded on ${questionBranch}, but not committed. Your files are intact. Fix the Git error above and commit them manually.`);
  }
}
console.log(`🌿 New question branch: ${questionBranch}`);

console.log(
  "\n✅ Question loaded. Now restart the app:\n" +
    "   1. Stop Metro if it is running (Ctrl + C)\n" +
    "   2. npm start   (press i for iOS, a for Android)",
);
