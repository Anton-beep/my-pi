# Working instructions

## Git identity

For commits, use the repository's configured Git author and committer identity. Never substitute an agent, project, placeholder, or temporary identity through Git configuration, `-c`, `--author`, or environment variables. If the identity is missing or a different identity appears necessary, stop and ask the user. Do not add agent co-author trailers unless explicitly requested.

## Skills

Before writing, changing, or restructuring code, check the skill list and read the matching skill. If there is even a small chance one applies, read it before acting — including before your first edit, not after it.

- A file too large, too many responsibilities, or asked to split / merge / simplify / tidy / restructure → `refactoring-safely`
- About to hand-write a helper, parser, validator, retry loop, config loader, or start a new module, package, script, or repo → `preferring-existing-libraries`
- About to add, change, or remove a comment or docstring → `writing-code-comments`

Announce "Using <skill> to <purpose>" before following a skill.
