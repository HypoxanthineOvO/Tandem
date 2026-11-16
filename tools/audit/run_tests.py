#!/usr/bin/env python3
"""审核工具与安装器的回归测试（一条命令跑完）。

    python3 tools/audit/run_tests.py [--skip-load]

覆盖 2026-11-11 第一轮 repro_A/B/C 的全部问题类别，以及第二轮复验
（复验意见-第二轮.md 的 14 项必修 + 建议）与 Sidebar 实测反馈（误报收紧、
包模式版本无关白名单、第三方依赖降级提示）。测试源码中的凭据全部为拼接出的
虚构值，不含真实密钥字面量。

--skip-load 跳过需要本机 DSH CLI（node + releases checkout）的真实加载测试；
其余测试不需要 DSH。
"""
from __future__ import annotations

import hashlib
import re
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
AUDIT = HERE / "audit.py"
REPO = HERE.parent.parent          # oss/Hypo-DSH
INSTALL = REPO / "scripts/install.py"
TEMPLATE = HERE / "fixtures/template"
DSH_BIN_DEFAULT = ("node " + str(REPO.parent.parent /
                   "releases/0.2.3-hypo-collab-20261107/apps/cli/lib/bin.js"))

KEY = "sk-" + "FAKEONLY0123456789" * 3
ANTHROPIC = "sk-ant-" + "FAKEONLY0123456789" * 3
JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJGQUtFX09OTFkifQ.FAKEONLY_SIGNATURE_0123456789"
DOTTED = "fakefixture0123456789.fakefixture0123456789"

GIT_ENV = dict(os.environ,
               GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null",
               GIT_AUTHOR_NAME="Audit Fixture", GIT_AUTHOR_EMAIL="fixture@example.invalid",
               GIT_COMMITTER_NAME="Audit Fixture", GIT_COMMITTER_EMAIL="fixture@example.invalid")

PASS: list[str] = []
FAIL_: list[str] = []
ROOT = Path(tempfile.mkdtemp(prefix="oss-regress-"))
# 默认提供一份敏感词清单（存在、整词匹配），让“清单缺失”行为可控
TERMS = ROOT / "terms.txt"
TERMS.write_text("# fixtures\nfake-personal.example.invalid\nNod\n", encoding="utf-8")
AUDIT_ENV = dict(os.environ, HYPO_DSH_SENSITIVE_TERMS=str(TERMS))


def check(name, ok, detail=""):
    (PASS if ok else FAIL_).append(name)
    print(f"{'ok  ' if ok else 'FAIL'} {name}" + (f"  | {detail}" if detail and not ok else ""))


def run_audit(d, *extra, env=None):
    e = dict(AUDIT_ENV if env is None else env)
    p = subprocess.run([sys.executable, str(AUDIT), str(d), *extra],
                       capture_output=True, text=True, env=e)
    return p.returncode, p.stdout + p.stderr


def fixture(name, files, root=None):
    d = Path(root or ROOT) / name
    d.mkdir(parents=True, exist_ok=True)
    for rel, text in files:
        p = d / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    (d / "LICENSE").write_text("MIT License\n", encoding="utf-8")
    return d


def git(d, *args):
    p = subprocess.run(["git", "-C", str(d), *args], env=GIT_ENV,
                       capture_output=True, text=True)
    assert p.returncode == 0, (args, p.stderr)
    return p.stdout


def commit(d, msg):
    git(d, "add", "-A")
    git(d, "commit", "-m", msg)


def new_repo(name):
    d = fixture(name, [], root=ROOT)
    git(d, "init", "-b", "main")
    commit(d, "base")
    return d


def make_tgz(path, entries):
    with tarfile.open(path, "w:gz") as f:
        for n, text in entries:
            b = text.encode()
            i = tarfile.TarInfo(n)
            i.size = len(b)
            f.addfile(i, io.BytesIO(b))


def make_bundle_tgz(path, name, version, insert_row="fixture-marker-row"):
    """构造一个能被 DSH 真实加载的最小 bundle tgz。"""
    pkg = json.dumps({"name": name, "version": version, "main": "index.js",
                      "dsh": {"bundle": {"patch": "patch.yml"}}})
    patch = f"- insert:\n  - id: {insert_row}\n    name: {insert_row}-source\n"
    make_tgz(path, [("pkg/package.json", pkg), ("pkg/patch.yml", patch),
                    ("pkg/index.js", "module.exports=1\n")])


def comp(name, tgz, package=None, version="0.0.0-fixture"):
    return {"name": name, "package": package or f"@fixture/{name}", "version": version,
            "artifact": tgz.name, "url": str(tgz),
            "sha256": hashlib.sha256(tgz.read_bytes()).hexdigest()}


def manifest(path, comps, dsh_version=">=0.0.1"):
    path.write_text(json.dumps({"schema": "hypo-dsh-manifest/v1", "dshVersion": dsh_version,
                                "updatedAt": "2026-01-01T00:00:00Z", "components": comps}))
    return path


