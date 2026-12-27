# GUARDS.md GitHub Action

Reusable zero-dependency composite GitHub Action that validates root and nested `GUARDS.md` 1.0 files, verifies monotonic tightening across subdirectories, and posts a structured JSON summary to the workflow Step Summary.

## Workflow example

```yaml
name: Policy Check
on: [pull_request]
jobs:
  guards:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      - uses: actions/setup-node@v5
        with:
          node-version: '22'
      - uses: framerslab/agentos/packages/guards-action@master
        with:
          working-directory: '.'
```
