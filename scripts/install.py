#!/usr/bin/env python3
"""Tandem installer: verified Core archive, exact plugins and profile load check.

Distribution manifests install Core before plugins, with whole-profile/Core/skills
rollback and retained transaction copies. Legacy plugin-only manifests keep their
original CLI interface. See install.sh --help and docs/MANIFEST.md.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import tarfile
import shutil
import tempfile
from pathlib import Path

SLUG = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")
NPM_PACKAGE = re.compile(r"^@?[a-z0-9][a-z0-9._-]*(?:/[a-z0-9][a-z0-9._-]*)?$")
GITHUB_RELEASE = re.compile(
    r"^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+/releases/download/[^\s]+$")
REQUIRED_TOP = ("schema", "dshVersion", "updatedAt", "components")
REQUIRED_COMP = ("name", "package", "version", "artifact", "url", "sha256")
ADD_TIMEOUT = 1200
VERIFY_TIMEOUT = 600


def fail(msg: str) -> None:
    print(f"[错误] {msg}", file=sys.stderr)
    sys.exit(1)


def info(msg: str) -> None:
    print(msg, flush=True)


def slug_ok(s: str) -> bool:
    return bool(s) and bool(SLUG.match(s)) and ".." not in s


def ver_tuple(v: str):
    return tuple(int(x) for x in re.findall(r"\d+", v)[:3])


def run(cmd: list[str], env: dict, timeout: int) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, env=env, timeout=timeout)


def dsh_command(args) -> list[str]:
    """--dsh-bin 接受完整命令（含解释器），默认 DSH_BIN 环境变量或 PATH 上的 dsh。"""
    raw = args.dsh_bin or os.environ.get("DSH_BIN") or "dsh"
    return shlex.split(raw)


# ---------------------------------------------------------------- manifest


def load_manifest(path: Path) -> dict:
    try:
        m = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        fail(f"manifest 不是合法 JSON: {e}")
    if not isinstance(m, dict):
        fail("manifest 顶层必须是 JSON 对象")
    for k in REQUIRED_TOP:
        if k not in m:
            fail(f"manifest 缺少必填顶层字段: {k}")
    if m["schema"] not in ("hypo-dsh-manifest/v1", "tandem-manifest/v1"):
        fail(f"manifest.schema 必须是 hypo-dsh-manifest/v1，实际 {m['schema']!r}")
    if not str(m["dshVersion"]).strip():
        fail("manifest.dshVersion 不能为空")
    if not str(m["updatedAt"]).strip():
        fail("manifest.updatedAt 不能为空")
    comps = m["components"]
    if not isinstance(comps, list) or not comps:
        fail("components 必须是非空数组")
    seen_pkgs = set()
    for i, c in enumerate(comps):
        if not isinstance(c, dict):
            fail(f"components[{i}] 必须是对象")
        miss = [k for k in REQUIRED_COMP if not c.get(k)]
        if miss:
            fail(f"components[{i}] 缺字段: {', '.join(miss)}")
        if not slug_ok(c["name"]):
            fail(f"components[{i}].name 不是安全 slug: {c['name']!r}")
        if not NPM_PACKAGE.match(c["package"]) or ".." in c["package"]:
            fail(f"components[{i}].package 不是合法 npm 包名: {c['package']!r}")
        if not str(c["version"]).strip():
            fail(f"components[{i}].version 不能为空")
        if c["package"] in seen_pkgs:
            fail(f"components[{i}].package 重复: {c['package']}")
        seen_pkgs.add(c["package"])
        sha = c["sha256"]
        if len(sha) != 64 or any(ch not in "0123456789abcdef" for ch in sha.lower()):
            fail(f"components[{i}] ({c['name']}) sha256 不是 64 位十六进制")
        url = c["url"]
        if url.startswith("/") or url.startswith("./"):
            if not Path(url).is_file():
                fail(f"components[{i}] ({c['name']}) 本地产物不存在: {url}")
        elif not GITHUB_RELEASE.match(url):
            fail(f"components[{i}] ({c['name']}) url 只允许 GitHub Releases 地址或本地路径: {url}")
    return m


def detect_dsh_version(dsh_home: Path, explicit: str | None) -> str | None:
    if explicit:
        return explicit.strip() or None
    vf = dsh_home / "version"
    if vf.is_file():
        v = vf.read_text(encoding="utf-8").strip()
        if v:
            return v
    return None


def validate_version(v: str, what: str) -> str:
    v = v.strip().lstrip("v")
    v = re.sub(r"^(>=|<=|>|<|=|~|\^)\s*", "", v)
    if not v or not re.match(r"^\d+(\.\d+){0,3}", v):
        fail(f"{what} 版本字符串非法: {v!r}")
    return v


def check_dsh_version(m: dict, installed: str | None, allow_unknown: bool, dry: bool):
    installed = validate_version(installed, "已安装 DSH") if installed else None
    for c in m["components"]:
        req = str(c.get("dshVersion", m["dshVersion"]))
        if installed is None:
            if dry:
                print(f"[警告] 未检测到已安装 DSH 版本，跳过 {c['name']} 的版本要求 ({req})",
                      file=sys.stderr)
            elif allow_unknown:
                print(f"[警告] --allow-unknown-version：跳过 {c['name']} 的版本要求 ({req})",
                      file=sys.stderr)
            else:
                fail(f"无法检测已安装 DSH 版本（--dsh-version / <DSH_HOME>/version），"
                     f"不能验证 {c['name']} 的版本要求 ({req})；"
                     f"确要继续请加 --allow-unknown-version")
            continue
        want = ver_tuple(validate_version(req, f"{c['name']} dshVersion"))
        if ver_tuple(installed) < want:
            fail(f"{c['name']} 要求 DSH >= {req}，已安装版本 {installed} 不满足")


# ---------------------------------------------------------------- package checks


def verify_tgz(c: dict, tgz: Path):
    """sha256 + 包身份（包内 package.json 的 name/version 与 manifest 一致）。"""
    got = hashlib.sha256(tgz.read_bytes()).hexdigest()
    if got.lower() != c["sha256"].lower():
        fail(f"{c['name']}: sha256 不匹配 (期望 {c['sha256']}, 实际 {got})")
    inner = None
    try:
        with tarfile.open(tgz, "r:*") as tf:
            members = [m for m in tf.getmembers() if m.isfile()
                       and m.name.rstrip("/").endswith("package.json")]
            members.sort(key=lambda m: m.name.count("/"))
            if members:
                f = tf.extractfile(members[0])
                if f is not None:
                    inner = json.loads(f.read())
    except (tarfile.TarError, OSError, json.JSONDecodeError) as e:
        fail(f"{c['name']}: 构建包无法读取: {e}")
    if not isinstance(inner, dict) or not inner.get("name") or not inner.get("version"):
        fail(f"{c['name']}: 构建包内缺少可解析的 package.json（name/version）")
    if inner["name"] != c["package"] or str(inner["version"]) != str(c["version"]):
        fail(f"{c['name']}: 包身份不匹配：包内 {inner['name']}@{inner['version']}"
             f" != manifest {c['package']}@{c['version']}")
    info(f"[校验] {c['name']}: sha256 通过，身份 {c['package']}@{c['version']} 一致")


def audit_package(c: dict, audit_tool: Path, no_sensitive_terms: bool):
    env = dict(os.environ)
    cmd = [sys.executable, str(audit_tool), "--package", c["url"], "--quiet"]
    if no_sensitive_terms:
        cmd.append("--no-sensitive-terms")
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=600, env=env)
    except subprocess.TimeoutExpired:
        fail(f"{c['name']}: 最终包审核超时")
    info(p.stdout.rstrip())
    if p.returncode != 0:
        fail(f"{c['name']}: 最终包审核未通过（audit --package）")


# ---------------------------------------------------------------- dsh plugin ops


def dsh_plugin(dsh_bin: list[str], dsh_home: Path, profile: str, *args) -> subprocess.CompletedProcess:
    env = dict(os.environ, DSH_HOME=str(dsh_home))
    cmd = [*dsh_bin, "plugin", "--profile", profile, *args]
    info(f"[dsh] {' '.join(shlex.quote(x) for x in cmd)}")
    try:
        return run(cmd, env, ADD_TIMEOUT)
    except subprocess.TimeoutExpired:
        fail(f"命令超时（>{ADD_TIMEOUT}s）: {' '.join(cmd)}")


def dsh_dump_config(dsh_bin: list[str], dsh_home: Path, profile: str) -> subprocess.CompletedProcess:
    env = dict(os.environ, DSH_HOME=str(dsh_home))
    cmd = [*dsh_bin, "--profile", profile, "--dump-config"]
    try:
        return run(cmd, env, VERIFY_TIMEOUT)
    except subprocess.TimeoutExpired:
        fail(f"加载验收超时（>{VERIFY_TIMEOUT}s）: {' '.join(cmd)}")


def verify_load(dsh_bin, dsh_home: Path, profile: str, packages: list[str]):
    """真实验收：走 DSH 的配置组合（loadProfileDirectory→node_modules→patch 合成）。"""
    p = dsh_dump_config(dsh_bin, dsh_home, profile)
    if p.returncode != 0:
        fail(f"加载验收失败（--dump-config 退出码 {p.returncode}）: {p.stderr.strip()[:300]}")
    if "skipping profile bundle" in (p.stdout + p.stderr).lower():
        fail("加载验收失败：Core 跳过了 profile bundle")
    missing = [pkg for pkg in packages if pkg not in p.stdout]
    if missing:
        fail(f"加载验收失败：以下包未出现在组合结果中: {', '.join(missing)}")
    info(f"[验收] --dump-config 加载成功，{len(packages)} 个包均出现在组合结果中")


# ---------------------------------------------------------------- main


def main():
    ap = argparse.ArgumentParser(description="Tandem legacy plugin installer")
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--dsh-home", default=os.environ.get("DSH_HOME", "~/.dsh"))
    ap.add_argument("--profile", default="default")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--replace", action="store_true",
                    help="允许覆盖已安装组件（由 DSH 的 pnpm 事务完成替换）")
    ap.add_argument("--dsh-version", default=None, help="显式提供已安装 DSH 版本")
    ap.add_argument("--allow-unknown-version", action="store_true",
                    help="检测不到已安装 DSH 版本时放行（默认拒绝）")
    ap.add_argument("--dsh-bin", default=None,
                    help="DSH CLI 命令（可含解释器，如 'node /path/bin.js'）；默认 DSH_BIN 或 PATH 上的 dsh")
    ap.add_argument("--audit", action="store_true",
                    help="安装前对每个 tgz 运行 audit --package 审核")
    ap.add_argument("--no-sensitive-terms", action="store_true",
                    help="--audit 时敏感词清单缺失不判失败")
    ap.add_argument("--skip-verify", action="store_true", help="跳过安装后的加载验收")
    args = ap.parse_args()

    mpath = Path(args.manifest)
    if not mpath.is_file():
        fail(f"清单不存在: {mpath}")
    m = load_manifest(mpath)
    dsh_home = Path(args.dsh_home).expanduser()
    if not slug_ok(args.profile):
        fail(f"--profile 不是安全 slug: {args.profile!r}")
    dsh_bin = dsh_command(args)
    installed = detect_dsh_version(dsh_home, args.dsh_version)

    if args.dry_run:
        # 完全不写盘（包括临时文件与 dsh 命令）
        check_dsh_version(m, installed, args.allow_unknown_version, dry=True)
        info(f"[dry-run] 目标: DSH_HOME={dsh_home} profile={args.profile} 共 {len(m['components'])} 个组件")
        for c in m["components"]:
            info(f"[dry-run] {c['name']} ({c['package']}@{c['version']}): 校验 sha256 与包身份 -> "
                 f"{'审核 -> ' if args.audit else ''}{'替换安装 -> ' if args.replace else '安装 -> '}"
                 f"{' '.join(shlex.quote(x) for x in dsh_bin)} plugin --profile {args.profile} add --save-exact {c['url']}")
        info("[dry-run] 全部动作预演通过，未写入任何文件")
        return

    check_dsh_version(m, installed, args.allow_unknown_version, dry=False)

    # 1) 全部组件校验（sha256 + 身份）与可选审核——动手之前完成
    for c in m["components"]:
        verify_tgz(c, Path(c["url"]))
        if args.audit:
            audit_package(c, Path(__file__).resolve().parent.parent / "tools/audit/audit.py",
                          args.no_sensitive_terms)

    # 2) 冲突预检：profile package.json 损坏即停止；已安装组件要求 --replace
    profile_dir = dsh_home / "profiles" / args.profile
    profile_pj = profile_dir / "package.json"
    existing_deps: dict = {}
    if profile_pj.exists():
        try:
            data = json.loads(profile_pj.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                raise ValueError("顶层不是 JSON 对象")
        except (OSError, json.JSONDecodeError, ValueError) as e:
            fail(f"profile 配置存在但无法解析，停止安装（不覆盖）: {profile_pj}: {e}")
        existing_deps = data.get("dependencies") or {}
    conflicts = [c for c in m["components"] if c["package"] in existing_deps]
    if conflicts and not args.replace:
        fail("以下组件已安装，覆盖需要显式 --replace: "
             + ", ".join(f"{c['package']} (现有 {existing_deps[c['package']]})" for c in conflicts))

    # 3) 逐组件调用 DSH 自己的安装命令；失败回滚已成功的
    installed_ok: list[str] = []
    for c in m["components"]:
        if conflicts and c["package"] in existing_deps:
            info(f"[替换] 移除旧版本 {c['package']}")
            rm = dsh_plugin(dsh_bin, dsh_home, args.profile, "remove", c["package"])
            if rm.returncode != 0 and c["package"] in existing_deps:
                fail(f"移除旧版本 {c['package']} 失败: {rm.stderr.strip()[:300]}")
        p = dsh_plugin(dsh_bin, dsh_home, args.profile,
                       "add", "--save-exact", str(Path(c["url"]).resolve()))
        if p.returncode != 0:
            print(p.stdout, file=sys.stderr)
            print(p.stderr, file=sys.stderr)
            rolled = []
            for pkg in reversed(installed_ok):
                r = dsh_plugin(dsh_bin, dsh_home, args.profile, "remove", pkg)
                rolled.append(f"{pkg}({'已回滚' if r.returncode == 0 else '回滚失败，需手动处理'})")
            fail(f"{c['name']}: DSH 插件安装失败，已中止。已安装组件处理: "
                 + ("; ".join(rolled) if rolled else "无（本组件是第一个）"))
        installed_ok.append(c["package"])
        info(f"[安装] {c['package']}@{c['version']} 完成")

    # 4) 真实加载验收
    if not args.skip_verify:
        verify_load(dsh_bin, dsh_home, args.profile, installed_ok)
    info("安装完成")


def download(url: str, target: Path) -> None:
    """Download HTTPS resources with the user's curl or wget."""
    if not url.startswith("https://") or any(ch.isspace() for ch in url):
        fail("下载地址必须为 HTTPS URL")
    if shutil.which("curl"):
        cmd = ["curl", "--fail", "--location", "--proto", "=https", "--proto-redir", "=https",
               "--retry", "3", "--connect-timeout", "30", "--output", str(target), url]
    elif shutil.which("wget"):
        cmd = ["wget", "--https-only", "--tries=3", "--timeout=30", "-O", str(target), url]
    else:
        fail("请安装 curl 或 wget")
    subprocess.run(cmd, check=True, timeout=1200)