def run_install(m, *args, home=None, env=None):
    h = home or (Path(tempfile.mkdtemp(prefix="install-", dir=ROOT)) / "home")
    p = subprocess.run([sys.executable, str(INSTALL), "--manifest", str(m),
                        "--dsh-home", str(h), *args],
                       capture_output=True, text=True, env=env or os.environ)
    return h, p


# ================================================================ A: rules

def test_rules():
    should_fail = {
        "positive-openai": ("input.txt", "sk-proj-" + "FAKEONLY0123456789" * 3, "secret-openai-key"),
        "positive-anthropic": ("input.txt", ANTHROPIC, "secret-anthropic-key"),
        "miss-json-key": ("input.json", json.dumps({"api_key": "FAKE_ONLY_NOT_A_REAL_CREDENTIAL"}), "secret-assignment"),
        "miss-yaml-unquoted": ("input.yaml", "api_key: FAKE_ONLY_NOT_A_REAL_CREDENTIAL", "secret-assignment-unquoted"),
        "miss-env-unquoted": (".env", "API_KEY=FAKE_ONLY_NOT_A_REAL_CREDENTIAL", "secret-assignment-unquoted"),
        "miss-env-prefixed": (".env", 'ZHIPU_API_KEY="FAKE_ONLY_NOT_A_REAL_CREDENTIAL"', "secret-assignment"),
        "miss-zhipu-dot": ("input.txt", DOTTED, "secret-dotted-keypair"),
        "miss-kimi-jwt": ("input.txt", JWT, "secret-jwt"),
        "miss-npm": ("input.txt", "npm_" + "FAKEONLY0123456789" * 3, "secret-npm-token"),
        "miss-pat": ("input.txt", "github_pat_" + "FAKEONLY0123456789" * 5, "secret-github-token"),
        "miss-refresh": ("input.json", json.dumps({"refresh_token": "1//FAKEONLY_REFRESH_0123456789"}), "secret-assignment"),
        "miss-cookie": ("input.txt", "Cookie: session=" + "FAKEONLY0123456789" * 2 + "; theme=light", "secret-cookie-value"),
        "miss-url-userinfo": ("input.txt", "https://fakeuser:FAKEONLY0123456789@localhost/path", "secret-url-userinfo"),
        "miss-url-query": ("input.txt", "https://example.invalid/?api_key=FAKEONLY0123456789", "secret-url-query"),
        "miss-private-key": ("input.txt", "-----BEGIN OPENSSH PRIVATE KEY-----", "secret-private-key"),
        "miss-home": ("input.txt", "/home/fakeuser/work", "pii-home-path"),
        "miss-home-short": ("input.txt", "/home/ab/work", "pii-home-path"),
        "miss-home-upper": ("input.txt", "/Users/FakeUser/work", "pii-home-path"),
        "miss-root": ("input.txt", "/root/work", "pii-home-path"),
        "miss-internal-ipv6": ("input.txt", "fd12:3456:789a::1", "pii-private-ipv6"),
        "miss-ipv6-upper": ("input.txt", "FD12:3456:789A::1", "pii-private-ipv6"),
        "miss-private-ip": ("input.txt", "192.168.77.123", "pii-private-ip"),
        "miss-email": ("input.txt", "fixture@example.invalid", "pii-email"),
        "miss-port": ("input.txt", "listen on :3081 ok", "pii-local-port"),
    }
    for name, (rel, text, rule) in should_fail.items():
        d = fixture("r-" + name, [(rel, text)])
        rc, out = run_audit(d, "--no-history")
        check(f"A/{name}", rc == 1 and rule in out, out)
    # 误报
    d = fixture("r-fp-version", [("input.txt", "version = 1.2.3.4\nv2.0.10.3\n")])
    rc, out = run_audit(d, "--no-history")
    check("A/false-positive-version", rc == 0, out)
    d = fixture("r-fp-identifiers", [
        ("a.ts", "maxTokens: SUGGEST_MAX_TOKENS,\n"),
        ("b.ts", "x = SessionListState.projectionsBySession;\n"),
        ("c.ts", "token: HtmlToken\n"),
        ("d.txt", "p=/home/me/work; q=/Users/user/x\n"),
    ])
    rc, out = run_audit(d, "--no-history")
    check("A/false-positive-identifiers", rc == 0, out)
    d = fixture("r-public-ip", [("input.txt", "server at 203.0.113.7 ok")])
    rc, out = run_audit(d, "--no-history")
    check("A/public-ip-reported", rc == 1 and "pii-public-ip" in out, out)
    # contextExclude 不掩盖真实值（第二轮必修 #11）
    d = fixture("r-ctx-bypass", [("a.json", '{"example":true,"api_key":"FAKEONLY0123456789"}')])
    rc, out = run_audit(d, "--no-history")
    check("A/contextExclude-bypass", rc == 1 and "secret-assignment" in out, out)
    # 文件名 / 占位符 / dist
    d = fixture("r-filename", [("home/fake@example.invalid.txt", "innocuous")])
    rc, out = run_audit(d, "--no-history")
    check("A/filename-pii", rc == 1 and "pii-email" in out, out)
    d = fixture("r-dist", [("dist/bundle.js", "console.log(1)")])
    rc, out = run_audit(d, "--no-history")
    check("A/dist-artifact", rc == 1 and "size-dist" in out, out)
    d = fixture("r-placeholder", [("README.md", "run with {{PROJECT_TOKEN_NAME}} first")])
    rc, out = run_audit(d, "--no-history")
    check("A/placeholder-unreplaced", rc == 1 and "hygiene-placeholder" in out, out)
    # 二进制
    d = fixture("r-binary", [])
    (d / "payload.bin").write_bytes(b"\x00" + KEY.encode())
    rc, out = run_audit(d, "--no-history")
    check("A/binary-strings", rc == 1 and "secret-openai-key" in out, out)
    # 输出脱敏：完整密钥与完整邮箱（含文件名路径）不得出现在输出（#7）
    d = fixture("r-redact", [("home/fake@example.invalid.txt", KEY)])
    rc, out = run_audit(d, "--no-history")
    check("A/path-redaction", rc == 1 and KEY not in out and "fake@example.invalid" not in out, out)
    # 许可证 / fork
    d = fixture("r-license-empty", [])
    (d / "LICENSE").write_text("")
    rc, out = run_audit(d, "--no-history")
    check("A/license-empty", rc == 1 and "license-empty-license" in out, out)
    d = fixture("r-fork-prose", [("README.md", "This is a fork of Fictional Project.\n")])
    rc, out = run_audit(d, "--no-history")
    check("A/fork-prose", rc == 1 and "license-missing-upstream" in out, out)
    # README 中段的 Upstream 标题（#13：MULTILINE）
    d = fixture("r-fork-heading", [("README.md", "# Project\n\n## Upstream\nsee there\n")])
    rc, out = run_audit(d, "--no-history")
    check("A/fork-heading-midfile", rc == 1 and "license-missing-upstream" in out, out)
    d = fixture("r-fork-empty-notice", [("README.md", "## Upstream\n")])
    (d / "NOTICE").write_text("")
    rc, out = run_audit(d, "--no-history")
    check("A/fork-empty-notice", rc == 1 and "license-empty-upstream" in out, out)
    # 敏感词：整词匹配（Nod 不命中 Node）、命中报出
    d = fixture("r-terms", [("a.txt", "Node and Nod\nhttps://fake-personal.example.invalid/x\n")])
    rc, out = run_audit(d, "--no-history")
    check("A/sensitive-terms-wholeword", rc == 1 and "pii-sensitive-term" in out
          and out.count("pii-sensitive-term") == 2, out)  # Nod + 域名，不含 Node
    # 白名单严格性 + 精确白名单（含行号）
    d = fixture("r-dir-allowlist", [("src/config.txt", KEY)])
    (d / "audit.allowlist.json").write_text(json.dumps(
        {"allow": [{"path": "src", "reason": "broad"}]}))
    rc, out = run_audit(d, "--no-history")
    check("A/directory-allowlist-rejected", rc != 0 and "白名单校验失败" in out, out)
    d = fixture("r-star-allowlist", [("config.txt", KEY)])
    (d / "audit.allowlist.json").write_text(json.dumps(
        {"allow": [{"path": "*", "reason": "broad"}]}))
    rc, out = run_audit(d, "--no-history")
    check("A/star-allowlist-rejected", rc != 0 and "禁止 *" in out, out)
    d = fixture("r-line-allowlist", [("config.txt", f"line1 {KEY}\nline2 {KEY}\n")])
    (d / "audit.allowlist.json").write_text(json.dumps(
        {"allow": [{"path": "config.txt", "rule": "secret-openai-key", "scope": "tree",
                    "line": 2, "reason": "fixture line2 only"}]}))
    rc, out = run_audit(d, "--no-history")
    ok = rc == 1 and "ALLOWED" in out and "config.txt:2" in out and "config.txt:1" in out
    check("A/line-allowlist-exact", ok, out)
    d = fixture("r-line-invalid", [])
    (d / "audit.allowlist.json").write_text(json.dumps(
        {"allow": [{"path": "config.txt", "rule": "secret-openai-key", "scope": "tree",
                    "line": 0, "reason": "bad"}]}))
    rc, out = run_audit(d, "--no-history")
    check("A/line-must-be-positive", rc != 0 and "正整数" in out, out)
    # history scope 拒绝行号条目（#8）
    d = fixture("r-line-history", [])
    (d / "audit.allowlist.json").write_text(json.dumps(
        {"allow": [{"path": "config.txt", "rule": "secret-openai-key", "scope": "history",
                    "line": 1, "reason": "bad"}]}))
    rc, out = run_audit(d, "--no-history")
    check("A/history-line-rejected", rc != 0 and "scope=history" in out, out)
    # 敏感词清单缺失：默认失败，--no-sensitive-terms 降级警告（#5）
    missing_env = dict(os.environ, HYPO_DSH_SENSITIVE_TERMS=str(ROOT / "nonexistent"))
    d = fixture("r-terms-missing", [])
    rc, out = run_audit(d, "--no-history", env=missing_env)
    check("A/terms-missing-fails", rc == 1 and "敏感词清单缺失" in out, out)
    rc, out = run_audit(d, "--no-history", "--no-sensitive-terms", env=missing_env)
    check("A/terms-missing-downgrade", rc == 0 and "审核不完整" in out, out)


