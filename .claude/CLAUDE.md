@~/.claude/AGENTS.md

## Before opening a pull request

Run `pnpm check` (formatting, lint rules and typecheck) and include the result in the PR description. Don't report work as done until it passes. CI also runs the tests and the build.

- For UI changes, check the change in the browser preview and attach a screenshot with `gh pr edit <n> --attach ./shot.jpg` (reference it in the body as `![alt](./shot.jpg)`; gh rewrites the links).
- If the repository has a `REVIEW.md`, review your own diff against it before pushing, with a general-purpose subagent (not a fork — it should start with a fresh context). Have it also report any `REVIEW.md` rule that the diff makes stale or that no longer matches the code.
- If the repository has a `REVIEW.md`, keep it current in the same PR as the change that affects it:
  - If the diff deletes, renames or replaces something a rule names (a path, module, pattern or ignored folder), update or remove that rule.
  - If a reviewer keeps flagging something that is intended, add it under what not to flag, with the reason.
  - If the same real issue keeps coming back and no lint rule or test can catch it, add a rule.
  - Say in the PR description which `REVIEW.md` rules changed and why.
- If the diff touches a path in `.github/CODEOWNERS`, say so in the PR description; it needs a human merge.
- If a reviewer flags the same kind of issue repeatedly, fix the cause (a lint rule, a test, `REVIEW.md`, or this file), not just the instance.
