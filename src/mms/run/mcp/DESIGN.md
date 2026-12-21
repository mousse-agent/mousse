# Agent tools

The turn authority selects the tools once. MCP and Pi publish that selection and
dispatch through the same registry. Browser tools and provider-native tools are
outside this design.

## Discovery

Shared guidance explains decisions that precede tool selection. Each selected
tool owns its input rules and recovery advice. Providers use the live catalogue
for server names. Antigravity names each thread’s attached servers using a stable
thread-derived suffix so shared sessions and reconnects use the same addresses.
Permission checks match the actual attachment. Its bounded catalogue preserves essential
field constraints. Session credentials and turn isolation stay with the harness.

Use a checklist on request or for work spanning turns. Check Running now before
launching anything, refresh with running_list when needed and inspect terminals
for terminal questions or ambiguity. Choose one read view for the question.
Attach only requested files or primary deliverables, once, in final form. Link
workspace references. The parent chooses what to share from a child.

## Thread operations

* Thread history owns message identity. Every messages page gives ready-to-use
  readMore.args with an opaque cursor bound to the target and message position.
  Reject stale continuations. Local, bot and remote reads share this contract.
  Bots start at the newest messages and use readFromStart.args to reach the first page.
  Delegations describe the caller, including explicit self.
* Thread state supplies archive blockers and the active run. A note must target
  the intended run. For a missing required run ID report the readable current
  run or idle state. Never turn a note into new work.
* Delegations and settle watches own delivery. A parent gets ordinary child
  results. A user-started review answers the person first. A title follow-up
  reports to the parent. Resolve completed results and input requests first.
  For pending work already covered by an exact notification return
  notificationRegistered and nextAction=end_turn immediately. Otherwise wait
  within the target's limit. Preserve acknowledgement and continuation semantics.

## Results

Validate against the actual operation before writing. Bot items explain size
and kind constraints, memory reports remaining capacity from its own accounting,
and applet publication distinguishes creation from revision.

The registry emits one diagnostic outcome per call with stage, duration,
provider, model, tool and safe correlation metadata. Count refusals, timeouts
and repeats without storing arguments or results. The ledger owns durable
execution records. No additional table or feature flag is needed.

## Delete

* Antigravity userFacingArtifact, onArtifact, the adapter artifact callback and
  stagedArtifacts. Explicit files_attach owns file delivery.
* Mandatory task bookkeeping, paired terminal checks, sequential catch-up reads,
  the ban on user-created subagents and unconditional wait-again hints.
* Shared bare Antigravity server names, literal runtime server routing, length-based deletion of field rules and
  thread-only workspace choices advertised for subagents.
* Agent-facing afterIndex, textOffset and nextAfterIndex message paging,
  manual continuation instructions and separate per-target cursor formats.
* Blocking waits for work already covered by a matching delivery and duplicate
  recovery rules in prompt variants. No legacy routes for replaced behavior.