# ================================================================ B: history

def test_history():
    d = new_repo("deleted-secret")
    (d / "secret.txt").write_text(KEY)
    commit(d, "fixture")
    (d / "secret.txt").unlink()
    commit(d, "remove")
    rc, out = run_audit(d)
    check("B/deleted-secret", rc == 1 and "history:" in out, out)

    # 以 “+++” 开头的内容行（#10）：提交后删除，只有历史扫描能发现
    d = new_repo("plus-content")
    (d / "doc.txt").write_text("+++CONFIG_MARKER_FAKE0123456789 " + KEY + "\n")
    commit(d, "plus")
    (d / "doc.txt").unlink()
    commit(d, "remove plus")
    rc, out = run_audit(d)
    check("B/plus-prefixed-content-line", rc == 1 and "secret-openai-key" in out, out)

    # 历史中删除的、名字本身带敏感信息的文件（#10）
    d = new_repo("deleted-filename")
    (d / "contact-fake@example.invalid.txt").write_text("x")
    commit(d, "add named")
    (d / "contact-fake@example.invalid.txt").unlink()
    commit(d, "remove named")
    rc, out = run_audit(d)
    check("B/deleted-filename-pii", rc == 1 and "pii-email" in out and "history" in out, out)

    # 历史中提交后又删除的压缩包，包内有密钥（#10）
    d = new_repo("deleted-archive")
    make_tgz(d / "payload.tgz", [("package/config.txt", KEY)])
    commit(d, "archive")
    (d / "payload.tgz").unlink()
    commit(d, "remove archive")
    rc, out = run_audit(d)
    check("B/history-archive-blob", rc == 1 and "secret-openai-key" in out
          and "history-blob" in out, out)

    d = new_repo("merge-only")
    git(d, "checkout", "-b", "side")
    (d / "side.txt").write_text("side")
    commit(d, "side")
    git(d, "checkout", "main")
    (d / "main.txt").write_text("main")
    commit(d, "main")
    git(d, "merge", "--no-ff", "--no-commit", "side")
    (d / "secret.txt").write_text(KEY)
    commit(d, "merge fixture")
    (d / "secret.txt").unlink()
    commit(d, "delete")
    rc, out = run_audit(d)
    check("B/merge-only", rc == 1 and "secret-openai-key" in out and "history:" in out, out)

    d = new_repo("history-path-size")
    (d / "node_modules").mkdir()
    (d / "node_modules" / "fixture.txt").write_text("fixture")
    (d / "big.txt").write_text("A" * (1024 * 1024 + 1))
    commit(d, "artifacts")
    (d / "node_modules" / "fixture.txt").unlink()
    (d / "node_modules").rmdir()
    (d / "big.txt").unlink()
    commit(d, "remove")
    rc, out = run_audit(d)
    check("B/history-node-modules", "size-node-modules" in out and "history-path" in out, out)
    check("B/history-large-blob", "size-history-large" in out, out)

    d = new_repo("nested")
    q = d / "sub"
    q.mkdir()
    (q / "LICENSE").write_text("MIT License\n")
    (q / "secret.txt").write_text(KEY)
    commit(d, "nested fixture")
    (q / "secret.txt").unlink()
    commit(d, "delete nested")
    rc, out = run_audit(q)
    check("B/nested-target", rc == 1 and "history:" in out, out)

    shallow = ROOT / "shallow"
    subprocess.run(["git", "clone", "--depth=1", (ROOT / "deleted-secret").as_uri(), str(shallow)],
                   env=GIT_ENV, capture_output=True, text=True)
    rc, out = run_audit(shallow)
    check("B/shallow-clone-fails", rc == 1 and "history-shallow" in out, out)

    d = fixture("broken-git", [])
    (d / ".git").mkdir()
    rc, out = run_audit(d)
    check("B/broken-git-fails", rc == 1 and "history-error" in out, out)

    # cat-file 失败（PATH 里的 git 包装器）→ history-error，且已扫到的密钥仍报出（#10/#12）
    d = new_repo("catfile-fail")
    (d / "secret.txt").write_text(KEY)
    commit(d, "fixture")
    bindir = ROOT / "gitwrap"
    bindir.mkdir(exist_ok=True)
    realgit = shutil.which("git")
    (bindir / "git").write_text(
        '#!/bin/sh\nif [ "$1" = "-C" ] && [ "$3" = "cat-file" ]; then exit 128; fi\n'
        f'exec "{realgit}" "$@"\n', encoding="utf-8")
    (bindir / "git").chmod(0o755)
    env = dict(AUDIT_ENV, PATH=str(bindir) + os.pathsep + os.environ["PATH"])
    rc, out = run_audit(d, env=env)
    check("B/catfile-failure-fails", rc == 1 and "history-error" in out
          and "secret-openai-key" in out, out)


