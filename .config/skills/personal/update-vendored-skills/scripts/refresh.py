#!/usr/bin/env python3
"""refresh.py: refresh vendored skill buckets from recorded Git checkouts.

WORK_DIR is a disposable directory outside the vendor tree. Positional
arguments name the side read from first and the side written second.

  plan VENDOR_ROOT WORK_DIR [--ref SOURCE=TAG ...]
      Read VENDOR_ROOT/skills-lock.json (bucket `_root`) and each
      VENDOR_ROOT/<set>/skills-lock.json (bucket `<set>`); manual/ is
      skipped. Write WORK_DIR/plan.json: bucket lock versions, entries and
      one group per (source, ref). --ref moves every tag-pinned entry of
      SOURCE to TAG; install then writes that ref.

  snapshot VENDOR_ROOT WORK_DIR [--stdin]
      Copy the installed baseline to WORK_DIR/base, skipping manual/.
      --stdin reads NUL-separated paths relative to the current directory,
      as printed by `dotfiles ls-files -z -- .config/skills/vendor` from ~.
      Without it, copy VENDOR_ROOT minus .claude/ and __pycache__/ dirs.

  fetch WORK_DIR [--url-base URL]
      Shallow-clone each group once into WORK_DIR/src/<checkout> with hooks,
      LFS smudge, submodules and prompts disabled. Record HEAD per checkout
      in WORK_DIR/revs.json. An existing checkout is reused. Exit 1 if any
      clone fails; the others still run.

  prepare WORK_DIR --skills-bin PATH
      Run `skills add <checkout skill dir> --full-depth --copy --agent codex
      --skill NAME -y` per entry inside WORK_DIR/prep/<bucket>, then verify
      names, lock entries, lock version and every file against the checkout.
      Exit 1 with one line per problem.

  changed WORK_DIR VENDOR_ROOT
      Print `bucket<TAB>name` for entries whose prepared computedHash or
      planned ref differs from the installed lock.

  install WORK_DIR VENDOR_ROOT --bucket B --preview ROOT [--base ROOT]
          [--patch NAME ...] SKILL...
      Check every installed SKILL equals the baseline (default
      WORK_DIR/base), then move each SKILL and named patch dir aside into
      WORK_DIR/replaced/, copy the reviewed ones from the vendor-shaped
      preview ROOT, and set computedHash (and a planned ref) in the bucket
      lock. A patch absent from the preview is dropped. Nothing is written
      unless every check passes.

  add WORK_DIR VENDOR_ROOT --bucket B --source OWNER/REPO
      --skill-path PATH/SKILL.md NAME
      Copy WORK_DIR/add/<bucket>/.agents/skills/NAME (prepared by `skills
      add` in WORK_DIR/add/<bucket>) and insert a github lock entry with
      its computedHash. Refuses an existing NAME.

  finish WORK_DIR VENDOR_ROOT
      Delete the checkouts in WORK_DIR/src once every prepared entry is
      installed. Lists held entries and exits 1, deleting nothing, while any
      remain. The plan, revisions and prepared copies stay.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path, PurePosixPath

LOCK = "skills-lock.json"
PLAN = "plan.json"
REVS = "revs.json"
ROOT_BUCKET = "_root"
SKILLS = Path(".agents/skills")
# Mirrors the skills CLI copy: metadata.json files and these dirs are skipped.
COPY_SKIPPED_FILES = frozenset({"metadata.json"})
COPY_SKIPPED_DIRS = frozenset({".git", "__pycache__", "__pypackages__"})
# Untracked local state that may sit inside an installed skill.
LOCAL_NOISE = frozenset({".claude", ".cc-writes", "__pycache__", ".DS_Store"})
SNAPSHOT_SKIPPED_DIRS = frozenset({".claude", "__pycache__"})


class RefreshError(Exception):
    pass


def load_json(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        raise RefreshError(f"{path}: not found") from None
    if not isinstance(data, dict):
        raise RefreshError(f"{path}: expected a JSON object")
    return data


def lock_text(lock: dict) -> str:
    return json.dumps(lock, indent=2, ensure_ascii=False) + "\n"


def read_lock(path: Path) -> dict:
    """Load a lock that this script may rewrite without reformatting it."""
    lock = load_json(path)
    if lock_text(lock) != path.read_text(encoding="utf-8"):
        raise RefreshError(f"{path}: does not round-trip as 2-space JSON; refusing to rewrite")
    return lock


def bucket_dir(root: Path, bucket: str) -> Path:
    return root if bucket == ROOT_BUCKET else root / bucket


def checkout_name(source: str, ref: str | None) -> str:
    name = source.replace("/", "__")
    return f"{name}@{ref.replace('/', '__')}" if ref else name


def skill_dir(skill_path: str) -> str:
    parent = PurePosixPath(skill_path).parent
    return "" if str(parent) == "." else str(parent)


# plan


def discover_buckets(vendor_root: Path) -> dict[str, Path]:
    buckets = {}
    if (vendor_root / LOCK).is_file():
        buckets[ROOT_BUCKET] = vendor_root / LOCK
    for child in sorted(vendor_root.iterdir()):
        if child.name != "manual" and (child / LOCK).is_file():
            buckets[child.name] = child / LOCK
    return buckets


def build_plan(vendor_root: Path, overrides: dict[str, str]) -> dict:
    buckets: dict[str, dict] = {}
    entries: list[dict] = []
    moved: set[str] = set()
    for bucket, lock_path in discover_buckets(vendor_root).items():
        lock = load_json(lock_path)
        buckets[bucket] = {"version": lock.get("version")}
        for name, entry in sorted(lock.get("skills", {}).items()):
            source, ref = entry["source"], entry.get("ref")
            if ref and source in overrides:
                ref = overrides[source]
                moved.add(source)
            entries.append(
                {
                    "bucket": bucket,
                    "name": name,
                    "source": source,
                    "ref": ref,
                    "skillPath": entry["skillPath"],
                    "checkout": checkout_name(source, ref),
                }
            )
    unmatched = sorted(set(overrides) - moved)
    if unmatched:
        raise RefreshError(f"--ref matches no tag-pinned entry: {', '.join(unmatched)}")
    groups = {
        e["checkout"]: {"source": e["source"], "ref": e["ref"], "checkout": e["checkout"]}
        for e in entries
    }
    return {
        "buckets": buckets,
        "entries": entries,
        "groups": sorted(groups.values(), key=lambda g: g["checkout"]),
    }


def plan(vendor_root: Path, work: Path, overrides: dict[str, str]) -> int:
    result = build_plan(vendor_root, overrides)
    work.mkdir(parents=True, exist_ok=True)
    (work / PLAN).write_text(lock_text(result), encoding="utf-8")
    for group in result["groups"]:
        print(f"{group['source']}\t{group['ref'] or '-'}\t{group['checkout']}")
    print(
        f"{len(result['entries'])} entries, {len(result['buckets'])} buckets, "
        f"{len(result['groups'])} groups -> {work / PLAN}",
        file=sys.stderr,
    )
    return 0


def load_plan(work: Path) -> dict:
    return load_json(work / PLAN)


# snapshot


def snapshot(vendor_root: Path, work: Path, listed: list[str] | None) -> int:
    base = work / "base"
    if base.exists():
        raise RefreshError(f"{base} exists; move it aside to take a new baseline")
    if listed is None:

        def skip(dirpath: str, names: list[str]) -> set[str]:
            skipped = {n for n in names if n in SNAPSHOT_SKIPPED_DIRS}
            if Path(dirpath) == vendor_root:
                skipped |= {"manual"} & set(names)
            return skipped

        shutil.copytree(vendor_root, base, symlinks=True, ignore=skip)
        return 0
    root = Path(os.path.abspath(vendor_root))
    pairs = []
    for name in listed:
        src = Path(os.path.abspath(name))
        if not src.is_relative_to(root):
            raise RefreshError(f"{name}: outside {vendor_root}")
        rel = src.relative_to(root)
        if rel.parts[0] != "manual":
            pairs.append((src, base / rel))
    for src, dst in pairs:
        dst.parent.mkdir(parents=True, exist_ok=True)
        if src.is_symlink():
            dst.symlink_to(os.readlink(src))
        else:
            shutil.copy2(src, dst)
    return 0


# fetch


def clone(url: str, ref: str | None, dest: Path) -> tuple[str | None, str]:
    """Return (HEAD, "") or (None, error)."""
    env = {**os.environ, "GIT_LFS_SKIP_SMUDGE": "1", "GIT_TERMINAL_PROMPT": "0"}
    if not dest.exists():
        cmd = ["git", "-c", "core.hooksPath=/dev/null", "-c", "advice.detachedHead=false"]
        cmd += ["clone", "--quiet", "--depth", "1", "--no-recurse-submodules"]
        if ref:
            cmd += ["--branch", ref]
        cmd += [url, str(dest)]
        done = subprocess.run(
            cmd, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True
        )
        if done.returncode:
            return None, done.stderr.strip()
    head = subprocess.run(
        ["git", "-C", str(dest), "rev-parse", "HEAD"],
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
    )
    if head.returncode:
        return None, head.stderr.strip()
    return head.stdout.strip(), ""


def fetch(work: Path, url_base: str) -> int:
    groups = load_plan(work)["groups"]
    src = work / "src"
    src.mkdir(exist_ok=True)

    def run(group: dict) -> tuple[str | None, str]:
        return clone(url_base + group["source"], group["ref"], src / group["checkout"])

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(run, groups))
    revs = {}
    failed = 0
    for group, (rev, err) in zip(groups, results, strict=True):
        print(f"{group['source']}\t{group['ref'] or '-'}\t{rev or 'FAIL'}")
        if rev:
            revs[group["checkout"]] = rev
        else:
            failed += 1
            print(f"{group['source']} {group['ref'] or '-'}: {err}", file=sys.stderr)
    (work / REVS).write_text(lock_text(revs), encoding="utf-8")
    return 1 if failed else 0


# prepare


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def expected_files(checkout: Path, top: Path) -> tuple[dict[str, str], list[str]]:
    """Files the skills CLI copies from top, and symlinks escaping checkout.

    The CLI follows symlinks and drops those resolving outside the skill
    dir, so such a drop shows up later as a missing file.
    """
    root = checkout.resolve()
    files: dict[str, str] = {}
    escapes: list[str] = []

    def walk(d: Path, rel: PurePosixPath, ancestors: frozenset[Path]) -> None:
        real = d.resolve()
        if real in ancestors:
            return
        for child in sorted(d.iterdir()):
            r = rel / child.name
            if child.is_symlink():
                target = child.resolve()
                if not target.is_relative_to(root):
                    escapes.append(str(r))
                    continue
                if not target.exists():
                    continue
            if child.is_dir():
                if child.name not in COPY_SKIPPED_DIRS:
                    walk(child, r, ancestors | {real})
            elif child.name not in COPY_SKIPPED_FILES:
                files[str(r)] = sha256(child)

    walk(top, PurePosixPath(), frozenset())
    return files, escapes


def tree(top: Path, ignored: frozenset[str]) -> dict[str, str]:
    """Relative path -> sha256, or link target for a symlink; never follows."""
    out: dict[str, str] = {}
    for dirpath, dirnames, filenames in os.walk(top):
        here = Path(dirpath)
        for name in list(dirnames):
            if name in ignored:
                dirnames.remove(name)
            elif (here / name).is_symlink():
                dirnames.remove(name)
                filenames.append(name)
        for name in filenames:
            if name in ignored:
                continue
            path = here / name
            rel = path.relative_to(top).as_posix()
            out[rel] = f"symlink:{os.readlink(path)}" if path.is_symlink() else sha256(path)
    return out


def run_bucket(work: Path, bucket: str, entries: list[dict], skills_bin: str) -> list[str]:
    cwd = work / "prep" / bucket
    cwd.mkdir(parents=True)
    env = {**os.environ, "DISABLE_TELEMETRY": "1", "DO_NOT_TRACK": "1"}
    problems = []
    for entry in entries:
        checkout = work / "src" / entry["checkout"]
        if not checkout.is_dir():
            problems.append(f"{bucket}/{entry['name']}: no checkout {checkout}; run fetch")
            continue
        cmd = [skills_bin, "add", str(checkout / skill_dir(entry["skillPath"]))]
        cmd += ["--full-depth", "--copy", "--agent", "codex", "--skill", entry["name"], "-y"]
        done = subprocess.run(
            cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True
        )
        if done.returncode:
            tail = (done.stdout + done.stderr).strip().splitlines()[-3:]
            problems.append(
                f"{bucket}/{entry['name']}: skills add exit {done.returncode}: {' | '.join(tail)}"
            )
    return problems


def verify_entry(work: Path, bucket: str, entry: dict) -> list[str]:
    label = f"{bucket}/{entry['name']}"
    prepared = work / "prep" / bucket / SKILLS / entry["name"]
    checkout = work / "src" / entry["checkout"]
    if not prepared.is_dir():
        return [f"{label}: no prepared dir {prepared}"]
    if not checkout.is_dir():
        return []
    want, escapes = expected_files(checkout, checkout / skill_dir(entry["skillPath"]))
    got = tree(prepared, COPY_SKIPPED_FILES | COPY_SKIPPED_DIRS)
    problems = [f"{label}: symlink {r} escapes the checkout" for r in escapes]
    problems += [f"{label}: missing {r}" for r in sorted(set(want) - set(got))]
    problems += [f"{label}: unexpected {r}" for r in sorted(set(got) - set(want))]
    problems += [f"{label}: differs {r}" for r in sorted(set(want) & set(got)) if want[r] != got[r]]
    return problems


def verify(work: Path, plan_data: dict) -> list[str]:
    problems = []
    for bucket, info in plan_data["buckets"].items():
        entries = [e for e in plan_data["entries"] if e["bucket"] == bucket]
        expected = {e["name"] for e in entries}
        prep = work / "prep" / bucket
        lock_path = prep / LOCK
        if not lock_path.is_file():
            problems.append(f"{bucket}: no prepared {LOCK}")
            continue
        lock = load_json(lock_path)
        if lock.get("version") != info["version"]:
            problems.append(
                f"{bucket}: prepared lock version {lock.get('version')} != installed {info['version']}"
            )
        locked = set(lock.get("skills", {}))
        dirs = {p.name for p in (prep / SKILLS).iterdir()} if (prep / SKILLS).is_dir() else set()
        problems += [f"{bucket}/{n}: unexpected lock entry" for n in sorted(locked - expected)]
        problems += [f"{bucket}/{n}: unexpected prepared dir" for n in sorted(dirs - expected)]
        problems += [f"{bucket}/{n}: no prepared lock entry" for n in sorted(expected - locked)]
        for entry in entries:
            problems += verify_entry(work, bucket, entry)
    return problems


def prepare(work: Path, skills_bin: str) -> int:
    plan_data = load_plan(work)
    if (work / "prep").exists():
        raise RefreshError(f"{work / 'prep'} exists; move it aside to prepare again")
    by_bucket: dict[str, list[dict]] = {b: [] for b in plan_data["buckets"]}
    for entry in plan_data["entries"]:
        by_bucket[entry["bucket"]].append(entry)
    # Entries in one bucket share its lock file, so only buckets run in parallel.
    with ThreadPoolExecutor(max_workers=8) as pool:
        runs = pool.map(lambda b: run_bucket(work, b, by_bucket[b], skills_bin), by_bucket)
        problems = [p for run in runs for p in run]
    problems += verify(work, plan_data)
    for line in problems:
        print(line, file=sys.stderr)
    if not problems:
        print(f"prepared {len(plan_data['entries'])} entries in {work / 'prep'}")
    return 1 if problems else 0


# changed


def pending(work: Path, vendor_root: Path) -> list[tuple[str, str]]:
    plan_data = load_plan(work)
    found = []
    for bucket in plan_data["buckets"]:
        installed = load_json(bucket_dir(vendor_root, bucket) / LOCK)["skills"]
        prepared = load_json(work / "prep" / bucket / LOCK)["skills"]
        for entry in plan_data["entries"]:
            name = entry["name"]
            if entry["bucket"] != bucket or name not in prepared:
                continue
            old = installed.get(name, {})
            new_hash = prepared[name].get("computedHash") != old.get("computedHash")
            if new_hash or entry["ref"] != old.get("ref"):
                found.append((bucket, name))
    return found


def changed(work: Path, vendor_root: Path) -> int:
    for bucket, name in pending(work, vendor_root):
        print(f"{bucket}\t{name}")
    return 0


# install


def install(
    work: Path,
    vendor_root: Path,
    bucket: str,
    preview: Path,
    base: Path,
    patches: list[str],
    skills: list[str],
) -> int:
    plan_data = load_plan(work)
    if bucket not in plan_data["buckets"]:
        raise RefreshError(f"{bucket}: not a planned bucket")
    lock_path = bucket_dir(vendor_root, bucket) / LOCK
    lock = read_lock(lock_path)
    prepared = load_json(work / "prep" / bucket / LOCK)
    if prepared.get("version") != lock.get("version"):
        raise RefreshError(
            f"{bucket}: prepared lock version {prepared.get('version')} != installed {lock.get('version')}"
        )
    planned = {e["name"]: e for e in plan_data["entries"] if e["bucket"] == bucket}

    problems = []
    for name in skills:
        installed = bucket_dir(vendor_root, bucket) / SKILLS / name
        baseline = bucket_dir(base, bucket) / SKILLS / name
        reviewed = bucket_dir(preview, bucket) / SKILLS / name
        if name not in lock["skills"] or name not in planned:
            problems.append(f"{name}: not in {lock_path} or the plan; use add for a new skill")
        if name not in prepared["skills"]:
            problems.append(f"{name}: no prepared lock entry")
        if not reviewed.is_dir():
            problems.append(f"{name}: no reviewed copy {reviewed}")
        if not installed.is_dir() or not baseline.is_dir():
            problems.append(f"{name}: missing {installed} or baseline {baseline}")
        elif tree(installed, LOCAL_NOISE) != tree(baseline, LOCAL_NOISE):
            problems.append(f"{name}: installed copy differs from baseline {baseline}")
    for patch in patches:
        if (
            not (preview / "patches" / patch).is_dir()
            and not (vendor_root / "patches" / patch).is_dir()
        ):
            problems.append(f"patch {patch}: in neither the preview nor the vendor tree")
    if problems:
        raise RefreshError("\n".join(problems))

    for name in skills:
        entry = lock["skills"][name]
        entry["computedHash"] = prepared["skills"][name]["computedHash"]
        if "ref" in entry and planned[name]["ref"]:
            entry["ref"] = planned[name]["ref"]
    lock["skills"] = dict(sorted(lock["skills"].items()))

    (work / "replaced").mkdir(exist_ok=True)
    aside = Path(tempfile.mkdtemp(prefix=f"{bucket}.", dir=work / "replaced"))
    rels = [bucket_dir(Path(), bucket) / SKILLS / name for name in skills]
    rels += [Path("patches") / patch for patch in patches]
    for rel in rels:
        current, reviewed = vendor_root / rel, preview / rel
        if current.exists():
            (aside / rel).parent.mkdir(parents=True, exist_ok=True)
            shutil.move(current, aside / rel)
        if reviewed.is_dir():
            shutil.copytree(reviewed, current, symlinks=True)
    lock_path.write_text(lock_text(lock), encoding="utf-8")
    print(f"installed {bucket}: {' '.join(skills)}; replaced copies in {aside}")
    return 0


# add


def add(work: Path, vendor_root: Path, bucket: str, source: str, skill_path: str, name: str) -> int:
    lock_path = bucket_dir(vendor_root, bucket) / LOCK
    lock = read_lock(lock_path)
    prepared_root = work / "add" / bucket
    prepared = load_json(prepared_root / LOCK)
    payload = prepared_root / SKILLS / name
    dest = bucket_dir(vendor_root, bucket) / SKILLS / name
    problems = []
    if name in lock["skills"] or dest.exists():
        problems.append(f"{name}: already in {lock_path} or at {dest}")
    if name not in prepared.get("skills", {}) or not payload.is_dir():
        problems.append(f"{name}: not prepared in {prepared_root}")
    if prepared.get("version") != lock.get("version"):
        problems.append(
            f"{bucket}: prepared lock version {prepared.get('version')} != installed {lock.get('version')}"
        )
    if PurePosixPath(skill_path).name != "SKILL.md":
        problems.append(f"{skill_path}: --skill-path must end in SKILL.md")
    if problems:
        raise RefreshError("\n".join(problems))
    lock["skills"][name] = {
        "source": source,
        "sourceType": "github",
        "skillPath": skill_path,
        "computedHash": prepared["skills"][name]["computedHash"],
    }
    lock["skills"] = dict(sorted(lock["skills"].items()))
    shutil.copytree(payload, dest, symlinks=True)
    lock_path.write_text(lock_text(lock), encoding="utf-8")
    print(f"added {bucket}/{name}")
    return 0


# CLI


# finish


def finish(work: Path, vendor_root: Path) -> int:
    held = pending(work, vendor_root)
    if held:
        names = " ".join(f"{bucket}/{name}" for bucket, name in held)
        raise RefreshError(f"kept {work / 'src'}; not installed: {names}")
    src = work / "src"
    if src.is_symlink():
        raise RefreshError(f"{src}: refusing to follow a symlink")
    if src.exists():
        shutil.rmtree(src)
        print(f"removed {src}")
    return 0


def parse_ref(value: str) -> tuple[str, str]:
    source, sep, tag = value.partition("=")
    if not sep or not source or not tag:
        raise argparse.ArgumentTypeError("expected SOURCE=TAG")
    return source, tag


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__.split("\n\n")[0],
        epilog=__doc__.split("\n\n", 2)[2],
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("plan")
    p.add_argument("vendor_root", type=Path)
    p.add_argument("work", type=Path)
    p.add_argument("--ref", action="append", type=parse_ref, default=[])
    p = sub.add_parser("snapshot")
    p.add_argument("vendor_root", type=Path)
    p.add_argument("work", type=Path)
    p.add_argument("--stdin", action="store_true")
    p = sub.add_parser("fetch")
    p.add_argument("work", type=Path)
    p.add_argument("--url-base", default="https://github.com/")
    p = sub.add_parser("prepare")
    p.add_argument("work", type=Path)
    p.add_argument("--skills-bin", required=True)
    p = sub.add_parser("changed")
    p.add_argument("work", type=Path)
    p.add_argument("vendor_root", type=Path)
    p = sub.add_parser("install")
    p.add_argument("work", type=Path)
    p.add_argument("vendor_root", type=Path)
    p.add_argument("--bucket", required=True)
    p.add_argument("--preview", type=Path, required=True)
    p.add_argument("--base", type=Path)
    p.add_argument("--patch", action="append", default=[])
    p.add_argument("skills", nargs="+")
    p = sub.add_parser("add")
    p.add_argument("work", type=Path)
    p.add_argument("vendor_root", type=Path)
    p.add_argument("--bucket", required=True)
    p.add_argument("--source", required=True)
    p.add_argument("--skill-path", required=True)
    p.add_argument("name")
    p = sub.add_parser("finish")
    p.add_argument("work", type=Path)
    p.add_argument("vendor_root", type=Path)
    args = parser.parse_args(argv)

    try:
        if args.cmd == "plan":
            return plan(args.vendor_root, args.work, dict(args.ref))
        if args.cmd == "snapshot":
            listed = None
            if args.stdin:
                listed = [os.fsdecode(p) for p in sys.stdin.buffer.read().split(b"\0") if p]
            return snapshot(args.vendor_root, args.work, listed)
        if args.cmd == "fetch":
            return fetch(args.work, args.url_base)
        if args.cmd == "prepare":
            return prepare(args.work, args.skills_bin)
        if args.cmd == "changed":
            return changed(args.work, args.vendor_root)
        if args.cmd == "finish":
            return finish(args.work, args.vendor_root)
        if args.cmd == "install":
            base = args.base or args.work / "base"
            return install(
                args.work,
                args.vendor_root,
                args.bucket,
                args.preview,
                base,
                args.patch,
                args.skills,
            )
        return add(
            args.work, args.vendor_root, args.bucket, args.source, args.skill_path, args.name
        )
    except RefreshError as err:
        print(err, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
