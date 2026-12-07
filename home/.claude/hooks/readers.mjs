// The reading commands: a shell command's parse into simple commands, and
// whether each only reads. reviewer-gate holds a reviewer to readers; the
// doc gate turns down a simple command that names a doc unless it reads;
// scratch-gate lets a command that reads name another agent's folder.
// The walk (`walk`) gives each simple command's words, each redirect, each
// substitution and each heredoc; `notReader` judges one simple command's
// words; `notReading` is the two together, for a whole command; `pathsOf`
// reads the paths each simple command names (the doc gate's, and the steps
// audit's Markdown); `programWrites`, what an interpreter's program writes
// (the doc gate's).
import { existsSync, globSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { BOUNDARY, cantRead, dirOf, has, HEREDOC, lostIn, masked, nearest, positional, REDIRECT, substitutions, unquote, WORD } from "./lib.mjs";

// the words after a wrapper's own options, where `valued` options take the
// next word (unless their value is attached)
const after = (words, valued) => {
  let at = 0;
  while (at < words.length && words[at].startsWith("-")) at += valued.includes(words[at]) ? 2 : 1;
  return words.slice(at);
};

// a sed script that only prints: steps of an address or range (a number,
// $, /regex/, or a shell variable or substitution standing for a number),
// then p, d, q, = or s/// (any delimiter) with flags that write and run
// nothing (no w, no e), split by ; or a newline
const SED_ADDR = String.raw`(?:\d+|\$\{?\w+\}?|\$|_+|/(?:[^/\\\n]|\\.)*/I?)`;
const SED_STEP = String.raw`\s*(?:${SED_ADDR}(?:\s*,\s*(?:${SED_ADDR}|[+~]\d+))?)?\s*!?\s*(?:[pdq=]|s([^\\\n\w\s])(?:(?!\1)[^\\\n]|\\.)*\1(?:(?!\1)[^\\\n]|\\.)*\1[gpiI\d]*)\s*(?:[;\n]|$)`;
const printOnly = (script) => {
  const step = new RegExp(SED_STEP, "y");
  while (step.lastIndex < script.length && step.test(script));
  return step.lastIndex === script.length || !script.slice(step.lastIndex).trim();
};

// awk statements that write or run: system(), a piped getline, a print
// or printf with a redirect or pipe
const AWK_WRITES = /\bsystem\s*\(|\|\s*getline|\|&|\bprintf?\b[^;}]*[>|]/;

// git's subcommands that only read, each with the check its words need
const GIT = {
  ...Object.fromEntries(
    "diff log show status merge-base rev-parse rev-list ls-files ls-tree ls-remote blame cat-file shortlog describe name-rev for-each-ref show-ref diff-tree diff-index diff-files range-diff cherry whatchanged count-objects check-ignore check-attr var version help"
      .split(" ")
      .map((name) => [name, () => null]),
  ),
  grep: (words) => has(words, "-O", "--open-files-in-pager=") && "runs a pager on its files",
  "hash-object": (words) => has(words, "-w") && "writes an object",
  // listing forms only: a name without --list (or a filter) makes a branch
  branch: (words) =>
    has(words, "-d", "-D", "-m", "-M", "-c", "-C", "-f", "-u", "-t", "--delete", "--move", "--copy", "--force", "--set-upstream-to=", "--unset-upstream", "--edit-description", "--track=", "--no-track", "--create-reflog") ||
    (positional(words).length && !has(words, "-l", "-v", "--list", "--verbose", "--contains=", "--no-contains=", "--merged=", "--no-merged=", "--points-at="))
      ? "changes branches; list them with --list"
      : null,
  config: (words) =>
    has(words, "--get=", "--get-all=", "--get-regexp=", "--get-urlmatch=", "--list", "-l") || ["get", "list"].includes(words[0])
      ? has(words, "--add", "--unset=", "--unset-all=", "--replace-all", "--rename-section", "--remove-section", "--edit", "-e") && "changes the config"
      : positional(words).length === 1 && !has(words, "--unset=", "--unset-all=", "--edit", "-e")
        ? null // `git config <key>` reads it
        : "changes the config unless it's --get, --list or a key alone",
  remote: (words) => (!positional(words).length || ["show", "get-url"].includes(positional(words)[0]) ? null : "changes the remotes"),
  reflog: (words) => (["expire", "delete", "drop"].includes(words[0]) ? "changes the reflog" : null),
  stash: (words) => (["list", "show"].includes(words[0]) ? null : "changes the stash"),
  worktree: (words) => (words[0] === "list" ? null : "changes the worktrees"),
};

// git's options before its subcommand that only say where to read
const GIT_GLOBAL = /^(?:--no-pager|-P|--no-optional-locks|--literal-pathspecs|--no-replace-objects|--git-dir=.*|--work-tree=.*|--version)$/;

const git = (words) => {
  let at = 0;
  for (; at < words.length && words[at].startsWith("-"); at++) {
    if (words[at] === "-C") at++;
    else if (!GIT_GLOBAL.test(words[at])) return `git's \`${words[at]}\` can change what git runs`;
  }
  const [sub, ...rest] = words.slice(at);
  if (sub === undefined) return null;
  if (!GIT[sub]) return `\`git ${sub}\` isn't one of git's reading subcommands (${Object.keys(GIT).slice(0, 8).join(", ")} …)`;
  if (has(rest, "--output=")) return "git's --output writes a file";
  const why = GIT[sub](rest);
  return why ? `\`git ${sub}\` ${why}` : null;
};

// gh: views and lists, and api calls that only GET
const gh = (words) => {
  // its group is its first word after gh's own options
  const [group, ...rest] = after(words, ["-R", "--repo"]);
  if (group === undefined || group === "help") return null; // --version, help
  if (!/^(?:repo|pr|issue|run|release|workflow|label|search|api)$/.test(group)) return `\`gh ${group}\` isn't a view or list`;
  if (group === "search") return null;
  if (group === "api") {
    const method = rest.findIndex((word) => word === "-X" || word === "--method");
    const verb =
      method >= 0 ? rest[method + 1] : (rest.find((word) => word.startsWith("--method="))?.slice(9) ?? rest.find((word) => /^-X./.test(word))?.slice(2));
    return (verb && verb.toUpperCase() !== "GET") || has(rest, "-f", "-F", "--field=", "--raw-field=", "--input=") ? "`gh api` sends more than a GET" : null;
  }
  const action = positional(rest)[0];
  return ["view", "list", "diff", "checks", "status"].includes(action) ? null : `\`gh ${group} ${action ?? ""}\` isn't a view or list`;
};

// npm and pnpm: their registry and dependency-tree reads, which run no
// package's scripts (L239: reviewers turned down for `npm view x version`).
// pnpm 11 runs view, info and show itself; why, list and ls read the tree
const PACKAGE_READS = { npm: ["view", "info", "show"], pnpm: ["view", "info", "show", "why", "list", "ls"] };
const packages = (name) => (words) => {
  // its subcommand is its first word after its own options (--version alone has none)
  const [action] = after(words, ["-C", "--dir", "--prefix", "--filter", "-F", "--workspace", "--registry"]);
  if (action === undefined) return null;
  return PACKAGE_READS[name].includes(action) ? null : `\`${name} ${action}\` isn't a registry or dependency read (${PACKAGE_READS[name].join(", ")})`;
};

// whether command `name` with `words` rewrites the files it names in
// place: sed's (or gsed's) -i, alone, in a cluster or with a suffix, or
// --in-place; perl's -i, alone or after switches that take no value
// (`-pi`, `-i.bak`), not a letter of a value (`-MList::Util`,
// `-Mstrict`). The sed check and change-check's script nudge both read
// it (round 1 F16: change-check took `-[a-zA-Z]*i` for both)
export const inPlace = (name, words) => {
  const end = words.indexOf("--");
  const flags = end < 0 ? words : words.slice(0, end);
  if (/^g?sed$/.test(name)) return has(flags, "-i", "--in-place=");
  if (name === "perl") return flags.some((word) => /^-[acnpsStTuUwWl]*i/.test(word));
  return false;
};

// the readers, each with the check its words need (null when they read)
const plain = () => null;
const READERS = {
  ...Object.fromEntries(
    "cd ls pwd cat head tail wc cut tr paste column diff cmp comm stat file du realpath readlink dirname basename nl tac od hexdump strings md5sum sha256sum base64 seq jq journalctl echo printf read test continue break [ [[ true false type which uptime date nproc free ps pgrep ss findmnt sleep unset"
      .split(" ")
      .map((name) => [name, plain]),
  ),
  git,
  gh,
  npm: packages("npm"),
  pnpm: packages("pnpm"),
  // these change what later commands run, as a VAR= prefix does
  // zsh reads an option's name in any case, with any underscores
  set: (words) =>
    has(words, "-a") || words.some((word) => word.toLowerCase().replaceAll("_", "") === "allexport") ? "`set -a` exports what's assigned after it" : null,
  xxd: (words) => positional(words).length > 1 && "xxd's second file is its output",
  systemctl: (words) =>
    ["show", "status", "cat", "list-units", "list-unit-files", "is-active", "is-enabled"].includes(positional(words)[0]) ? null : "systemctl changes a unit",
  rg: (words) => has(words, "--pre=") && "rg's --pre runs a command on each file",
  // ugrep: these run a command or a pager, or write a config file
  grep: (words) => has(words, "--filter=", "--save-config=", "--pager=", "--view=", "-Q", "--query=") && "this grep option runs a command or writes a file",
  sed: (words) => {
    if (inPlace("sed", words) || has(words, "-f", "--file="))
      return "sed edits a file in place, or runs a script file (to change your review, Write it whole)";
    const scripts = words.flatMap((word, at) => (words[at - 1] === "-e" ? [word] : word.startsWith("--expression=") ? [word.slice(13)] : []));
    if (!scripts.length) scripts.push(positional(words)[0] ?? "");
    const bad = scripts.find((script) => !printOnly(script));
    return bad !== undefined && `sed's script \`${bad}\` isn't only addresses with p, d, q, = or s/// (no w or e)`;
  },
  // gawk: options that edit in place, load code or write a dump, sandbox or
  // not; then each program (-e's, or the first word) has no AWK_WRITES,
  // or --sandbox turns those down
  awk: (words) => {
    const own = words.filter((word) => !/^-[Fv]./.test(word)); // -F, -v with their values attached
    if (has(own, "-f", "-i", "-l", "-E", "-d", "-D", "-o", "-p", "--file=", "--include=", "--load=", "--exec=", "--dump-variables=", "--debug=", "--pretty-print=", "--profile="))
      return "this awk option edits in place, loads code or writes a file";
    if (has(words, "--sandbox")) return null;
    const sources = words.flatMap((word, at) =>
      ["-e", "--source"].includes(words[at - 1]) ? [word] : word.startsWith("--source=") ? [word.slice(9)] : /^-e./.test(word) ? [word.slice(2)] : [],
    );
    const programs = sources.length ? sources : [after(words, ["-F", "-v"])[0] ?? ""];
    return programs.some((program) => AWK_WRITES.test(program)) && "awk's program writes or runs a command: add --sandbox";
  },
  find: (words) =>
    has(words, "-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls") && "find's action runs a command or writes",
  fd: (words) => has(words, "-x", "-X", "--exec=", "--exec-batch=") && "fd's --exec runs a command",
  sort: (words) => has(words, "-o", "--output=", "--compress-program=") && "sort writes a file or runs a program",
  uniq: (words) => positional(words).length > 1 && "uniq's second file is its output",
  // Node's permission model (no writes, child processes, workers, addons
  // or inspector), with only the options on NODE_OWN before its script, `-`
  // or `--` (a script's own --permission is no option). It has no network
  // limit: such a script can still reach a database or a server. Or
  // --version, or --check (a syntax check) on files
  node: (words) => {
    // its version, or a syntax check, which runs nothing
    if (["--version", "-v"].includes(words[0]) && words.length === 1) return null;
    if (["--check", "-c"].includes(words[0]) && positional(words.slice(1)).length === words.length - 1) return null;
    const own = [];
    for (let at = 0; at < words.length && words[at].startsWith("-") && !["-", "--"].includes(words[at]); at++) {
      const valued = NODE_OWN[words[at]];
      if (valued === undefined && !/^--(?:allow-fs-read|eval|print|input-type)=/.test(words[at]))
        return `node's \`${words[at]}\` isn't one this reads: use only --permission, --allow-fs-read, -e, -p and --input-type`;
      own.push(words[at]);
      if (valued) at++;
    }
    return own.includes("--permission")
      ? null
      : "node runs only as `node --permission`, a script from a heredoc (`node --permission --allow-fs-read='*' - <<'EOF'`), which turns down its writes and child processes";
  },
};

// node's options a reading script needs, each saying whether it takes the
// next word as its value
const NODE_OWN = { "--permission": false, "--allow-fs-read": true, "-e": true, "--eval": true, "-p": true, "--print": true, "--input-type": true };

// commands that run the command in their words: each runs a reader or not
const WRAPPERS = {
  command: (words) => (/^-[vV]$/.test(words[0]) ? [] : words),
  time: (words) => after(words, ["-f", "--format", "-o", "--output"]),
  // and those that run it detached (the review's polish: `nohup rm -f b.txt`)
  nohup: (words) => words,
  setsid: (words) => after(words, []),
  nice: (words) => after(words, ["-n"]),
  timeout: (words) => after(words, ["-s", "-k", "--signal", "--kill-after"]).slice(1),
  xargs: (words) => after(words, ["-I", "-i", "-n", "-P", "-L", "-l", "-s", "-d", "-E", "-e", "-a"]),
  // its NAME=value words come before its command; with a flag of its own
  // it runs its command in a way this doesn't read (runsUnread)
  env: (words) => (words[0].startsWith("-") ? null : words.slice(Math.max(0, words.findIndex((word) => !/^\w+=/.test(word))))),
  // the shell's own, which runs its words in place of the shell
  exec: (words) => after(words, ["-a"]),
  // `nix shell <pkgs> -c <command>` (and `nix develop`) runs the words after
  // its -c, as this machine tries a package (the global CLAUDE.md); any other
  // nix command is read as nix itself, but `nix run`, which runs a program
  // its package names, which this can't (critical review, recheck 3's
  // polish). nix-shell's --run and --command take a shell's text, which
  // this doesn't read (recheck 2's polish)
  nix: (words) => {
    const at = words.findIndex((word) => word === "-c" || word === "--command");
    if (at >= 0 && words.slice(0, at).some((word) => word === "shell" || word === "develop")) return words.slice(at + 1);
    return words.includes("run") ? null : false;
  },
  "nix-shell": (words) => (has(words, "--run", "--command") ? null : false),
};

// commands that run the command in their words in a way this doesn't read
// (as another user, in another folder, under a lock it makes, from a
// string it splits): none, or once each, in 103,627 agents' commands to
// 2026-12-07 (change review F9), so each is a write this can't read,
// wherever it runs, and not a shape to parse; and so is a wrapper above
// whose options this doesn't read (`env -i`). The others that run a
// command as another user or in another root (doas, su, pkexec, runuser,
// chroot, nsenter, unshare) begin none of them (critical review, polish)
const RUNS_UNREAD = new Set(["sudo", "flock", "stdbuf", "ionice", "doas", "su", "pkexec", "runuser", "chroot", "nsenter", "unshare"]);
// and rsync's -e (--rsh) and scp's -S, which name the program they run in
// place of ssh (writtenIn reads it as a command of its own), and scp's -o
// and -F, whose ProxyCommand runs one (critical review, recheck 4's polish)
const REMOTE_SHELL = { rsync: ["e", "--rsh"], scp: ["S", null] };
const remoteShell = (name, args) => {
  const [letter, long] = REMOTE_SHELL[name] ?? [];
  if (!letter) return null;
  for (let at = 0; at < args.length; at++) {
    const word = args[at];
    if (word === "--") return null;
    if (long && word.startsWith(`${long}=`)) return word.slice(long.length + 1);
    if (word === long) return args[at + 1] ?? "";
    const short = word.startsWith("--") ? null : word.match(new RegExp(`^-[A-Za-z]*?${letter}(.*)$`));
    if (short) return short[1] || (args[at + 1] ?? "");
  }
  return null;
};
const runsUnread = (words) => {
  const [name, ...args] = words.slice(Math.max(0, words.findIndex((word) => !/^\w+=/.test(word))));
  if (!args.length) return false;
  if (RUNS_UNREAD.has(name) || (WRAPPERS[name] !== undefined && WRAPPERS[name](args) === null)) return true;
  return remoteShell(name, args) !== null || (name === "scp" && args.some((word) => /^-[A-Za-z]*[oF]/.test(word)));
};

// shell words that start or end a loop or branch around the commands
const KEYWORD = /^(?:do|then|else|elif|if|while|until|!|\{)$/;
const CLOSER = /^(?:done|fi|\}|esac)$/;

// a variable no command reads from its environment: a name with a
// lowercase letter, or of two letters at most (S, B, wt, mb), or IFS (no
// shell takes it from the environment). zsh ties these lowercase names
// to PATH and its kin, so they are no local names
const LOCAL = /^(?:\w*[a-z]\w*|[A-Z_]{1,2}\d*|IFS)$/;
const TIED = ["path", "cdpath", "fpath", "manpath", "module_path", "mailpath"];

// the names a simple command sets: its NAME= words, for's name, read's
// names (any word that could be one) and printf -v's
const assigned = (words) => {
  if (words.every((word) => /^\w+=/.test(word))) return words.map((word) => word.split("=")[0]);
  if (words[0] === "for") return [words[1]];
  if (words[0] === "read") return words.slice(1).filter((word) => /^\w+$/.test(word));
  if (words[0] === "printf") return words.flatMap((word, at) => (words[at - 1] === "-v" ? [word] : []));
  return [];
};

// why one simple command isn't a reader, or null when it is
export const notReader = (words) => {
  words = unwrapped(words, [], true);
  if (!words.length || (words.length === 1 && CLOSER.test(words[0]))) return null;
  // an exported name (PATH, GIT_*, NODE_OPTIONS …) changes what later commands run
  const exported = assigned(words).find((name) => !LOCAL.test(name) || TIED.includes(name));
  if (exported) return `setting \`${exported}\` may change what later commands run: name a variable in lowercase, or two letters at most`;
  if (words[0] === "for" || words[0] === "case") return null; // `for x in …`, `case x in`: no command
  if (/^\w+=/.test(words[0]))
    return words.every((word) => /^\w+=/.test(word)) ? null : `\`${words[0]}\` before a command changes what it runs`;
  const [name, ...args] = words;
  if (WRAPPERS[name] && !args.length) return null; // a wrapper alone runs nothing
  const check = READERS[name];
  if (!check) return `\`${name}\` isn't a reading command`;
  return check(args) || null;
};

// The parts of a shell command, as the shell would run them:
// - substitutions: each command substitution's own command (`inner`;
//   `arithmetic` for $(( )), whose substitutions are its commands), at
//   `start`; each then stands in the text as a word of underscores, and
//   `unseen` is the shortest such word, so a word holding it was built by
//   one (lib's cantRead)
// - backtick: a backtick left after them, which this can't read
// - redirects: each with its operator (`op`), its target unquoted (none
//   for a fd's `>&2`), and where it starts (`at`)
// - heredocs: each one's body, and where its `<<` starts (`at`)
// - commands: each simple command (a subshell's too, a case's patterns
//   aside), split at lib's boundaries, its words unquoted, from `start`
//   to `end` in the text, the redirects and heredoc bodies blanked out of
//   it. `text` is the command with its substitutions blanked
export const walk = (command) => {
  const source = command.replace(/\\\n/g, "  ");
  const chars = source.split("");
  const subs = [];
  for (const { start, end, inner } of substitutions(chars.join(""))) {
    subs.push({ inner, arithmetic: /^\(.*\)$/s.test(inner), start, end });
    chars.fill("_", start, end);
  }
  const text = chars.join("");
  const hidden = masked(text);
  // a redirect as typed, each substitution in it shown as `$(…)`, never
  // the mask (critical review C37, C38: `> "$(mktemp)_out.txt"`)
  const shown = (at, end) => {
    let out = "";
    let from = at;
    for (const one of [...subs].sort((a, b) => a.start - b.start)) {
      if (one.start < from || one.end > end) continue;
      out += `${source.slice(from, one.start)}$(…)`;
      from = one.end;
    }
    return `${out}${source.slice(from, end)}`.trim();
  };

  const blank = hidden.split("");
  const redirects = [];
  for (const found of hidden.matchAll(new RegExp(REDIRECT, "dg"))) {
    const op = found[0].match(/^(?:\d*|&)([<>|]+)/)?.[1] ?? "";
    redirects.push({ op, target: found[1] === undefined ? undefined : unquote(text.slice(...found.indices[1])), at: found.index, raw: text.slice(found.index, found.index + found[0].length).trim(), shown: shown(found.index, found.index + found[0].length) });
    blank.fill(" ", found.index, found.index + found[0].length);
  }
  const heredocs = [];
  for (const found of text.matchAll(HEREDOC)) {
    heredocs.push({ body: found[4], at: found.index });
    blank.fill(" ", found.index + found[1].length, found.index + found[0].length);
  }
  // a case's patterns (`case x in a|b)`, and each after `;;`) are no commands
  const words = blank
    .join("")
    .replace(/(\bcase\s+(?:"[^"]*"|'[^']*'|\S)+\s+in\b|;;(?!\s*esac\b))(\s*\(?[^;()\n]*\))/g, (_, lead, pattern) => lead + " ".repeat(pattern.length));

  // each simple command's words found in the blanked text and read from the original
  const commands = [];
  let start = 0;
  for (const end of [...words.matchAll(new RegExp(BOUNDARY, "g"))].map((found) => found.index).concat(words.length)) {
    commands.push({
      words: [...words.slice(start, end).matchAll(WORD)].map((word) => unquote(text.slice(start + word.index, start + word.index + word[0].length))),
      start,
      end,
    });
    start = end + 1;
  }
  // a word holding the shortest substitution's mask was built by one
  const unseen = subs.length ? "_".repeat(Math.min(...subs.map(({ start, end }) => end - start))) : null;
  return { text, subs, unseen, backtick: hidden.includes("`"), redirects, heredocs, commands };
};

// the command one simple command runs, past a loop's or branch's keywords,
// IFS= and the wrappers that run the command in their words (`command`,
// `time`, `nice`, `timeout`, `xargs`)
// (`chain` collects each wrapper's name, for builds). A wrapper is read
// past the NAME=value words before it (critical review, recheck 4's
// polish: `LC_ALL=C nice sed -i`). `strict`, for notReader, keeps those
// words, and env's, in front of the command it runs, so they're judged as
// a prefix of its own is (C51: `env PATH=<dir> cat`)
// a command's name as the shell finds it: a full path in a folder of the
// system's own programs names the same command as its last part (`/bin/rm`,
// `/usr/bin/sed`, `~/.nix-profile/bin/rm`; critical review, recheck 2's and
// 3's polish), and any other path is read as typed, so a program of the
// checkout's or one an agent wrote, named by its path, isn't the reader its
// last part names (critical review C48, change review F17): that's
// notReader's reading (`strict`). A write's reading takes any path's last
// part (C50), as what a command writes doesn't hang on whose program it
// is. A path with a variable, find's `{}` or a substitution's mask in it
// stays as typed, a name this can't read (nameless). walk's unquote takes
// off a backslash
const SYSTEM_BIN = /^(?:\/(?:usr\/(?:local\/)?)?s?bin|\/run\/(?:current-system\/sw|wrappers)\/bin|~\/\.nix-profile\/bin|\/etc\/profiles\/per-user\/[^/]+\/bin|\/nix\/store\/[^/]+\/bin)\/(?=[^/]+$)/;
const ANY_PATH = /^.*\/(?=[^/]+$)/;
export const unwrapped = (words, chain = [], strict = false) => {
  while (KEYWORD.test(words[0])) words = words.slice(1);
  // IFS= only says how `read` splits
  while (/^IFS=/.test(words[0]) && words.length > 1) words = words.slice(1);
  const at = words.findIndex((word) => !/^\w+=/.test(word));
  if (at < 0) return words;
  if (!/\$|\{\}|_{3,}/.test(words[at])) words = words.with(at, words[at].replace(strict ? SYSTEM_BIN : ANY_PATH, ""));
  const [name, ...args] = words.slice(at);
  const inner = WRAPPERS[name] && args.length ? WRAPPERS[name](args) : null;
  if (!inner) return words;
  chain.push(name);
  const kept = strict ? [...words.slice(0, at), ...(name === "env" ? args.slice(0, args.length - inner.length) : [])] : [];
  return unwrapped([...kept, ...inner], chain, strict);
};

// whether a redirect writes its target: out to a file, not to /dev/null,
// stdout, stderr or another fd
export const writes = ({ op, target }) => />/.test(op) && target !== undefined && !["/dev/null", "/dev/stdout", "/dev/stderr"].includes(target);

// why the command isn't only readers, or null when it is: each
// substitution's command first, then the redirects, then each simple
// command. `allows(redirect, unseen)`, when given, passes a redirect that
// writes where the caller allows (reviewer-gate's ownTarget: a held
// agent's own folder, L230); `unseen` is the mask a substitution leaves
// in a word, null with none
export const notReading = (command, allows) => {
  const parts = walk(command);
  for (const { inner, arithmetic } of parts.subs) {
    const why = arithmetic ? substitutions(inner).map((one) => notReading(one.inner, allows)).find(Boolean) : notReading(inner, allows);
    if (why) return why;
  }
  if (parts.backtick) return "a backtick this can't read";
  const written = parts.redirects.find((redirect) => writes(redirect) && !allows?.(redirect, parts.unseen));
  if (written) return `\`${written.raw}\` writes a file`;
  for (const { words } of parts.commands) {
    const why = builds(words) ?? notReader(words);
    if (why) return why;
  }
  return null;
};

// why a simple command, as typed, isn't a reader for the wrapper it's run
// by, or null: nix fetches or builds a package before it runs anything,
// and nix-shell alone builds the folder's shell.nix, so neither is a
// reader whatever it runs, while a write's reading (writtenBy) still reads
// through nix shell's -c (change review F17)
export const builds = (words) => {
  const chain = [];
  const ran = unwrapped(words, chain);
  const name = [...chain, ran[ran.findIndex((word) => !/^\w+=/.test(word))]].find((one) => one === "nix" || one === "nix-shell");
  return name ? `\`${name}\` fetches or builds what it runs` : null;
};

// The texts a command runs as, with what this reads of its variables put
// in: each literal `NAME=value`'s value for `$NAME` and `${NAME}` (a name
// given two values is left as it is), then each `for NAME in <plain
// words>; do` loop's words, one text per word (loops multiply, up to
// FOR_TEXTS; a loop past that is left as it is). So `S=<folder>; cd
// $S/wt` reads as the folder it names, and `for f in a b; do cat $S/$f`
// as each file (L243). Any other expansion is left with its `$`, which
// the callers read as a path they can't see
const ASSIGNED = /(?:^|[\s;&|(])([A-Za-z_]\w*)=('[^']*'|"[^"$`\\]*"|[^\s;&|()<>$`'"\\]+)(?=[\s;&|)]|$)/g;
const FOR = /(?:^|[\s;&|(])for\s+([A-Za-z_]\w*)\s+in\s+([^\s;&|()<>$`'"\\]+(?:[ \t]+[^\s;&|()<>$`'"\\]+)*)[ \t]*(?:;|\n)\s*do\b/g;
const FOR_TEXTS = 64;
const reference = (name) => new RegExp(String.raw`\$(?:\{${name}\}|${name}\b)`, "g");
// whether a command names HOME other than as `$HOME` (`export HOME=…`,
// `read HOME`): then its `$HOME`, `~` and bare `cd` are a folder this
// can't read, and so are those of each text it runs (C35)
const setsHome = (command) => /(?<![$\w{])HOME\b/.test(command);
export const expansions = (command, homeSet = setsHome(command)) => {
  const values = new Map();
  for (const [, name, raw] of command.matchAll(ASSIGNED)) {
    const value = raw.replace(/^(['"])(.*)\1$/s, "$2");
    values.set(name, values.has(name) && values.get(name) !== value ? null : value);
  }
  let text = command;
  for (const [name, value] of values) if (value !== null) text = text.replace(reference(name), () => value);
  // HOME, which the agent's shell and this hook share, is read as `~` is
  // (critical review C31), unless the command names HOME other than as
  // `$HOME` (`export HOME=…`, `read HOME`; C35)
  // `~` and a bare `cd` alike, as `$HOME` this can't read (the review's
  // polish to C35: `HOME=<dir>; cd ~ && rm -f b.txt`)
  if (!homeSet) text = text.replace(reference("HOME"), () => homedir());
  else text = text.replace(/(?<=^|[\s=:'"(])~(?=\/|[\s;&|)'"]|$)/gm, () => "$HOME").replace(/(?<![\w-])cd(?=[ \t]*(?:$|[;&|)]))/gm, () => "cd $HOME");
  let texts = [text];
  for (const [, name, words] of text.matchAll(FOR)) {
    const each = words.split(/[ \t]+/);
    if (texts.length * each.length > FOR_TEXTS) break;
    texts = texts.flatMap((one) => each.map((word) => one.replace(reference(name), () => word)));
  }
  return texts;
};

// commands that run the program in their words or the heredoc they read,
// by kind (programWrites reads each kind its own way)
const CODE = /^(?:node|deno|bun|python\d*(?:\.\d+)?|perl|ruby|php)$/;
const SHELLS = /^(?:sh|bash|zsh|dash|ksh|fish)$/;
const SEDS = /^g?sed$/;
const AWKS = /^[gmn]?awk$/;
const EDITORS = /^(?:ex|vi|n?vim|ed)$/;
const interprets = (name) => name === "eval" || [CODE, SHELLS, SEDS, AWKS, EDITORS].some((kind) => kind.test(name));

// a word as the path it names: a NAME= or --flag= word by its value, a
// `ref:path` (git show's) by its path, `~` as home; null for an empty
// one, or one a variable or a substitution builds (`$`, or the walk's
// `_` mask, `unseen`), whose path can't be read
export const pathIn = (word, dir, unseen) => {
  const value = word
    .replace(/^(?:\w+|--?[\w-]+)=/, "")
    .replace(/^.*:(?!\/\/)/, "")
    .replace(/^~(?=\/|$)/, homedir());
  if (!value || cantRead(value, unseen, { braces: true })) return null;
  return { path: resolve(dir, value), glob: /[*?[]/.test(value) };
};

// path-like tokens in an interpreter's program (its words and heredoc
// bodies): a run of path characters holding a `/` or a `.`, as paths
// from `dir`
const programPaths = (program, dir) => tokens(program).map((token) => ({ path: resolve(dir, token.replace(/^~(?=\/|$)/, homedir())), glob: false }));
const tokens = (program) =>
  [...new Set(program.match(/[\w.~/@+-]*[/.][\w.~/@+-]*/g) ?? [])].filter((token) => /\w/.test(token)).slice(0, 200);

// The files an interpreter's program writes (`writes`, each a string to
// read as a path) and the shell commands it runs (`runs`), for the doc
// gate, which judges a program by what it writes, not by a path its text
// names (a script that writes a survey quoting a doc's name):
// - node, deno, bun, python, perl, ruby, php: the string literals aimed at
//   by its write calls (WRITE_CALLS: by the argument each writes; `open`
//   with a write mode; a variable by the literals it's assigned), and the
//   literals of its run calls (RUN_CALLS, and perl's, ruby's and php's
//   backticks), joined as a command
// - a shell: its -c word, or the heredoc it reads; eval: its words
// - sed, awk: every path-like token of a program that writes (not
//   printOnly; AWK_WRITES); ex, vi, vim, nvim and ed: of any
// null for any other command. What it can't read: a path a program builds
// (a template, a join of variables), and a script file's own program.
// A shell's or eval's program in a variable (`bash -c "$c"`, `eval "$c"`)
// is run as its text, whose command this can't name (unreadOf's NAMELESS;
// critical review C20, C23, C27). A shell's read from its input (`| sh`,
// no -c, heredoc or script) is `unread` (why; C23)
export const programWrites = (words, heredocs) => {
  const at = words.findIndex((word) => !/^\w+=/.test(word));
  const [name, ...args] = at < 0 ? [] : words.slice(at);
  const program = [...args, ...heredocs].join("\n");
  if (CODE.test(name)) return codeWrites(name, program);
  if (SHELLS.test(name)) {
    const c = args.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(word));
    if (c >= 0) return { writes: [], runs: args.slice(c + 1, c + 2) };
    if (heredocs.length) return { writes: [], runs: heredocs };
    if (has(args, "-s") || !args.some((word) => !/^-/.test(word))) return { writes: [], runs: [], unread: `\`${name}\` runs the program it reads from its input, which this can't read` };
    return { writes: [], runs: [] };
  }
  if (name === "eval") return { writes: [], runs: [args.join(" ")] };
  if (SEDS.test(name)) {
    const scripts = args.flatMap((word, at) => (args[at - 1] === "-e" ? [word] : word.startsWith("--expression=") ? [word.slice(13)] : []));
    if (!scripts.length) scripts.push(positional(args)[0] ?? "");
    return { writes: scripts.filter((script) => !printOnly(script)).flatMap(tokens), runs: [] };
  }
  if (AWKS.test(name)) return { writes: AWK_WRITES.test(program) ? tokens(program) : [], runs: [] };
  if (EDITORS.test(name)) return { writes: tokens(program), runs: [] };
  return null;
};

// a code program's write and run calls, each with the arguments that
// name what it writes: `first`, `last`, `any`, or `open`'s (a write mode
// among them: the others); `receiver` adds what it's called on
// (Path("a").write_text), as does any call whose arguments name nothing
const WRITE_CALLS = {
  first:
    "writeFile writeFileSync appendFile appendFileSync createWriteStream writeTextFile writeTextFileSync truncate truncateSync rm rmSync rmdir rmdirSync unlink unlinkSync remove removeSync rmtree file_put_contents Bun.write File.write IO.write File.delete",
  any: "rename renameSync move os.replace mv",
  last: "copyFile copyFileSync cp cpSync copy copy2 copyfile copytree symlink symlinkSync link linkSync",
  open: "open openSync fopen",
  receiver: "write_text write_bytes touch",
};
const RUN_CALLS = "execSync exec execFile execFileSync spawn spawnSync system popen Popen check_call check_output call run shell_exec passthru proc_open Command";
const RULE = Object.fromEntries(Object.entries(WRITE_CALLS).flatMap(([rule, names]) => names.split(" ").map((name) => [name, rule])));
for (const name of RUN_CALLS.split(" ")) RULE[name] = "run";
const CALL = new RegExp(
  String.raw`(?<![\w$])(${Object.keys(RULE)
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(".", String.raw`\s*\.\s*`))
    .join("|")})(?![\w$])`,
  "g",
);
// a string literal, its text in group 2
const LITERAL = /(['"`])((?:\\.|(?!\1)[^\\])*)\1/g;
// a mode `open` writes with: python's, node's, php's, ruby's (w, a, x
// or +), or perl's (>, >>, +<, alone or before the path)
const WRITE_MODE = /^(?:[rbtU]*[wax+][rwaxbtU+]*|\s*(?:\+?>>?|\+<)\s*(.*))$/s;

const codeWrites = (name, program) => {
  const literals = (text) => [...text.matchAll(LITERAL)].map((found) => found[2]);
  // an argument's literals, or a variable's: those it's assigned, but for
  // a module's (`const fs = require("fs")` names no file)
  const named = (arg) => {
    const own = literals(arg);
    if (own.length || !/^[$@]?[\w.]+$/.test(arg.trim())) return own.length > 1 ? [...own, own.join("/")] : own;
    const variable = arg.trim().replace(/[$.]/g, "\\$&");
    return [...program.matchAll(new RegExp(String.raw`(?<![\w$.])${variable}\s*=(?!=)([^;\n]*)`, "g"))].flatMap((found) => (/^\s*(?:await\s+)?(?:require|import)\s*\(/.test(found[1]) ? [] : literals(found[1])));
  };
  const writes = [];
  const runs = [];
  for (const found of program.matchAll(CALL)) {
    const rule = RULE[found[1].replace(/\s/g, "")];
    const args = argsAt(program, found.index + found[0].length);
    if (!args) continue;
    if (rule === "run") {
      runs.push(args.flatMap(named).join(" "));
      continue;
    }
    let aimed = [];
    if (rule === "first") aimed = named(args[0] ?? "");
    else if (rule === "last") aimed = named(args.at(-1) ?? "");
    else if (rule === "any") aimed = args.flatMap(named);
    else if (rule === "open") {
      const modes = args.map((arg) => literals(arg).map((text) => text.match(WRITE_MODE)));
      if (!modes.flat().some(Boolean)) continue;
      aimed = args.flatMap((arg, at) => (modes[at].some(Boolean) ? modes[at].map((mode) => mode?.[1]).filter(Boolean) : named(arg)));
    }
    if (rule === "receiver" || !aimed.length) aimed.push(...named(receiverOf(program, found.index)));
    writes.push(...aimed);
  }
  if (/^(?:perl|ruby|php)$/.test(name))
    for (const found of program.matchAll(/`([^`]*)`|\bqx\s*([{(/])([^})/]*)[})/]|%x\(([^)]*)\)/g)) runs.push(found[1] ?? found[3] ?? found[4]);
  if (/^(?:bun|node|deno)$/.test(name)) for (const found of program.matchAll(/\$`([^`]*)`/g)) runs.push(found[1]); // Bun's $`…`, zx's
  return { writes, runs };
};

// a call's arguments, each its text, from just after its name: in
// parentheses, or (perl's, php's) to the statement's end; null when no
// argument follows
const argsAt = (text, start) => {
  let at = start;
  while (/[ \t]/.test(text[at] ?? "")) at++;
  const paren = text[at] === "(";
  if (!paren && (at === start || !/['"$@m]/.test(text[at] ?? ""))) return null;
  if (paren) at++;
  const args = [];
  let depth = 0;
  let arg = "";
  for (; at < text.length; at++) {
    const char = text[at];
    if (/['"`]/.test(char)) {
      const end = new RegExp(String.raw`\${char}((?:\\.|[^\\${char}])*)\${char}`, "y");
      end.lastIndex = at;
      const quoted = end.exec(text);
      if (quoted) {
        arg += quoted[0];
        at += quoted[0].length - 1;
        continue;
      }
    }
    if ("([{".includes(char)) depth++;
    else if (")]}".includes(char) && depth) depth--;
    else if (!depth && (paren ? char === ")" : /[;\n]/.test(char))) break;
    else if (!depth && char === ",") {
      args.push(arg);
      arg = "";
      continue;
    }
    arg += char;
  }
  if (arg.trim() || args.length) args.push(arg);
  return args;
};

// what a method call is called on, the text back from its `.`: a name, a
// call or a parenthesized expression, as `Path(root / "a")` in
// `Path(root / "a").write_text(x)`
const receiverOf = (text, at) => {
  if (text[at - 1] !== "." && !/\.\s*$/.test(text.slice(0, at))) return "";
  let start = text.slice(0, at).replace(/\s*\.\s*$/, "").length;
  const end = start;
  let depth = 0;
  while (start > 0) {
    const char = text[start - 1];
    if (")]".includes(char)) depth++;
    else if ("([".includes(char)) {
      if (!depth) break;
      depth--;
    } else if (!depth && !/[\w$.'"]/.test(char)) break;
    start--;
  }
  return text.slice(start, end);
};

// commands that write only some of their words (`cp a b`, `ln -s a b`
// write the last), so a path among the others is only read: targets says
// which
const LAST_WRITES = /^(?:cp|install|ln|rsync|scp)$/;

// The paths a shell command may write, in the order it names them, each
// { path, glob, kind, name, words, raw, via }: `kind` says how,
// - "redirect": a redirect that writes (`raw` is its text)
// - "words": a word of a command that doesn't only read (readers'
//   notReader), its last alone for LAST_WRITES; such a command may only
//   name it (`git add a.js`, `node build.mjs`), so a caller that needs a
//   real write reads `words` (`sed -i`)
// - "program": a path an interpreter's program writes (programWrites)
// - "unread": a write whose paths this can't read (`path` null, `why`
//   says why): a command that writes files (writesFiles) whose paths
//   pathsOf's `unread` says it can't read, a redirect into a variable or
//   a substitution, any write after a `cd` this can't follow, and any
//   command holding a backtick this can't read. Its `dir` is the folder
//   it runs in, or where the command started (`home`) when a `cd` this
//   can't follow went before it; `dirs`, the folders its words point at
//   (pointsAt), judged as `dir` is (critical review C15). After such a
//   `cd` only a relative path is unread: an absolute one is read where it
//   lands (C12)
// `name` is its command's name, `words` its words, and `via` the names
// of the commands that ran it (a shell's -c, a program's exec), outer
// first. It reads every text the command runs as (expansions: `S=<dir>;
// cp a $S/b`). The one reader of a command's writes: survey-gate holds
// them before the survey (editsBy), doc-gate turns down a doc's, and
// change-check nudges a script's rewrite of a tracked file. A path a
// program builds isn't read, nor a word another command only names
export function* writtenBy(command, cwd, via = [], home = cwd, starts = null, homeSet = false) {
  homeSet ||= setsHome(command);
  for (const text of expansions(command, homeSet)) yield* writtenIn(text, cwd, via, home, [...new Set([...(starts ?? []), ...namedIn(text, cwd)])], homeSet);
}
// `starts`: every folder the whole command names (namedIn), and each
// command it runs adds its own text's, as where each unread write in it
// points too (C20, C24, C25, C30)
function* writtenIn(command, cwd, via, home, starts, homeSet) {
  const { unseen } = walk(command);
  for (const one of pathsOf(command, cwd)) {
    const at = one.words.findIndex((word) => !/^\w+=/.test(word));
    const name = one.words[at] ?? "";
    const lost = cantRead(one.dir, unseen);
    // `shown`: the command as typed, for a message (critical review C53)
    const typed = unwrapped(one.typed, [], true);
    const of = { name, shown: typed[typed.findIndex((word) => !/^\w+=/.test(word))] ?? name, words: one.words, via };
    // `dirs`: where its words point, then each other folder the command
    // names, which it may only read (`named`; critical review C33)
    const unread = (reason, words = one.words) => {
      const own = pointsAt(words, lost ? null : one.dir, unseen);
      const named = starts.filter((dir) => !own.includes(dir));
      return { path: null, glob: false, kind: "unread", ...reason, dir: lost ? home : one.dir, dirs: [...new Set([...own, ...named])], named, ...of };
    };
    // after a `cd` this can't follow, a relative path names no file it can
    // read (critical review C6, C12): it resolves under the folder as
    // written, with its `$`; an absolute one is read where it lands
    const read = (path) => !lost || !(path === one.dir || path.startsWith(`${one.dir}/`));
    const lostCd = (name) => runsLost(name, one.dir);
    for (const redirect of one.redirects) {
      if (!writes(redirect)) continue;
      if (!redirect.path) yield unread(because(`\`${redirect.shown}\` writes a path this can't read`), [redirect.target]);
      else if (!read(redirect.path)) yield unread(lostCd(name || redirect.raw));
      else yield { path: redirect.path, glob: false, kind: "redirect", raw: redirect.raw, ...of };
    }
    // a shell is unread only when xargs hands it a token this can't read
    // (C18); a command named by a variable or substitution always (C27), as
    // is one runsUnread names (F9)
    if (one.unread && (walk(command).backtick || writesFiles(one.words) || runsCode(one.words) || SHELLS.test(name) || one.unread.nameless || runsUnread(one.words))) yield unread(one.unread);
    // the program rsync's -e or scp's -S runs, read as a command of its own,
    // and so is each RSYNC_RSH the command sets, before rsync or earlier
    // (critical review, recheck 5's polish)
    const rsh = name === "rsync" ? new Set(walk(command).commands.flatMap(({ words }) => words.filter((word) => /^RSYNC_RSH=/.test(word)).map((word) => word.slice(10)))) : [];
    for (const shell of [remoteShell(name, one.words.slice(at + 1)), ...rsh])
      if (shell) yield* writtenBy(unseen ? shell.replaceAll(unseen, "$_") : shell, one.dir, [...via, name], home, starts, homeSet);
    // a wrapper this can't read through writes none of its own words: what
    // its command writes is that unread write, so `env -C docs rg x` isn't
    // told docs/ is a doc it writes (ux review pass 8, a state it asked to see drawn).
    // Whether it only reads is judged as typed, strictly, as anything that
    // lets a command through is (C53: `./bin/cat docs/ux.md`)
    if (!notReader(one.typed) || runsUnread(one.words)) continue;
    const named = LAST_WRITES.test(name) ? targets(name, one.words.slice(at + 1)).flatMap((word) => pathIn(word, one.dir, unseen) ?? []) : one.paths;
    for (const path of named) if (read(path.path)) yield { ...path, kind: "words", ...of };
    const program = programWrites(one.words, one.heredocs);
    if (program?.unread) yield unread(because(program.unread));
    let told = false;
    for (const token of program?.writes ?? []) {
      const path = pathIn(token, one.dir);
      if (!path) continue;
      if (read(path.path)) yield { ...path, kind: "program", ...of };
      else if (!told) (told = true), yield unread(lostCd(name));
    }
    // a substitution's mask in the text it runs stays one this can't read
    for (const run of program?.runs ?? []) yield* writtenBy(unseen ? run.replaceAll(unseen, "$_") : run, one.dir, [...via, name], home, starts, homeSet);
  }
}

// every folder a word of the command names, in its substitutions and a
// `for` list too: a literal path's (the folder it's in, or is), and a
// word's literal folder before its `$`, mask or `{}` (pointsAt). An
// unread write points at each (critical review C24, C25: `cd
// "$(dirname <repo>/b.txt)" && rm -f b.txt`, `rg -l b <repo> | xargs
// sed -i …`), so where it lands can't hide behind where the agent started
const namedIn = (command, cwd) => {
  const { unseen } = walk(command);
  const dirs = new Set();
  for (const one of pathsOf(command, cwd)) {
    const lost = cantRead(one.dir, unseen);
    // a folder joined to its flag (`env -C"<dir>/$x"`, `sudo --chdir=<dir>`;
    // C34) too, a relative one among them (`env -C../repo`, `sudo
    // -nDrepo`; C42): which letter of a short cluster takes the rest as its
    // value is the command's to say, so each rest is read as a folder, and
    // one that isn't there names the folder the command runs in
    const joined = one.typed.flatMap((word) => {
      if (typeof word !== "string") return [];
      if (/^--[\w-]+=/.test(word)) return [word.replace(/^--[\w-]+=/, "")];
      const letters = word.match(/^-([A-Za-z]+)/)?.[1].length ?? 0;
      return Array.from({ length: letters }, (_, at) => word.slice(at + 2)).filter(Boolean);
    });
    for (const dir of pointsAt([...one.typed, ...joined], lost ? null : one.dir, unseen)) dirs.add(dir);
    const flagged = lost ? [] : joined.flatMap((word) => pathIn(word.replace(/["']/g, ""), one.dir, unseen) ?? []);
    for (const { path } of [...one.paths, ...flagged]) {
      if (cantRead(path, unseen)) continue;
      const at = nearest(path);
      dirs.add(statSync(at).isDirectory() ? at : dirname(at));
    }
  }
  return [...dirs];
};

// the two ways through for a write this can't read, said alike by each
// gate that holds one (survey-gate, doc-gate)
const NAME_PATHS = "name each path it writes in the command itself, where this can read it";
// a command run in a folder this can't follow (after a `cd` to one in a
// variable or a substitution, or `cd -`): its paths are named, but not
// where they lead (ux review U10); after `pushd` or `popd`, which this
// doesn't follow at all, the folder may be written out in full, so the
// way is a `cd` (U18)
// Each unread write's reason is { why, way }: `why` says it to the agent,
// and `way`, set where the reason is made, names how it's let through
// (change review F14), read by rerun and namePaths below
const because = (why, way = {}) => ({ why, ...way });
const runsLost = (name, dir) =>
  /\$\((pushd|popd)\)/.test(dir) ? because(`\`${name}\` runs after a \`${dir.match(/\$\((pushd|popd)\)/)[1]}\`, which this doesn't follow`, { way: "moved" }) : because(`\`${name}\` runs in a folder this can't read`, { way: "lost" });
// a command run by a wrapper runsUnread names: the same command alone is
// one this reads (U16, U17). One that may run it in another folder (`env
// -C`, `sudo -D`, `su -`, `nsenter -w`) is run as a `cd` there, then the
// command (U19), and one that may run it in another root (`chroot`,
// `unshare`, `nsenter`), which no `cd` stands in for, by its paths in full
// (change review F15). Told apart by the wrapper's name, and whether it has
// an option of its own, not by reading its options, as these wrappers are
// rare (F9; change review F19): any option may move it, but for one that
// never moves; pkexec moves with none, to its user's home (polkit's
// pkexec(1), `--keep-cwd`; change review F15, recheck 5)
const NEVER_MOVES = new Set(["flock", "stdbuf", "ionice", "nix-shell", "nix"]);
const ROOTS = new Set(["chroot", "unshare", "nsenter"]);
const unwrappedBy = (name, args) =>
  because(`this doesn't read the command \`${name}\` runs`, { way: "unwrapped", wrapper: name, rooted: ROOTS.has(name), moves: name === "pkexec" || (!NEVER_MOVES.has(name) && (args[0]?.startsWith("-") ?? false)) });
// a write held for how it's run, not for what it names: run that way
// again, this reads it, so that is its way through, and the scratch
// folder isn't (U16 to U18)
export const rerun = ({ way }) => way === "unwrapped" || way === "moved";
const CD_FULL = "go to the folder with `cd` and a path written out in full";
export const namePaths = ({ way, wrapper, moves, rooted }) =>
  // without nix-shell or `nix run` its packages are gone, and nix shell's -c
  // is read, in the form that runs on this machine (the global CLAUDE.md;
  // critical review C47; change review F20)
  way === "unwrapped" && (wrapper === "nix-shell" || wrapper === "nix") ? "run it as `nix --extra-experimental-features 'nix-command flakes' shell nixpkgs#<package> -c <command>`, where this can read it"
  : way === "unwrapped" && rooted ? `run that command without \`${wrapper}\`, each path it writes named in full as it sits outside any new root it makes, where this can read it`
  // the folder it moves to may be in no word (a login's home), so it's named
  // by how the wrapper picks it (ux review U22)
  : way === "unwrapped" ? `${moves ? `\`cd\` to the folder \`${wrapper}\` would run it in (the one its options name, or a login's home folder) by a path written out in full, then ` : ""}run that command without \`${wrapper}\`, where this can read it`
  : way === "moved" ? `${CD_FULL}, where this can follow it`
  : way === "lost" ? "name each path it writes from / (a full path), or go to the folder by a path written out in full"
  : NAME_PATHS;
export const FROM_SCRATCH = "run it from your scratch folder if it writes only there";

// commands that act only on the paths in their words, wherever they run
export const FILE_COMMANDS = new Set(["rm", "rmdir", "mkdir", "cp", "mv", "touch", "ln", "chmod", "tee", "truncate"]);
// of these, the ones that make the path they write, which may not exist yet
const MAKES = /^(?:mkdir|cp|mv|touch|ln|tee|truncate|install|rsync|scp)$/;

// The paths a shell command surely writes, each as writtenBy gives it,
// for survey-gate's hold (L249): a redirect's, a program's, `sed -i`'s and
// `perl -i`'s files (inPlace), and a file command's (FILE_COMMANDS, its
// last word alone for LAST_WRITES), never a flag, and for one that makes
// nothing (`rm`, `chmod`, `sed -i`) only a path that's there, a glob as what it matches;
// and each write it can't read (kind "unread", #89). A word another
// command only names (`git add a.js`, `node build.mjs`, `pnpm test`)
// isn't one: what that command does with it isn't read here, and stays
// change-check's nudge
export function* editsBy(command, cwd) {
  for (const one of writtenBy(command, cwd)) {
    if (one.kind !== "words") {
      yield one;
      continue;
    }
    const file = FILE_COMMANDS.has(one.name) || LAST_WRITES.test(one.name);
    if (!file && !inPlace(one.name, one.words)) continue;
    if (/^-/.test(basename(one.path))) continue;
    // a glob writes what it matches, as the shell expands it (critical
    // review C11: `rm -f *.log` over ignored files writes none git keeps)
    if (one.glob) for (const path of globSync(one.path)) yield { ...one, path, glob: false };
    else if (MAKES.test(one.name) || existsSync(one.path)) yield one;
  }
}

// each command find's -exec, -execdir, -ok or -okdir runs, or fd's -x or
// -X (its words up to `;`, `\;` or `+`), as { words, elsewhere }: whether
// it runs in each found file's folder (-execdir, -okdir), not find's
// (critical review C20). Every one, not the first alone (C22), its words
// as typed (`typed`) and unwrapped, as any command's are (change review F18)
const ranBy = (name, args) => {
  const flags = name === "find" ? ["-exec", "-execdir", "-ok", "-okdir"] : name === "fd" ? ["-x", "--exec", "-X", "--exec-batch"] : [];
  const ran = [];
  for (let at = 0; at < args.length; at++) {
    if (!flags.includes(args[at])) continue;
    const rest = args.slice(at + 1);
    const end = rest.findIndex((word) => /^\\?[;+]$/.test(word));
    const typed = end < 0 ? rest : rest.slice(0, end);
    if (typed.length) ran.push({ words: unwrapped(typed), typed, elsewhere: /dir$/.test(args[at]) });
    at += end < 0 ? rest.length : end + 1;
  }
  return ran.filter(({ words }) => words.length);
};

// the folders a write this can't read points at by its words (critical
// review C15), resolved from `dir` (null after a `cd` this can't follow,
// which leaves only absolute ones): find's and fd's start paths, and each
// word's literal folder before the `$`, substitution mask (`unseen`) or
// `{}` it holds (`<repo>/"$f"`, `<repo>/{}`)
const pointsAt = (words, dir, unseen) => {
  const [name, ...args] = words.slice(words.findIndex((word) => !/^\w+=/.test(word)));
  const heads = [];
  if (name === "find") {
    // its options (-H, -L, -P, -D <debug>, -O<level>) come before them (C17)
    let from = 0;
    while (/^-(?:[HLP]|D|O\d*)$/.test(args[from] ?? "")) from += args[from] === "-D" ? 2 : 1;
    const end = args.findIndex((word, at) => at >= from && /^[-(!]/.test(word));
    heads.push(...args.slice(from, end < 0 ? args.length : end));
  }
  if (name === "fd") {
    const exec = args.findIndex((word) => /^(?:-x|--exec|-X|--exec-batch)$/.test(word));
    heads.push(...(exec < 0 ? args : args.slice(0, exec)).filter((word) => !/^-/.test(word)).slice(1));
  }
  for (const word of words ?? []) {
    if (typeof word !== "string") continue;
    const at = Math.min(...["$", "{}", unseen].filter(Boolean).map((mark) => word.indexOf(mark)).filter((at) => at >= 0));
    if (!Number.isFinite(at)) continue;
    const head = word.slice(0, at).replace(/["']/g, "");
    if (head.includes("/")) heads.push(head.slice(0, head.lastIndexOf("/")) || "/");
  }
  const dirs = [];
  for (const head of heads) {
    if (cantRead(head, unseen)) continue;
    const at = head.startsWith("~") ? homedir() + head.slice(1) : head.startsWith("/") ? head : dir && resolve(dir, head);
    if (at && !dirs.includes(at)) dirs.push(at);
  }
  return dirs;
};

// whether one simple command runs code this can't read when xargs, find
// or fd hands it its paths: an interpreter or eval (critical review C14).
// A shell's -c text is read, as at the top level, with the paths it's
// handed (`{}`, `$1`, `$@`) unread (C18)
const runsCode = (words) => {
  const name = words.find((word) => !/^\w+=/.test(word)) ?? "";
  return name === "eval" || CODE.test(name);
};

// whether one simple command writes the files its words name, or that its
// input hands it: a file command (FILE_COMMANDS, LAST_WRITES), an in-place
// edit (inPlace), find's own write (-delete, -fprint, -fls), or a command
// find or fd runs on what they find (ranBy) that's one of these or runs
// code (runsCode)
export const writesFiles = (words) => {
  const [name, ...args] = words.slice(words.findIndex((word) => !/^\w+=/.test(word)));
  if (FILE_COMMANDS.has(name) || LAST_WRITES.test(name) || inPlace(name, words)) return true;
  if (name === "find" && has(args, "-delete", "-fprint", "-fprint0", "-fprintf", "-fls")) return true;
  return ranBy(name, args).some(({ words }) => writesFiles(words) || runsCode(words));
};

// whether one simple command edits files in place (inPlace), itself or as
// the command find or fd runs (ranBy)
export const editsInPlace = (words) => {
  const [name, ...args] = words.slice(words.findIndex((word) => !/^\w+=/.test(word)));
  if (inPlace(name, words)) return true;
  return ranBy(name, args).some(({ words }) => editsInPlace(words));
};

// the words of an in-place edit (inPlace) that name its files, each
// command's flags read its own way (critical review C13): sed's program is
// the value of -e, -f, --expression or --file, or else its first operand,
// and its other flags take none but -l; perl's is the value of a cluster
// ending in e or E (`-pe`, `-0777 -pe`), or else its first operand (a
// script), and only -I, -M, -F, -i and -0 take one, attached or (-I, -M)
// the next word
const editedFiles = (name, args) => {
  const sed = SEDS.test(name);
  // flags whose value is the rest of the cluster, or the next word: the
  // program's, and the others'
  const program = sed ? "ef" : "eE";
  const valued = sed ? "l" : "IM";
  const attached = sed ? "i" : "iF0";
  const operands = [];
  let given = false;
  for (let at = 0; at < args.length; at++) {
    const word = args[at];
    if (word === "--") {
      operands.push(...args.slice(at + 1));
      break;
    }
    if (word.startsWith("--")) {
      if (sed && /^--(?:expression|file)$/.test(word)) (given = true), at++;
      else if (sed && /^--(?:expression|file)=/.test(word)) given = true;
      continue;
    }
    if (!/^-./.test(word)) {
      operands.push(word);
      continue;
    }
    for (let i = 1; i < word.length; i++) {
      const flag = word[i];
      if (attached.includes(flag)) break;
      if (program.includes(flag) || valued.includes(flag)) {
        if (program.includes(flag)) given = true;
        if (i === word.length - 1) at++;
        break;
      }
    }
  }
  return given ? operands : operands.slice(1);
};

// why the paths one simple command writes can't be read from its words,
// or null: a backtick left in the command (walk's), a command that doesn't
// only read run by `xargs` (whose paths come from its input); and for one
// that writes files (writesFiles), a `cd` before it to a folder this
// can't read, find's or fd's action on what they find, or a file command
// (FILE_COMMANDS, LAST_WRITES) or in-place edit that names no path, or
// names one in a variable or a substitution (`$`, or the walk's mask,
// `unseen`). A glob is read, as its folder (pathIn)
// a command whose name is in a variable or a substitution, or is a file
// find hands it (`{}`), runs a program this can't name (critical review C27),
// said by the part that hides it (ux review U12): the variable as typed,
// never the walk's mask for a substitution beside it (critical review C45)
const nameless = (name) => {
  // `$@` and `$*` are variables too (critical review C49)
  const variable = name.match(/\$\{?(?:\w+|[@*])\}?/)?.[0];
  return because(`the command's name ${variable ? `is in a variable (\`${variable}\`)` : name.includes("{}") ? "is the file `find` hands it (`{}`)" : "is built by a command substitution"}, which this can't read`, { nameless: true });
};
const BACKTICK = "a backtick this can't read";
const unreadOf = (words, wrappers, dir, backtick, unseen) => {
  if (backtick) return because(BACKTICK);
  if (!notReader(words)) return null;
  const at = words.findIndex((word) => !/^\w+=/.test(word));
  if (at < 0) return null;
  const [name, ...args] = words.slice(at);
  const hidden = (word) => cantRead(word, unseen, { braces: true });
  if (hidden(name)) return nameless(name);
  // a shell xargs runs is read by its text, which reads `{}` as unread;
  // another token (`-I %`) isn't one this knows (C18). Its input is the
  // first reason, as no way of running the command reads that (U20)
  const token = wrappers.flatMap((word, at) => (wrappers[at - 1] === "-I" ? [word] : /^-I./.test(word) ? [word.slice(2)] : /^--replace=/.test(word) ? [word.slice(10)] : []));
  if (wrappers.includes("xargs") && !(SHELLS.test(name) && token.every((one) => one === "{}")))
    return because(`\`xargs ${name}\` gets its paths from its input, which this can't read`);
  if (runsUnread(words)) return unwrappedBy(name, args);
  if (!writesFiles(words)) return null;
  const lostCd = runsLost(name, dir);
  if (name === "find" || name === "fd") return hidden(dir) ? lostCd : because(`\`${name}\` acts on the files it finds, which this can't read`);
  const file = FILE_COMMANDS.has(name) || LAST_WRITES.test(name);
  const named = file ? targets(name, args) : editedFiles(name, args);
  if (!named.length) return because(`\`${name}\` names no path this can read`);
  // after a `cd` this can't follow, an absolute path is still read (C12)
  if (hidden(dir) && named.some((word) => !/^["']?[/~]/.test(word))) return lostCd;
  const word = named.find(hidden);
  if (word === undefined) return null;
  if (word.includes("$")) return because(`\`${word}\` names a path this can't read`);
  if (word.includes("{}")) return because(`\`${name}\` writes the paths it's handed as \`{}\`, which this can't read`);
  return because(`\`${name}\` names a path a command substitution builds, which this can't read`);
};

// the words a file command writes (FILE_COMMANDS, LAST_WRITES): each
// non-flag word, but cp's and ln's only their target, as their sources are
// only read (critical review C16): the value of `-t` (alone, at a short
// cluster's end, or attached: `-rt <dir>`, `-t<dir>`) or of
// `--target-directory`, or else the last operand. rsync and scp write
// their last word, but every word with --remove-source-files, which
// deletes the sources; install writes every word, as -d makes each one.
// Their other options, flag values among them, are read as words: they
// aren't a shape agents' commands use (change review F9). An rsync or scp
// option that takes a value may name a file it writes (`--log-file=`,
// `--backup-dir`, rsync's `-T`), so with one, every word is read, a
// `--name=` word as its value (critical review, recheck 3's and 4's polish)
const targets = (name, args) => {
  const words = args.filter((word) => !/^-[^=]*$/.test(word)).map((word) => word.replace(/^--[\w-]+=/, ""));
  // they take options after their operands too (`rsync -a x/ <dir>/
  // --exclude=.git`, `-e ssh`, `cp -b x <dir>/c --suffix .bak`), so with
  // one there every word is read (critical review C43, and recheck 2's
  // polish)
  if (!/^(?:cp|ln|rsync|scp)$/.test(name)) return words;
  const first = args.findIndex((word) => !word.startsWith("-"));
  if (first >= 0 && args.slice(first + 1).some((word) => word.startsWith("-") && word !== "--")) return words;
  if (/^(?:rsync|scp)$/.test(name)) return args.some((word) => /^--(?:remove-source|[\w-]+=)|^--(?:log-file|backup-dir|temp-dir|partial-dir|write-batch|only-write-batch)$/.test(word) || (name === "rsync" && /^-[A-Za-z]*T/.test(word))) ? words : words.slice(-1);
  const operands = [];
  let target;
  for (let at = 0; at < args.length; at++) {
    const word = args[at];
    if (word === "--") {
      operands.push(...args.slice(at + 1));
      break;
    }
    if (word === "--target-directory") target = args[++at] ?? "";
    else if (word.startsWith("--target-directory=")) target = word.slice(19);
    // -S (a backup's suffix) and -t take a value, attached or the next word
    else if (/^-[^-]/.test(word))
      for (let i = 1; i < word.length; i++) {
        if (!"St".includes(word[i])) continue;
        const value = i < word.length - 1 ? word.slice(i + 1) : (args[++at] ?? "");
        if (word[i] === "t") target = value;
        break;
      }
    else if (!word.startsWith("--")) operands.push(word);
  }
  return target === undefined ? operands.slice(-1) : [target].filter(Boolean);
};

// The paths each simple command names, a substitution's commands first:
// each command as the walk gives it, with the folder it runs in (`dir`,
// lib's dirOf: where the `cd`s before it lead, each from the one before),
// every word but its name as a path from there (`paths`, each { path,
// glob }), the redirects (each with its `path`) and heredoc bodies within
// it, for an interpreter (`program`) each path-like token of its program,
// and `unread`: why the paths it writes can't be read from its words (a
// reason, { why, way }), or null (unreadOf). Every word counts, as which
// are paths is the caller's to say (a doc, a Markdown file). What it can't read: a path in a
// variable or built by an expansion, and one an interpreter's program
// builds.
export const pathsOf = (command, cwd) => {
  const { text, subs, unseen, backtick, redirects, heredocs, commands } = walk(command);
  const hidden = masked(text);
  const within = ({ start, end }) => (one) => one.at >= start && one.at < end;
  return [
    ...subs.flatMap(({ inner, start }) => pathsOf(inner, dirOf(text, hidden, start, cwd, unseen))),
    ...commands.flatMap((one) => {
      const words = unwrapped(one.words);
      const dir = dirOf(text, hidden, one.start, cwd, unseen);
      const name = words.findIndex((word) => !/^\w+=/.test(word));
      const bodies = heredocs.filter(within(one)).map(({ body }) => body);
      const read = {
        ...one,
        // the words as typed, wrappers too (`env -C <dir>`: namedIn, C34)
        typed: one.words,
        words,
        dir,
        unread: unreadOf(words, one.words.slice(0, one.words.length - words.length), dir, backtick, unseen),
        paths: words.flatMap((word, at) => (at === name ? [] : (pathIn(word, dir, unseen) ?? []))),
        redirects: redirects.filter(within(one)).map((redirect) => ({ ...redirect, path: redirect.target && !cantRead(redirect.target, unseen) ? resolve(dir, redirect.target.replace(/^~(?=\/|$)/, homedir())) : null })),
        heredocs: bodies,
        program: interprets(words[name] ?? "") ? programPaths([...words.slice(name + 1), ...bodies].join("\n"), dir) : [],
      };
      // each command find or fd runs (ranBy) is read as one of its own, in
      // the same folder, or (-execdir, -okdir) in one this can't read: a
      // literal path it writes, and a shell's text, with the `{}` it's
      // handed unread (critical review C17, C18, C20); one named by `{}`
      // runs a program this can't name (C27). What it does to what it's
      // handed is find's own `unread` (writesFiles); why else its own
      // writes can't be read (a wrapper's, `-exec sudo rm`) is unreadOf's,
      // as for any command (change review F18)
      if (!["find", "fd"].includes(words[name])) return [read];
      return [
        read,
        ...ranBy(words[name], words.slice(name + 1)).map(({ words: ran, typed, elsewhere }) => {
          const at = elsewhere ? lostIn(dir, `$(${words[name]} -execdir)`) : dir;
          const unread = backtick ? because(BACKTICK) : cantRead(ran[0], unseen, { braces: true }) ? nameless(ran[0]) : unreadOf(ran, typed.slice(0, typed.length - ran.length), at, false, unseen);
          return { ...read, typed, words: ran, dir: at, unread, paths: ran.slice(1).flatMap((word) => pathIn(word, at, unseen) ?? []), redirects: [], heredocs: [], program: [] };
        }),
      ];
    }),
  ];
};
