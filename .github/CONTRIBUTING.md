# Contributing to agent-plane-t3

There are lots of ways to contribute to agent-plane-t3:

* weighing in on [issues that need a decision]
* filing a bug report with reproduction steps, or a feature request
* reviewing [pull requests] and testing changes locally
* improving documentation
* becoming an [approved contributor]

[issues that need a decision]: https://github.com/speedshop/agent-plane-t3/issues?q=is%3Aopen+is%3Aissue+label%3Aneeds-decision
[ready]: https://github.com/speedshop/agent-plane-t3/issues?q=is%3Aopen+is%3Aissue+label%3Aready
[pull requests]: https://github.com/speedshop/agent-plane-t3/pulls
[approved contributor]: https://github.com/speedshop/agent-plane-t3/blob/main/.github/APPROVED_CONTRIBUTORS

## How to contribute

**Your human braincells to help us decide what to do next:** We don't need you to open an agent, prompt "open PR for issue X", and submit that to us. We can do that ourselves. What we _do_ need is for you to help us decide what the right behavior is, clarify the next action on open issues, and help shape what agent-plane-t3 should be.

**Report bugs with minimal reproducible examples:** Reporting real issues you hit with clear reproduction steps is one of the highest-value contributions you can make.

**Weigh in on open questions:** Every open issue is in one of three states:

* [`needs-decision`][issues that need a decision]: we haven't decided what agent-plane-t3 should do yet. Read the thread and add your use case, expected behavior, or tradeoffs we missed.
* [`ready`][ready]: a maintainer has decided the next step is clear enough that the right pull request is obvious.
* No label: a maintainer hasn't triaged it yet.

Only maintainers apply `ready`.

**First-time PR contributors:** Every pull request in agent-plane-t3 (except from maintainers or docs-only changes under `docs/`) must reference an issue labeled `ready`. If you haven't had a pull request merged into agent-plane-t3 before, start by commenting on the issue (or opening a new one) to briefly explain the problem and your proposed approach. A maintainer will approve your account to open pull requests (via `/approve`), after which you can open your PR. Unapproved first-time PRs and PRs without a linked `ready` issue are automatically closed.

**Code review:** Take a look at open pull requests and leave feedback. Code review isn't just for maintainers.

## Running tests

Requires Node.js >= 24:

```sh
node --test
```

## Pull requests

All pull requests (except from maintainers or docs-only changes under `docs/`) must reference an issue labeled [`ready`][ready] (for example, `Fixes #123`) in the PR description. If the issue is still `needs-decision`, help settle it on the issue first. If you are a first-time PR contributor, comment on the relevant issue first so a maintainer can add you to `.github/APPROVED_CONTRIBUTORS` via `/approve`. PRs from unapproved accounts or without a linked `ready` issue are automatically closed by CI.

If you use AI tools to assist with a pull request, you are still fully responsible for the submission: disclose any AI assistance in the PR description, verify the changes and tests yourself, and be able to explain your code and respond to review feedback in your own words.

For bug fixes, consider structuring your PR as at least two commits: the first commit adds a failing test reproducing the bug, and the second commit fixes it.
