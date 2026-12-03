# Loadout in one page

Loadout keeps your add-ons (skills, subagents, MCP servers, modes) out of sight until a task needs them. If loadout breaks, your prompt still goes through.

## 1. Install

```sh
# Linux and macOS
curl -fsSL https://github.com/AdithyaK3106/loadout/releases/latest/download/install.sh | sh
```

```powershell
# Windows (PowerShell 5.1 or newer)
irm https://github.com/AdithyaK3106/loadout/releases/latest/download/install.ps1 -OutFile install.ps1
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

It asks nothing. Restart Claude Code afterwards.

## 2. Ask your AI to set it up

In Claude Code, say: **set up loadout**. It asks a few questions, shows what it will switch on, and changes nothing until you say yes. Changing something later works the same way: ask. "Undo that", "update loadout" and "fix loadout" work too. Using another AI? Give it [SETUP-FOR-AI.md](SETUP-FOR-AI.md).

Then just work. Coding tasks are routed by themselves.

## 3. Four slash commands

| Command | Does |
|---|---|
| `/loadout-status` | what is active now |
| `/loadout-why` | what was picked and why |
| `/loadout-off` | stop routing in this project |
| `/loadout-on` | start it again |

In a terminal, `loadout` on its own says what is on, what was spent this month and whether anything is broken.

## 4. Uninstall

```sh
loadout uninstall
```

It shows what it will remove and asks whether to keep your loadout data. Your own skills and plugins that loadout switched off are switched back on.

Everything else, including commands for scripts and troubleshooting: [DEVELOPER.md](DEVELOPER.md).