def distribution_manifest(path: Path) -> dict:
    try:
        m = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        fail(f"manifest 不是合法 JSON: {exc}")
    if not isinstance(m, dict) or m.get("schema") not in ("tandem-manifest/v1", "hypo-dsh-manifest/v1"):
        fail("manifest.schema 必须为 tandem-manifest/v1")
    for key in REQUIRED_TOP:
        if not m.get(key):
            fail(f"manifest 缺少字段: {key}")
    if not isinstance(m["components"], list) or not m["components"]:
        fail("components 必须为非空数组")
    names, packages, filenames = set(), set(), set()
    cores = []
    for c in m["components"]:
        if not isinstance(c, dict):
            fail("component 必须为对象")
        for key in REQUIRED_COMP:
            if not isinstance(c.get(key), str) or not c[key].strip():
                fail(f"component 缺少字符串字段: {key}")
        if not slug_ok(c["name"]) or c["name"] in names:
            fail("component name 非法或重复")
        names.add(c["name"])
        if not NPM_PACKAGE.fullmatch(c["package"]) or c["package"] in packages:
            fail("component package 非法或重复")
        packages.add(c["package"])
        if (not slug_ok(c["artifact"]) or not c["artifact"].endswith((".tgz", ".tar.gz"))
                or c["artifact"] in filenames):
            fail("artifact 必须为唯一、安全的 tgz/tar.gz 文件名")
        filenames.add(c["artifact"])
        if not re.fullmatch(r"[0-9a-fA-F]{64}", c["sha256"]):
            fail("sha256 必须为 64 位十六进制")
        if not GITHUB_RELEASE.fullmatch(c["url"]):
            fail("组件 URL 必须为 GitHub Releases HTTPS 地址")
        validate_version(c["version"], "组件")
        if c.get("kind") == "core":
            cores.append(c)
            if not slug_ok(c.get("root", "")):
                fail("Core root 必须为安全的顶层目录名")
            for field in ("install", "cli"):
                value = c.get(field)
                if field == "install":
                    valid = isinstance(value, list) and all(isinstance(cmd, list) and cmd and
                        all(isinstance(x, str) and x for x in cmd) for cmd in value)
                else:
                    valid = isinstance(value, list) and bool(value) and all(isinstance(x, str) and x for x in value)
                if not valid:
                    fail(f"Core {field} 必须为 argv 数组（install 为命令数组列表）")
    if len(cores) != 1:
        fail("发行清单必须包含且仅包含一个 kind=core 组件")
    return m