# ================================================================ P: package mode

def test_package_mode():
    tmp = ROOT / "pkg"
    tmp.mkdir(exist_ok=True)
    # 不带 --allowlist 不崩溃且正常扫描（#1）
    tgz = tmp / "payload-v1.tgz"
    make_tgz(tgz, [("package/config.txt", KEY), ("LICENSE", "MIT\n")])
    p = subprocess.run([sys.executable, str(AUDIT), "--package", str(tgz), "--no-sensitive-terms"],
                       capture_output=True, text=True, env=AUDIT_ENV)
    out = p.stdout + p.stderr
    check("P/no-allowlist-no-crash", p.returncode == 1 and "secret-openai-key" in out
          and "Traceback" not in out and "sha256:" in out, out)
    # 嵌套包
    tgz2 = tmp / "nested-v2.tgz"
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as g:
        b = KEY.encode()
        i = tarfile.TarInfo("deep/config.txt")
        i.size = len(b)
        g.addfile(i, io.BytesIO(b))
    data = buf.getvalue()
    with tarfile.open(tgz2, "w:gz") as f:
        i = tarfile.TarInfo("inner.tgz")
        i.size = len(data)
        f.addfile(i, io.BytesIO(data))
    p = subprocess.run([sys.executable, str(AUDIT), "--package", str(tgz2), "--no-sensitive-terms"],
                       capture_output=True, text=True, env=AUDIT_ENV)
    check("P/nested-archive-secret", p.returncode == 1 and "inner.tgz" in p.stdout, p.stdout)
    # 白名单与版本无关（Sidebar 补充）：tgz 换名后同一条目仍生效
    wl = tmp / "wl.json"
    wl.write_text(json.dumps({"allow": [
        {"path": "package:package/config.txt", "rule": "secret-openai-key",
         "scope": "package", "line": 1, "reason": "fixture version-independent"}]}))
    tgz3 = tmp / "payload-v3.tgz"
    make_tgz(tgz3, [("package/config.txt", KEY), ("LICENSE", "MIT\n")])
    p = subprocess.run([sys.executable, str(AUDIT), "--package", str(tgz3),
                        "--allowlist", str(wl), "--no-sensitive-terms"],
                       capture_output=True, text=True, env=AUDIT_ENV)
    check("P/version-independent-allowlist", p.returncode == 0 and "ALLOWED" in p.stdout,
          p.stdout)
    # 包内行号白名单只豁免指定行（#8）
    wl2 = tmp / "wl2.json"
    wl2.write_text(json.dumps({"allow": [
        {"path": "package:package/config.txt", "rule": "secret-openai-key",
         "scope": "package", "line": 2, "reason": "line2 only"}]}))
    tgz4 = tmp / "payload-v4.tgz"
    make_tgz(tgz4, [("package/config.txt", f"a {KEY}\nb {KEY}\n"), ("LICENSE", "MIT\n")])
    p = subprocess.run([sys.executable, str(AUDIT), "--package", str(tgz4),
                        "--allowlist", str(wl2), "--no-sensitive-terms"],
                       capture_output=True, text=True, env=AUDIT_ENV)
    check("P/package-line-allowlist", p.returncode == 1 and "ALLOWED" in p.stdout
          and "FAIL" in p.stdout, p.stdout)
    # 第三方依赖降级为提示但不失败，且在报告中列出（Sidebar 补充）
    tgz5 = tmp / "payload-v5.tgz"
    make_tgz(tgz5, [("package/LICENSE", "MIT\n"),
                    ("package/node_modules/dep/x.js", f"token = '{KEY}';\n")])
    p = subprocess.run([sys.executable, str(AUDIT), "--package", str(tgz5), "--no-sensitive-terms"],
                       capture_output=True, text=True, env=AUDIT_ENV)
    check("P/node-modules-advisory", p.returncode == 0 and "NOTE" in p.stdout
          and "第三方依赖" in p.stdout, p.stdout)
    # 压缩包预算：小阈值触发（#6）
    tgz6 = tmp / "payload-v6.tgz"
    make_tgz(tgz6, [("package/big.txt", "B" * 2048), ("LICENSE", "MIT\n")])
    p = subprocess.run([sys.executable, str(AUDIT), "--package", str(tgz6), "--no-sensitive-terms",
                        "--archive-max-member-kb", "1"],
                       capture_output=True, text=True, env=AUDIT_ENV)
    check("P/archive-budget-member", p.returncode == 1 and "size-archive-budget" in p.stdout,
          p.stdout)
    tgz7 = tmp / "payload-v7.tgz"
    make_tgz(tgz7, [(f"package/f{i}.txt", "x" * 64) for i in range(10)] + [("LICENSE", "MIT\n")])
    p = subprocess.run([sys.executable, str(AUDIT), "--package", str(tgz7), "--no-sensitive-terms",
                        "--archive-max-members", "3"],
                       capture_output=True, text=True, env=AUDIT_ENV)
    check("P/archive-budget-members", p.returncode == 1 and "size-archive-budget" in p.stdout,
          p.stdout)
    # 嵌套深度超限（#6：不静默跳过）
    deep = tmp / "deep.tgz"
    with tarfile.open(deep, "w:gz") as f:
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as g:
            gb = "x".encode()
            gi = tarfile.TarInfo("inner")
            gi.size = len(gb)
            g.addfile(gi, io.BytesIO(gb))
        data = buf.getvalue()
        i = tarfile.TarInfo("l1.tgz")
        i.size = len(data)
        f.addfile(i, io.BytesIO(data))
    p = subprocess.run([sys.executable, str(AUDIT), "--package", str(deep), "--no-sensitive-terms",
                        "--archive-max-depth", "0"],
                       capture_output=True, text=True, env=AUDIT_ENV)
    check("P/archive-depth-fails", p.returncode == 1 and "size-archive-depth" in p.stdout,
          p.stdout)
    # 压缩包中的符号链接成员：链接名与目标都要扫（#9）
    tgz8 = tmp / "payload-v8.tgz"
    with tarfile.open(tgz8, "w:gz") as f:
        lm = tarfile.TarInfo("package/secret-link")
        lm.type = tarfile.SYMTYPE
        lm.linkname = "/etc/" + KEY
        f.addfile(lm)
        b = "MIT\n".encode()
        i = tarfile.TarInfo("LICENSE")
        i.size = len(b)
        f.addfile(i, io.BytesIO(b))
    p = subprocess.run([sys.executable, str(AUDIT), "--package", str(tgz8), "--no-sensitive-terms"],
                       capture_output=True, text=True, env=AUDIT_ENV)
    check("P/archive-symlink-member-scanned",
          p.returncode == 1 and "secret-openai-key" in p.stdout, p.stdout)
    # 敏感词清单缺失在包模式同样判失败（#5）
    p = subprocess.run([sys.executable, str(AUDIT), "--package", str(tgz)],
                       capture_output=True, text=True,
                       env=dict(os.environ, HYPO_DSH_SENSITIVE_TERMS=str(ROOT / "nonexistent")))
    check("P/package-terms-missing-fails",
          p.returncode == 1 and "敏感词清单缺失" in p.stdout, p.stdout)


