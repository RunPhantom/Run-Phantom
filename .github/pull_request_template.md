## Summary

What this changes and why.

## How to test

Steps a reviewer can follow, including any data or provider setup.

## Verification

Commands you ran and their results:

- [ ] `bun x tsc --noEmit` and `(cd app && bun x tsc --noEmit)`
- [ ] `bun run lint`
- [ ] `bun run test` (or the affected test files)
- [ ] Playwright specs for UI changes (`cd app && bun x playwright test <spec>`)
- [ ] Screenshots attached for visible UI changes

## Risk and rollback

What could break, and how to undo it.

Closes #
