@~/.claude/AGENTS.md

## Before opening a pull request

Run `pnpm check` (formatting, lint rules and typecheck) and include the result in the PR description. Don't report work as done until it passes. CI also runs the tests and the build.

- For UI changes, check the change in the browser preview and attach a screenshot with `gh pr edit <n> --attach ./shot.jpg` (reference it in the body as `![alt](./shot.jpg)`; gh rewrites the links).
- If the repository has a `REVIEW.md`:
  - Before pushing, review your own diff against it with a general-purpose subagent (not a fork — it should start with a fresh context). Have it also report any rule your diff makes stale (it deletes, renames or replaces a path, module, pattern or ignored folder the rule names).
  - Update or remove those stale rules in the same PR.
  - If a reviewer keeps flagging something that is intended, add it under what not to flag, with the reason.
  - If you change `REVIEW.md`, say in the PR description which rules changed and why.
- If a reviewer flags the same kind of issue repeatedly, fix the cause, not just the instance: a lint rule or test if one can catch it, otherwise a `REVIEW.md` rule (or this file).
- If the diff touches a path in `.github/CODEOWNERS`, it needs a human merge; say so at the top of the PR description with an `> [!IMPORTANT]` alert.
