# Comparing Leg with plain agents

A plan, not a result. No real model has been run for it. It says what is known,
what is only believed, and which run would settle it.
[Harness Arena](https://github.com/ucsandman/harness-arena) runs the battles and
does the arithmetic.

## Observed

Each line is a test you can run. All of them use fake agents on one machine
(Windows 11, Node 26).

| fact | run |
|------|-----|
| An agent that hits its limit mid-task is followed by another one in the same worktree, and the card ends checked | `node --test test/lifecycle.test.mjs` |
| A card whose tests fail is shown as failed, though its agent said done; a card with no check is never shown as checked | the same file |
| From a project id alone, a new process sorts 50 cards into 12 checked, 25 only claimed and 13 missing, and starts only the startable ones | `node --test test/project-recovery.test.mjs` |
| A cut-off pull request or network step is not repeated | the same file |
| An approval for an older version of a card is refused | `node --test test/hub.test.mjs test/hub-server.test.mjs` |

These show that the mechanism does what it says. They say nothing about whether
it helps a real agent do better work.

## Believed, not tested

1. Leg does not make a single uninterrupted agent better at a task, and costs
   little time.
2. After a real usage limit, a second agent with the bundle finishes more often
   and with fewer tokens than one that starts from the checkout alone.
3. People act on fewer false "done" messages when a check stands beside the
   claim.
4. The portable harness helps the agent a hand-off lands on.

## What Arena can and cannot do today

Arena compares two *configurations of one agent CLI*: a harness repository
against `vanilla`, same prompt, same commit, same checks. So it can test belief
4 now.

It cannot put Leg on a side yet. Leg launches agents, and Arena has adapters for
Claude Code, Codex, Gemini CLI, OpenCode and its own fake, not for Leg. It also
counts a battle as comparable only when both sides finish, and a usage limit
ends a run. Beliefs 1 and 2 need the two pieces below, in the Arena repository.

| missing piece | smallest version |
|---------------|------------------|
| a `leg` adapter | runs one card through `leg card run` in the battle workspace with a throwaway `LEG_HOME`, and maps the card's events to Arena's |
| an interruption | a wrapper that stops the first agent after a fixed number of tool calls, the same on both sides, reported as a limit |

## The comparison

The tasks are in [arena-pack.yaml](arena-pack.yaml): two real defects from
this repository, pinned to commit `9260719`, where both checks fail.

| experiment | side A | side B | settles | ready |
|------------|--------|--------|---------|-------|
| 1. harness | vanilla | the harness Leg carries over | belief 4 | yes |
| 2. overhead | vanilla | Leg with one agent | belief 1 | needs the adapter |
| 3. hand-off | second agent, same checkout, original prompt | second agent, same checkout, Leg's bundle | belief 2 | needs the adapter and the interruption |

Side A in experiment 3 is a fair rival: it has every file the first agent left.
Comparing a hand-off with an agent that simply stopped would prove nothing.

**Decided before running:**

- Primary measure: Arena's correctness gates, which are the checks in the pack.
  Tokens and time only break ties.
- Also recorded for each run: whether the agent said done while the check
  failed, and how many times a person had to step in.
- At least 5 trials of each task, so 10 battles in an experiment. Arena calls
  10 to 29 comparable battles medium evidence: a direction, not a size. A
  number in public needs 30.
- Same model, same agent version, same machine, sides alternating. Each report
  names all three.
- Belief 1 fails if Leg is correct less often, or its median time is more than
  10% longer. Belief 2 fails if the bundle does not finish more tasks. A failed
  belief is published like a confirmed one.

## Running it

Free, and proves only the plumbing:

```
arena benchmark validate docs/arena-pack.yaml
arena benchmark run arena-smoke --a vanilla --b vanilla --agent fake
```

Experiment 1 spends your subscription: 2 tasks, 5 trials and 2 sides are 20
agent runs for each agent you test.

```
arena experiment run --kind comparison --control vanilla --treatment <harness repo@commit> --benchmark docs/arena-pack.yaml --agent claude-code --trials 5
```

Arena starts agents with their permission prompts off inside a disposable
worktree. Leg does not do that by default, so experiment 2 has to give both
sides the same permissions or it measures the prompts.