def unpack_core(archive: Path, dest: Path, root: str) -> Path:
    """Extract only regular files/directories under the declared root, with budgets."""
    with tarfile.open(archive, "r:gz") as tf:
        members = tf.getmembers()
        if len(members) > 200000 or sum(x.size for x in members) > 4 * 1024 ** 3:
            fail("Core 压缩包超过文件数或解压体积预算")
        for member in members:
            parts = Path(member.name).parts
            if not parts or parts[0] != root or ".." in parts or Path(member.name).is_absolute():
                fail("Core 压缩包含越界路径")
            if not member.isfile() and not member.isdir():
                fail("Core 压缩包只接受普通文件和目录")
        tf.extractall(dest, members=members, filter="data")
    return dest / root


def install_workflow(stage: Path, home: Path) -> None:
    if (home / "skills").is_symlink():
        fail("技能根目录不能为符号链接")
    source = stage / "Hypo-Workflow"
    subprocess.run(["git", "clone", "--depth", "1",
        "https://github.com/HypoxanthineOvO/Hypo-Workflow.git", str(source)], check=True, timeout=300)
    skills = source / "skills"
    found = sorted(skills.glob("*/SKILL.md"))
    if not found:
        fail("Hypo-Workflow skills/ 中没有找到 SKILL.md")
    for skill in found:
        target = home / "skills" / skill.parent.name
        if target.exists() or target.is_symlink():
            fail(f"技能已存在，请先处理冲突: {target.name}")
        shutil.copytree(skill.parent, target, symlinks=False)
    info(f"[技能] 已安装 {len(found)} 个 Hypo-Workflow 技能至 DSH_HOME/skills")


