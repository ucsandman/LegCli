# Leg

Start a coding agent with `leg claude`, `leg codex`, `leg agy` or `leg grok`.
Leg opens a local board and keeps a handoff up to date. When the agent hits a usage limit,
Leg can start the next available agent in the same terminal with the current context.

[Watch the 53-second handoff](https://legcli.com/#handoff) · [Full guide](docs/full-guide.md) · [Troubleshooting](docs/full-guide.md#troubleshooting)

## Quick start

You need Node.js 22+, Git, Python with pip and a signed-in coding CLI. For a handoff,
have a second working option in your [configuration](docs/configuration.md).

```sh
npm install -g @ucsandman/legcli
python -m pip install -U context-handoff-bundle
```

From the repository you want to work in, start the CLI you're signed into. For example,

```sh
leg claude
```

The [board](http://127.0.0.1:4747) opens on the first launch. Look for your terminal,
branch and usage. Keep working in the terminal. Your agent's approval settings stay in
place by default. See [what Leg changes](docs/full-guide.md#what-is-and-is-not-touched).

[Context Handoff Bundle](https://github.com/ucsandman/context-handoff-bundle) saves
the context and checks for file drift. Leg monitors the session and manages the switch.
[Adapter evidence](docs/adapters.md) records what was tested for each CLI.
Check the [verification status](https://github.com/ucsandman/legcli/issues/2) before relying on a newer client.

![Leg handing off from Claude Code to Codex](https://legcli.com/img/leg-handoff.gif)

## License and help

Leg is [commercial software](LICENSE) with a 14-day trial. See [pricing and terms](docs/full-guide.md#license-and-pricing)
and run `leg license status` to check your trial.

[Getting started](docs/getting-started.md) · [Board](docs/board-guide.md) · [CLI reference](docs/full-guide.md#cli-reference) · [Privacy](docs/full-guide.md#privacy-and-attribution) · [Contributing](CONTRIBUTING.md)
