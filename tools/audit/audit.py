#!/usr/bin/env python3
"""Hypo-DSH 开源前审核工具。

对任意目录或最终发布包运行，检查密钥、个人信息、许可证署名、占位符与体积问题，
输出问题清单；有未豁免的问题时以非零退出码失败。输出脱敏：命中内容、路径与异常
文本都只显示首尾少量字符 + sha256 指纹，不在审核日志中回显完整凭据。

用法:
    python3 audit.py <目录>                # 自动模式：git 仓库扫已跟踪文件+全部历史，
                                           # 非 git 目录扫全部文件（不审历史）
    python3 audit.py <目录> --no-history   # 跳过历史扫描（显式警告“历史未审核”）
    python3 audit.py --package <file.tgz>  # 最终包模式：解包扫描内部文件（含嵌套），
                                           # 打印包的 sha256；node_modules 内降级为提示
    python3 audit.py <目录> --quiet        # 只输出 FAIL 与汇总

敏感词清单（~/.config/hypo-dsh-oss/sensitive-terms.txt，默认整词匹配，行前缀
`substr:` 改为子串匹配）缺失或为空时，两种模式都默认判失败；用
--no-sensitive-terms 显式降级为警告。规则与白名单格式见 rules.json 与
allowlist.example.json。
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import re
import subprocess
import sys
import tarfile
import threading
import zipfile
from functools import lru_cache
from pathlib import Path

DEFAULT_RULES = Path(__file__).resolve().parent / "rules.json"
SENSITIVE_TERMS = Path(
    os.environ.get("HYPO_DSH_SENSITIVE_TERMS",
                   "~/.config/hypo-dsh-oss/sensitive-terms.txt")
).expanduser()
ARCHIVE_SUFFIXES = (".tgz", ".tar.gz", ".tar", ".zip")
MIN_BINARY_RUN = 6
GIT_TIMEOUT = 600
# 解包资源预算（防压缩炸弹）：单成员、累计、成员数、嵌套深度
BUDGET_MEMBER_KB = 65536
BUDGET_TOTAL_KB = 1024 * 1024
BUDGET_MEMBERS = 50000
BUDGET_DEPTH = 5
HISTORY_ARCHIVE_LIMIT = 500

# ---------------------------------------------------------------- helpers


def redact(text: str) -> str:
    if not text:
        return ""
    fp = hashlib.sha256(text.encode("utf-8", "replace")).hexdigest()[:8]
    if len(text) <= 8:
        return f"<{len(text)}字符> (sha256:{fp})"
    return f"{text[:3]}…{text[-2:]} (sha256:{fp})"


PLACEHOLDER_USERNAMES = set()


def _secretish(v: str) -> bool:
    return len(v) >= 12 and len(set(v)) >= 8


def value_filter(name: str, m: re.Match) -> bool:
    """对命中做形态过滤；返回 False 表示放弃这个命中（视为误报）。"""
    if name is None:
        return True
    if name == "secretish":
        return _secretish(m.group("v"))
    if name == "secretish-unquoted":
        v = m.group("v")
        return _secretish(v) and (any(c.isdigit() for c in v) or len(v) >= 20)
    if name == "keypairish":
        a, b = m.group("a"), m.group("b")
        return (len(a) >= 12 and len(b) >= 12
                and any(c.isdigit() for c in a) and any(c.isdigit() for c in b)
                and len(set(a)) >= 6 and len(set(b)) >= 6)
    if name == "nonplaceholder-username":
        u = m.group("u")
        return u is None or u.lower() not in PLACEHOLDER_USERNAMES
    return True


def load_rules(path: Path):
    data = json.loads(path.read_text(encoding="utf-8"))
    PLACEHOLDER_USERNAMES.clear()
    PLACEHOLDER_USERNAMES.update(data.get("placeholderUsernames", []))
    rules = []
    for r in data.get("rules", []):
        raw = r.get("pattern", "")
        if raw.startswith("__PATH__"):
            rx = re.compile(raw[len("__PATH__"):].removesuffix("__"))
        else:
            rx = re.compile(raw)
        rules.append({
            **r, "rx": rx, "path_rule": raw.startswith("__PATH__"),
            "exclude_rx": re.compile(r["contextExclude"]) if r.get("contextExclude") else None,
            "exclude_window": int(r.get("excludeWindow", 30)),
            "value_filter": r.get("valueFilter"),
        })
    return rules, data.get("maxFileKb", 1024), data.get("forkDeclare", {})


class AllowlistIndex(list):
    """Exact allowlist entries indexed by (path, rule) for O(1) tree/history lookups."""

    def __init__(self, entries):
        super().__init__(entries)
        self.by_key: dict[tuple[str, str], list[dict]] = {}
        for e in entries:
            self.by_key.setdefault((e.get("path", ""), e.get("rule", "")), []).append(e)


def load_allowlist(path: Path | None):
    if path is None or not path.exists():
        return AllowlistIndex([])
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as e:
        raise SystemExit(f"白名单文件不是合法 JSON: {path}: {e}")
    entries = data.get("allow", [])
    bad = []
    for e in entries:
        if not e.get("reason"):
            bad.append(f"缺少 reason: {e}")
        if not e.get("rule") or e.get("rule") == "*":
            bad.append(f"必须写明具体 rule（禁止 *）: {e}")
        p = e.get("path", "")
        if any(c in p for c in "*?[") or p.endswith("/") or ".." in p:
            bad.append(f"path 必须精确到文件（禁止通配/目录前缀）: {e}")
        if "line" in e:
            if not isinstance(e["line"], int) or isinstance(e["line"], bool) or e["line"] < 1:
                bad.append(f"line 必须是正整数: {e}")
            elif e.get("scope", "both") == "history":
                bad.append(f"历史扫描不带行号，line 条目不能用于 scope=history: {e}")
    if bad:
        raise SystemExit("白名单校验失败:\n  " + "\n  ".join(bad))
    return AllowlistIndex(entries)


def _path_matches(entry_path: str, relpath: str, scope: str) -> bool:
    if scope == "package":
        # 包模式白名单与版本号无关：条目可写 `package:<包内路径>`，
        # 与去掉 tgz 名后的内部路径（含可选的顶层 package/ 目录）精确匹配。
        if entry_path.startswith("package:"):
            entry_path = entry_path[len("package:"):]
        inner = relpath.split("::", 1)[-1] if "::" in relpath else relpath
        variants = {inner}
        if inner.startswith("package/"):
            variants.add(inner[len("package/"):])
        else:
            variants.add("package/" + inner)
        return entry_path in variants
    return entry_path == relpath


def is_allowed(allowlist, relpath: str, rule_id: str, scope: str, line: int = 0) -> str | None:
    if scope != "package" and isinstance(allowlist, AllowlistIndex):
        candidates = allowlist.by_key.get((relpath, rule_id), ())
    else:
        candidates = allowlist
    for e in candidates:
        if e.get("scope", "both") not in ("both", scope):
            continue
        if e.get("rule") != rule_id:
            continue
        if not _path_matches(e.get("path", ""), relpath, scope):
            continue
        if "line" in e and int(e["line"]) != line:
            continue
        return e.get("reason")
    return None


def load_sensitive_terms() -> tuple[list[str], bool]:
    """返回 (编译后的正则片段列表, 清单是否存在且非空)。默认整词匹配。"""
    if not SENSITIVE_TERMS.exists():
        return [], False
    regexes = []
    for ln in SENSITIVE_TERMS.read_text(encoding="utf-8").splitlines():
        ln = ln.strip()
        if not ln or ln.startswith("#"):
            continue
        if ln.startswith("substr:"):
            regexes.append(re.escape(ln[len("substr:"):]))
        else:
            regexes.append(r"(?<!\w)" + re.escape(ln) + r"(?!\w)")
    return regexes, bool(regexes)


# ---------------------------------------------------------------- findings


class Finding:
    __slots__ = ("rule", "loc", "line", "hit", "reason", "advisory")

    def __init__(self, rule, loc, line, hit, reason, advisory=False):
        self.rule, self.loc, self.line, self.hit = rule, loc, line, hit
        self.reason, self.advisory = reason, advisory


def match_line(rules, text: str):
    for r in rules:
        if r["path_rule"] or r.get("requiredLiteral", "") not in text:
            continue
        for m in r["rx"].finditer(text):
            if r["value_filter"] and not value_filter(r["value_filter"], m):
                continue
            if r["exclude_rx"] and r["exclude_rx"].search(
                    text[max(0, m.start() - r["exclude_window"]):m.start()]):
                continue
            yield r, m.group(0)


def match_path(rules, path: str):
    for r in rules:
        if not r["path_rule"]:
            continue
        if r["rx"].search(path):
            yield r


def iter_chunks(text: str, size=4096, overlap=64):
    for off in range(0, len(text), size - overlap):
        yield text[off:off + size]
        if off + size >= len(text):
            return


def match_line_safe(rules, text: str):
    """超长行分块扫描，避免 {16,} 类正则的二次回溯。"""
    if len(text) > 5000:
        for chunk in iter_chunks(text):
            yield from match_line(rules, chunk)
        return
    yield from match_line(rules, text)


def binary_strings(data: bytes) -> str:
    out, cur = [], bytearray()
    for b in data:
        if 32 <= b < 127:
            cur.append(b)
        else:
            if len(cur) >= MIN_BINARY_RUN:
                out.append(cur.decode("ascii", "replace"))
            cur.clear()
    if len(cur) >= MIN_BINARY_RUN:
        out.append(cur.decode("ascii", "replace"))
    return "\n".join(out)


def scan_bytes(rules, data: bytes):
    for i, line in enumerate(data.decode("utf-8", "replace").splitlines(), 1):
        for r, hit in match_line_safe(rules, line):
            yield i, r, hit
    if b"\x00" in data:
        for i, line in enumerate(binary_strings(data).splitlines(), 1):
            for r, hit in match_line_safe(rules, line):
                yield i, r, hit


# ---------------------------------------------------------------- archives


class Budget:
    def __init__(self, member_kb=BUDGET_MEMBER_KB, total_kb=BUDGET_TOTAL_KB,
                 members=BUDGET_MEMBERS, depth=BUDGET_DEPTH):
        self.member_kb, self.total_kb = member_kb, total_kb
        self.members, self.depth = members, depth
        self.total_used = 0


def scan_archive(rules, src, display: str, depth: int, findings, allowlist,
                 scope="tree", budget: Budget | None = None):
    budget = budget or Budget()
    try:
        if src.name.endswith(".zip"):
            with zipfile.ZipFile(io.BytesIO(src.read_bytes())) as zf:
                infos = zf.infolist()
                if len(infos) > budget.members:
                    _budget_fail(findings, allowlist, display, scope,
                                 f"成员数 {len(infos)} 超过 {budget.members}")
                    return
                for info in infos:
                    disp = f"{display}::{info.filename}"
                    if info.is_dir():
                        _scan_name(rules, findings, allowlist, disp, info.filename, None, scope)
                        continue
                    data = zf.read(info)
                    _check_member_budget(budget, findings, allowlist, display, scope, disp, len(data))
                    _scan_inner(rules, disp, info.filename,
                                data, depth, findings, allowlist, scope, budget)
        else:
            with tarfile.open(fileobj=io.BytesIO(src.read_bytes()), mode="r:*") as tf:
                members = tf.getmembers()
                if len(members) > budget.members:
                    _budget_fail(findings, allowlist, display, scope,
                                 f"成员数 {len(members)} 超过 {budget.members}")
                    return
                for m in members:
                    disp = f"{display}::{m.name}"
                    if m.isdir():
                        _scan_name(rules, findings, allowlist, disp, m.name, None, scope)
                        continue
                    if m.issym() or m.islnk():
                        # 链接成员：名字与目标都要扫，不读取内容
                        _scan_name(rules, findings, allowlist, disp, m.name, m.linkname, scope)
                        continue
                    if not m.isfile():
                        continue
                    f = tf.extractfile(m)
                    if f is None:
                        continue
                    data = f.read()
                    _check_member_budget(budget, findings, allowlist, display, scope, disp, len(data))
                    _scan_inner(rules, disp, m.name,
                                data, depth, findings, allowlist, scope, budget)
    except (tarfile.TarError, zipfile.BadZipFile, OSError) as e:
        findings.append(Finding(
            {"id": "size-bad-archive", "category": "size", "severity": "high",
             "description": f"压缩包无法读取: {redact(str(e))}"},
            display, 0, "", is_allowed(allowlist, display, "size-bad-archive", scope)))


def _budget_fail(findings, allowlist, display, scope, why):
    findings.append(Finding(
        {"id": "size-archive-budget", "category": "size", "severity": "high",
         "description": f"解包预算超限: {why}"},
        display, 0, "", is_allowed(allowlist, display, "size-archive-budget", scope)))


def _check_member_budget(budget, findings, allowlist, display, scope, loc, size):
    budget.total_used += size
    if size > budget.member_kb * 1024:
        _budget_fail(findings, allowlist, display, scope,
                     f"成员 {redact(loc)} 解压 {size // 1024}KB 超过单成员上限 {budget.member_kb}KB")
    elif budget.total_used > budget.total_kb * 1024:
        _budget_fail(findings, allowlist, display, scope,
                     f"累计解压 {budget.total_used // 1024}KB 超过累计上限 {budget.total_kb}KB")


def _scan_name(rules, findings, allowlist, disp, name, linkname, scope):
    """目录/链接成员：名字（和链接目标）也要过内容与路径规则。"""
    targets = [(name, "")]
    if linkname:
        targets.append((linkname, linkname))
    for text, hit in targets:
        for r in match_path(rules, text):
            findings.append(Finding(r, disp, 0, "",
                                    is_allowed(allowlist, disp, r["id"], scope)))
        for r, h in match_line_safe(rules, text):
            findings.append(Finding(r, disp, 0, h,
                                    is_allowed(allowlist, disp, r["id"], scope)))


def _scan_inner(rules, disp, inner_name, data, depth, findings, allowlist, scope, budget):
    nm = inner_name[len("package/"):] if inner_name.startswith("package/") else inner_name
    advisory = scope == "package" and ("node_modules/" in nm)
    for r in match_path(rules, inner_name):
        findings.append(Finding(r, disp, 0, "",
                                is_allowed(allowlist, disp, r["id"], scope), advisory))
    for r, hit in match_line_safe(rules, inner_name):
        findings.append(Finding(r, disp, 0, hit,
                                is_allowed(allowlist, disp, r["id"], scope), advisory))
    for i, r, hit in scan_bytes(rules, data):
        findings.append(Finding(r, disp, i, hit,
                                is_allowed(allowlist, disp, r["id"], scope, i), advisory))
    if inner_name.endswith(ARCHIVE_SUFFIXES):
        if depth < budget.depth:
            scan_archive(rules, _BytesFile(inner_name, data), disp, depth + 1,
                         findings, allowlist, scope, budget)
        else:
            findings.append(Finding(
                {"id": "size-archive-depth", "category": "size", "severity": "high",
                 "description": f"压缩包嵌套深度超过 {budget.depth}"},
                disp, 0, "", is_allowed(allowlist, disp, "size-archive-depth", scope)))


class _BytesFile:
    def __init__(self, name, data):
        self.name, self._data = name, data

    def read_bytes(self):
        return self._data


# ---------------------------------------------------------------- tree


def git(root: Path, *args, check=True):
    try:
        p = subprocess.run(["git", "-C", str(root), *args], capture_output=True,
                           text=True, timeout=GIT_TIMEOUT)
    except subprocess.TimeoutExpired:
        if check:
            raise RuntimeError(f"git {' '.join(args[:2])} 超时（>{GIT_TIMEOUT}s）")
        return None
    if check and p.returncode != 0:
        raise RuntimeError(f"git {' '.join(args[:2])} 失败: {p.stderr.strip()[:200]}")
    return p


def git_bytes(root: Path, *args) -> bytes | None:
    try:
        p = subprocess.run(["git", "-C", str(root), *args], capture_output=True,
                           timeout=GIT_TIMEOUT)
    except subprocess.TimeoutExpired:
        return None
    return p.stdout if p.returncode == 0 else None


def audit_tree(files, base: Path, rules, allowlist, max_kb, findings):
    for rel in sorted(set(files)):
        p = base / rel
        if p.is_symlink():
            # 不跟随符号链接（可能指向仓库外）；只扫链接名与目标
            try:
                target = os.readlink(p)
            except OSError:
                target = ""
            _scan_name(rules, findings, allowlist, rel, rel, target, "tree")
            continue
        if not p.is_file():
            continue
        for r in match_path(rules, rel):
            findings.append(Finding(r, rel, 0, "",
                                    is_allowed(allowlist, rel, r["id"], "tree")))
        for r, hit in match_line_safe(rules, rel):
            findings.append(Finding(r, rel, 0, hit,
                                    is_allowed(allowlist, rel, r["id"], "tree")))
        try:
            data = p.read_bytes()
        except OSError:
            findings.append(Finding(
                {"id": "scan-unreadable", "category": "hygiene", "severity": "medium",
                 "description": "文件不可读，未完成扫描"}, rel, 0, "",
                is_allowed(allowlist, rel, "scan-unreadable", "tree")))
            continue
        if len(data) > max_kb * 1024:
            findings.append(Finding(
                {"id": "size-large-file", "category": "size", "severity": "medium",
                 "description": f"文件超过 {max_kb}KB ({len(data)//1024}KB)"},
                rel, 0, "", is_allowed(allowlist, rel, "size-large-file", "tree")))
        for i, r, hit in scan_bytes(rules, data):
            findings.append(Finding(r, rel, i, hit,
                                    is_allowed(allowlist, rel, r["id"], "tree", i)))
        if rel.endswith(ARCHIVE_SUFFIXES):
            scan_archive(rules, p, rel, 0, findings, allowlist, "tree")


# ---------------------------------------------------------------- history

DIFF_FILE_HEADER = re.compile(r"^\+\+\+[ \t]")


def audit_history(repo: Path, reltarget: str, rules, allowlist, max_kb, findings,
                  budget: Budget | None = None, history_since: str | None = None):
    budget = budget or Budget()
    pathspec = ["--", reltarget] if reltarget else []
    rev_args = [f"{history_since}..HEAD"] if history_since else ["--all"]
    if not history_since:
        shallow = git(repo, "rev-parse", "--is-shallow-repository").stdout.strip()
        if shallow == "true":
            findings.append(Finding(
                {"id": "history-shallow", "category": "history", "severity": "high",
                 "description": "浅克隆仓库，历史不完整，无法确认旧提交是否泄露"},
                "", 0, "", is_allowed(allowlist, "*", "history-shallow", "history")))

    def history_error(why: str):
        findings.append(Finding(
            {"id": "history-error", "category": "history", "severity": "high",
             "description": f"历史扫描失败: {redact(why[:200])}"}, "", 0, "", None))

    # 0) 提交元数据（author/committer name 与 email）只查本地敏感词清单，保留合法上游作者署名
    sensitive_rules = [r for r in rules if r["id"] == "pii-sensitive-term"]
    if sensitive_rules:
        try:
            meta = git(repo, "log", *rev_args, "-m",
                       "--format=%H%x00%an%x00%ae%x00%cn%x00%ce", *pathspec)
        except RuntimeError as e:
            history_error(str(e))
            return
        seen_commits = set()
        for rec in meta.stdout.splitlines():
            parts = rec.split("\0")
            if len(parts) < 5:
                continue
            c_hash, an, ae, cn, ce = parts[0][:12], parts[1], parts[2], parts[3], parts[4]
            if c_hash in seen_commits:
                continue
            seen_commits.add(c_hash)
            for field_val in sorted({x for x in (an, ae, cn, ce) if x}):
                for r, hit in match_line_safe(sensitive_rules, field_val):
                    reason = is_allowed(allowlist, "commit-metadata", r["id"], "history")
                    findings.append(Finding(
                        r, f"history-meta:{c_hash}", 0, hit, reason))

    # 1) 全部新增行的内容规则（-m 让 merge 提交也输出 diff）
    try:
        proc = subprocess.Popen(
            ["git", "-C", str(repo), "log", "-p", *rev_args, "-m", "--no-color",
             "--no-ext-diff", "--no-renames", "--text", *pathspec],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, errors="replace")
    except OSError as e:
        history_error(str(e))
        return
    header_skip = ("Author:", "Commit:", "Date:", "Merge:", "tagger ")
    err_buf = []

    def drain():
        try:
            if proc.stderr:
                err_buf.append(proc.stderr.read())
        except Exception:
            pass
    thread = threading.Thread(target=drain, daemon=True)
    thread.start()
    commit, cur_file = "?", "?"

    @lru_cache(maxsize=8192)
    def history_matches(line):
        return tuple(match_line_safe(rules, line))

    for line in proc.stdout:
        if line.startswith("commit ") and len(line.split()) > 1:
            commit = line.split()[1][:12]
            continue
        if any(line.startswith(h) for h in header_skip):
            continue
        if line.startswith("diff --git "):
            parts = line.split(" b/", 1)
            cur_file = parts[1].strip() if len(parts) == 2 else "?"
        elif line.startswith("+") and not DIFF_FILE_HEADER.match(line):
            added = line[1:]
            matches = history_matches(added) if len(added) <= 500 else match_line_safe(rules, added)
            for r, hit in matches:
                reason = is_allowed(allowlist, cur_file, r["id"], "history")
                findings.append(Finding(
                    r, f"history:{commit} {cur_file}", 0, hit, reason))
    proc.stdout.close()
    thread.join(timeout=30)
    try:
        rc = proc.wait(timeout=GIT_TIMEOUT)
    except subprocess.TimeoutExpired:
        proc.kill()
        history_error(f"git log 超时（>{GIT_TIMEOUT}s）")
        return
    if rc != 0:
        history_error("".join(err_buf) or f"git log 退出码 {rc}")

    # 2) 历史中出现过的路径（路径规则 + 内容规则，-m 覆盖 merge）
    try:
        p = git(repo, "log", *rev_args, "-m", "--pretty=format:", "--name-only",
                "--diff-filter=A", *pathspec)
    except RuntimeError as e:
        history_error(str(e))
        return
    for pathline in sorted(set(p.stdout.splitlines())):
        if not pathline:
            continue
        for r in match_path(rules, pathline):
            reason = is_allowed(allowlist, pathline, r["id"], "history")
            findings.append(Finding(r, f"history-path:{pathline}", 0, "", reason))
        for r, hit in match_line_safe(rules, pathline):
            reason = is_allowed(allowlist, pathline, r["id"], "history")
            findings.append(Finding(
                {"id": r["id"], "category": r["category"], "severity": r["severity"],
                 "description": r["description"] + "（历史文件名）"},
                f"history-path:{pathline}", 0, hit, reason))

    # 3) 历史中的大 blob 与压缩包 blob（cat-file 失败/missing 都判失败）
    try:
        objs = git(repo, "rev-list", "--objects", *rev_args, *pathspec)
    except RuntimeError as e:
        history_error(str(e))
        return
    lines = [ln for ln in objs.stdout.splitlines() if ln]
    archives_seen = 0
    if lines:
        try:
            batch = subprocess.run(
                ["git", "-C", str(repo), "cat-file",
                 "--batch-check=%(objectname) %(objecttype) %(objectsize) %(rest)"],
                input="\n".join(lines) + "\n", capture_output=True, text=True,
                timeout=GIT_TIMEOUT)
        except subprocess.TimeoutExpired:
            history_error("cat-file 超时")
            return
        if batch.returncode != 0 or " missing" in batch.stdout:
            history_error(f"cat-file 失败: {batch.stderr.strip()[:120]}{batch.stdout[:120]}")
            return
        for ln in batch.stdout.splitlines():
            parts = ln.split(" ", 3)
            if len(parts) < 3 or parts[1] != "blob":
                continue
            sha, size_s, path = parts[0], parts[2], (parts[3] if len(parts) > 3 else "")
            try:
                size = int(size_s)
            except ValueError:
                continue
            if size > max_kb * 1024:
                loc = "history-blob:" + sha[:12]
                findings.append(Finding(
                    {"id": "size-history-large", "category": "size", "severity": "medium",
                     "description": f"历史中的大文件 ({size//1024}KB)"},
                    loc, 0, "", is_allowed(allowlist, loc, "size-history-large", "history")))
            if path.endswith(ARCHIVE_SUFFIXES) and archives_seen < HISTORY_ARCHIVE_LIMIT:
                archives_seen += 1
                blob = git_bytes(repo, "cat-file", "blob", sha)
                if blob is not None:
                    scan_archive(rules, _BytesFile(path, blob),
                                 f"history-blob:{sha[:12]}::{path}", 0,
                                 findings, allowlist, "history", budget)


# ---------------------------------------------------------------- license


def _nonempty(p: Path) -> bool:
    try:
        return p.is_file() and p.read_text(encoding="utf-8", errors="replace").strip() != ""
    except OSError:
        return False


def audit_license(root: Path, allowlist, fork_declare, findings):
    lic = root / "LICENSE"
    if not lic.exists():
        findings.append(Finding(
            {"id": "license-missing-license", "category": "license", "severity": "high",
             "description": "仓库根目录缺少 LICENSE"}, "", 0, "",
            is_allowed(allowlist, "*", "license-missing-license", "tree")))
    elif not _nonempty(lic):
        findings.append(Finding(
            {"id": "license-empty-license", "category": "license", "severity": "high",
             "description": "LICENSE 是空文件"}, "", 0, "",
            is_allowed(allowlist, "*", "license-empty-license", "tree")))

    fork_declared = False
    pkg = root / "package.json"
    if pkg.exists():
        try:
            if json.loads(pkg.read_text(encoding="utf-8")).get(
                    fork_declare.get("packageJsonField", "upstream")):
                fork_declared = True
        except Exception:
            pass
    if not fork_declared:
        readme = next((r for r in ("README.md", "README.zh.md", "README")
                       if (root / r).exists()), None)
        if readme:
            try:
                t = (root / readme).read_text(encoding="utf-8", errors="replace")
                fork_declared = re.search(
                    fork_declare.get("readmeRegex", "(?i)fork"), t) is not None
            except OSError:
                pass
    if fork_declared:
        att = next((n for n in ("UPSTREAM.md", "NOTICE.md", "NOTICE")
                    if (root / n).exists()), None)
        if att is None:
            findings.append(Finding(
                {"id": "license-missing-upstream", "category": "license", "severity": "high",
                 "description": "fork 仓库缺少 UPSTREAM.md 或 NOTICE.md 署名"}, "", 0, "",
                is_allowed(allowlist, "*", "license-missing-upstream", "tree")))
        elif not _nonempty(root / att):
            findings.append(Finding(
                {"id": "license-empty-upstream", "category": "license", "severity": "high",
                 "description": f"{att} 是空文件"}, "", 0, "",
                is_allowed(allowlist, "*", "license-empty-upstream", "tree")))


# ---------------------------------------------------------------- report


def sanitize_text(text: str, rules) -> str:
    """把文本（路径、异常信息等）中命中的敏感内容替换为脱敏形式。"""
    if not text:
        return text
    for hit in {hit for _, hit in match_line_safe(rules, text)}:
        text = text.replace(hit, redact(hit))
    return text


def report(findings, rules, quiet) -> int:
    failed = 0
    advisories = 0
    for f in sorted(findings, key=lambda x: (x.rule["category"], x.rule["id"], x.loc, x.line)):
        where = sanitize_text(f"{f.loc}:{f.line}" if f.line else (f.loc or "(仓库根)"), rules)
        desc = sanitize_text(f.rule["description"], rules)
        if f.reason is not None:
            if not quiet:
                print(f"ALLOWED  [{f.rule['category']}/{f.rule['id']}] {where}"
                      f"  (豁免理由: {f.reason})")
            continue
        if f.advisory:
            advisories += 1
            print(f"NOTE     [{f.rule['category']}/{f.rule['id']}] {where}"
                  f"  {desc}（第三方依赖，降级为提示）"
                  + (f"  | {redact(f.hit)}" if f.hit else ""))
            continue
        failed += 1
        print(f"FAIL     [{f.rule['category']}/{f.rule['id']}]({f.rule['severity']}) {where}"
              f"  {desc}"
              + (f"  | {redact(f.hit)}" if f.hit else ""))
    allowed = sum(1 for f in findings if f.reason is not None)
    print(f"\n共 {len(findings)} 项发现：{failed} 项失败，{allowed} 项已豁免（白名单）"
          + (f"，{advisories} 项第三方依赖提示。" if advisories else "。"))
    print("审核未通过。" if failed else "审核通过。")
    return 1 if failed else 0


# ---------------------------------------------------------------- main


def main():
    ap = argparse.ArgumentParser(description="Hypo-DSH 开源前审核")
    ap.add_argument("target", nargs="?", help="要审核的目录")
    ap.add_argument("--package", metavar="TGZ", help="最终包模式：扫描打包产物并输出 sha256")
    ap.add_argument("--rules", default=str(DEFAULT_RULES))
    ap.add_argument("--allowlist", default=None)
    ap.add_argument("--no-history", action="store_true")
    ap.add_argument("--history-since", default=None,
                    help="只扫描 <rev>..HEAD 的历史新增提交（跳过已公开上游基线历史）")
    ap.add_argument("--no-sensitive-terms", action="store_true",
                    help="敏感词清单缺失时不判失败，降级为警告")
    ap.add_argument("--quiet", action="store_true", help="只输出 FAIL 与汇总")
    ap.add_argument("--archive-max-member-kb", type=int, default=BUDGET_MEMBER_KB)
    ap.add_argument("--archive-max-total-kb", type=int, default=BUDGET_TOTAL_KB)
    ap.add_argument("--archive-max-members", type=int, default=BUDGET_MEMBERS)
    ap.add_argument("--archive-max-depth", type=int, default=BUDGET_DEPTH)
    args = ap.parse_args()

    rules, max_kb, fork_declare = load_rules(Path(args.rules))
    budget = Budget(args.archive_max_member_kb, args.archive_max_total_kb,
                    args.archive_max_members, args.archive_max_depth)

    # 敏感词清单（本地、不入库）；缺失默认判失败
    term_regexes, terms_present = load_sensitive_terms()
    if terms_present:
        rules = rules + [{
            "id": "pii-sensitive-term", "category": "pii", "severity": "high",
            "description": "命中本地敏感词清单（个人域名/账号别名/本人邮箱等）",
            "rx": re.compile("|".join(term_regexes)),
            "path_rule": False, "exclude_rx": None, "exclude_window": 30,
            "value_filter": None}]

    allowlist = load_allowlist(Path(args.allowlist)) if args.allowlist else []

    # ---- 最终包模式
    if args.package:
        pkg = Path(args.package)
        if not pkg.is_file():
            print(f"包不存在: {pkg}", file=sys.stderr)
            return 2
        findings: list = []
        if not terms_present:
            if args.no_sensitive_terms:
                print("# WARNING: 敏感词清单缺失，审核不完整（--no-sensitive-terms）")
            else:
                findings.append(Finding(
                    {"id": "sensitive-terms-missing", "category": "pii",
                     "severity": "high",
                     "description": "敏感词清单缺失或为空，个人信息审核不完整"},
                    "", 0, "", None))
        sha = hashlib.sha256(pkg.read_bytes()).hexdigest()
        print(f"# 最终包: {pkg.name}")
        print(f"# sha256: {sha}")
        scan_archive(rules, pkg, pkg.name, 0, findings, allowlist, "package", budget)
        return report(findings, rules, args.quiet)

    if not args.target:
        ap.error("需要 <目录> 或 --package")
    root = Path(args.target).resolve()
    if not root.is_dir():
        print(f"目标不是目录: {root}", file=sys.stderr)
        return 2

    if not args.allowlist:
        allowlist = load_allowlist(root / "audit.allowlist.json")

    findings = []
    repo, reltarget = None, ""
    is_git_dir = (root / ".git").exists()

    try:
        toplevel = git(root, "rev-parse", "--show-toplevel").stdout.strip()
    except (RuntimeError, FileNotFoundError, OSError):
        toplevel = ""
    if toplevel:
        repo = Path(toplevel)
        reltarget = os.path.relpath(root, repo)
        reltarget = "" if reltarget == "." else reltarget
    elif is_git_dir:
        findings.append(Finding(
            {"id": "history-error", "category": "history", "severity": "high",
             "description": "存在 .git 但不是可用仓库（损坏/不完整），历史无法审核"},
            "", 0, "", None))

    if not terms_present:
        if args.no_sensitive_terms:
            print("# WARNING: 敏感词清单缺失，审核不完整（--no-sensitive-terms）")
        else:
            findings.append(Finding(
                {"id": "sensitive-terms-missing", "category": "pii", "severity": "high",
                 "description": "敏感词清单缺失或为空，个人信息审核不完整"},
                "", 0, "", None))

    if repo is not None:
        print(f"# 模式: git 发布内容（仓库根 {repo.name}"
              + (f"，限定了子目录 {reltarget}" if reltarget else "") + "）")
        p = git(repo, "ls-files", "-z", *(["--", reltarget] if reltarget else []))
        files = [f for f in p.stdout.split("\0") if f]
        audit_license(root, allowlist, fork_declare, findings)
        audit_tree(files, repo, rules, allowlist, max_kb, findings)
        if args.no_history:
            print("# WARNING: 历史未扫描（--no-history），本次结果不构成完整审核")
        else:
            audit_history(repo, reltarget, rules, allowlist, max_kb, findings,
                          budget, args.history_since)
    else:
        if not is_git_dir:
            print("# 模式: 目录（非 git 仓库，不审历史）")
        audit_license(root, allowlist, fork_declare, findings)
        files = [p.relative_to(root).as_posix()
                 for p in root.rglob("*")
                 if ".git" not in p.relative_to(root).parts and p.is_file()]
        audit_tree(files, root, rules, allowlist, max_kb, findings)

    return report(findings, rules, args.quiet)


if __name__ == "__main__":
    sys.exit(main())