def cache_plugin(artifact: Path, component: dict, home: Path) -> Path:
    """Keep file dependencies at a stable, SHA256-addressed location."""
    directory = home / "cache" / "tandem" / "artifacts" / component["sha256"].lower()
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / component["artifact"]
    if target.is_symlink():
        fail("插件缓存文件不能为符号链接")
    if not target.exists():
        fd, temporary = tempfile.mkstemp(prefix=".download-", dir=directory)
        with os.fdopen(fd, "wb") as stream, artifact.open("rb") as source:
            shutil.copyfileobj(source, stream)
        os.replace(temporary, target)
    verify_tgz(component, target)
    return target


def snapshot_target(target: Path) -> tuple[Path, Path, bool]:
    """Save a target beside itself so rollback renames stay on its filesystem."""
    target.parent.mkdir(parents=True, exist_ok=True)
    transaction = Path(tempfile.mkdtemp(prefix=".tandem-transaction-", dir=target.parent))
    saved = transaction / "original"
    existed = target.exists()
    if existed:
        shutil.copytree(target, saved, symlinks=True)
    return target, saved, existed


def restore_targets(targets: list[tuple[Path, Path, bool]]) -> list[str]:
    """Attempt every restoration, preserving failures and aggregating diagnostics."""
    errors = []
    for target, saved, existed in targets:
        try:
            if target.exists() or target.is_symlink():
                target.rename(saved.parent / "failed")
            if existed:
                saved.rename(target)
        except OSError as exc:
            errors.append(f"{target}: {exc}")
    return errors


