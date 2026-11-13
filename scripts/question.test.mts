import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const loader = fileURLToPath(new URL("./question.mts", import.meta.url));
const tsx = fileURLToPath(new URL("../node_modules/tsx/dist/cli.mjs", import.meta.url));

test("saves work from main and question branches, starts from fresh remote main, and stops if saving fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "question-test-"));
  const root = join(dir, "starter");
  const remote = join(dir, "remote.git");
  const upstream = join(dir, "upstream");
  const bin = join(dir, "bin");
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    GIT_AUTHOR_NAME: "Interview test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Interview test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  let expired = false;
  const server = createServer(async (_request, response) => {
    response.statusCode = expired ? 404 : 200;
    response.end(expired ? "expired" : await readFile(join(dir, "question.tar.gz")));
  });
  try {
    await mkdir(join(root, "scripts"), { recursive: true });
    await mkdir(join(root, "src"));
    await mkdir(bin);
    const npm = join(bin, "npm");
    await writeFile(npm, "#!/bin/sh\nexit 0\n");
    await chmod(npm, 0o755);
    await copyFile(loader, join(root, "scripts", "question.mts"));
    const source = await readFile(loader, "utf8");
    await writeFile(join(root, "src", "placeholder.ts"), "placeholder");
    await writeFile(join(root, "package.json"), JSON.stringify({ devDependencies: { tsx: "^4.23.1" } }));
    git(root, "init", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-m", "starter");
    const originalMain = git(root, "rev-parse", "main");
    git(dir, "init", "--bare", "--initial-branch=main", remote);
    git(root, "remote", "add", "origin", remote);
    git(root, "push", "-u", "origin", "main");
    git(dir, "clone", remote, upstream);

    await writeFile(join(root, "local-main.txt"), "local commit must stay out of the next question");
    git(root, "add", "-A");
    git(root, "commit", "-m", "candidate committed on main");
    const localMain = git(root, "rev-parse", "main");
    await writeFile(join(root, "src", "placeholder.ts"), "candidate's staged work");
    git(root, "add", "src/placeholder.ts");
    await writeFile(join(root, "notes.txt"), "candidate's untracked notes");

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert(address && typeof address === "object");
    const runLoader = async () => {
      const child = spawn(process.execPath, [tsx, join(root, "scripts", "question.mts"), `http://127.0.0.1:${address.port}/question`], {
        cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", resolve);
      });
      return { code, output };
    };

    let firstQuestionBranch = "";
    for (const name of ["debugging", "machine-coding"]) {
      const payload = join(dir, name);
      await mkdir(join(payload, "src"), { recursive: true });
      await writeFile(join(payload, "src", "question.ts"), name);
      await writeFile(join(payload, "package.json"), JSON.stringify({ name, scripts: { start: "expo start" } }));
      if (name === "machine-coding") {
        await mkdir(join(payload, "scripts"));
        await writeFile(join(payload, "scripts", "question.mts"), "throw new Error('old loader');");
        await writeFile(join(root, "src", "question.ts"), "candidate's debugging solution");
        await writeFile(join(upstream, "latest-main.txt"), "new upstream starter revision");
        git(upstream, "add", "-A");
        git(upstream, "commit", "-m", "new starter main");
        git(upstream, "push", "origin", "main");
      }
      execFileSync("tar", ["-czf", join(dir, "question.tar.gz"), "-C", payload, "."]);
      const result = await runLoader();
      assert.equal(result.code, 0, result.output);
      const branch = git(root, "branch", "--show-current");
      assert.match(branch, /^interview\/question-/);
      assert.equal(git(root, "rev-parse", "HEAD^"), git(upstream, "rev-parse", "main"));
      assert.equal(git(root, "rev-parse", "main"), localMain);
      assert.equal(git(root, "status", "--porcelain"), "");
      const saved = result.output.match(/Previous work saved locally on (interview\/saved-\S+)/)?.[1];
      assert(saved, result.output);
      if (name === "debugging") {
        assert.equal(git(root, "show", `${saved}:src/placeholder.ts`), "candidate's staged work");
        assert.equal(git(root, "show", `${saved}:notes.txt`), "candidate's untracked notes");
        firstQuestionBranch = branch;
      } else {
        assert.notEqual(branch, firstQuestionBranch);
        assert.equal(git(root, "show", `${saved}:src/question.ts`), "candidate's debugging solution");
        assert.equal(await readFile(join(root, "latest-main.txt"), "utf8"), "new upstream starter revision");
      }
      await assert.rejects(readFile(join(root, "local-main.txt")));
      await assert.rejects(readFile(join(root, "notes.txt")));
      const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
      assert.equal(pkg.scripts.question, "tsx scripts/question.mts");
      assert.equal(pkg.devDependencies.tsx, "^4.23.1");
      assert.equal(await readFile(join(root, "scripts", "question.mts"), "utf8"), source);
      assert.equal(await readFile(join(root, "src", "question.ts"), "utf8"), name);
    }

    const savedBefore = git(root, "branch", "--list", "interview/saved-*");
    const cleanResult = await runLoader();
    assert.equal(cleanResult.code, 0, cleanResult.output);
    assert.equal(git(root, "branch", "--list", "interview/saved-*"), savedBefore);
    assert.equal(git(root, "rev-parse", "HEAD^"), git(upstream, "rev-parse", "main"));

    await writeFile(join(upstream, "package.json"), JSON.stringify({ devDependencies: { tsx: "^4.23.1" }, scripts: { question: "tsx scripts/question.mts" } }, null, 2) + "\n");
    git(upstream, "add", "-A");
    git(upstream, "commit", "-m", "normalize starter package");
    git(upstream, "push", "origin", "main");
    git(upstream, "archive", "--format=tar.gz", "--output=" + join(dir, "question.tar.gz"), "main");
    const noChangeResult = await runLoader();
    assert.equal(noChangeResult.code, 0, noChangeResult.output);
    assert.equal(git(root, "rev-parse", "HEAD"), git(upstream, "rev-parse", "main"));

    const branches = git(root, "branch", "--list");
    expired = true;
    assert.notEqual((await runLoader()).code, 0);
    assert.equal(git(root, "branch", "--list"), branches);
    expired = false;
    git(root, "remote", "set-url", "origin", join(dir, "missing.git"));
    assert.notEqual((await runLoader()).code, 0);
    assert.equal(git(root, "branch", "--list"), branches);
    git(root, "remote", "set-url", "origin", remote);

    const hook = join(root, ".git", "hooks", "pre-commit");
    await writeFile(hook, "#!/bin/sh\nexit 1\n");
    await chmod(hook, 0o755);
    execFileSync("tar", ["-czf", join(dir, "question.tar.gz"), "-C", join(dir, "machine-coding"), "."]);
    const checkpointFailure = await runLoader();
    assert.equal(checkpointFailure.code, 0, checkpointFailure.output);
    assert.match(checkpointFailure.output, /Question loaded on .*but not committed/);
    assert.match(checkpointFailure.output, /Now restart the app/);
    assert.match(git(root, "branch", "--show-current"), /^interview\/question-/);
    assert.equal(await readFile(join(root, "src", "question.ts"), "utf8"), "machine-coding");
    await writeFile(join(root, "src", "question.ts"), "unsaved work must survive a commit failure");
    assert.notEqual((await runLoader()).code, 0);
    assert.match(git(root, "branch", "--show-current"), /^interview\/saved-/);
    assert.equal(await readFile(join(root, "src", "question.ts"), "utf8"), "unsaved work must survive a commit failure");
    assert.equal(git(root, "rev-parse", "main"), localMain);
    assert.equal(git(upstream, "rev-parse", "main~2"), originalMain);
  } finally {
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