# ================================================================ T: tree edges

def test_tree_edges():
    d = fixture("tree-edges", [])
    # 指向仓库外的符号链接：不跟随、不读目标内容，但链接目标字符串要扫（#9）
    outside_target = ROOT / ("outside-" + KEY[:20] + ".txt")   # 在被扫目录之外
    outside_target.write_text("outside content with " + KEY)
    os.symlink(outside_target, d / "link")
    rc, out = run_audit(d, "--no-history")
    check("T/symlink-not-followed", rc == 1 and "secret-openai-key" in out, out)  # 链接目标被扫
    check("T/symlink-content-not-read", KEY + "-target" not in out and "outside content" not in out, out)
    # 不可读文件（#9）
    d = fixture("unreadable", [])
    f = d / "secret.txt"
    f.write_text(KEY)
    f.chmod(0)
    rc, out = run_audit(d, "--no-history")
    f.chmod(0o644)
    check("T/unreadable-reported", rc == 1 and "scan-unreadable" in out, out)


# ================================================================ C: installer (no DSH needed)

def test_installer_static():
    tmp = ROOT / "install-static"
    tmp.mkdir(exist_ok=True)
    tgz = tmp / "first.tgz"
    make_bundle_tgz(tgz, "@fixture/first", "0.0.0-fixture")
    c = comp("first", tgz)

    h, p = run_install(manifest(tmp / "badsha.json", [dict(c, sha256="0" * 64)]),
                       "--dsh-version", "9.9.9")
    check("C/bad-sha", p.returncode == 1 and "sha256 不匹配" in p.stderr, p.stderr)

    # 包身份不匹配（name 与 manifest 不一致）（建议 C）
    tgz_id = tmp / "identity.tgz"
    make_bundle_tgz(tgz_id, "@fixture/other-name", "0.0.0-fixture")
    h, p = run_install(manifest(tmp / "identity.json",
                                [comp("identity", tgz_id, package="@fixture/first")]),
                       "--dsh-version", "9.9.9")
    check("C/package-identity-mismatch", p.returncode == 1 and "包身份不匹配" in p.stderr, p.stderr)

    bad = tmp / "malformed.json"
    bad.write_text("{")
    h, p = run_install(bad, "--dry-run")
    check("C/malformed-json", p.returncode == 1 and "不是合法 JSON" in p.stderr, p.stderr)

    missing = tmp / "missing.json"
    missing.write_text(json.dumps({"schema": "hypo-dsh-manifest/v1", "components": [c]}))
    h, p = run_install(missing, "--dry-run")
    check("C/missing-required-top", p.returncode == 1 and "dshVersion" in p.stderr, p.stderr)

    empty_ver = tmp / "emptyver.json"
    manifest(empty_ver, [c], dsh_version="  ")
    h, p = run_install(empty_ver, "--dry-run")
    check("C/invalid-version-string", p.returncode == 1 and "dshVersion" in p.stderr, p.stderr)

    remote = tmp / "remote.json"
    manifest(remote, [dict(c, url="https://example.invalid/not-a-release.tgz")])
    h, p = run_install(remote, "--dry-run")
    check("C/non-github-url", p.returncode == 1 and "只允许 GitHub Releases" in p.stderr, p.stderr)

    _, p = run_install(manifest(tmp / "dup.json", [c, dict(c, name="again")]), "--dry-run")
    check("C/duplicate-package-rejected", p.returncode == 1 and "重复" in p.stderr, p.stderr)

    _, p = run_install(manifest(tmp / "namex.json", [dict(c, name="../name-escape")]), "--dry-run")
    check("C/component-name-traversal", p.returncode == 1 and "不是安全 slug" in p.stderr, p.stderr)

    h, p = run_install(manifest(tmp / "prof.json", [c]), "--profile", "../../outside", "--dry-run")
    check("C/profile-traversal", p.returncode == 1 and "不是安全 slug" in p.stderr, p.stderr)

    # 版本检测不到：默认拒绝，dry-run 只警告（建议 B）
    h, p = run_install(manifest(tmp / "ver.json", [c]))
    check("C/unknown-version-rejected", p.returncode == 1 and "--allow-unknown-version" in p.stderr,
          p.stderr)
    h, p = run_install(manifest(tmp / "ver2.json", [c]), "--dry-run")
    check("C/unknown-version-dryrun-warns", p.returncode == 0 and "警告" in p.stderr, p.stderr)
    h, p = run_install(manifest(tmp / "ver3.json", [c], dsh_version=">=9999.0.0"),
                       "--dsh-version", "0.2.3")
    check("C/version-unsatisfied", p.returncode == 1 and "不满足" in p.stderr, p.stderr)

    # profile package.json 损坏：停止安装，不覆盖重建（#4）
    h = tmp / "corrupt-home" / "profiles" / "default"
    h.mkdir(parents=True, exist_ok=True)
    (h / "package.json").write_text("{")
    h2, p2 = run_install(manifest(tmp / "corrupt.json", [c]),
                         "--dsh-version", "9.9.9", home=tmp / "corrupt-home")
    check("C/corrupt-profile-stops", p2.returncode == 1 and "无法解析" in p2.stderr
          and (h / "package.json").read_text().strip() == "{", p2.stderr)

    # dry-run 完全不写盘（mktemp 探针）
    stage = ROOT / "stages"
    stage.mkdir(exist_ok=True)
    trace = ROOT / "trace.txt"
    real = subprocess.check_output(["sh", "-c", "command -v mktemp"], text=True).strip()
    wrapper = ROOT / "bin" / "mktemp"
    wrapper.parent.mkdir(exist_ok=True)
    wrapper.write_text('#!/bin/sh\np=$("' + real + '" "$@") || exit $?\n'
                       'if [ -d "$p" ]; then printf "CREATED_DIR %s\\n" "$p" >> "$TRACE"; fi\nprintf "%s\\n" "$p"\n')
    wrapper.chmod(0o755)
    env = dict(os.environ, TMPDIR=str(stage), TRACE=str(trace),
               PATH=str(wrapper.parent) + os.pathsep + os.environ["PATH"])
    h, p = run_install(manifest(tmp / "dry.json", [c]), "--dry-run",
                       home=ROOT / "dry-home", env=env)
    check("C/dry-run-writes-nothing", p.returncode == 0 and not trace.exists(), p.stdout + p.stderr)


