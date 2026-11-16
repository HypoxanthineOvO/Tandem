# Sidebar validation notes

## Remaining environment-related failure

On this machine, Git 2.43 does not support the checkout guard's `git checkout --end-of-options` form (available from Git 2.44). `packages/sidebar/tests/git.spec.ts` retains its failing assertion rather than skipping or weakening it. This integration does not change checkout behavior. Use a supported newer Git for that path; the current full test result is not all-green on Git 2.43.

## Dictionary parity

The imported repository omitted 23 runtime-label keys from 18 non-English/Chinese dictionaries. The Tandem integration adds the existing English strings explicitly to those dictionaries, preserving their existing English fallback behavior without changing UI logic. The dictionary parity test passes; these fallback labels still need native-language translations.

## Snapshot-repository tests

Git smoke tests use a throwaway 12-commit fixture rather than assuming the published repository has ten previous commits. This allows the requested one-snapshot history without changing production Git operations. Linked Core client components share the test renderer's React instance through Vitest deduplication.
