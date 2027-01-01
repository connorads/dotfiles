import hashlib
import importlib.util
import inspect
import io
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "refresh.py"


def load_module():
    spec = importlib.util.spec_from_file_location("refresh", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


rf = load_module()


# The fake skills CLI and the tests share this hash, so a fixture can record
# the hash an unchanged upstream skill would produce.
def tree_hash(root: Path) -> str:
    h = hashlib.sha256()
    for p in sorted(root.rglob("*")):
        if p.is_file():
            h.update(p.relative_to(root).as_posix().encode())
            h.update(p.read_bytes())
    return h.hexdigest()


HASH_SRC = inspect.getsource(tree_hash)

FAKE_SKILLS = f"""#!{sys.executable}
import hashlib, json, os, shutil, sys
from pathlib import Path
{HASH_SRC}
args = sys.argv[1:]
assert args[0] == "add" and "--copy" in args and "-y" in args, args
if os.environ.get("DISABLE_TELEMETRY") != "1" or os.environ.get("DO_NOT_TRACK") != "1":
    sys.exit("telemetry not disabled")
src, name = Path(args[1]), args[args.index("--skill") + 1]
if os.environ.get("FAKE_FAIL") == name:
    sys.exit("upstream exploded")
dest = Path(".agents/skills") / name
shutil.copytree(src, dest, ignore=shutil.ignore_patterns(
    "metadata.json", ".git", "__pycache__", "__pypackages__"))
if os.environ.get("FAKE_DROP"):
    (dest / os.environ["FAKE_DROP"]).unlink()
if os.environ.get("FAKE_EXTRA"):
    (dest / os.environ["FAKE_EXTRA"]).write_text("extra\\n")
lock_path = Path("skills-lock.json")
version = int(os.environ.get("FAKE_LOCK_VERSION", "2"))
lock = json.loads(lock_path.read_text()) if lock_path.exists() else {{"version": version, "skills": {{}}}}
lock["skills"][name] = {{"source": str(src), "sourceType": "local",
                        "computedHash": tree_hash(dest), "installMode": "copy"}}
lock["skills"] = dict(sorted(lock["skills"].items()))
lock_path.write_text(json.dumps(lock, indent=2) + "\\n")
"""


def write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)


def dump(data) -> str:
    return json.dumps(data, indent=2, ensure_ascii=False) + "\n"


def lock_entry(source, skill_path, computed="0" * 64, ref=None):
    entry = {"source": source}
    if ref:
        entry["ref"] = ref
    entry |= {"sourceType": "github", "skillPath": skill_path, "computedHash": computed}
    return entry


def make_vendor(root: Path, buckets: dict[str, dict[str, dict]]) -> Path:
    """Write a vendor tree: one lock per bucket and a SKILL.md per entry."""
    vendor = root / "vendor"
    for bucket, skills in buckets.items():
        base = vendor if bucket == "_root" else vendor / bucket
        write(base / "skills-lock.json", dump({"version": 2, "skills": skills}))
        for name in skills:
            write(base / ".agents/skills" / name / "SKILL.md", f"# {name}\n")
    return vendor


def snapshot_bytes(root: Path) -> dict[str, bytes]:
    return {
        p.relative_to(root).as_posix(): p.read_bytes()
        for p in sorted(root.rglob("*"))
        if p.is_file()
    }


@pytest.fixture(autouse=True)
def hermetic_git(monkeypatch):
    monkeypatch.setenv("GIT_CONFIG_GLOBAL", os.devnull)
    monkeypatch.setenv("GIT_CONFIG_NOSYSTEM", "1")