def bootstrap(argv=None):
    ap = argparse.ArgumentParser(description="Tandem distribution installer")
    ap.add_argument("--manifest", default=str(Path(__file__).resolve().parent.parent / "manifest.lock.json"))
    ap.add_argument("--prefix", default="~/.local/share/tandem")
    ap.add_argument("--dsh-home", default=os.environ.get("DSH_HOME", "~/.dsh"))
    ap.add_argument("--profile", default="web")
    ap.add_argument("--local-artifacts")
    ap.add_argument("--with-hypo-workflow", action="store_true")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--replace", action="store_true")
    ap.add_argument("--audit", action="store_true")
    ap.add_argument("--no-sensitive-terms", action="store_true")
    args = ap.parse_args(argv)
    if not slug_ok(args.profile):
        fail("--profile 不是安全 slug")
    if Path(args.prefix).expanduser().is_symlink() or Path(args.dsh_home).expanduser().is_symlink():
        fail("安装目标不能为符号链接")
    prefix = Path(args.prefix).expanduser().resolve()
    home = Path(args.dsh_home).expanduser().resolve()
    if prefix == home or prefix in home.parents or home in prefix.parents:
        fail("--prefix 与 --dsh-home 必须是互不包含的目录")
    if prefix == Path(prefix.anchor) or home == Path(home.anchor):
        fail("安装目标不能是文件系统根目录")
    if args.with_hypo_workflow and (home / "skills").is_symlink():
        fail("技能根目录不能为符号链接（含断链）")
    remote = args.manifest.startswith("https://")
    if args.dry_run and remote:
        fail("远程 manifest 的 dry-run 请先下载清单，再用 --manifest 本地文件预演")
    # dry-run performs no writes, downloads or subprocess calls.
    if args.dry_run:
        m = distribution_manifest(Path(args.manifest))
        for c in m["components"]:
            artifact = Path(args.local_artifacts).expanduser() / c["artifact"] if args.local_artifacts else c["url"]
            if args.local_artifacts and not artifact.is_file():
                fail(f"本地产物不存在: {c['artifact']}")
            info(f"[dry-run] {c['name']}@{c['version']}: {artifact} -> sha256 + 身份校验")
        core = next(c for c in m["components"] if c.get("kind") == "core")
        info(f"[dry-run] Core 解压至 {prefix}; 安装命令: {core['install']}; CLI: {core['cli']}")
        info(f"[dry-run] 该 Core 的 dsh plugin --profile {args.profile} add --save-exact <tgz> -> --dump-config")
        if args.with_hypo_workflow:
            info("[dry-run] clone Hypo-Workflow -> DSH_HOME/skills（冲突即停止）")
        info("[dry-run] 预演完成；未校验包内容，未写入文件")
        return
    with tempfile.TemporaryDirectory(prefix="tandem-install-") as temp:
        stage = Path(temp)
        mpath = stage / "manifest.json" if remote else Path(args.manifest)
        if remote:
            download(args.manifest, mpath)
        m = distribution_manifest(mpath)
        core = next(c for c in m["components"] if c.get("kind") == "core")
        plugins = [c for c in m["components"] if c.get("kind") != "core"]
        check_dsh_version(m, core["version"], False, False)
        artifacts = {}
        for c in m["components"]:
            artifact = stage / c["artifact"]
            if args.local_artifacts:
                shutil.copyfile(Path(args.local_artifacts).expanduser() / c["artifact"], artifact)
            else:
                download(c["url"], artifact)
            if c["sha256"] == "0" * 64:
                fail("发布清单仍含 sha256 占位值；请先运行 scripts/update-manifest")
            with artifact.open("rb") as stream:
                got = hashlib.file_digest(stream, "sha256").hexdigest()
            if got.lower() != c["sha256"].lower():
                fail(f"{c['name']}: sha256 不匹配")
            if c in plugins:
                verify_tgz(c, artifact)
            if args.audit:
                audit_package(dict(c, url=str(artifact)), Path(__file__).resolve().parent.parent / "tools/audit/audit.py", args.no_sensitive_terms)
            artifacts[c["name"]] = artifact
        # Preflight every target before changing it; never follow user-target symlinks.
        profile_dir = home / "profiles" / args.profile
        if home.is_symlink() or profile_dir.is_symlink() or prefix.is_symlink():
            fail("安装目标不能为符号链接")
        pj = profile_dir / "package.json"
        if pj.exists():
            data = json.loads(pj.read_text())
            if not isinstance(data, dict) or not isinstance(data.get("dependencies", {}), dict):
                fail("profile package.json 损坏，停止安装")
            if any(c["package"] in data.get("dependencies", {}) for c in plugins) and not args.replace:
                fail("组件已安装；覆盖需要 --replace")
        if prefix.exists() and not args.replace:
            fail("Core prefix 已存在；覆盖需要 --replace")
        prefix.parent.mkdir(parents=True, exist_ok=True)
        transaction = Path(tempfile.mkdtemp(prefix=".tandem-transaction-", dir=prefix.parent))
        core_saved = transaction / "previous-core"
        had_core = prefix.exists()
        snapshots = [snapshot_target(profile_dir)]
        if args.with_hypo_workflow:
            if (home / "skills").is_symlink():
                fail("技能根目录不能为符号链接")
            snapshots.append(snapshot_target(home / "skills"))
        for c in plugins:
            artifacts[c["name"]] = cache_plugin(artifacts[c["name"]], c, home)
        changed_core = False
        try:
            fresh = unpack_core(artifacts[core["name"]], transaction, core["root"])
            if had_core:
                # Paths are fixed children of the resolved prefix parent and transaction.
                if prefix.resolve() != prefix:
                    fail("Core prefix 路径在预检后变化")
                prefix.rename(core_saved)
            fresh.rename(prefix)
            changed_core = True
            env = dict(os.environ, DSH_HOME=str(home))
            for cmd in core["install"]:
                subprocess.run(cmd, cwd=prefix, env=env, check=True, timeout=1800)
            cli = [part.replace("{prefix}", str(prefix)) for part in core["cli"]]
            for c in plugins:
                result = dsh_plugin(cli, home, args.profile, "add", "--save-exact", str(artifacts[c["name"]]))
                if result.returncode:
                    fail(f"{c['name']}: 安装失败: {result.stderr[:500]}")
            if args.with_hypo_workflow:
                install_workflow(stage, home)
            verify_load(cli, home, args.profile, [c["package"] for c in plugins])
        except BaseException:
            restorations = list(snapshots)
            if changed_core or core_saved.exists():
                restorations.append((prefix, core_saved, had_core))
            errors = restore_targets(restorations)
            if errors:
                print("[回滚失败] 已独立尝试全部目标恢复：" + "; ".join(errors), file=sys.stderr)
            else:
                info("[回滚] Core/profile 与本次选装涉及的 skills 已恢复")
            info(f"[诊断] Core 事务: {transaction}; 数据事务: {[str(s[1].parent) for s in snapshots]}")
            raise
        info(f"安装完成。Core 备份: {transaction}; 数据备份: {[str(s[1].parent) for s in snapshots]}")
        launch = [*cli, "web"] if args.profile == "web" else [*cli, "--profile", args.profile]
        info(f"启动: DSH_HOME={shlex.quote(str(home))} {' '.join(shlex.quote(x) for x in launch)}")


if __name__ == "__main__":
    # Keep the original plugin-only manifest interface for existing audit regressions.
    probe = argparse.ArgumentParser(add_help=False)
    probe.add_argument("--manifest")
    known, _ = probe.parse_known_args()
    legacy = False
    if known.manifest and not known.manifest.startswith("https://"):
        try:
            data = json.loads(Path(known.manifest).read_text())
            legacy = data.get("schema") == "hypo-dsh-manifest/v1" and not any(
                c.get("kind") == "core" for c in data.get("components", []) if isinstance(c, dict))
        except (OSError, ValueError, AttributeError):
            pass
    try:
        main() if legacy else bootstrap()
    except (OSError, ValueError, tarfile.TarError, subprocess.SubprocessError) as exc:
        fail(str(exc))