# ================================================================ L: real load (needs DSH CLI)

def test_real_load():
    dsh_bin = DSH_BIN_DEFAULT
    try:
        subprocess.run(dsh_bin.split() + ["--help"], capture_output=True, timeout=60)
    except Exception:
        check("L/dsh-available", False, f"DSH CLI 不可用: {dsh_bin}")
        return
    tmp = ROOT / "load"
    tmp.mkdir(exist_ok=True)
    tgz = tmp / "first.tgz"
    make_bundle_tgz(tgz, "@fixture/first", "0.0.0-fixture")
    home = tmp / "home"
    m = manifest(tmp / "m.json", [comp("first", tgz)])
    h, p = run_install(m, "--dsh-bin", dsh_bin, "--dsh-version", "0.2.3", home=home)
    deps = json.loads((home / "profiles/default/package.json").read_text())
    ok = (p.returncode == 0
          and "@fixture/first" in deps.get("dependencies", {})
          and "@fixture/first" in deps.get("dsh", {}).get("profile", {}).get("bundles", []))
    check("L/real-install-and-register", ok, p.stdout + p.stderr)

    # dump-config 真实加载证据（安装器内部也会跑一次）
    dump = subprocess.run(dsh_bin.split() + ["--profile", "default", "--dump-config"],
                          capture_output=True, text=True,
                          env=dict(os.environ, DSH_HOME=str(home)), timeout=600)
    check("L/dump-config-loads-bundle",
          dump.returncode == 0 and "@fixture/first" in dump.stdout
          and "fixture-marker-row" in dump.stdout,
          dump.stdout[-500:] + dump.stderr[-500:])

    # 坏 bundle：非 bundle 包能装进依赖，但加载验收必须发现它不在组合结果里（真实校验链路）
    bad = tmp / "bad.tgz"
    make_tgz(bad, [("pkg/package.json", json.dumps({"name": "@fixture/bad", "version": "0.0.0"}))])
    h, p = run_install(manifest(tmp / "bad.json", [comp("bad", bad)]),
                       "--dsh-bin", dsh_bin, "--dsh-version", "0.2.3",
                       home=tmp / "bad-home")
    check("L/bad-bundle-rejected-by-dsh", p.returncode == 1, p.stdout + p.stderr)

    # 多组件事务回滚：第二个组件被 DSH 拒绝（非法 dsh.bundle）→ 第一个被 remove 回滚（#3）
    good = tmp / "good.tgz"
    make_bundle_tgz(good, "@fixture/good", "0.0.0-fixture")
    bad2 = tmp / "bad2.tgz"
    make_tgz(bad2, [("pkg/package.json", json.dumps(
        {"name": "@fixture/bad2", "version": "0.0.0-fixture", "dsh": {"bundle": {"patch": 123}}}))])
    home2 = tmp / "rollback-home"
    h, p = run_install(manifest(tmp / "rollback.json",
                                [comp("good", good), comp("bad2", bad2)]),
                       "--dsh-bin", dsh_bin, "--dsh-version", "0.2.3", home=home2)
    deps2 = json.loads((home2 / "profiles/default/package.json").read_text())
    check("L/transaction-rollback", p.returncode == 1
          and "@fixture/good" not in deps2.get("dependencies", {})
          and "回滚" in p.stdout + p.stderr, p.stdout + p.stderr)

    # --replace 预检：已安装组件无 --replace 拒绝，有 --replace 替换成功
    h, p = run_install(manifest(tmp / "again.json", [comp("first", tgz)]),
                       "--dsh-bin", dsh_bin, "--dsh-version", "0.2.3", home=home)
    check("L/replace-precheck", p.returncode == 1 and "--replace" in p.stderr, p.stderr)
    up = tmp / "first-up.tgz"
    make_bundle_tgz(up, "@fixture/first", "0.0.1-fixture")
    h, p = run_install(manifest(tmp / "upd.json", [comp("first", up, version="0.0.1-fixture")]),
                       "--dsh-bin", dsh_bin, "--dsh-version", "0.2.3",
                       "--replace", home=home)
    deps3 = json.loads((home / "profiles/default/package.json").read_text())
    check("L/replace-with-flag", p.returncode == 0
          and deps3["dependencies"]["@fixture/first"].endswith("first-up.tgz"),
          p.stdout + p.stderr)