def git(*args, cwd: Path) -> str:
    cmd = ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args]
    return subprocess.run(cmd, cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


@pytest.fixture
def remote(tmp_path):
    """Bare repo acme/skills: tag v1 has the old alpha, main has the new one."""
    up = tmp_path / "up"
    write(up / "skills/alpha/SKILL.md", "# alpha v1\n")
    write(up / "skills/alpha/ref.md", "reference\n")
    write(up / "skills/beta/SKILL.md", "# beta\n")
    git("init", "-q", "-b", "main", ".", cwd=up)
    git("add", ".", cwd=up)
    git("commit", "-qm", "one", cwd=up)
    git("tag", "v1", cwd=up)
    v1 = git("rev-parse", "HEAD", cwd=up)
    write(up / "skills/alpha/SKILL.md", "# alpha v2\n")
    git("commit", "-qam", "two", cwd=up)
    head = git("rev-parse", "HEAD", cwd=up)
    bare = tmp_path / "remote"
    (bare / "acme").mkdir(parents=True)
    git("clone", "-q", "--bare", str(up), str(bare / "acme/skills"), cwd=tmp_path)
    return {"url": f"file://{bare}/", "v1": v1, "head": head, "up": up}


@pytest.fixture
def skills_bin(tmp_path):
    path = tmp_path / "bin/skills"
    write(path, FAKE_SKILLS)
    path.chmod(0o755)
    return path


# plan


def test_plan_groups_entries_by_source_and_ref_and_names_buckets(tmp_path):
    vendor = make_vendor(
        tmp_path,
        {
            "_root": {
                "alpha": lock_entry("acme/skills", "skills/alpha/SKILL.md"),
                "tool": lock_entry("acme/tools", "SKILL.md", ref="v1"),
            },
            "demo": {
                "beta": lock_entry("acme/skills", "skills/beta/SKILL.md"),
                "tool2": lock_entry("acme/tools", "x/SKILL.md", ref="v1"),
            },
        },
    )
    write(vendor / "manual/skills-lock.json", dump({"version": 2, "skills": {"m": {}}}))
    write(
        vendor / "demo/.agents/skills/beta/skills-lock.json",
        dump({"version": 2, "skills": {"nested": {}}}),
    )
    work = tmp_path / "work"
    assert rf.main(["plan", str(vendor), str(work)]) == 0
    plan = json.loads((work / "plan.json").read_text())
    assert plan["buckets"] == {"_root": {"version": 2}, "demo": {"version": 2}}
    assert [(e["bucket"], e["name"], e["checkout"]) for e in plan["entries"]] == [
        ("_root", "alpha", "acme__skills"),
        ("_root", "tool", "acme__tools@v1"),
        ("demo", "beta", "acme__skills"),
        ("demo", "tool2", "acme__tools@v1"),
    ]
    assert plan["groups"] == [
        {"source": "acme/skills", "ref": None, "checkout": "acme__skills"},
        {"source": "acme/tools", "ref": "v1", "checkout": "acme__tools@v1"},
    ]


def test_plan_ref_override_moves_only_tag_pinned_entries(tmp_path, capsys):
    vendor = make_vendor(
        tmp_path,
        {
            "_root": {
                "tool": lock_entry("acme/tools", "SKILL.md", ref="v1"),
                "free": lock_entry("acme/skills", "skills/free/SKILL.md"),
            }
        },
    )
    work = tmp_path / "work"
    args = ["plan", str(vendor), str(work), "--ref", "acme/tools=v2"]
    assert rf.main(args) == 0
    plan = json.loads((work / "plan.json").read_text())
    assert {e["name"]: e["ref"] for e in plan["entries"]} == {"free": None, "tool": "v2"}

    assert rf.main(["plan", str(vendor), str(work), "--ref", "acme/skills=v9"]) == 1
    assert "acme/skills" in capsys.readouterr().err


# fetch


def test_fetch_clones_tag_and_branch_and_reports_a_failed_clone(tmp_path, remote, capsys):
    vendor = make_vendor(
        tmp_path,
        {
            "_root": {
                "alpha": lock_entry("acme/skills", "skills/alpha/SKILL.md"),
                "old": lock_entry("acme/skills", "skills/alpha/SKILL.md", ref="v1"),
                "ghost": lock_entry("acme/missing", "SKILL.md"),
            }
        },
    )
    work = tmp_path / "work"
    rf.main(["plan", str(vendor), str(work)])
    assert rf.main(["fetch", str(work), "--url-base", remote["url"]]) == 1
    revs = json.loads((work / "revs.json").read_text())
    assert revs == {"acme__skills": remote["head"], "acme__skills@v1": remote["v1"]}
    assert (work / "src/acme__skills@v1/skills/alpha/SKILL.md").read_text() == "# alpha v1\n"
    assert "acme/missing" in capsys.readouterr().err


# prepare and changed


def fetched_work(tmp_path, remote, skills: dict[str, dict]) -> tuple[Path, Path]:
    vendor = make_vendor(tmp_path, {"_root": skills})
    work = tmp_path / "work"
    assert rf.main(["plan", str(vendor), str(work)]) == 0
    assert rf.main(["fetch", str(work), "--url-base", remote["url"]]) == 0
    return vendor, work


def test_prepare_verifies_and_changed_lists_only_new_hashes(tmp_path, remote, skills_bin, capsys):
    beta_hash = tree_hash(remote["up"] / "skills/beta")
    vendor, work = fetched_work(
        tmp_path,
        remote,
        {
            "alpha": lock_entry("acme/skills", "skills/alpha/SKILL.md"),
            "beta": lock_entry("acme/skills", "skills/beta/SKILL.md", beta_hash),
        },
    )
    assert rf.main(["prepare", str(work), "--skills-bin", str(skills_bin)]) == 0
    assert (work / "prep/_root/.agents/skills/alpha/ref.md").is_file()
    capsys.readouterr()
    assert rf.main(["changed", str(work), str(vendor)]) == 0
    assert capsys.readouterr().out == "_root\talpha\n"


@pytest.mark.parametrize(
    ("env", "expected"),
    [
        ({"FAKE_DROP": "ref.md"}, "_root/alpha: missing ref.md"),
        ({"FAKE_EXTRA": "notes.md"}, "_root/alpha: unexpected notes.md"),
        ({"FAKE_LOCK_VERSION": "3"}, "_root: prepared lock version 3 != installed 2"),
        ({"FAKE_FAIL": "alpha"}, "upstream exploded"),
    ],
)
def test_prepare_reports_each_problem(
    tmp_path, remote, skills_bin, monkeypatch, capsys, env, expected
):
    _, work = fetched_work(
        tmp_path, remote, {"alpha": lock_entry("acme/skills", "skills/alpha/SKILL.md")}
    )
    for key, value in env.items():
        monkeypatch.setenv(key, value)
    assert rf.main(["prepare", str(work), "--skills-bin", str(skills_bin)]) == 1
    assert expected in capsys.readouterr().err


def test_prepare_refuses_a_symlink_escaping_the_checkout(tmp_path, skills_bin, capsys):
    vendor = make_vendor(
        tmp_path, {"_root": {"alpha": lock_entry("acme/skills", "alpha/SKILL.md")}}
    )
    work = tmp_path / "work"
    rf.main(["plan", str(vendor), str(work)])
    write(tmp_path / "secret.txt", "secret\n")
    skill = work / "src/acme__skills/alpha"
    write(skill / "SKILL.md", "# alpha\n")
    (skill / "leak.txt").symlink_to(tmp_path / "secret.txt")
    assert rf.main(["prepare", str(work), "--skills-bin", str(skills_bin)]) == 1
    assert "_root/alpha: symlink leak.txt escapes the checkout" in capsys.readouterr().err


def test_prepare_follows_symlinks_inside_the_checkout(tmp_path, skills_bin):
    vendor = make_vendor(
        tmp_path, {"_root": {"alpha": lock_entry("acme/skills", "alpha/SKILL.md")}}
    )
    work = tmp_path / "work"
    rf.main(["plan", str(vendor), str(work)])
    checkout = work / "src/acme__skills"
    write(checkout / "shared/guide.md", "guide\n")
    write(checkout / "alpha/SKILL.md", "# alpha\n")
    write(checkout / "alpha/metadata.json", "{}\n")
    (checkout / "alpha/guide.md").symlink_to("../shared/guide.md")
    assert rf.main(["prepare", str(work), "--skills-bin", str(skills_bin)]) == 0


# install


def install_fixture(tmp_path, ref_override: bool = True):
    """Vendor with `tool` (pinned v1) and `keep`; a prepared lock and a preview."""
    vendor = make_vendor(
        tmp_path,
        {
            "demo": {
                "keep": lock_entry("acme/tools", "keep/SKILL.md", "a" * 64),
                "tool": lock_entry("acme/tools", "tool/SKILL.md", "b" * 64, ref="v1"),
            }
        },
    )
    write(vendor / "patches/tool-policy/patch.json", "old policy\n")
    write(vendor / "patches/tool-dropped/patch.json", "dropped\n")
    write(vendor / "patches/other/patch.json", "untouched\n")
    work = tmp_path / "work"
    extra = ["--ref", "acme/tools=v2"] if ref_override else []
    assert rf.main(["plan", str(vendor), str(work), *extra]) == 0
    assert rf.main(["snapshot", str(vendor), str(work)]) == 0
    prepared = {"version": 2, "skills": {"tool": {"computedHash": "c" * 64}}}
    write(work / "prep/demo/skills-lock.json", dump(prepared))
    preview = tmp_path / "preview"
    write(preview / "demo/.agents/skills/tool/SKILL.md", "# tool v2\n")
    write(preview / "patches/tool-policy/patch.json", "new policy\n")
    return vendor, work, preview


def install_args(vendor, work, preview, *extra):
    return [
        "install", str(work), str(vendor), "--bucket", "demo", "--preview", str(preview),
        "--patch", "tool-policy", "--patch", "tool-dropped", *extra, "tool",
    ]  # fmt: skip


def test_install_refuses_a_drifted_installed_skill_and_changes_nothing(tmp_path, capsys):
    vendor, work, preview = install_fixture(tmp_path)
    write(vendor / "demo/.agents/skills/tool/local-edit.md", "uncommitted\n")
    write(vendor / "demo/.agents/skills/tool/.claude/noise", "ignored\n")
    before = snapshot_bytes(vendor)
    assert rf.main(install_args(vendor, work, preview)) == 1
    assert "tool: installed copy differs from baseline" in capsys.readouterr().err
    assert snapshot_bytes(vendor) == before
    assert not (work / "replaced").exists()


def test_install_refuses_an_unknown_patch_before_copying_anything(tmp_path, capsys):
    vendor, work, preview = install_fixture(tmp_path)
    before = snapshot_bytes(vendor)
    assert rf.main(install_args(vendor, work, preview, "--patch", "nowhere")) == 1
    assert "nowhere" in capsys.readouterr().err
    assert snapshot_bytes(vendor) == before


def test_install_refuses_a_lock_that_does_not_round_trip(tmp_path, capsys):
    vendor, work, preview = install_fixture(tmp_path)
    lock_path = vendor / "demo/skills-lock.json"
    lock_path.write_text(json.dumps(json.loads(lock_path.read_text())))
    assert rf.main(install_args(vendor, work, preview)) == 1
    assert "round-trip" in capsys.readouterr().err


def test_install_copies_payload_patches_and_only_the_hash_and_ref(tmp_path):
    vendor, work, preview = install_fixture(tmp_path)
    write(vendor / "demo/.agents/skills/tool/.claude/noise", "ignored\n")
    lock_path = vendor / "demo/skills-lock.json"
    old_lock = json.loads(lock_path.read_text())
    assert rf.main(install_args(vendor, work, preview)) == 0

    skills = vendor / "demo/.agents/skills"
    assert snapshot_bytes(skills / "tool") == {"SKILL.md": b"# tool v2\n"}
    assert (skills / "keep/SKILL.md").read_text() == "# keep\n"
    patches = vendor / "patches"
    assert (patches / "tool-policy/patch.json").read_text() == "new policy\n"
    assert not (patches / "tool-dropped").exists()
    assert (patches / "other/patch.json").read_text() == "untouched\n"

    (aside,) = (work / "replaced").iterdir()
    assert (aside / "demo/.agents/skills/tool/SKILL.md").read_text() == "# tool\n"
    assert (aside / "patches/tool-policy/patch.json").read_text() == "old policy\n"
    assert (aside / "patches/tool-dropped/patch.json").read_text() == "dropped\n"

    raw = lock_path.read_text()
    new_lock = json.loads(raw)
    assert raw == dump(new_lock)
    old_lock["skills"]["tool"] |= {"ref": "v2", "computedHash": "c" * 64}
    assert new_lock == old_lock
    assert list(new_lock["skills"]["tool"]) == [
        "source", "ref", "sourceType", "skillPath", "computedHash",
    ]  # fmt: skip


# add


def add_fixture(tmp_path):
    vendor = make_vendor(tmp_path, {"demo": {"keep": lock_entry("acme/tools", "keep/SKILL.md")}})
    work = tmp_path / "work"
    prepared = work / "add/demo"
    write(prepared / ".agents/skills/fresh/SKILL.md", "# fresh\n")
    write(prepared / ".agents/skills/keep/SKILL.md", "# keep v2\n")
    lock = {"version": 2, "skills": {n: {"computedHash": "d" * 64} for n in ("fresh", "keep")}}
    write(prepared / "skills-lock.json", dump(lock))
    return vendor, work


def add_args(vendor, work, name):
    return [
        "add", str(work), str(vendor), "--bucket", "demo", "--source", "acme/tools",
        "--skill-path", f"skills/{name}/SKILL.md", name,
    ]  # fmt: skip


def test_add_inserts_a_github_entry_and_copies_the_payload(tmp_path):
    vendor, work = add_fixture(tmp_path)
    assert rf.main(add_args(vendor, work, "fresh")) == 0
    assert (vendor / "demo/.agents/skills/fresh/SKILL.md").read_text() == "# fresh\n"
    raw = (vendor / "demo/skills-lock.json").read_text()
    lock = json.loads(raw)
    assert raw == dump(lock)
    assert list(lock["skills"]) == ["fresh", "keep"]
    assert list(lock["skills"]["fresh"].items()) == [
        ("source", "acme/tools"),
        ("sourceType", "github"),
        ("skillPath", "skills/fresh/SKILL.md"),
        ("computedHash", "d" * 64),
    ]


def test_add_refuses_an_existing_name(tmp_path, capsys):
    vendor, work = add_fixture(tmp_path)
    before = snapshot_bytes(vendor)
    assert rf.main(add_args(vendor, work, "keep")) == 1
    assert "keep: already" in capsys.readouterr().err
    assert snapshot_bytes(vendor) == before


# snapshot


def test_snapshot_without_a_list_skips_manual_and_local_noise(tmp_path):
    vendor = make_vendor(tmp_path, {"_root": {"a": lock_entry("x/y", "SKILL.md")}})
    write(vendor / "manual/m/SKILL.md", "# m\n")
    write(vendor / ".agents/skills/a/.claude/x", "noise\n")
    write(vendor / ".agents/skills/a/__pycache__/x.pyc", "noise\n")
    work = tmp_path / "work"
    assert rf.main(["snapshot", str(vendor), str(work)]) == 0
    assert sorted(snapshot_bytes(work / "base")) == [
        ".agents/skills/a/SKILL.md",
        "skills-lock.json",
    ]


def test_snapshot_copies_only_listed_paths_relative_to_cwd(tmp_path, monkeypatch):
    vendor = make_vendor(tmp_path, {"_root": {"a": lock_entry("x/y", "SKILL.md")}})
    write(vendor / ".agents/skills/a/untracked.md", "local\n")
    shutil.copy(vendor / "skills-lock.json", tmp_path / "outside.json")
    monkeypatch.chdir(tmp_path)
    listed = b"vendor/skills-lock.json\0vendor/.agents/skills/a/SKILL.md\0"
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(listed)))
    work = tmp_path / "work"
    assert rf.main(["snapshot", str(vendor), str(work), "--stdin"]) == 0
    assert sorted(snapshot_bytes(work / "base")) == [
        ".agents/skills/a/SKILL.md",
        "skills-lock.json",
    ]


