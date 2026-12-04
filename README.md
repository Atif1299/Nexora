<p align="center">
  <a href="https://nexora.visionscraft.tech">
    <img src=".github/assets/banner.webp" alt="Nexora - the agentic IDE that plans, prices, asks, then ships" width="100%">
  </a>
</p>

<p align="center">
  <a href="https://github.com/Atif1299/Nexora/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/Atif1299/Nexora?style=for-the-badge&label=release&color=0B8550&labelColor=0b100e"></a>
  <a href="https://github.com/Atif1299/Nexora/actions/workflows/nexora-release.yml"><img alt="Release build" src="https://img.shields.io/github/actions/workflow/status/Atif1299/Nexora/nexora-release.yml?style=for-the-badge&label=release%20build&labelColor=0b100e"></a>
  <img alt="Windows 10 and 11" src="https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-43E6A1?style=for-the-badge&labelColor=0b100e">
  <img alt="Engine tests" src="https://img.shields.io/badge/engine%20tests-1%2C642%20passing-43E6A1?style=for-the-badge&labelColor=0b100e">
  <img alt="MCP servers" src="https://img.shields.io/badge/MCP%20servers-22%20built%20in-43E6A1?style=for-the-badge&labelColor=0b100e">
</p>

<p align="center">
  <a href="https://nexora.visionscraft.tech/download"><b>Download for Windows</b></a>
  &nbsp;&middot;&nbsp;
  <a href="https://nexora.visionscraft.tech">Website</a>
  &nbsp;&middot;&nbsp;
  <a href="https://nexora.visionscraft.tech/features">Features</a>
  &nbsp;&middot;&nbsp;
  <a href="https://nexora.visionscraft.tech/compare">Compare</a>
  &nbsp;&middot;&nbsp;
  <a href="https://nexora.visionscraft.tech/changelog">Changelog</a>
  &nbsp;&middot;&nbsp;
  <a href="https://nexora.visionscraft.tech/security">Security</a>
</p>

<br>

<p align="center">
  <img src=".github/assets/hero.png" alt="Nexora in Plan mode: one request becomes a four-step plan across Claude, Stripe, GitHub and Vercel, approved once, then run" width="92%">
</p>

<p align="center"><sub>One request, one plan, one approval. Code, payments, a pull request and a preview deploy, with the cost shown before anything runs.</sub></p>

<br>

## Why Nexora

AI agents write excellent code. Then the rest of the day goes into gluing it to GitHub, Stripe, Vercel and the database by hand.

**Nexora finishes the job.** You describe the outcome. Nexora turns it into a plan across your editor, your platforms and your agents, tells you what it will cost, waits for one approval, runs every step live, and can undo what it did, including actions outside the editor.

<table>
  <tr>
    <td width="33%" valign="top">
      <h3>Plans you approve</h3>
      One request becomes a dependency graph with readiness, cost and undo for every step. Nothing with a side effect runs until you say so.
    </td>
    <td width="33%" valign="top">
      <h3>Any agent is a step</h3>
      Nexora's own agent, Claude Code, Cursor or Cline in a git worktree, your subagents, or a remote A2A agent. One plan, one approval, one cost quote.
    </td>
    <td width="33%" valign="top">
      <h3>An agent at the leaders' level</h3>
      Live edits with Keep and Undo, a real terminal, a real browser, ripgrep, diagnostics after every edit, web search, and 50 turns per task.
    </td>
  </tr>
  <tr>
    <td width="33%" valign="top">
      <h3>Brings your setup along</h3>
      Skills, slash commands, subagents, hooks, rules, plugins and marketplaces in Claude Code's and Cursor's own formats. Your existing setup works as it is.
    </td>
    <td width="33%" valign="top">
      <h3>Constellation</h3>
      Your codebase as a living graph. The files each step changes light up while it runs, and everything that imports them is ringed as the blast radius.
    </td>
    <td width="33%" valign="top">
      <h3>Local-first, updates itself</h3>
      The engine runs on your machine. Bring your own keys or sign in to Nexora Cloud. New releases arrive in-app, checked by sha256.
    </td>
  </tr>
</table>

## See where the agents are working

<p align="center">
  <img src=".github/assets/constellation.png" alt="The Constellation tab mid-plan: folders as clusters, the file being changed lit, its importers ringed in amber, the plan's steps along the bottom" width="78%">
</p>

<p align="center"><sub>Constellation mid-plan: a checklist says a step is busy, this shows what it is touching, and what could break.</sub></p>

## How it works

```mermaid
flowchart LR
  R["You: one request"] --> P["Plan<br/>capabilities, readiness,<br/>cost, undo"]
  P --> A{"Approve<br/>once"}
  A --> X["Execute<br/>live, with retries<br/>and route fallbacks"]
  X --> E1["Nexora agent<br/>files, terminal, browser"]
  X --> E2["Local agents<br/>Claude Code, Cursor, Cline"]
  X --> E3["Platforms over MCP<br/>GitHub, Stripe, Vercel, Supabase ..."]
  X --> E4["Subagents and<br/>remote A2A agents"]
  E1 & E2 & E3 & E4 --> U["Actual cost, timeline<br/>and undo"]
  U -.learns.-> P
```

Routing learns from every run: after three runs, the routes and agents that worked move up the plan.

## By the numbers

