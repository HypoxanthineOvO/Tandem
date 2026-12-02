# Audit Tandem before release

Run the audit from the repository root. It checks the tracked worktree, the reachable Git history, and the upstream attribution files. Its report masks detected values and includes rule IDs, locations, and a short fingerprint. Treat a nonzero result as an unresolved audit.

```sh
python3 tools/audit/audit.py .
python3 tools/audit/run_tests.py
```

Before a release audit, populate a private sensitive terms file at the location described in [the sample](sensitive-terms.example.txt). Use `HYPO_DSH_SENSITIVE_TERMS` to point at a different local file. For a package scan, pass your tarball with `--package`. To inspect just the tracked worktree, use `--no-history`.

Keep legitimate upstream author credits and deliberately synthetic regression inputs. Review the finding before adding an entry to [the repository allowlist](../../audit.allowlist.json). A worktree exemption identifies the exact file, rule, and line and states why the match is expected. Historical reports identify the commit and path. Review those independently because historical exemptions apply to a whole file and rule within history.
