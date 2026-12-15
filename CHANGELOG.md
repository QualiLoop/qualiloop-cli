# Changelog

## 0.5.0

- Changes to what the judge flags now ask first. QualiLoop shows a preview of the change, and you answer y or n. Add `--yes` to answer yes in scripts. Without a terminal and without `--yes`, nothing changes.
- The MCP server shows the same preview to the agent, which asks you before it confirms the change.
- QualiLoop also runs a remote MCP server at `https://mcp.qualiloop.com/v1/mcp`, for clients that connect by URL.

## 0.4.0

- Judging level: `qualiloop projects judging-level <simple|detailed> [project]` sets a project's default. Release gates carry a level too, and the project and gate details show it.
- Judging instructions: `qualiloop judging-instructions` lists a project's instructions, and `instructions add` adds a line, written from your text, a problem (`--problem`) or a problem category (`--category`), under Always flag as Major, Always flag as Minor, Do Not Flag, or a section of your own (`--custom-section`). `--reason` says why.
- `--judging <text>` on a run, a suite run or a rerun gives those runs their own judging instructions for that launch. An empty text removes them.
- Judge calibration: `qualiloop problems calibration` shows how far calibration is and lists the next problems to review (`--limit`). `problems correct <id>` marks a problem as correctly flagged.
- `--instruction` and `--never-flag` (with `--reason`) on dismissing a problem also add a matching judging instruction.
- `--category <category>` on a launch runs one test category, named after it.
- `--target-path <json>` on saving a test keeps the path a test draft aimed at.
- `qualiloop runs delete-batch <batch>` deletes every run of a batch. `--yes` skips the question.
- Editing a generated batch from a prompt, with its removals and undo, is available as the actions `edit_generated_tests`, `settle_generation_removals` and `undo_generation_edit`.
- Lists show their total and take `offset`, and test lists take filters, so a run of all matching tests no longer depends on one page.
- The Do Not Flag actions are now `list_judging_instructions`, `add_judging_instruction` and `remove_judging_instruction`. The old `never_flag` names still work.

## 0.3.0

- Earlier releases are not listed here.