# finish


def prepared_work(tmp_path, remote, skills_bin):
    vendor, work = fetched_work(
        tmp_path, remote, {"alpha": lock_entry("acme/skills", "skills/alpha/SKILL.md")}
    )
    assert rf.main(["prepare", str(work), "--skills-bin", str(skills_bin)]) == 0
    return vendor, work


def test_finish_keeps_every_checkout_while_an_update_is_held(tmp_path, remote, skills_bin, capsys):
    vendor, work = prepared_work(tmp_path, remote, skills_bin)
    capsys.readouterr()
    assert rf.main(["finish", str(work), str(vendor)]) == 1
    assert "_root/alpha" in capsys.readouterr().err
    assert (work / "src").is_dir()


def test_finish_removes_only_checkouts_once_every_update_is_installed(tmp_path, remote, skills_bin):
    vendor, work = prepared_work(tmp_path, remote, skills_bin)
    shutil.copy(work / "prep/_root/skills-lock.json", vendor / "skills-lock.json")
    assert rf.main(["finish", str(work), str(vendor)]) == 0
    assert not (work / "src").exists()
    assert (work / "plan.json").is_file()
    assert (work / "revs.json").is_file()
    assert (work / "prep").is_dir()
    assert rf.main(["finish", str(work), str(vendor)]) == 0


def test_finish_refuses_an_unprepared_or_symlinked_checkout_dir(tmp_path, remote, skills_bin):
    vendor, work = fetched_work(
        tmp_path, remote, {"alpha": lock_entry("acme/skills", "skills/alpha/SKILL.md")}
    )
    assert rf.main(["finish", str(work), str(vendor)]) == 1
    assert (work / "src").is_dir()
    assert rf.main(["prepare", str(work), "--skills-bin", str(skills_bin)]) == 0
    shutil.copy(work / "prep/_root/skills-lock.json", vendor / "skills-lock.json")
    (work / "src").rename(tmp_path / "elsewhere")
    (work / "src").symlink_to(tmp_path / "elsewhere")
    assert rf.main(["finish", str(work), str(vendor)]) == 1
    assert any((tmp_path / "elsewhere").iterdir())


def test_main_reports_errors_as_exit_codes(tmp_path, capsys):
    assert rf.main(["fetch", str(tmp_path / "nowhere")]) == 1
    assert "plan.json" in capsys.readouterr().err
