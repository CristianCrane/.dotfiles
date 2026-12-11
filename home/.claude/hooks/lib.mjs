// What the hooks share: git, a command's run, a lock for one run at a
// time, the user's GitHub logins, a script's flags, how a hook reads its input and prints, and a
// file's lines added since a read.
import { execFileSync, spawnSync } from "node:child_process";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

export const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 << 20,
  }).trim();

export const lines = (text) => text.split("\n").filter(Boolean);

// a file's whole lines after `from` (from the start, if it has since
// shrunk), and the offset just past them: a line still being written is
// left for the next read
export const unread = (file, from) => {
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    const start = from <= size ? from : 0;
    const buffer = Buffer.alloc(size - start);
    readSync(fd, buffer, 0, buffer.length, start);
    const end = buffer.lastIndexOf(10) + 1;
    return { text: buffer.subarray(0, end).toString("utf8"), to: start + end };
  } finally {
    closeSync(fd);
  }
};

// a command that may reach the network (fetch, push, gh), or whose refusal
// the report quotes: its output, or a throw with its first error line; never
// a prompt, and at most 30 s
export const run = (cwd, command, ...args) => {
  const ran = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GH_PROMPT_DISABLED: "1" },
  });
  if (ran.status === 0) return ran.stdout.trim();
  throw new Error(lines(ran.stderr ?? "")[0] ?? ran.error?.message ?? `${command} failed`);
};

// takes the lock folder `dir` for one run of a script at a time: made
// atomically, holding its pid; false while another run holds it. A dead
// run's lock is taken over; one with no pid yet counts as live for a minute.
// The caller removes it when done
export const lock = (dir) => {
  mkdirSync(dirname(dir), { recursive: true });
  for (let tries = 0; tries < 2; tries++) {
    try {
      mkdirSync(dir);
      writeFileSync(join(dir, "pid"), String(process.pid));
      return true;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
    let pid;
    try {
      pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    } catch {
      if (Date.now() - statSync(dir).mtimeMs < 60_000) return false;
    }
    if (pid) {
      try {
        process.kill(pid, 0);
        return false;
      } catch (error) {
        if (error.code === "EPERM") return false;
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
  return false;
};

// the GitHub repo a remote's URL names, as { owner, name }; null off GitHub
export const githubRepo = (url) => {
  const [, owner, name] = url.match(/github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?\/?$/) ?? [];
  return owner ? { owner, name } : null;
};

// the user's GitHub logins: his own, the asker's, and the one his Claude
// Code sessions act as (claude-as-agent.sh, sdlc#65); work by either is his
export const USER_LOGINS = ["CristianCrane", "cristiancrane-agent"];

// the logins whose work is `login`'s own: the user's two when it's one of
// them, else itself (GitHub's logins ignore case)
export const loginsOf = (login) => {
  const own = USER_LOGINS.map((name) => name.toLowerCase());
  return new Set(own.includes(login.toLowerCase()) ? own : [login.toLowerCase()]);
};

// the flags a script run by hand was given (node's parseArgs, strict): a
// flag it doesn't know prints how it runs and exits 1, so a typo never runs
// it (`prune-merged.mjs --dryrun` ran a real prune when flags were looked
// up one by one)
export const flagsOf = (name, usage, config) => {
  try {
    return parseArgs({ ...config, strict: true });
  } catch (error) {
    console.error(`${name}: ${error.message}\nUsage: node ~/.claude/hooks/${name}.mjs ${usage}`);
    process.exit(1);
  }
};

// the top folder of the checkout `cwd` is in
export const topOf = (cwd) => git(cwd, "rev-parse", "--show-toplevel");

// Runs a hook's body on its input and prints what the body returns. Any
// failure (not a git checkout, bad input) stays silent.
export const hook = (body) => {
  try {
    const output = body(JSON.parse(readFileSync(0, "utf8")));
    if (output) console.log(JSON.stringify(output));
  } catch {}
};

// the repo's worktrees, the main checkout first (as git lists them):
// prune-merged's
export const worktrees = (cwd) =>
  git(cwd, "worktree", "list", "--porcelain")
    .split("\n\n")
    .filter(Boolean)
    .map((block) => {
      const fields = Object.fromEntries(
        lines(block).map((line) => [line.split(" ")[0], line.slice(line.indexOf(" ") + 1)]),
      );
      return {
        path: fields.worktree,
        head: fields.HEAD,
        branch: fields.branch?.replace(/^refs\/heads\//, ""),
        skip: "bare" in fields || "prunable" in fields,
        locked: "locked" in fields,
      };
    });
