# Constellation and Neural Grid

Cockpit includes two fleet-wide spatial lenses alongside your conversations: **Constellation** (`Ctrl+1`) for tracking live orchestrators and orbiting subagents, and **Neural Grid** (`Ctrl+5`) for inspecting provider load, quotas, and saved-roster capacity. See [Subagents and Fleet Rail](./subagents.md) for delegation mechanics and Council Compare.

## Follow a conversation in Constellation

Open **Command → Constellation** or press `Ctrl+1`. Constellation fills the canvas with a live star map of your orchestrating threads: each star core is an orchestrator with its repository tag, and its subagents orbit around it. Actively working or thinking subagents glide along concentric rings with luminous wakes, while blocked or paused agents halt as amber beacons and failures halt in rose. Nested delegates orbit their parent satellite as sub-moons, and orchestrators in the same repository connect via subtle dotted sightlines. Hovering a star system brakes its orbit for easy clicking; drag empty space to pan, scroll to zoom, use the arrow keys to move between orchestrators and subagents, and press `0` (or **Reset view**) to return to the fitted camera. When Stealth or forced colors are active, or canvas is unavailable, the same star map renders in SVG with pan, zoom and keyboard navigation intact.

Use the floating corner controls to switch between **Live**, **All** and **Settled** threads, or toggle the **Cards** layout. When viewing older work, use **Load older threads** if the list is partial. Select a **+N** mark to list omitted subagents and choose one to inspect. Open **Triage** with `Ctrl+4` for the full attention queue, or start a new conversation from **New** in the bottom command strip.

Selecting a star, subagent or shared edit chord opens a floating inspector card with a leader line back to the mark; double-clicking opens the thread or subagent directly in the workspace, and `Escape` or clicking empty space dismisses the card. **Return to pane** reveals an open chat, while **Open beside** brings a thread into the split workspace (or asks which pane to replace when all three are in use). Selecting a mark alone leaves the chat layout untouched.

- Select a seat to inspect it, review an outstanding request or pin it for comparison. Selecting its provider opens **Neural Grid**.
- Choose **Locate wave** in the execution stage to review completed results on the star map. **Leave review** restores the previous scope.
- **Shared edit path** means more than one agent reported writing the same path. Check their working directories before assuming a conflict. Separate worktrees may have files with identical names.

## Check provider load and plan a roster

Open **Neural Grid** from Command or press `Ctrl+5`. Select any provider card, active mission, failover hop, or roster slot to open the collapsible inspector (`Escape` or the close button dismisses it). **Live routing** shows engaged providers by default (with a toggle to reveal idle columns), while paused work, missing data, and seats without an identifiable provider appear as conditional header indicators. Use **Open beside** to bring a conversation into the workspace.

Quota bars show the amount remaining in each window with a passive elapsed-time pace tick and flag **Low quota** at 20% or less remaining. An unknown quota does not imply that the provider has run out. Check the [source, age and reset information](./usage.md#local-dashboard-readings). The **429 Failover** strip shows the configured failover policy and opens provider failover settings via **Configure**. The available recovery choices for a limited thread depend on the current server offer.

Select a project and switch tabs in the **Roster workbench** to see how the seats of a saved team would be distributed. Review parallelism, access, workspace isolation, inherited choices and quota warnings without altering live provider cards. A preview does not reserve capacity or start work. Save local changes before using the roster in a draft. For a shared ID, a local roster takes precedence over the project definition.

Select a warning or choose **Swap** on a planned seat to compare alternatives. The preview shows how changing its provider or model would affect the assignment, effort, options and checks. For repeated seats, the default changes one seat and leaves its siblings alone. Choose the whole group explicitly to move it together. **Apply to draft** changes only the unsaved roster. Review the result and save it separately. A project roster can be copied to a local override. The repository file stays unchanged.

Choose **Diagnostics** from the header or beside a runtime warning to inspect local endpoint health, ClaudeVille Bridge, provider CLI/auth/refresh status, and service release details without duplicating quota limits. **Connection** opens that instance in Settings, and closing Settings returns to the same Grid draft. Use **Refresh** in the Grid header or **Refresh All** inside Diagnostics to re-probe providers.
