#!/usr/bin/env python3
"""Keyless installer tests using synthetic Core and plugin archives."""
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("installer", HERE / "install.py")
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


def archive(path, files):
    with tarfile.open(path, "w:gz") as tf:
        for name, body in files.items():
            raw = body.encode()
            member = tarfile.TarInfo(name)
            member.size = len(raw)
            tf.addfile(member, io.BytesIO(raw))


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="tandem-test-")
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.artifacts = self.root / "artifacts"
        self.artifacts.mkdir()
        self.prefix = self.root / "core"
        self.home = self.root / "data"
        self.manifest = self.root / "manifest.json"
        self.data = json.loads((HERE.parent / "manifest.lock.json").read_text())
        core = self.data["components"][0]
        core["install"] = []
        core["cli"] = [sys.executable, "{prefix}/fake.py"]
        fake = '''import os,sys,json,tarfile
from pathlib import Path
home=Path(os.environ['DSH_HOME'])
if 'plugin' in sys.argv:
 p=home/'profiles'/'web';p.mkdir(parents=True,exist_ok=True)
 with tarfile.open(sys.argv[-1]) as tf: pkg=json.load(tf.extractfile('package/package.json'))
 data=json.loads((p/'package.json').read_text()) if (p/'package.json').exists() else {'dependencies':{}}
 data['dependencies'][pkg['name']]='file:'+sys.argv[-1]
 (p/'package.json').write_text(json.dumps(data))
 (p/'pnpm-lock.yaml').write_text(json.dumps(data))
 if os.environ.get('FIXTURE_FAIL')=='add': sys.exit(7)
else:
 if os.environ.get('FIXTURE_FAIL')=='verify': sys.exit(8)
 print('@tandem-dsh/agent-teams @tandem-dsh/sidebar @tandem-dsh/sidebar-audio @tandem-dsh/sidebar-video')
'''
        archive(self.artifacts / core["artifact"], {core["root"] + "/fake.py": fake})
        for c in self.data["components"][1:]:
            archive(self.artifacts / c["artifact"], {"package/package.json": json.dumps({
                "name": c["package"], "version": c["version"]})})
        for c in self.data["components"]:
            c["sha256"] = hashlib.sha256((self.artifacts / c["artifact"]).read_bytes()).hexdigest()
        self.save()

    def save(self):
        self.manifest.write_text(json.dumps(self.data))

    def run_install(self, *extra, fail=None):
        env = dict(os.environ)
        env.pop("FIXTURE_FAIL", None)
        if fail:
            env["FIXTURE_FAIL"] = fail
        return subprocess.run([sys.executable, str(HERE / "install.py"),
            "--manifest", str(self.manifest), "--local-artifacts", str(self.artifacts),
            "--prefix", str(self.prefix), "--dsh-home", str(self.home), *extra],
            capture_output=True, text=True, env=env)

    def test_dry_run_writes_nothing(self):
        result = self.run_install("--dry-run")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.prefix.exists())
        self.assertFalse(self.home.exists())

    def test_fake_core_install_and_load(self):
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((self.home / "profiles/web/package.json").exists())
        self.assertIn("--dump-config", result.stdout)
        startup = next(line for line in result.stdout.splitlines() if line.startswith("启动:"))
        self.assertTrue(startup.endswith(" web"), startup)
        self.assertNotIn("web --profile", startup)

    def test_bad_sha_stops_before_mutation(self):
        self.data["components"][1]["sha256"] = "1" * 64
        self.save()
        result = self.run_install()
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(self.prefix.exists())
        self.assertFalse(self.home.exists())

    def test_bad_identity_stops_before_mutation(self):
        self.data["components"][1]["package"] = "@fixture/wrong"
        self.save()
        result = self.run_install()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("包身份不匹配", result.stderr)
        self.assertFalse(self.prefix.exists())

    def test_install_and_verify_failures_restore_complete_profile(self):
        for failure in ("add", "verify"):
            with self.subTest(failure=failure):
                self.prefix.mkdir(exist_ok=True)
                (self.prefix / "original").write_text("core")
                profile = self.home / "profiles/web"
                profile.mkdir(parents=True, exist_ok=True)
                original = '{"dependencies":{"old":"1.0.0"}}'
                (profile / "package.json").write_text(original)
                (profile / "pnpm-lock.yaml").write_text("original-lock")
                result = self.run_install("--replace", fail=failure)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual((profile / "package.json").read_text(), original)
                self.assertEqual((profile / "pnpm-lock.yaml").read_text(), "original-lock")
                self.assertEqual((self.prefix / "original").read_text(), "core")
                self.assertFalse((self.prefix / "fake.py").exists())

    def test_reject_core_path_traversal(self):
        malicious = self.root / "bad.tar.gz"
        archive(malicious, {"../outside": "fixture"})
        with self.assertRaises(SystemExit):
            installer.unpack_core(malicious, self.root / "extract", "root")
        self.assertFalse((self.root / "outside").exists())

    def test_duplicate_artifact_rejected(self):
        self.data["components"][2]["artifact"] = self.data["components"][1]["artifact"]
        self.save()
        result = self.run_install("--dry-run")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("唯一", result.stderr)

    def test_prefix_symlink_rejected(self):
        target = self.root / "real"
        target.mkdir()
        self.prefix.symlink_to(target, target_is_directory=True)
        result = self.run_install()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("符号链接", result.stderr)

    def test_cross_filesystem_rollback(self):
        other_disk = Path('/dev/shm')
        if not other_disk.is_dir() or other_disk.stat().st_dev == self.root.stat().st_dev:
            self.skipTest('requires a second writable filesystem')
        try:
            other = tempfile.TemporaryDirectory(prefix='tandem-cross-disk-', dir=other_disk)
        except OSError:
            self.skipTest('second filesystem is not writable')
        self.addCleanup(other.cleanup)
        self.home = Path(other.name) / 'data'
        self.test_install_and_verify_failures_restore_complete_profile()

    def test_cross_filesystem_workflow_rollback(self):
        other_disk = Path('/dev/shm')
        if not other_disk.is_dir() or other_disk.stat().st_dev == self.root.stat().st_dev:
            self.skipTest('requires a second writable filesystem')
        try:
            other = tempfile.TemporaryDirectory(prefix='tandem-workflow-cross-', dir=other_disk)
        except OSError:
            self.skipTest('second filesystem is not writable')
        self.addCleanup(other.cleanup)
        self.home = Path(other.name) / 'data'
        skills = self.home / 'skills'
        skills.mkdir(parents=True)
        (skills / 'sentinel').write_text('original')
        self.prefix.mkdir()
        (self.prefix / 'sentinel').write_text('original-core')
        def workflow(stage, home):
            (home / 'skills' / 'new-skill').write_text('new')
        with patch.object(installer, 'install_workflow', workflow), patch.object(
                installer, 'verify_load', side_effect=SystemExit(9)):
            with self.assertRaises(SystemExit):
                installer.bootstrap(['--manifest', str(self.manifest), '--local-artifacts',
                    str(self.artifacts), '--prefix', str(self.prefix), '--dsh-home',
                    str(self.home), '--with-hypo-workflow', '--replace'])
        self.assertEqual((skills / 'sentinel').read_text(), 'original')
        self.assertFalse((skills / 'new-skill').exists())
        self.assertEqual((self.prefix / 'sentinel').read_text(), 'original-core')
        self.assertFalse((self.home / 'profiles/web').exists())

    def test_rollback_continues_after_target_error(self):
        first = self.root / 'first'
        second = self.root / 'second'
        for target in (first, second):
            target.mkdir()
            (target / 'value').write_text('original')
        snapshots = [installer.snapshot_target(first), installer.snapshot_target(second)]
        for target in (first, second):
            (target / 'value').write_text('changed')
        rename = Path.rename
        def injected(path, destination):
            if path == first:
                raise OSError('fixture rename failure')
            return rename(path, destination)
        with patch.object(Path, 'rename', injected):
            errors = installer.restore_targets(snapshots)
        self.assertEqual(len(errors), 1)
        self.assertEqual((second / 'value').read_text(), 'original')

    def test_file_dependencies_survive_exit_and_reinstall(self):
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        deps = json.loads((self.home / 'profiles/web/package.json').read_text())['dependencies']
        lock = (self.home / 'profiles/web/pnpm-lock.yaml').read_text()
        for component in self.data['components'][1:]:
            path = Path(deps[component['package']].removeprefix('file:'))
            self.assertEqual(path.parent.name, component['sha256'])
            self.assertIn(str(path), lock)
            installer.verify_tgz(component, path)
            reinstalled = subprocess.run([sys.executable, str(self.prefix / 'fake.py'),
                'plugin', '--profile', 'web', 'add', '--save-exact', str(path)],
                env=dict(os.environ, DSH_HOME=str(self.home)), capture_output=True, text=True)
            self.assertEqual(reinstalled.returncode, 0, reinstalled.stderr)

    def test_skills_root_symlinks_rejected_with_workflow(self):
        self.home.mkdir()
        for dangling in (False, True):
            with self.subTest(dangling=dangling):
                target = self.root / ('missing-skills' if dangling else 'external-skills')
                if not dangling:
                    target.mkdir()
                    (target / 'sentinel').write_text('original')
                skills = self.home / 'skills'
                skills.symlink_to(target, target_is_directory=True)
                result = self.run_install('--with-hypo-workflow')
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('技能根目录', result.stderr)
                self.assertFalse(self.prefix.exists())
                self.assertTrue(skills.is_symlink())
                if not dangling:
                    self.assertEqual((target / 'sentinel').read_text(), 'original')
                skills.unlink()

    def test_without_workflow_does_not_touch_skills(self):
        self.home.mkdir()
        external = self.root / 'external-skills'
        external.mkdir()
        (external / 'sentinel').write_text('original')
        skills = self.home / 'skills'
        skills.symlink_to(external, target_is_directory=True)
        result = self.run_install(fail='verify')
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(skills.is_symlink())
        self.assertEqual((external / 'sentinel').read_text(), 'original')
        result = self.run_install()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue(skills.is_symlink())

    def test_update_manifest_hashes(self):
        result = subprocess.run([sys.executable, str(HERE / "update-manifest"),
            str(self.artifacts), "--manifest", str(self.manifest)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        updated = json.loads(self.manifest.read_text())
        expected = json.loads(json.dumps(self.data["components"]))
        for component in expected:
            for platform in component.get("platformArtifacts", {}).values():
                if platform and platform.get("artifact") == component["artifact"]:
                    platform["sha256"] = component["sha256"]
        self.assertEqual(updated["components"], expected)


if __name__ == "__main__":
    unittest.main()