# ================================================================ S: self & template

def test_self():
    rc, out = run_audit(REPO, env=os.environ)
    check("SELF/umbrella-passes", rc == 0, out)
    isolated_template = ROOT / "template-source"
    shutil.copytree(TEMPLATE, isolated_template)
    rc, out = run_audit(isolated_template)
    check("SELF/template-passes", rc == 0, out)
    # 未实例化的模板拷贝：只有靠模板自带的豁免才能过；按 README 实例化说明
    # 删除这些豁免后，未替换的占位符必须导致失败（#14）
    inst = ROOT / "template-instance"
    shutil.copytree(TEMPLATE, inst)
    rc, out = run_audit(inst)
    check("SELF/template-waivers-are-explicit", rc == 0 and "ALLOWED" in out
          and out.count("ALLOWED") >= 10, out)
    (inst / "audit.allowlist.json").unlink()
    rc, out = run_audit(inst)
    check("SELF/unfilled-template-fails-without-waivers",
          rc == 1 and "hygiene-placeholder" in out, out)
    # 按说明替换全部占位符后应通过
    for f in inst.iterdir():
        if f.is_file() and f.suffix in (".md", ".json"):
            t = f.read_text(encoding="utf-8")
            t2 = re.sub(r"\{\{[A-Z0-9_]+\}\}", "filled", t)
            if t2 != t:
                f.write_text(t2, encoding="utf-8")
    rc, out = run_audit(inst)
    check("SELF/filled-template-passes", rc == 0, out)


if __name__ == "__main__":
    try:
        skip_load = "--skip-load" in sys.argv
        test_rules()
        test_history()
        test_package_mode()
        test_tree_edges()
        test_installer_static()
        if not skip_load:
            test_real_load()
        test_self()
        print(f"\n{len(PASS)} passed, {len(FAIL_)} failed")
        if FAIL_:
            print("failed:", ", ".join(FAIL_))
            sys.exit(1)
    finally:
        resolved = ROOT.resolve()
        if resolved.parent != Path(tempfile.gettempdir()).resolve() or not resolved.name.startswith("oss-regress-"):
            raise RuntimeError("Refusing unsafe audit fixture cleanup")
        shutil.rmtree(resolved)