<table>
  <tr>
    <td align="center" width="33%"><h2>1,642</h2><sub>engine tests passing</sub></td>
    <td align="center" width="33%"><h2>184</h2><sub>engine API operations</sub></td>
    <td align="center" width="33%"><h2>22</h2><sub>MCP servers built in</sub></td>
  </tr>
  <tr>
    <td align="center" width="33%"><h2>50</h2><sub>platforms catalogued, 30 reachable</sub></td>
    <td align="center" width="33%"><h2>11</h2><sub>Windows releases since the v1.0 freeze</sub></td>
    <td align="center" width="33%"><h2>50</h2><sub>agent turns per task, 8,192-token answers</sub></td>
  </tr>
</table>

<sub>Counted at release v0.1.11 (18 Nov 2026); the test suite was run on that release on 4 Dec 2026.</sub>

## Get Nexora

**Use it:** download the installer from **[nexora.visionscraft.tech/download](https://nexora.visionscraft.tech/download)**, then sign in with GitHub, Google or email for free credit and free models every day, or add your own model keys. After the first install, Nexora updates itself.

**Build it:**

```powershell
git clone https://github.com/Atif1299/Nexora.git
cd Nexora
yarn
yarn watch
```

Then, in a second terminal:

```powershell
.\scripts\code.bat
```

On first launch the extension starts the local engine by itself: from `nexora.engine.pythonPath`, a bundled `nexora-engine.exe`, or the engine repository's `backend/.venv`. No Docker is needed. Rebuild only the extension with `npm run compile` in `extensions/nexora-core`.

## Inside this repository

Nexora is a VS Code OSS fork. Everything Nexora adds lives in one built-in extension, **[`extensions/nexora-core`](extensions/nexora-core/README.md)**, plus a few workbench changes (the in-app update status entry, the brand).

| Surface | What it does |
|:--|:--|
| **Chat** | Five modes (Chat, Ask, Agent, Plan, Execute), a model picker, a chat list rail, `@` mentions and `/` commands |
| **Agent** | Live edits, the *Nexora Agent* terminal, the *Nexora Browser*, inline suggestions, skills, subagents, hooks, platform tools after approval |
| **Plans** | An approval card and a live workflow graph; recipes from finished plans; undo a platform action with `/undo` |
| **Customize** | Plugins and marketplaces, your own MCP servers, skills, agents, recipes, commands, hooks and rules |
| **Constellation** | The workspace graph with the running plan drawn on it |
| **Platforms, Timeline, Settings** | Connections, index snapshots, keys, Plan and Usage, Cost and Analytics |
| **Engine supervisor** | Starts the engine on `127.0.0.1`, keeps its secrets in SecretStorage, restarts it, and reuses only an engine whose `/api/health` says `nexora-engine` |

## The Nexora family

| Repository | What it is |
|:--|:--|
| **Nexora** (this one) | The IDE: VS Code fork + the `nexora-core` extension. Pushing a `v*` tag builds the Windows installer and publishes it as a release |
| [Nexora Engine](https://github.com/Atif1299/Nexora-IDE-Backend-Architecture) | The local orchestration engine (planner, executor, capability registry, memory, connectors, Customize), the documentation hub and the FYP report. Released in lockstep with this repository, same tag |
| Nexora Platform | The website, the download page, the in-app update feed and Nexora Cloud (accounts, plans, the metered model gateway) |

<details>
<summary><b>For contributors: where the docs are</b></summary>
<br>

The documentation hub is in the engine repository's [`docs/`](https://github.com/Atif1299/Nexora-IDE-Backend-Architecture/blob/ide-benchmarking/docs/README.md) (collaborators only):

| Topic | Page |
|:--|:--|
| Every feature, step by step | `guides/user-guide.md` |
| What Nexora is and how it compares | `product/overview.md`, `product/competitive-landscape.md` |
| IDE surfaces and messaging | `architecture/ide-extension.md` |
| Agent loop, tools, local agents, skills, subagents, hooks, plugins | `architecture/agent-loop.md` |
| Plans, approval, agents as steps, recipes, routing that learns | `architecture/orchestration-and-hitl.md` |
| Platforms and MCP servers | `architecture/integrations-and-mcp.md` |
| Releases and the update feed | `guides/packaging-and-release.md` |

Notes on the fork itself (build, structure): [`vscode-structure-notes.md`](vscode-structure-notes.md). The IDE and the engine are always committed, pushed and tagged together.

</details>

## Status

**Public beta for Windows.** The latest release is **v0.1.11** (18 Nov 2026); work continues on `ide-benchmarking`, which reaches `main` through pull requests. macOS and Linux builds are on the roadmap.

Nexora started as a Final Year Project at COMSATS University Islamabad, Lahore Campus (FYP-2 freeze tag `v1.0-fyp2`) and is being built into a product.

## Team

<table>
  <tr>
    <td align="center"><b>Muhammad Atif</b><br><sub>Co-founder, engineering</sub></td>
    <td align="center"><b>Talha Asif</b><br><sub>Co-founder, evidence and testing</sub></td>
    <td align="center"><b>Dr. Muhammad Shahid Bhatti</b><br><sub>Supervisor</sub></td>
  </tr>
</table>

<br>

<p align="center">
  <sub>Built in Lahore, Pakistan &middot; on <a href="https://github.com/microsoft/vscode">VS Code OSS</a> (MIT) &middot; <a href="https://nexora.visionscraft.tech">nexora.visionscraft.tech</a></sub>
</p>
