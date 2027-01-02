import { heldCalls } from '../actions/lifecycle'
import type { ActionRow } from '../actions/BotActions'
import { randomUUID } from 'node:crypto'
import { readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ProfileDatabase, type Migration, type ProfileDatabaseFault } from '../../run/db/ProfileDatabase'
import type { BotActivationStatus, BotActivationTrigger, BotLane, BotManifest, BotModelOverride, BotModelPick, BotOwnerTurn } from '../../../shared/bots/personal/definition'
import { botExtensionSwitch, canonicalManifest } from '../../../shared/bots/personal/manifest'
import type { ActivationLimits } from './scopes'
import type { BotThreadRole, BotWaitingFile } from '../../../shared/bots/personal/authority'
import type { BotAskMode, BotAskRequest, BotEscalationStatus, BotPermissionRequest, BotWallKind } from '../../../shared/bots/personal/escalation'
import { CUT_WORDS_MARK, type BotChatApplet, type BotChip, type BotError, type BotMessageKind } from '../../../shared/bots/personal/chat'
import type { ProviderSelection } from '../../../shared/harness/types'
import { readStarter, type Starter } from '../../../shared/access'
import type { ShownApplet } from '../../../shared/applets'
import type { BotStuckRows } from '../../../shared/bots/personal/modelSlots'
import type { BotQuestionAnswer, BotQuestionFollow, BotQuestionLateAnswer, BotQuestionSpec, BotQuestionStatus } from '../../../shared/bots/personal/questions'
import { keptCardOf, type BotCard } from '../../../shared/bots/personal/cards'
import { WAKE_LINE_PREFIX, type BotWakeEvent, type BotWakeFired } from '../../../shared/bots/personal/wakes'
import { BOT_JOB_ENDED, THREAD_MESSAGE_KEY_PREFIX, type BotJob, type BotJobAsker, type BotJobState } from '../../../shared/bots/personal/jobs'
import { BOT_MEMORY_SCHEMA_SQL, BOT_MEMORY_SECRET_SQL } from '../memory/schema'
import { cutJson } from '../memory/BotMemoryStore'
import { bindWorkerSessionInTx, endSessionsInTx, readSessionStamp, WAITING_FILES_KEY, sessionEnded, sessionsFenced, sessionStampInTx, workerSession, type BotSessionStamp, type BotWorkerSession } from '../memory/sessionGeneration'
import { runProvenance } from '../activation/turnKinds'
import { MAX_BOT_SANDBOX_ALLOWANCES, isBotSandboxAllowance, isBotSandboxNetwork, type BotSandboxAllowance, type BotSandboxNetwork, type BotSandboxSetting } from '../../../shared/bots/personal/sandbox'
import type { BotSandboxServers } from '../../../shared/bots/personal/localServers'
import { BOT_FILE_ACCESS_NONE, type BotFileAccessScope, type BotFileAccessSetting } from '../../../shared/bots/personal/fileAccess'
import { fileAccessScopeOf } from '../files/fileAccessScope'
import { isGroupMentionRow, isGroupTurnKey } from '../../../shared/bots/personal/botMessages'
import type { SecretCodec } from '../../providers/secretCodec'
import { GroupWords, GroupWordsUnreadable, LOST_WORDS, isProtectedWords, type OpenedWords } from './groupWords'
import type { SentQuoteSource } from '../../../shared/quoteSources'

/**
 * `<profileHome>/bots/bots.db` (PR 6 §4): personal bots' grants, threads, activations, dispatches
 * and their shared counters and spend. A database of its own, so the run database needs no
 * migration and an older build never opens it.
 */

export const BOTS_MIGRATIONS: readonly Migration[] = [
  {
    // The starting schema: a new bots.db gets it whole, then the later steps. A bots.db below it is refused before it is
    // opened (`OLDEST_SCHEMA` in `run/db/ProfileDatabase.ts`). The memory tables are in `../memory/schema`.
    version: 13,
    sql: `
-- tell_json: held a removed setting; nothing reads or writes it.
CREATE TABLE bot_registry(
  bot_id TEXT PRIMARY KEY,
  revision TEXT,
  home_thread_id TEXT,
  created_at TEXT NOT NULL,
  deleted_at TEXT
, cleaned_at TEXT, paused_reason TEXT, paused_until TEXT, failure_streak INTEGER NOT NULL DEFAULT 0, error_json TEXT, read_seq INTEGER NOT NULL DEFAULT 0, model_json TEXT, tell_json TEXT) STRICT;

CREATE TABLE bot_grants(
  grant_id INTEGER PRIMARY KEY AUTOINCREMENT,
  bot_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  revoked_at TEXT
) STRICT;
CREATE INDEX bot_grants_by_bot ON bot_grants(bot_id, revoked_at);

CREATE TABLE bot_threads(
  thread_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('home','activation','context')),
  key TEXT NOT NULL,
  activation_id TEXT,
  ended_at TEXT
) STRICT;

CREATE TABLE bot_activations(
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  revision TEXT NOT NULL,
  grant_digest TEXT NOT NULL,
  trigger_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK(status IN ('queued','running','waiting_grant','paused','blocked','done','failed','cancelled')),
  thread_id TEXT,
  scratch TEXT,
  auto_restarts INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  created_at TEXT NOT NULL,
  ended_at TEXT,
  end_reason TEXT
, reply_status TEXT, lane TEXT NOT NULL DEFAULT 'run' CHECK(lane IN ('chat','run')), model_override_json TEXT, reload_pending INTEGER NOT NULL DEFAULT 0, selection_json TEXT) STRICT;
CREATE INDEX bot_activations_by_bot ON bot_activations(bot_id, status, created_at);

CREATE TABLE bot_dispatches(
  activation_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('start','continue','consult')),
  main_n INTEGER,
  client_request_id TEXT NOT NULL UNIQUE,
  run_id TEXT,
  thread_id TEXT NOT NULL,
  prompt_json TEXT NOT NULL,
  policy_digest TEXT NOT NULL,
  deadline_ms INTEGER,
  prepaid_ms INTEGER,
  used_ms INTEGER,
  checkpoint_at INTEGER,
  child_pid INTEGER,
  child_token TEXT,
  child_group INTEGER,
  started_at INTEGER,
  exit_at INTEGER,
  ended_at TEXT,
  outcome TEXT,
  settled_by TEXT CHECK(settled_by IN ('run','startup')), send_json TEXT,
  PRIMARY KEY(activation_id, n)
) STRICT;
CREATE INDEX bot_dispatches_by_run ON bot_dispatches(run_id);

CREATE TABLE bot_counters(
  activation_id TEXT PRIMARY KEY,
  requests INTEGER NOT NULL DEFAULT 0,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  active_ms INTEGER NOT NULL DEFAULT 0,
  limits_json TEXT NOT NULL
) STRICT;

CREATE TABLE bot_spend(
  activation_id TEXT PRIMARY KEY,
  committed_input INTEGER NOT NULL DEFAULT 0,
  committed_output INTEGER NOT NULL DEFAULT 0,
  committed_usd_micros INTEGER NOT NULL DEFAULT 0
) STRICT;

CREATE TABLE bot_spend_reservations(
  id TEXT PRIMARY KEY,
  activation_id TEXT NOT NULL,
  run_id TEXT,
  input_bound INTEGER NOT NULL,
  wire_cap INTEGER NOT NULL,
  usd_micros INTEGER NOT NULL,
  cost_limited INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  settled_at TEXT
) STRICT;
CREATE INDEX bot_spend_open ON bot_spend_reservations(activation_id, settled_at);

CREATE TABLE bot_unknown_calls(
  activation_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  invocation_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('main','consult')),
  found_at TEXT NOT NULL,
  acknowledged_at TEXT,
  PRIMARY KEY(activation_id, invocation_id)
) STRICT;

-- What "Allow this time" adds to one activation.
CREATE TABLE bot_overlays(
  activation_id TEXT NOT NULL,
  escalation_id TEXT NOT NULL,
  permission_json TEXT NOT NULL,
  amount REAL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(activation_id, escalation_id)
) STRICT;

-- The generation of each context thread ("Reset context" starts a new one).
CREATE TABLE bot_contexts(
  bot_id TEXT NOT NULL,
  key TEXT NOT NULL,
  gen INTEGER NOT NULL,
  PRIMARY KEY(bot_id, key)
) STRICT;

-- The chat (docs/plans/bot-always-free.md). reply_to: the message it answers. owner_reaction: the owner's emoji on a
-- bot's message; the bot's next chat turn is told the reactions set since its last one. question_id: the message carries
-- that question's bubble, or is the owner's answer to it. cards_json: small cards on the message.
CREATE TABLE bot_messages(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  bot_id TEXT NOT NULL,
  at TEXT NOT NULL,
  author TEXT NOT NULL CHECK(author IN ('owner','bot')),
  kind TEXT NOT NULL CHECK(kind IN ('text','run_report','notice','error')),
  text TEXT NOT NULL,
  chips_json TEXT NOT NULL DEFAULT '[]',
  ask_id TEXT,
  error_json TEXT,
  activation_id TEXT,
  attachments_json TEXT,
  client_request_id TEXT UNIQUE
, reply_to TEXT, owner_reaction TEXT, owner_reaction_at TEXT, question_id TEXT, cards_json TEXT, tell TEXT CHECK(tell IN ('now', 'soon', 'later')), tell_at TEXT CHECK(tell IS NULL OR tell_at IS NOT NULL), told_at TEXT) STRICT;
CREATE INDEX bot_messages_bot ON bot_messages(bot_id, seq);
CREATE INDEX bot_messages_ask ON bot_messages(ask_id);
CREATE INDEX bot_activations_by_lane ON bot_activations(bot_id, lane, status, created_at);

-- Walls and asks, and their answers. An ask never expires, with one open ask per permission.
CREATE TABLE "bot_escalations"(
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  dispatch_n INTEGER NOT NULL,
  tool_call_id TEXT,
  kind TEXT NOT NULL CHECK(kind IN ('escalate','gate','budget')),
  permission_json TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open','allowed_bot','allowed_once','denied','expired','cancelled','withdrawn')),
  amount REAL,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  answered_at TEXT,
  applied_at TEXT,
  mode TEXT NOT NULL DEFAULT 'wall' CHECK(mode IN ('wall','ask')),
  fingerprint TEXT NOT NULL,
  title TEXT,
  note TEXT,
  message_id TEXT,
  cooldown_until TEXT
) STRICT;
CREATE INDEX bot_escalations_by_activation ON bot_escalations(activation_id, status);
CREATE INDEX bot_escalations_by_bot ON bot_escalations(bot_id, status);
CREATE UNIQUE INDEX bot_escalations_open ON bot_escalations(bot_id, fingerprint) WHERE status = 'open';

-- A bot's one-off reminders (repeating ones are schedules in the shared store) and its wakes: a reminder that starts a
-- chat turn of the bot's own (wake), maybe once an event happens (event_json, with due_at as the time it gives up),
-- what happened (fired_json) and how many wakes in a row led to it (chain).
CREATE TABLE bot_reminders(
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  due_at TEXT NOT NULL,
  text TEXT NOT NULL,
  work_title TEXT,
  work_brief TEXT,
  reply_to TEXT,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('waiting', 'delivered', 'cancelled')),
  delivered_at TEXT,
  message_id TEXT,
  activation_id TEXT
, wake INTEGER NOT NULL DEFAULT 0, event_json TEXT, fired_json TEXT, chain INTEGER NOT NULL DEFAULT 0, snoozed_from TEXT, owner_set INTEGER CHECK(owner_set IN (0, 1)), work_id TEXT) STRICT;
CREATE INDEX bot_reminders_due ON bot_reminders(status, due_at);
CREATE INDEX bot_reminders_bot ON bot_reminders(bot_id, status);

CREATE TABLE bot_work_notes(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  activation_id TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  text TEXT NOT NULL,
  at TEXT NOT NULL,
  applied_at TEXT,
  from_message TEXT
) STRICT;
CREATE INDEX bot_work_notes_pending ON bot_work_notes(activation_id, applied_at);
CREATE INDEX bot_messages_reactions ON bot_messages(bot_id, owner_reaction_at) WHERE owner_reaction IS NOT NULL;

-- A bot's questions to its owner, with answers to tap (issue #1123): apart from permission asks, since a question grants
-- nothing. follow_json, next_at, nudges and read_at are for follow-ups and work that waits on an answer.
CREATE TABLE bot_questions(
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  dispatch_n INTEGER NOT NULL,
  lane TEXT NOT NULL CHECK(lane IN ('chat','run')),
  spec_json TEXT NOT NULL,
  follow_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('open','answered','defaulted','moved_on','withdrawn')),
  answer_json TEXT,
  answer_message TEXT,
  answered_at TEXT,
  read_at TEXT,
  next_at TEXT,
  nudges INTEGER NOT NULL DEFAULT 0,
  message_id TEXT,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX bot_questions_due ON bot_questions(status, next_at);
CREATE INDEX bot_questions_bot ON bot_questions(bot_id, status);
CREATE INDEX bot_questions_activation ON bot_questions(activation_id);
CREATE INDEX bot_messages_question ON bot_messages(question_id);
CREATE INDEX bot_reminders_wakes ON bot_reminders(bot_id, wake, created_at);
CREATE INDEX bot_messages_tell_due ON bot_messages(bot_id, tell_at) WHERE tell IS NOT NULL AND told_at IS NULL;

-- Held calls and fetched secrets, each with its approval and result.
CREATE TABLE bot_actions(
  id TEXT PRIMARY KEY,
  call_key TEXT NOT NULL UNIQUE,
  bot_id TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  lane TEXT NOT NULL CHECK(lane IN ('chat','run')),
  kind TEXT NOT NULL CHECK(kind IN ('mcp','secret_fetch')),
  target_json TEXT NOT NULL,
  exec_args TEXT CHECK(exec_args IS NULL OR status IN ('open','approved','running')),
  args_json TEXT NOT NULL,
  args_digest TEXT NOT NULL,
  binding_json TEXT NOT NULL,
  place_json TEXT,
  card_json TEXT,
  bot_note TEXT,
  status TEXT NOT NULL CHECK(status IN ('open','approved','declined','expired','withdrawn','running','done','failed','uncertain')),
  result_json TEXT,
  message_id TEXT,
  next_at TEXT,
  nudges INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  answered_at TEXT,
  answered_device TEXT,
  created_at TEXT NOT NULL,
  ran_at TEXT,
  CHECK(status <> 'open' OR expires_at IS NOT NULL)
) STRICT;
CREATE INDEX bot_actions_due ON bot_actions(status, next_at);
CREATE INDEX bot_actions_bot ON bot_actions(bot_id, status);
CREATE INDEX bot_actions_activation ON bot_actions(activation_id);

-- What each main turn of a bot cost and carried (docs/plans/bot-context.md, phase 0): one row per dispatch, which its
-- runtime's usage reports add to. context_gen names the runtime context the turn ran in; started_by what started it;
-- fresh_context whether it began from a cleared context. Measurements only: nothing reads it to decide.
CREATE TABLE bot_turn_usage(
  activation_id TEXT NOT NULL,
  dispatch_n INTEGER NOT NULL,
  bot_id TEXT NOT NULL,
  lane TEXT NOT NULL CHECK(lane IN ('chat','run')),
  started_by TEXT NOT NULL,
  instance_id TEXT,
  model TEXT,
  context_gen TEXT NOT NULL,
  fresh_context INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  gap_ms INTEGER,
  system_chars INTEGER NOT NULL,
  preamble_chars INTEGER NOT NULL,
  prompt_chars INTEGER NOT NULL,
  tools INTEGER,
  tools_chars INTEGER,
  reports INTEGER NOT NULL DEFAULT 0,
  input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  last_prompt INTEGER,
  context_window INTEGER,
  cache_ttl_ms INTEGER,
  last_request_at INTEGER,
  compactions INTEGER NOT NULL DEFAULT 0,
  quota_json TEXT,
  PRIMARY KEY(activation_id, dispatch_n)
) STRICT;
CREATE INDEX bot_turn_usage_by_bot ON bot_turn_usage(bot_id, lane, started_at);

-- The ledger (docs/plans/bot-context.md §16): one row per job a bot handed to one of its owner's threads, with the
-- request that caused it, who asked, how it stands and a one-line result. notices: how many notices the bot had.
CREATE TABLE bot_jobs(
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  title TEXT NOT NULL,
  project TEXT,
  request TEXT NOT NULL,
  asked_by TEXT NOT NULL CHECK(asked_by IN ('owner','schedule','bot','self')),
  state TEXT NOT NULL CHECK(state IN ('running','needs_input','done','failed','stopped','gone')),
  line TEXT,
  notices INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT
) STRICT;
CREATE INDEX bot_jobs_by_bot ON bot_jobs(bot_id, updated_at);
CREATE INDEX bot_jobs_open ON bot_jobs(thread_id) WHERE ended_at IS NULL;
${BOT_MEMORY_SCHEMA_SQL}`
  },
  {
    // What started each activation (`BotActivationProvenance`), written with the row. An older row keeps NULL and reads
    // it from its idempotency key and trigger (`deriveBotProvenance`). An older build refuses this bots.db
    // (downgrade_unsupported).
    version: 14,
    sql: `
ALTER TABLE bot_activations ADD COLUMN provenance TEXT;
`
  },
  {
    // A work's subagents are delegations in the run database, which keeps their lifecycle, lineage and results. Here is
    // only each one's place on its work's counts and spend, keyed by (work activation, child run): reserved before its
    // turn runs and its running time charges once (`charged_at`). The end is recorded (`delivered_at`) before the
    // run database acknowledges the inbox row. The work reading that end is recorded separately (`told_at`).
    version: 15,
    sql: `
CREATE TABLE bot_subagent_runs(
  activation_id TEXT NOT NULL,
  child_run_id TEXT NOT NULL,
  delegation_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  main_n INTEGER,
  spec_json TEXT NOT NULL,
  reserved_at TEXT NOT NULL,
  started_at INTEGER,
  used_ms INTEGER,
  charged_at TEXT,
  outcome TEXT CHECK(outcome IN ('done','failed','stopped')),
  why TEXT,
  delivered_at TEXT,
  told_at TEXT,
  child_pid INTEGER,
  child_group INTEGER,
  child_token TEXT,
  exit_at INTEGER,
  PRIMARY KEY(activation_id, child_run_id)
) STRICT;
CREATE INDEX bot_subagent_runs_by_run ON bot_subagent_runs(child_run_id);
`
  },
  {
    // A bot's message to another bot, or a wake it set again, held past its chain's limit for the owner's Continue or
    // Stop (issue #1443). `bot_id` is the bot whose chat shows the card: the sender. It leaves `held` only in the
    // transaction that sends it, so after a crash Continue finds what was not sent yet, and nothing goes twice.
    version: 16,
    sql: `
CREATE TABLE bot_chain_holds(
  hold_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('message','wake')),
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('held','continued','stopped','failed')),
  reason TEXT,
  created_at TEXT NOT NULL,
  settled_at TEXT
) STRICT;
CREATE INDEX bot_chain_holds_held ON bot_chain_holds(bot_id, status);
`
  },
  {
    // A reminder, wake or watcher set in a turn held to another device keeps that device and its limit (`BotOwnerTurn`)
    // until step 31 took limits away. The other v17 columns are added by `V17_ADDED_COLUMNS`, as a build before them already wrote v17.
    version: 17,
    sql: `
ALTER TABLE bot_reminders ADD COLUMN device_json TEXT;
`
  },
  {
    // The owner's asks (issue #2459, `ownerAsks.ts`): the separate asks of one owner's message, saved together once by the
    // chat turn that message started, each with its one item and its launches. `bot_owner_ask_launches`: an ask's
    // attempts, each reserved with its request key, destination and frozen request before anything is made, so a retry
    // or a restart finds the same thread. `bot_jobs.owner_ask_id`: the ask a job belongs to; a job not ended holds a
    // thread for one ask only. `bot_reminders.owner_asks_json`: the asks a wake carries on. An older build refuses this
    // bots.db (downgrade_unsupported).
    version: 18,
    sql: `
CREATE TABLE bot_owner_asks(
  ask_id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  activation_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  permission_limit TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(bot_id, message_id, ordinal),
  UNIQUE(bot_id, item_id)
) STRICT;
CREATE INDEX bot_owner_asks_by_activation ON bot_owner_asks(activation_id);
CREATE TABLE bot_owner_ask_launches(
  ask_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  bot_id TEXT NOT NULL,
  activation_id TEXT NOT NULL,
  caller_thread_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('thread','remote','work','send')),
  request_key TEXT NOT NULL UNIQUE,
  destination TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  device_json TEXT,
  state TEXT NOT NULL CHECK(state IN ('reserved','launched','uncertain','refused','failed','transferred')),
  thread_id TEXT,
  run_id TEXT,
  work_id TEXT,
  work_ended INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(ask_id, attempt)
) STRICT;
CREATE INDEX bot_owner_ask_launches_by_thread ON bot_owner_ask_launches(bot_id, thread_id);
CREATE INDEX bot_owner_ask_launches_by_work ON bot_owner_ask_launches(bot_id, work_id);
ALTER TABLE bot_jobs ADD COLUMN owner_ask_id TEXT;
CREATE UNIQUE INDEX bot_jobs_open_by_owner_ask ON bot_jobs(owner_ask_id) WHERE owner_ask_id IS NOT NULL AND ended_at IS NULL;
ALTER TABLE bot_reminders ADD COLUMN owner_asks_json TEXT;
`
  },
  {
    // The owner's command sandbox setting of each bot (docs/plans/bot-sandbox-setting.md): kept apart from its grants,
    // never part of a grant's digest, never asked for by a bot, and changed only from the owner's window. `network_json`:
    // a typed value (`BotSandboxNetwork`), kept while the sandbox is off. `revision` goes up with each change; a launch
    // carries the revision it read. Every bot gets its row once, at the engine's start after this migration
    // (`BotEngine.upgradeSandboxSettings`) or when it is made, off by default, so no code reads a bot without one.
    version: 19,
    sql: `
CREATE TABLE bot_sandbox(
  bot_id TEXT PRIMARY KEY,
  sandbox TEXT NOT NULL CHECK(sandbox IN ('on','off')),
  network_json TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
`
  },
  {
    // The owner's file access of each bot on this computer (docs/bots.md "File access", `BotFileAccess`): which folders
    // beyond its files folder it may read or change. Kept apart from its grants, never part of a grant's digest, never
    // moved with the bot. `scope_json`: a versioned `BotFileAccessScope`. No row: no folders, revision 0. `revision`
    // goes up with each change; the owner's change names the revision it read.
    version: 20,
    sql: `
CREATE TABLE bot_file_access(
  bot_id TEXT PRIMARY KEY,
  scope_json TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
`
  },
  {
    // Local servers of each bot's sandbox (docs/plans/bot-sandbox-setting.md "Local servers"): `inside` (servers its
    // commands start stay in its sandbox) or `ask` (it may ask its owner to open one). Part of the owner's sandbox
    // setting and its revision; inside only for every bot until its owner changes it. Forwards are never stored.
    version: 21,
    sql: `
ALTER TABLE bot_sandbox ADD COLUMN servers TEXT NOT NULL DEFAULT 'inside' CHECK(servers IN ('inside','ask'));
`
  },
  {
    // What the owner keeps allowing past a bot's sandbox from a card (`BotSandboxAllowance`): a list in the sandbox row,
    // part of its revision. NULL: none. Never moved with the bot.
    version: 22,
    sql: `
ALTER TABLE bot_sandbox ADD COLUMN allowances_json TEXT;
`
  },
  {
    // Which step of an exchange between bots the turn that set a wake was (`BotEngine.exchangeOf`): the wake's own turn
    // goes on from there, adding nothing, so bots can't escape the ping-pong guard by answering from a wake. 0 (every
    // older row): set from a turn no bot's message started.
    version: 23,
    sql: `
ALTER TABLE bot_reminders ADD COLUMN exchange INTEGER NOT NULL DEFAULT 0;
`
  },
  {
    // The request ids of deleted bot messages (`deletedSend`), so the retry of a send whose outcome was unknown is
    // refused as `message_deleted` instead of sending again. Filled by the trigger on every delete from bot_messages.
    version: 24,
    sql: `
CREATE TABLE bot_send_tombstones(
  request TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL
) STRICT;
CREATE TRIGGER bot_message_send_tombstone AFTER DELETE ON bot_messages
WHEN OLD.client_request_id IS NOT NULL
BEGIN
  INSERT OR IGNORE INTO bot_send_tombstones VALUES(OLD.client_request_id, OLD.bot_id);
END;
`
  },
  {
    // The needs-you slot (docs/plans/bot-one-person.md): nothing reminds the owner any more, so the reminder rows earlier
    // builds posted go, once: a question's "Still need your answer" (`bm_<question>_n1`, `_n2`) and a held action's
    // copy (`bm_<action>_n1`, `_n2`), which showed the same open action as its own row. Their memory copies stay.
    version: 25,
    sql: `
DELETE FROM bot_messages WHERE id IN (
  SELECT 'bm_' || id || '_n1' FROM bot_questions UNION ALL SELECT 'bm_' || id || '_n2' FROM bot_questions
  UNION ALL SELECT 'bm_' || id || '_n1' FROM bot_actions UNION ALL SELECT 'bm_' || id || '_n2' FROM bot_actions
);
UPDATE bot_questions SET nudges = 0 WHERE nudges != 0;
UPDATE bot_actions SET nudges = 0 WHERE nudges != 0;
`
  },
  {
    // A bot's message written while its owner types (docs/plans/bot-one-person.md, "The bot notices you";
    // `BotChatProjection.post`): kept, but not in the chat until it posts, after the owner's message or once they stop.
    // `held`: how it is told then (`tell`), `quiet` for not at all. NULL: not held.
    version: 26,
    sql: `
ALTER TABLE bot_messages ADD COLUMN held TEXT CHECK(held IN ('now', 'soon', 'later', 'quiet'));
CREATE INDEX bot_messages_held ON bot_messages(bot_id, seq) WHERE held IS NOT NULL;
`
  },
  {
    version: 27,
    sql: `${BOT_MEMORY_SECRET_SQL}ALTER TABLE bot_reminders ADD COLUMN owner_began INTEGER NOT NULL DEFAULT 0 CHECK(owner_began IN (0, 1));
`
  },
  {
    // Whether something from outside has reached a turn (`BotActivationRow.readOutside`; a turn from before counts as if
    // it had), and the webhook a timer goes back to (`BotEngine.webhookRooted`).
    version: 28,
    sql: `
ALTER TABLE bot_activations ADD COLUMN read_outside INTEGER NOT NULL DEFAULT 1 CHECK(read_outside IN (0, 1));
ALTER TABLE bot_reminders ADD COLUMN webhook_rooted INTEGER NOT NULL DEFAULT 0 CHECK(webhook_rooted IN (0, 1));
`
  },
  {
    // Who started a reminder or wake (`Starter`); one from before: not known.
    version: 29,
    sql: `
ALTER TABLE bot_reminders ADD COLUMN starter TEXT NOT NULL DEFAULT 'unknown';
`
  },
  {
    // Whether the owner said a message in voice chat (`BotMessageRow.spoken`); one from before: not known, so 0.
    version: 30,
    sql: `
ALTER TABLE bot_messages ADD COLUMN spoken INTEGER NOT NULL DEFAULT 0 CHECK(spoken IN (0, 1));
`
  },
  {
    // What a device may do here is asked on each call (`AccessGate`), so nothing saved is held to a device's limit any more. The
    // device a reminder was kept with is who started it. `bot_jobs.device_json` stays in a `bots.db` that has it, unread.
    version: 31,
    sql: `
UPDATE bot_reminders SET starter = json_extract(device_json, '$.node')
  WHERE starter = 'unknown' AND json_valid(device_json) AND json_type(device_json, '$.node') = 'text';
ALTER TABLE bot_reminders DROP COLUMN device_json;
ALTER TABLE bot_owner_asks DROP COLUMN permission_limit;
ALTER TABLE bot_owner_ask_launches DROP COLUMN device_json;
`
  },
  {
    // What the bot asks of its own accord waits on the list above the message box instead of posting
    // (docs/plans/bot-asks-one-thing.md). 1: not brought up in the chat yet. It hides the message only while a question
    // on it is open (`SHOWN_MESSAGE`), so nothing has to clear it when the question closes some other way.
    version: 32,
    sql: `
ALTER TABLE bot_messages ADD COLUMN waiting INTEGER NOT NULL DEFAULT 0 CHECK(waiting IN (0, 1));
CREATE INDEX bot_messages_waiting ON bot_messages(bot_id, seq) WHERE waiting = 1;
`
  },
  {
    // Where the quotes of an owner's message were selected (`BotMessageRow.quotes`); one from before: not known, so NULL.
    version: 33,
    sql: `
ALTER TABLE bot_messages ADD COLUMN quotes_json TEXT;
`
  },
  {
    // A chat turn's words post as they are written, each knowing the thread's row it streamed as (`BotMessageRow.streamedAs`):
    // no reply is kept back as a draft any more.
    version: 34,
    sql: `
ALTER TABLE bot_messages ADD COLUMN streamed_as TEXT;
DELETE FROM bot_memory_state WHERE key GLOB 'draft:*';
`
  }
]

/**
 * Columns of v17 that a first build of v17 did not add, added when missing each time `bots.db` opens (`BotStore`), so
 * a profile that build opened gets them too. Empty in an older row: none.
 * - `bot_actions.answered_from_json`: the device a held call was answered from, whose its result turn is.
 */
const V17_ADDED_COLUMNS: ReadonlyArray<readonly [table: string, column: string]> = [
  ['bot_actions', 'answered_from_json']
]

/** The saved allowances of a sandbox row (`allowances_json`): those this build reads, in order; none for NULL or a bad value. */
function sandboxAllowancesOf(json: unknown): BotSandboxAllowance[] {
  if (typeof json !== 'string' || !json) return []
  try {
    const parsed: unknown = JSON.parse(json)
    return Array.isArray(parsed) ? parsed.filter(isBotSandboxAllowance) : []
  } catch {
    return []
  }
}

/** The `end_reason` of a queued notice a chat turn took in and answered (`BotDispatchRow.prompt.merged`): it never ran. */
export const MERGED_END_REASON = 'merged'
/** The starts of the notices given again after their turn failed (`BotStore.noticeAgain`): a thread's, a wake-up, a thread's message. */
const NOTICES_AGAIN = ['job:', 'wake:', THREAD_MESSAGE_KEY_PREFIX] as const
/** `bot_memory_state`: the turn that set a wake while it read a notice, `wake-set:<the notice's first turn>:<wake>` (`BotStore.wakeSetBy`). */
const WAKE_SET_KEY = 'wake-set:'
/** The turn a notice was first given to, which names the notice however often it is given again. */
const firstTurnOf = (row: BotActivationRow): string => (row.trigger.kind === 'manual' ? row.trigger.noticeAgain?.of : undefined) ?? row.id

/** How the build before `noticeAgain` marked one: a job's notice only, whose key is all Mousse's own. */
const OLD_NOTICE_AGAIN = /^job:.*:again\d+$/

/** Whether a turn is a notice given again: it waits out a usage limit, which would only fail it once more. */
export function isNoticeAgain(row: Pick<BotActivationRow, 'trigger' | 'idempotencyKey'>): boolean {
  return (row.trigger.kind === 'manual' && row.trigger.noticeAgain !== undefined) || OLD_NOTICE_AGAIN.test(row.idempotencyKey)
}

/** The wake whose turn has key `key` (`wake:<id>`), also as it is given again; undefined for any other turn. */
export function wakeIdOfKey(key: string): string | undefined {
  return key.startsWith('wake:') ? key.slice('wake:'.length).split(':')[0] : undefined
}

/** The `end_reason` of a running activation that waits for the internet. */
export const BOT_OFFLINE_REASON = 'waiting_for_internet'
const SPOKEN_WAIT_KEY = 'spoken-wait:'

/** Words said while a question was open (`BotStore.holdSpoken`): the turn they get, and the device they came from. */
export interface BotSpokenWait {
  activationId: string
  /** The turn's key, from the first message's request. */
  key: string
  /** Absent: this computer. */
  node?: string
  messages: string[]
}

/**
 * Work the owner asked for that stopped short and goes on later in the same thread is `blocked` (it does not hold the
 * run lane) with one of these end reasons, like the internet wait, so an older build still reads `bots.db`:
 * `budget_exhausted` waits for the owner's answer to its limit ask, `room_allowed` was allowed more and goes on when
 * the run lane is free, `usage_limit` goes on when the bot's usage pause ends, `question` waits for the owner's answer
 * to the question it asked (`question_ask`), and `question_answered` was answered and goes on when the run lane is free.
 */
export { BOT_WORK_WAIT_REASONS, workWaits } from '../activation/workWaiting'

/** The `bots.db` schema version this build writes. */
export const BOTS_DB_VERSION = BOTS_MIGRATIONS.at(-1)!.version
/** How many `bots.db.pre-v<n>` copies are kept beside the database. */
const KEPT_MIGRATION_COPIES = 2

export type BotChainHoldKind = 'message' | 'wake'
export type BotChainHoldStatus = 'held' | 'continued' | 'stopped' | 'failed'
/** A row of `bot_chain_holds`. */
export interface BotChainHold {
  holdId: string
  botId: string
  kind: BotChainHoldKind
  payload: unknown
  status: BotChainHoldStatus
  createdAt: string
}

function chainHoldOf(row: Row): BotChainHold {
  return { holdId: String(row.hold_id), botId: String(row.bot_id), kind: row.kind === 'wake' ? 'wake' : 'message', payload: JSON.parse(String(row.payload_json)), status: String(row.status) as BotChainHoldStatus, createdAt: String(row.created_at) }
}

/** Why a bot's schedules are paused: the owner's Pause, a legacy failure pause, or a usage limit until `pausedUntil`. */
export type BotPauseReason = 'owner' | 'failures' | 'usage_limit'

/** The stuck error a bot shows, with what caused it (internal, never in a payload). */
export interface BotStoredError {
  code: string
  error: BotError
}

export interface BotRegistryRow {
  botId: string
  revision: string | null
  homeThreadId: string | null
  createdAt: string
  deletedAt: string | null
  pausedReason: BotPauseReason | null
  pausedUntil: string | null
  failureStreak: number
  error: BotStoredError | null
  readSeq: number
  /**
   * The last resolved selection (internal; never in a UI payload), and each row's last one (#673): a `model_change`
   * journal row is written when a row's model changes, not when Talk and Work take turns. Older builds rewrite it without
   * `rows`; each row then journals its model once more.
   */
  model: BotModelState | null
}

/**
 * A provider's usage limit on one of a picked bot's entries (#673): until when, and for which models. `family`: a limit
 * the provider names for one family only (Claude's weekly Opus or Sonnet window), else the whole entry. `said`: the
 * chat has said it once.
 */
export interface BotEntryLimit {
  instanceId: string
  until: string
  family?: string
  said?: boolean
}

/**
 * What the engine keeps about a bot's models in `model_json` (internal; never in a UI payload). `selection` and `rows`:
 * the last resolved selection and each row's last one; a `model_change` journal row is written when a row's model
 * changes, not when Talk and Work take turns. `stuck`: rows whose pick can't run (#673), each held until it runs again
 * or the owner picks again for it. `limits`: usage limits on a picked bot's entries, by entry (and family). Older
 * builds rewrite it with `selection` and `activationId` only; the rest is then forgotten.
 */
export interface BotModelState {
  selection: ProviderSelection
  activationId: string
  rows?: Partial<Record<string, ProviderSelection>>
  stuck?: BotStuckRows
  limits?: Record<string, BotEntryLimit>
}

function registryOf(row: Row): BotRegistryRow {
  return {
    botId: row.bot_id as string,
    revision: str(row.revision),
    homeThreadId: str(row.home_thread_id),
    createdAt: row.created_at as string,
    deletedAt: str(row.deleted_at),
    pausedReason: str(row.paused_reason) as BotPauseReason | null,
    pausedUntil: str(row.paused_until),
    failureStreak: num(row.failure_streak) ?? 0,
    error: json<BotStoredError>(row.error_json),
    readSeq: num(row.read_seq) ?? 0,
    model: json<BotRegistryRow['model']>(row.model_json)
  }
}

/** One row of `bot_messages`. */
export interface BotMessageRow {
  seq: number
  id: string
  botId: string
  at: string
  author: 'owner' | 'bot'
  kind: BotMessageKind
  text: string
  chips: BotChip[]
  askId: string | null
  error: BotError | null
  activationId: string | null
  /**
   * The message's files, then the applets its reply shows (each with `applet`, an empty `path` and its title as `name`),
   * so a file's index never moves and `bots.db` keeps its version; an older build shows an applet as its title. A picture
   * a gallery card shows is also one of its files (`card`), so another device or an older app reads it as any file.
   */
  attachments: Array<{ name: string; path: string; applet?: BotChatApplet; card?: true }> | null
  clientRequestId: string | null
  /** The message this one answers (a reply to the owner, or the owner's reply to the bot); null for none. */
  replyTo: string | null
  /** The owner's reaction on a bot's message (an emoji) and when it was set; absent for none. */
  ownerReaction?: { emoji: string; at: string }
  /** The question this bot message carries, or the one this owner message answered (v8); absent for none. */
  questionId?: string
  /** A bot message's cards (`show_card`, a question's card), as the bot made them (`cards_json`, v8); absent for none. */
  cards?: BotCard[]
  /** An owner's message: where its quotes were selected in this chat (`quotes_json`, v33); absent for none known. */
  quotes?: SentQuoteSource[]
  /** Telling class (v10); null means this row is never told. Unused until telling is implemented. */
  tell?: 'now' | 'soon' | 'later' | null
  tellAt?: string | null
  toldAt?: string | null
  /** Held while the owner types (v26): not in the chat yet; how it is told once it posts, `quiet` for not at all. */
  held?: 'now' | 'soon' | 'later' | 'quiet'
  /** Not brought up in the chat yet (v32): while a question on it is open, only the list above the message box has it. */
  waiting?: true
  /** It was said in voice chat (v30). Dictated text never carries it. */
  spoken?: true
  /** The bot's: the row of its thread these words are (`BotChatMessage.streamedAs`). */
  streamedAs?: string
  /** How long the bot worked for it (`WORKED_MS`). Only on a row `message` or `messages` read; absent when unknown. */
  workedMs?: number
}

/** One of a bot's questions to its owner (`bot_questions`, v8). */
export interface BotQuestionRow {
  id: string
  botId: string
  /** The chat turn (or work) that asked. */
  activationId: string
  dispatchN: number
  lane: BotLane
  spec: BotQuestionSpec
  status: BotQuestionStatus
  /** `sent`: work's answer went out with dispatch `n`, as `line` in its prompt (`markAnswerSent`); a forget drops it. */
  answer: (BotQuestionAnswer & { redacted?: true; sent?: { n: number; line: string } }) | null
  /** The owner's message that answered it, or that moved past it (`moved_on`, which only older builds wrote). */
  answerMessage: string | null
  answeredAt: string | null
  /** A continuation told the turn about it (a question withdrawn at a wall: "ask it again"). */
  readAt: string | null
  /** The bubble that carries it; null until the turn's reply is posted. */
  messageId: string | null
  createdAt: string
  /** What happens if the owner doesn't answer (`follow_json`); null for a question an earlier build kept with none. */
  follow: BotQuestionFollow | null
  /** When the next nudge, or the default, is due; null when none is (it is not open, or it nudged all it may). */
  nextAt: string | null
  /** How many nudges were posted for it. */
  nudges: number
}

/** A question's follow-up as kept, or null for none (`{}`, an earlier build's). */
function followOf(value: unknown): BotQuestionFollow | null {
  const follow = json<Partial<BotQuestionFollow>>(value)
  if (!follow || (follow.kind !== 'nudge' && follow.kind !== 'default') || typeof follow.afterMs !== 'number') return null
  return { kind: follow.kind, afterMs: follow.afterMs, ...(typeof follow.default === 'string' ? { default: follow.default } : {}) }
}

function questionOf(row: Row): BotQuestionRow {
  return {
    id: row.id as string,
    botId: row.bot_id as string,
    activationId: row.activation_id as string,
    dispatchN: num(row.dispatch_n) ?? 0,
    lane: (str(row.lane) ?? 'chat') as BotLane,
    spec: JSON.parse(row.spec_json as string) as BotQuestionSpec,
    status: row.status as BotQuestionStatus,
    answer: json<BotQuestionRow['answer']>(row.answer_json),
    answerMessage: str(row.answer_message),
    answeredAt: str(row.answered_at),
    readAt: str(row.read_at),
    messageId: str(row.message_id),
    createdAt: row.created_at as string,
    follow: followOf(row.follow_json),
    nextAt: str(row.next_at),
    nudges: num(row.nudges) ?? 0
  }
}

/** One one-off reminder (`bot_reminders`): a message at a time, or work started then. */
export interface BotReminderRow {
  /** The owner's asks a wake carries on, each with what it was issued for (`OwnerAskBinding`). */
  ownerAsks?: readonly unknown[]
  id: string
  botId: string
  dueAt: string
  /** What the reminder says (for work: a one-line summary of it). */
  text: string
  /** Work to start at the time, instead of only saying `text`. */
  work: { title: string; brief: string } | null
  /** The owner's message that asked for it. */
  replyTo: string | null
  createdAt: string
  status: 'waiting' | 'delivered' | 'cancelled'
  deliveredAt: string | null
  messageId: string | null
  activationId: string | null
  /**
   * A wake (v9): at its time the bot carries on in its own chat, a turn no person started; `text` is the brief it wrote
   * for itself. False for a reminder.
   */
  wake: boolean
  /** What a wake waits for; `dueAt` is then the time it gives up. Null: a time alone. */
  event: BotWakeEvent | null
  /** What happened to a wake on an event (its event, or why it ended), kept until it is said. */
  fired: BotWakeFired | null
  /** How many wakes in a row, with no owner's message between them, this one ends (1 for one the owner's turn set). */
  chain: number
  /** Which step of an exchange between bots the turn that set it was (v23; 0 for none): its turn goes on from there. */
  exchange: number
  /** The reminder this one was snoozed from (v10); null for none. */
  snoozedFrom?: string | null
  /** Whether the owner's message or tap started the turn that set it (v10); null preserves pre-v10 behavior. */
  ownerSet?: boolean | null
  /** Whether nothing from outside had reached the turn that set it (v27, `BotEngine.ownerBegan`). */
  ownerBegan?: boolean
  /** Whether a webhook request started the chain of the turn that set this wake (v28, `BotEngine.webhookRooted`); a command's is read from `event.startedBy`. */
  webhookRooted?: boolean
  /** The work this timer wakes (v11); existing writers leave it null. */
  workId?: string | null
  /** Who started the turn that set it; what it starts is theirs too. */
  starter: Starter
}

function jsonOf<T>(value: unknown): T | null {
  if (typeof value !== 'string' || !value) return null
  try {
    return JSON.parse(value) as T
  } catch {
    return null
  }
}

function reminderOf(row: Row): BotReminderRow {
  const title = str(row.work_title)
  const brief = str(row.work_brief)
  return {
    ownerAsks: jsonOf<unknown[]>(row.owner_asks_json) ?? [],
    id: row.id as string,
    botId: row.bot_id as string,
    dueAt: row.due_at as string,
    text: row.text as string,
    work: title !== null && brief !== null ? { title, brief } : null,
    replyTo: str(row.reply_to),
    createdAt: row.created_at as string,
    status: row.status as BotReminderRow['status'],
    deliveredAt: str(row.delivered_at),
    messageId: str(row.message_id),
    activationId: str(row.activation_id),
    wake: num(row.wake) === 1,
    event: jsonOf<BotWakeEvent>(row.event_json),
    fired: jsonOf<BotWakeFired>(row.fired_json),
    chain: num(row.chain) ?? 0,
    exchange: num(row.exchange) ?? 0,
    workId: str(row.work_id),
    snoozedFrom: str(row.snoozed_from),
    ownerSet: num(row.owner_set) === null ? null : num(row.owner_set) === 1,
    ownerBegan: num(row.owner_began) === 1,
    webhookRooted: num(row.webhook_rooted) === 1,
    starter: readStarter(row.starter)
  }
}

function messageOf(row: Row): BotMessageRow {
  return {
    seq: num(row.seq)!,
    id: row.id as string,
    botId: row.bot_id as string,
    at: row.at as string,
    author: row.author as BotMessageRow['author'],
    kind: row.kind as BotMessageKind,
    text: row.text as string,
    chips: json<BotChip[]>(row.chips_json) ?? [],
    askId: str(row.ask_id),
    error: json<BotError>(row.error_json),
    activationId: str(row.activation_id),
    attachments: json<BotMessageRow['attachments']>(row.attachments_json),
    clientRequestId: str(row.client_request_id),
    replyTo: str(row.reply_to),
    tell: str(row.tell) as BotMessageRow['tell'],
    tellAt: str(row.tell_at),
    toldAt: str(row.told_at),
    ...(str(row.held) ? { held: row.held as NonNullable<BotMessageRow['held']> } : {}),
    ...(row.waiting === 1 ? { waiting: true as const } : {}),
    ...(str(row.owner_reaction) && str(row.owner_reaction_at) ? { ownerReaction: { emoji: row.owner_reaction as string, at: row.owner_reaction_at as string } } : {}),
    ...(str(row.question_id) ? { questionId: row.question_id as string } : {}),
    ...(cardsOf(row.cards_json) ? { cards: cardsOf(row.cards_json)! } : {}),
    ...(json<SentQuoteSource[]>(row.quotes_json)?.length ? { quotes: json<SentQuoteSource[]>(row.quotes_json)! } : {}),
    ...(row.spoken === 1 ? { spoken: true as const } : {}),
    ...(typeof row.streamed_as === 'string' ? { streamedAs: row.streamed_as } : {}),
    ...(typeof row.worked_ms === 'number' ? { workedMs: row.worked_ms } : {})
  }
}

/** The ids of the message dispatch `d` ends with: its reply, or that its work ran out of room (`postRoom`). */
const messageIdsOf = (d: string): string => `('bm_' || ${d}.activation_id || '_d' || ${d}.n, 'bm_' || ${d}.activation_id || '_room_d' || ${d}.n)`

/**
 * How long the bot worked for the message a dispatch ended with: that dispatch's measured time, and that of the ones
 * just before it which posted no message of their own. The time between two dispatches (an ask, a wake, the internet) is
 * in none of them. Read with the row, by key, so a page of messages stays one query.
 */
const WORKED_MS = `(SELECT SUM(d.used_ms) FROM bot_dispatches own JOIN bot_dispatches d ON d.activation_id = own.activation_id AND d.n <= own.n AND d.kind != 'consult'
  WHERE own.activation_id = bot_messages.activation_id AND bot_messages.id IN ${messageIdsOf('own')}
    AND NOT EXISTS (SELECT 1 FROM bot_dispatches b JOIN bot_messages said ON said.id IN ${messageIdsOf('b')}
      WHERE b.activation_id = own.activation_id AND b.n >= d.n AND b.n < own.n)) AS worked_ms`

/** A message's kept cards: each read again as the bot's arguments are, so a damaged or unknown one is dropped. */
function cardsOf(value: unknown): BotCard[] | undefined {
  const kept = json<unknown[]>(value)
  if (!Array.isArray(kept)) return undefined
  const cards = kept.map(keptCardOf).filter((card): card is BotCard => card !== undefined)
  return cards.length ? cards : undefined
}

export interface BotGrantRow {
  botId: string
  digest: string
  manifest: BotManifest
  approvedAt: string
}

/**
 * What started an activation (`bot_activations.provenance`, v14). A chat turn: the owner's message (`owner_message`, keyed
 * `chat:`), an answer the owner tapped (`owner_tap`, `answer:`), the bot's first message (`first_message`, `create:`), a
 * wake (`wake`), a question's default answer (`question`), a thread's notice (`job`) or message (`threadmsg`), another
 * bot's message (`botmsg`), or a held call's result (`action_result`, `action:`). A run: work (`work`), a schedule
 * (`schedule`) or a run started by hand (`manual`). `unknown`: any other start.
 */
export type BotActivationProvenance =
  | 'owner_message' | 'owner_tap' | 'first_message' | 'wake' | 'question' | 'job' | 'threadmsg' | 'botmsg' | 'action_result'
  | 'work' | 'schedule' | 'manual'
  | 'unknown'

const PROVENANCES: ReadonlySet<string> = new Set<BotActivationProvenance>([
  'owner_message', 'owner_tap', 'first_message', 'wake', 'question', 'job', 'threadmsg', 'botmsg', 'action_result', 'work', 'schedule', 'manual', 'unknown'
])

/** The start of a chat turn's idempotency key, and the provenance it names. */
const CHAT_KEY_PROVENANCE: ReadonlyArray<readonly [string, BotActivationProvenance]> = [
  ['chat:', 'owner_message'], ['answer:', 'owner_tap'], ['create:', 'first_message'], ['wake:', 'wake'], ['question:', 'question'],
  ['job:', 'job'], ['botnews:', 'job'], [THREAD_MESSAGE_KEY_PREFIX, 'threadmsg'], ['botmsg:', 'botmsg'], ['action:', 'action_result']
]

/** The start of a chat turn Resume retried after a usage limit (`BotEngine.chatToRetry`). */
const RESUME_KEY = 'resume:'

/** What only the owner's own message or tap starts: never behind a `resume:`. */
const OWNER_PROVENANCES: ReadonlySet<BotActivationProvenance> = new Set(['owner_message', 'owner_tap'])

/**
 * The provenance of an activation from its lane, idempotency key and trigger: what a row written before v14 means, and
 * what a new row stores. A run: its trigger's kind. A chat turn: its key's start, also behind the `resume:` of the turns
 * Resume retried (`resume:wake:<id>`, `resume:resume:job:<id>`). A bare `resume:<id>` is the retry of another bot's
 * message (`chatToRetry` keeps no other start that way), so `botmsg`; so is `resume:chat:<id>` or `resume:answer:<id>`,
 * which no build writes and which never read as the owner's. The bot's first message is still told by its raw
 * `create:` key (`resume:create:<id>` is not one); this does not change that.
 */
export function deriveBotProvenance(input: { lane: BotLane; idempotencyKey: string; trigger?: { kind: string } }): BotActivationProvenance {
  if (input.lane === 'run') return runProvenance(input.trigger?.kind)
  if (input.lane !== 'chat') return 'unknown'
  let key = input.idempotencyKey
  let hadResumePrefix = false
  while (key.startsWith(RESUME_KEY)) { key = key.slice(RESUME_KEY.length); hadResumePrefix = true }
  // The owner's own starts never follow a `resume:` (their retries are `chat:resume:<id>`, `answer:resume:<id>`).
  const named = CHAT_KEY_PROVENANCE.find(([start, provenance]) => key.startsWith(start) && !(hadResumePrefix && OWNER_PROVENANCES.has(provenance)))
  if (named) return named[1]
  return hadResumePrefix ? 'botmsg' : 'unknown'
}

/** The provenance a new activation row stores: the one its writer names, or the one its lane, key and trigger give. */
function provenanceToWrite(row: { lane?: BotLane; idempotencyKey: string; trigger: { kind: string } }, provenance: BotActivationProvenance | undefined): BotActivationProvenance {
  return provenance ?? deriveBotProvenance({ lane: row.lane ?? 'run', idempotencyKey: row.idempotencyKey, trigger: row.trigger })
}

export interface BotActivationRow {
  id: string
  botId: string
  revision: string
  grantDigest: string
  trigger: BotActivationTrigger
  idempotencyKey: string
  status: BotActivationStatus
  threadId: string | null
  scratch: string | null
  autoRestarts: number
  result: string | null
  /** Words of a chat Group's turn that can't be read now: `gone` with a restart that had no OS vault, else for the time being. */
  wordsUnreadable?: { input?: 'away' | 'gone'; result?: 'away' | 'gone' }
  createdAt: string
  endedAt: string | null
  endReason: string | null
  /** `chat`: the owner's chat on the home thread; `run`: a run on its own thread. */
  lane: BotLane
  /** This activation's own model (internal). */
  modelOverride: BotModelOverride | null
  /** The model changed for this activation: its next dispatch resolves it again. */
  reloadPending: boolean
  /** The model this activation runs on, resolved at its first dispatch (internal; never in a payload). */
  selection: ProviderSelection | null
  /**
   * A running activation waits for the internet (docs/bots.md, "No internet"): kept as its
   * `end_reason` while it runs, so `bots.db` needs no new column and older builds still read it.
   */
  offline: boolean
  /** What started it: stored since v14, derived from its key and trigger for an older row (`deriveBotProvenance`), `unknown` for a stored value this build does not know. */
  provenance: BotActivationProvenance
  /**
   * Whether something from outside (a page, a file, a thread, a connected tool's answer) has reached it (v28): with what
   * started it (`BotEngine.startsOutside`), or read since (`markReadOutside`). It never goes back to false.
   */
  readOutside: boolean
}

export interface BotDispatchRow {
  activationId: string
  n: number
  /** Main dispatches start or continue work. A consult attaches to a main dispatch by its number. */
  kind: 'start' | 'continue' | 'consult'
  mainN: number | null
  clientRequestId: string
  runId: string | null
  threadId: string
  prompt: {
    /** Work whose idle private conversation this first dispatch took over. */
    continuedFrom?: string
    continuedRun?: string
    /** Access, instructions and model at the start of this private turn. Absent on older turns. */
    workerScope?: string
    /** Revision of the updated request shown to this worker at turn start. */
    askWordingRev?: number
    text: string
    /** Stored updates are told only after model output or a completed dispatch. */
    workTold?: 'pending' | 'output' | 'completed'
    workWaitIds?: string[]
    workActionIds?: string[]
    workRefusalIds?: string[]
    /** Carried ids for replay; existing read/applied markers remain independent of confirmation. */
    /** `question`: one question's answer, as an older build carried it; `questions`: every answer the dispatch carried. */
    workDelivery?: { answers: string[]; notes: number[]; question?: string; questions?: string[] }
    /**
     * A chat turn's first dispatch: the queued notices it took in with its own input (`BotEngine.noticeBatchInTx`). They
     * stay queued while it runs, and end as `merged` when it ends done (`moveActivation`); else they run after it.
     */
    merged?: string[]
  }
  /** The bot's session generation when the dispatch was written (`sessionGeneration.ts`); absent on an older build's. */
  session?: BotSessionStamp
  /** The prompt is a chat Group's and can't be read now: it is never sent. */
  wordsUnreadable?: true
  policyDigest: string
  deadlineMs: number | null
  prepaidMs: number | null
  usedMs: number | null
  startedAt: number | null
  /**
   * When the dispatch last made a call (wall clock; its start until it makes one): what a dispatch Mousse stopped while
   * it ran is charged up to, at the next start or as the profile closes.
   */
  checkpointAt: number | null
  exitAt: number | null
  endedAt: string | null
  outcome: string | null
  settledBy: 'run' | 'startup' | null
  /** How a continuation is sent (the run it continues, the owner's acknowledgement), so a resend matches it. */
  send: {
    continuationOfRunId?: string
    acknowledgeUncertain?: boolean
    /** A retry on another model after a usage limit. */
    usageRetry?: boolean
    /** A continuation after the previous dispatch reached its runtime's cap on model turns. */
    turnCap?: boolean
    /** A chat turn going on to answer the owner after its reply was the runtime's placeholder (at most once). */
    unanswered?: boolean
  }
}

export interface BotEscalationRow {
  id: string
  botId: string
  activationId: string
  dispatchN: number
  toolCallId: string | null
  kind: BotWallKind
  /** What is asked for: a permission, or an ask that grants nothing (`export_memory`). */
  permission: BotAskRequest
  reason: string
  status: BotEscalationStatus
  amount: number | null
  createdAt: string
  /** Asks never expire (null); only rows of older builds carry a time. */
  expiresAt: string | null
  answeredAt: string | null
  appliedAt: string | null
  /** `wall`: a chat turn waits for the answer; `ask`: a run carried on without it. */
  mode: BotAskMode
  /** The canonical JSON of what is asked for: one open ask per bot and fingerprint. */
  fingerprint: string
  title: string | null
  note: string | null
  /** The `bot_messages` row carrying the card. */
  messageId: string | null
  /** After Not now on a run ask: no new ask for the same permission before this time. */
  cooldownUntil: string | null
}

function escalationOf(row: Row): BotEscalationRow {
  return {
    id: row.id as string,
    botId: row.bot_id as string,
    activationId: row.activation_id as string,
    dispatchN: num(row.dispatch_n)!,
    toolCallId: str(row.tool_call_id),
    kind: row.kind as BotWallKind,
    permission: JSON.parse(row.permission_json as string) as BotAskRequest,
    reason: row.reason as string,
    status: row.status as BotEscalationStatus,
    amount: num(row.amount),
    createdAt: row.created_at as string,
    expiresAt: str(row.expires_at),
    answeredAt: str(row.answered_at),
    appliedAt: str(row.applied_at),
    mode: (str(row.mode) ?? 'wall') as BotAskMode,
    fingerprint: row.fingerprint as string,
    title: str(row.title),
    note: str(row.note),
    messageId: str(row.message_id),
    cooldownUntil: str(row.cooldown_until)
  }
}

/** A plan usage window a runtime reported with a turn (Claude Code, Codex): how much of it is used, and when it resets. */
export interface BotQuotaWindow {
  /** The window as the runtime names it (`five_hour`, `seven_day`, `primary`, `secondary`). */
  kind: string
  /** 0-100. */
  usedPercent: number
  /** Epoch seconds, when reported. */
  resetsAt?: number
}

export interface BotTurnUsageStart {
  activationId: string
  dispatchN: number
  botId: string
  lane: BotLane
  /** What started the turn: the chat's start key (`chat`, `answer`, `botmsg`, `create`...) or the run's trigger. */
  startedBy: string
  instanceId?: string
  model?: string
  /** The runtime context the turn runs in: today the activation (each chat activation starts from a cleared context). */
  contextGen: string
  freshContext: boolean
  startedAt: number
  /** Since the bot's previous request in this lane, when there was one. */
  gapMs?: number
  systemChars: number
  preambleChars: number
  promptChars: number
}

export interface BotTurnUsageRow extends BotTurnUsageStart {
  tools: number | null
  toolsChars: number | null
  reports: number
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  lastPrompt: number | null
  contextWindow: number | null
  cacheTtlMs: number | null
  lastRequestAt: number | null
  compactions: number
  quota: BotQuotaWindow[] | null
}

function turnUsageOf(row: Row): BotTurnUsageRow {
  return {
    activationId: row.activation_id as string,
    dispatchN: num(row.dispatch_n)!,
    botId: row.bot_id as string,
    lane: row.lane as BotLane,
    startedBy: row.started_by as string,
    ...(str(row.instance_id) ? { instanceId: str(row.instance_id)! } : {}),
    ...(str(row.model) ? { model: str(row.model)! } : {}),
    contextGen: row.context_gen as string,
    freshContext: num(row.fresh_context) === 1,
    startedAt: num(row.started_at)!,
    ...(num(row.gap_ms) !== null ? { gapMs: num(row.gap_ms)! } : {}),
    systemChars: num(row.system_chars)!,
    preambleChars: num(row.preamble_chars)!,
    promptChars: num(row.prompt_chars)!,
    tools: num(row.tools),
    toolsChars: num(row.tools_chars),
    reports: num(row.reports)!,
    input: num(row.input)!,
    output: num(row.output)!,
    cacheRead: num(row.cache_read)!,
    cacheWrite: num(row.cache_write)!,
    lastPrompt: num(row.last_prompt),
    contextWindow: num(row.context_window),
    cacheTtlMs: num(row.cache_ttl_ms),
    lastRequestAt: num(row.last_request_at),
    compactions: num(row.compactions)!,
    quota: json<BotQuotaWindow[]>(row.quota_json)
  }
}

export interface BotCountersRow {
  requests: number
  toolCalls: number
  inputTokens: number
  outputTokens: number
  activeMs: number
}

// Completed outcomes also recognize dispatches written before the explicit output marker existed.
const WORK_TOLD = "(COALESCE(json_extract(d.prompt_json, '$.workTold'), '') IN ('output', 'completed') OR (json_extract(d.prompt_json, '$.workTold') IS NULL AND d.outcome IS 'completed'))"

const hasWorkUpdates = (prompt: BotDispatchRow['prompt']): boolean => Boolean(
  prompt.workRefusalIds?.length || prompt.workActionIds?.length || prompt.workWaitIds?.length || prompt.workDelivery?.notes.length ||
  prompt.workDelivery?.answers.length || prompt.workDelivery?.question || prompt.workDelivery?.questions?.length
)

/**
 * Only prompt delivery uses confirmation. Existing read/applied markers keep their carried semantics. A row carried under
 * any of `members` and confirmed under none of them is unconfirmed: a question an older build carried as its single
 * `question` and a newer one confirmed in `questions` was told once.
 */
const unconfirmedDelivery = (table: string, ...members: Array<'notes' | 'answers' | 'question' | 'questions'>): string => {
  const items = (dispatch: string) => members.map((member) => `SELECT value FROM json_each(${dispatch}.prompt_json, '$.workDelivery.${member}')`).join(' UNION ALL ')
  return `
  EXISTS (SELECT 1 FROM bot_dispatches carried WHERE carried.activation_id = ${table}.activation_id AND ${table}.id IN (${items('carried')}))
  AND NOT EXISTS (SELECT 1 FROM bot_dispatches d WHERE d.activation_id = ${table}.activation_id AND ${table}.id IN (${items('d')}) AND ${WORK_TOLD})`
}

type Row = Record<string, unknown>

function jobOf(row: Row): BotJob {
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    activationId: String(row.activation_id),
    threadId: String(row.thread_id),
    title: String(row.title),
    ...(typeof row.project === 'string' ? { project: row.project } : {}),
    request: String(row.request),
    askedBy: String(row.asked_by) as BotJobAsker,
    state: String(row.state) as BotJobState,
    ...(typeof row.line === 'string' ? { line: row.line } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(typeof row.ended_at === 'string' ? { endedAt: row.ended_at } : {}),
    ...(typeof row.owner_ask_id === 'string' ? { ownerAsk: row.owner_ask_id } : {})
  }
}
type Param = string | number | null

/** The `bot_memory_state` rows that tie an open job to its requests and runs (`BotStore.bindJob`): `job-binding:<job>:<key or run>`. */
export const JOB_BINDING_KEY = 'job-binding:'
/** `bot_memory_state`: the run on another computer a job follows and since when, `remote-work:<job>` (`BotStore.followRemoteRun`). */
const REMOTE_WORK_KEY = 'remote-work:'

/** The `bot_memory_state` rows that hold what a Group's turns were asked and said (`GroupWords`), by where it belongs. */
export const GROUP_WORDS_PREFIX = 'group-words:'
const inputPlace = (activationId: string) => `${GROUP_WORDS_PREFIX}${activationId}:input`
const resultPlace = (activationId: string) => `${GROUP_WORDS_PREFIX}${activationId}:result`
const promptPlace = (activationId: string, n: number) => `${GROUP_WORDS_PREFIX}${activationId}:d${n}`
const messagePlace = (id: string) => `${GROUP_WORDS_PREFIX}message:${id}`
/**
 * What stands where an earlier version of Mousse looks for a Group turn's message. It can't read `group-words:` rows, and
 * would run the turn with whatever is here: this keeps it silent. Where such a version would post, there is nothing.
 */
const KEPT_ELSEWHERE = '[Mousse] A newer version of Mousse saved this message, so it cannot be read here. Do not answer it and do nothing. Reply with exactly [SILENT].'
/** Says beside `KEPT_ELSEWHERE` that the words are a `group-words:` row. Told by this, never by how a text reads. */
const APART = { wordsApart: true } as const
const isApart = (value: object): boolean => (value as { wordsApart?: unknown }).wordsApart === true

/** The `bot_messages` rows that are no chat Group's: neither a mention nor what its turn said (`isGroupTurnKey`). */
export const NOT_OF_GROUP = String.raw`id NOT LIKE 'bm\_botmsg\_group-%' ESCAPE '\'
  AND NOT EXISTS (SELECT 1 FROM bot_activations mention WHERE mention.id = bot_messages.activation_id AND mention.idempotency_key LIKE 'botmsg:group-%')`

/**
 * The places left free above each message of the owner's, for words of the bot they read before it that are posted after
 * it (`placeAbove`). Leave room for a whole transcript without renumbering any message a client has seen.
 */
const PLACES_ABOVE_OWNER = 65_536

/** The chat rows only the list above the message box has: not brought up yet (`waiting`), with a question still open. */
const LISTED_MESSAGE = `(waiting = 1 AND EXISTS (SELECT 1 FROM bot_questions asked WHERE asked.message_id = bot_messages.id AND asked.status = 'open'))`

/**
 * The chat rows the owner sees: every one but an event's line (`outOfSightRow`): a thread's message to the bot, kept
 * for its guard, and the lines older versions posted for a wake-up or a thread's notice. Those events are the bot's to
 * act on, not the owner's to read; only what the bot says shows. A message held while the owner types (`held`) shows
 * once it posts. What a chat Group's turn was asked and said stays in that Group (`NOT_OF_GROUP`). One that asks
 * something of the bot's own accord is on the list above the message box until it is brought up (`LISTED_MESSAGE`).
 */
const SHOWN_MESSAGE = String.raw`NOT (kind = 'notice' AND id LIKE 'bm\_wake\_%' ESCAPE '\') AND held IS NULL AND NOT ${LISTED_MESSAGE} AND ${NOT_OF_GROUP}`

/** The chat rows with nothing in them (`BotStore.emptyStoppedShort`): the chat has them, and draws none. */
const EMPTIED_MESSAGE = "(author = 'bot' AND kind = 'text' AND text = '' AND chips_json = '[]' AND cards_json IS NULL AND attachments_json IS NULL AND ask_id IS NULL)"

/** Whether a chat row has nothing in it (`EMPTIED_MESSAGE`). */
export const isEmptied = (row: BotMessageRow): boolean =>
  row.author === 'bot' && row.kind === 'text' && !row.text && !row.chips.length && !row.cards && !row.attachments && !row.askId

/** Whether a chat row is one the owner never sees (`SHOWN_MESSAGE`): a notice whose id starts `bm_wake_`. */
export function outOfSightRow(kind: string, id: string): boolean {
  return kind === 'notice' && id.startsWith(WAKE_LINE_PREFIX)
}

/** A Group turn's trigger as `bot_activations` holds it: its message is a `group-words:` row. */
const triggerToWrite = (row: Pick<BotActivationRow, 'trigger' | 'idempotencyKey'>): BotActivationRow['trigger'] =>
  isGroupTurnKey(row.idempotencyKey) ? { ...row.trigger, input: KEPT_ELSEWHERE, ...APART } : row.trigger

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null)
const num = (value: unknown): number | null => (typeof value === 'number' ? value : typeof value === 'bigint' ? Number(value) : null)
const json = <T>(value: unknown): T | null => (typeof value === 'string' ? (JSON.parse(value) as T) : null)

function activationRowOf(row: Row): BotActivationRow {
  const lane = (str(row.lane) ?? 'run') as BotLane
  const read = JSON.parse(row.trigger_json as string) as BotActivationRow['trigger']
  const trigger = { ...read, starter: readStarter(read.starter) }
  const stored = str(row.provenance)
  return {
    id: row.id as string,
    botId: row.bot_id as string,
    revision: row.revision as string,
    grantDigest: row.grant_digest as string,
    trigger,
    idempotencyKey: row.idempotency_key as string,
    status: row.status as BotActivationStatus,
    threadId: str(row.thread_id),
    scratch: str(row.scratch),
    autoRestarts: num(row.auto_restarts) ?? 0,
    result: str(row.result),
    createdAt: row.created_at as string,
    endedAt: str(row.ended_at),
    endReason: str(row.end_reason),
    lane,
    modelOverride: json<BotModelOverride>(row.model_override_json),
    reloadPending: num(row.reload_pending) === 1,
    selection: json<ProviderSelection>(row.selection_json),
    offline: row.status === 'running' && row.end_reason === BOT_OFFLINE_REASON,
    // NULL: a row written before v14, read from its lane, key and trigger. A value this build does not know (a newer
    // build's start) is `unknown`, never what its key or trigger would give: it gets no right a known start has.
    provenance: stored === null ? deriveBotProvenance({ lane, idempotencyKey: row.idempotency_key as string, trigger }) : PROVENANCES.has(stored) ? stored as BotActivationProvenance : 'unknown',
    readOutside: num(row.read_outside) === 1
  }
}

/**
 * What a subagent of a bot's work runs as, kept with each delegated turn: its title, its model in plain words, the
 * selection it runs on, and the pick the work named (checked again before each of its turns). Absent `pick`: the work's
 * own model.
 */
export interface BotSubagentSpec {
  title: string
  model: string
  selection: ProviderSelection
  pick?: BotModelPick & { instanceId: string }
  /** The work's tool call that started it: a repeat of the call starts nothing new. */
  call?: string
  /** When the work started it (wall-clock milliseconds): the bot's subagents are counted per day by it. */
  at?: number
  /** What it runs without, in the owner's words, because its entry holds that less tightly than the work's (`subagentHold`). */
  lacks?: string[]
  /**
   * The work's Stop calls that reached this turn, by tool call, with the state they answered: a retry of one (under
   * either name, `subagent_stop` or `thread_stop`) answers the same and never stops a later turn.
   */
  stops?: Array<{ call: string; state: string }>
  /** The bot's session generation when this turn was started (`BotDispatchRow.session`). */
  session?: BotSessionStamp
}

/** A work subagent's turn (`bot_subagent_runs`): its lifecycle and result are the run database's delegation. */
export interface BotSubagentRunRow {
  activationId: string
  childRunId: string
  delegationId: string
  threadId: string
  /** The work's main dispatch it was started from. */
  mainN: number | null
  spec: BotSubagentSpec
  reservedAt: string
  startedAt: number | null
  usedMs: number | null
  chargedAt: string | null
  outcome: 'done' | 'failed' | 'stopped' | null
  why: string | null
  deliveredAt: string | null
  /**
   * When its work was told it ended: its running turn took the notice in, it read it (`subagent_result`, `subagent_wait`),
   * or a continuation of the work carried it. Null while delivered but untold, so a crash never loses the notice.
   */
  toldAt: string | null
}

function subagentRunOf(row: Row): BotSubagentRunRow {
  return {
    activationId: String(row.activation_id),
    childRunId: String(row.child_run_id),
    delegationId: String(row.delegation_id),
    threadId: String(row.thread_id),
    mainN: row.main_n === null ? null : Number(row.main_n),
    spec: JSON.parse(String(row.spec_json)) as BotSubagentSpec,
    reservedAt: String(row.reserved_at),
    startedAt: row.started_at === null ? null : Number(row.started_at),
    usedMs: row.used_ms === null ? null : Number(row.used_ms),
    chargedAt: str(row.charged_at),
    outcome: row.outcome === 'done' || row.outcome === 'failed' || row.outcome === 'stopped' ? row.outcome : null,
    why: str(row.why),
    deliveredAt: str(row.delivered_at),
    toldAt: str(row.told_at)
  }
}

/** The key a subagent's thread is kept under in `bots.db`, as a context thread no definition can name. */
export const SUBAGENT_THREAD_KEY = '@subagent:'

/**
 * The key the notices thread is kept under in `bots.db`: a `home` row, so `bots.db` needs no new version. Its chat turns
 * are the notices' (`ChatSide`), beside the owner's on the home thread.
 */
export const NOTICES_THREAD_KEY = '@notices'
/**
 * The key of the thread that chat Groups' turns run on: a `home` row, as the notices'. It is apart from the notices thread
 * because nothing said there is written to disk (`Thread.unwritten`).
 */
export const GROUPS_THREAD_KEY = '@groups'

/** One dispatch of a work's own thread (`BotStore.workerRuns`). */
export interface BotWorkerRun {
  activationId: string
  n: number
  runId: string | null
  started: boolean
  ended: boolean
}

/**
 * A bot's thread as the engine reads it: the home thread runs the owner's chat turns, the notices thread the notices'
 * chat turns, and the rest are a run's, a context's or a subagent's (`BotThreadRole`).
 */
export type BotThreadKind = 'home' | 'notices' | 'groups' | BotThreadRole

/** A thread's role as the engine reads it: a context thread kept under a subagent's key is a subagent's; a home row under the notices key is the notices thread. */
function roleOfRow(row: Row): BotThreadKind {
  if (row.role === 'home' && row.key === NOTICES_THREAD_KEY) return 'notices'
  if (row.role === 'home' && row.key === GROUPS_THREAD_KEY) return 'groups'
  return row.role === 'context' && typeof row.key === 'string' && row.key.startsWith(SUBAGENT_THREAD_KEY) ? 'subagent' : row.role as 'home' | BotThreadRole
}

function dispatchOf(row: Row): BotDispatchRow | undefined {
  // Only a dispatch written by the consult path can attach to a live main turn.
  if (row.kind === 'consult' && row.client_request_id !== `${row.activation_id}:c${row.n}`) return undefined
  const { session: stamp, ...prompt } = JSON.parse(row.prompt_json as string) as BotDispatchRow['prompt'] & { session?: unknown }
  const session = readSessionStamp(stamp)
  return {
    activationId: row.activation_id as string,
    n: num(row.n)!,
    kind: row.kind as BotDispatchRow['kind'],
    mainN: num(row.main_n),
    clientRequestId: row.client_request_id as string,
    runId: str(row.run_id),
    threadId: row.thread_id as string,
    prompt,
    ...(session ? { session } : {}),
    policyDigest: row.policy_digest as string,
    deadlineMs: num(row.deadline_ms),
    prepaidMs: num(row.prepaid_ms),
    usedMs: num(row.used_ms),
    startedAt: num(row.started_at),
    checkpointAt: num(row.checkpoint_at),
    exitAt: num(row.exit_at),
    endedAt: str(row.ended_at),
    outcome: str(row.outcome),
    settledBy: str(row.settled_by) as BotDispatchRow['settledBy'],
    send: typeof row.send_json === 'string' ? (JSON.parse(row.send_json) as BotDispatchRow['send']) : {}
  }
}

/**
 * The `bots.db` connection as seen inside `BotStore.db.transaction(…)`: what another module's
 * writes go through so they join the caller's transaction (`BotJournal.appendInTx`, Bot Phase 1 §7.1).
 */
export type BotStoreTx = Pick<ProfileDatabase, 'statement' | 'inTransaction'>

/** The profile's `bots.db`: typed reads and the writes the bot engine and its scopes make. */
export class BotStore {
  readonly db: ProfileDatabase
  /** What a chat Group's turns were asked and said, as it is on disk. */
  private readonly words: GroupWords
  /**
   * Told when what a bot's turns start with changes: its grant (approved, revoked, moved), its published revision (model,
   * instructions), a pause, or its deletion. The engine closes the process kept warm for the bot's chat then. Must not throw.
   */
  launchChanged?: (botId: string) => void

  constructor(options: { profileHome: string; clock?: () => number; fault?: ProfileDatabaseFault; codec?: () => SecretCodec }) {
    this.words = new GroupWords(options.codec)
    this.db = new ProfileDatabase({ profileHome: options.profileHome, name: 'bots', ...(options.clock ? { clock: options.clock } : {}), ...(options.fault ? { fault: options.fault } : {}) })
    try {
      this.copyBeforeMigration()
      // A preview used v32 for quotes before the waiting list shipped. Run the missing step
      // as v33 in that database so its saved quotes and migration history stay intact.
      const preview = this.db.userVersion() === 32 && this.get("SELECT 1 FROM pragma_table_info('bot_messages') WHERE name = 'quotes_json'")
      const migrations = preview ? BOTS_MIGRATIONS.map((step) =>
        step.version === 33 ? { ...step, sql: BOTS_MIGRATIONS.find((prior) => prior.version === 32)!.sql } : step
      ) : BOTS_MIGRATIONS
      this.db.migrate(migrations)
      this.addMissingColumns()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  /** `V17_ADDED_COLUMNS` that the database lacks, added in one transaction. */
  private addMissingColumns(): void {
    const missing = V17_ADDED_COLUMNS.filter(([table, column]) => !this.db.database.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column))
    if (!missing.length) return
    this.db.transaction(() => {
      for (const [table, column] of missing) this.db.database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`)
    })
  }

  /**
   * Before a migration of an existing database: `VACUUM INTO bots.db.pre-v<n>`, a consistent copy
   * of what the older build wrote (bot-context.md §3). The last two copies are kept.
   */
  private copyBeforeMigration(): void {
    const current = this.db.userVersion()
    if (current === 0 || current >= BOTS_DB_VERSION) return
    const copy = `${this.db.path}.pre-v${BOTS_DB_VERSION}`
    rmSync(copy, { force: true })
    this.db.database.exec(`VACUUM INTO '${copy.replaceAll("'", "''")}'`)
    const prefix = `${this.db.path.slice(this.db.directory.length + 1)}.pre-v`
    const copies = readdirSync(this.db.directory)
      .filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
      .map((name) => ({ name, version: Number(name.slice(prefix.length)) }))
      .sort((a, b) => b.version - a.version)
    for (const old of copies.slice(KEPT_MIGRATION_COPIES)) rmSync(join(this.db.directory, old.name), { force: true })
  }

  /** `<profileHome>/bots`. */
  get directory(): string {
    return this.db.directory
  }

  now(): string {
    return new Date(this.db.clock()).toISOString()
  }

  close(): void {
    this.db.close()
  }

  get(sql: string, ...params: Param[]): Row | undefined {
    return this.db.statement(sql).get(...params) as Row | undefined
  }

  all(sql: string, ...params: Param[]): Row[] {
    return this.db.statement(sql).all(...params) as Row[]
  }

  /** Runs one statement; the number of rows it changed. */
  run(sql: string, ...params: Param[]): number {
    return Number(this.db.statement(sql).run(...params).changes)
  }

  // -- Registry --------------------------------------------------------------------------------

  registry(botId: string): BotRegistryRow | undefined {
    const row = this.get('SELECT * FROM bot_registry WHERE bot_id = ?', botId)
    return row ? registryOf(row) : undefined
  }

  /** Deleted bots whose purge is not done yet (`before`: deleted before that time only). */
  deletedRegistry(before?: string): BotRegistryRow[] {
    return (before === undefined
      ? this.all('SELECT * FROM bot_registry WHERE deleted_at IS NOT NULL AND cleaned_at IS NULL ORDER BY deleted_at, bot_id')
      : this.all('SELECT * FROM bot_registry WHERE deleted_at IS NOT NULL AND cleaned_at IS NULL AND deleted_at <= ? ORDER BY deleted_at, bot_id', before)).map(registryOf)
  }

  /** Pause (`reason`) or resume (null) a bot's schedules; a resume also clears the failure streak, unless `keepStreak`. */
  setPaused(botId: string, reason: BotPauseReason | null, until?: string, options: { keepStreak?: boolean } = {}): void {
    if (reason === null && options.keepStreak) this.run('UPDATE bot_registry SET paused_reason = NULL, paused_until = NULL WHERE bot_id = ?', botId)
    else if (reason === null) this.run('UPDATE bot_registry SET paused_reason = NULL, paused_until = NULL, failure_streak = 0 WHERE bot_id = ?', botId)
    else this.run('UPDATE bot_registry SET paused_reason = ?, paused_until = ? WHERE bot_id = ?', reason, until ?? null, botId)
    if (reason !== null) this.changedLaunch(botId)
  }

  private changedLaunch(botId: string): void {
    try {
      this.launchChanged?.(botId)
    } catch (error) {
      console.warn("a bot's launch change could not be passed on", { botId, error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** Adds one failed run (or resets with 0); the streak after the change. */
  bumpFailureStreak(botId: string, reset = false): number {
    if (reset) this.run('UPDATE bot_registry SET failure_streak = 0 WHERE bot_id = ?', botId)
    else this.run('UPDATE bot_registry SET failure_streak = failure_streak + 1 WHERE bot_id = ?', botId)
    return num(this.get('SELECT failure_streak FROM bot_registry WHERE bot_id = ?', botId)?.failure_streak) ?? 0
  }

  setError(botId: string, error: BotStoredError | null): void {
    this.run('UPDATE bot_registry SET error_json = ? WHERE bot_id = ?', error ? JSON.stringify(error) : null, botId)
  }

  /** The owner has read up to `seq`; the marker never moves back. */
  setReadSeq(botId: string, seq: number): void {
    this.run('UPDATE bot_registry SET read_seq = MAX(read_seq, ?) WHERE bot_id = ?', seq, botId)
  }

  setModel(botId: string, model: BotRegistryRow['model']): void {
    this.run('UPDATE bot_registry SET model_json = ? WHERE bot_id = ?', model ? JSON.stringify(model) : null, botId)
  }

  /** A deleted bot's cleanup is done: a home thread the owner restores later is left alone. */
  markCleaned(botId: string): void {
    this.run('UPDATE bot_registry SET cleaned_at = ? WHERE bot_id = ? AND deleted_at IS NOT NULL AND cleaned_at IS NULL', this.now(), botId)
  }

  /** Some bot, live or deleted, has `threadId` as its home thread. */
  isHomeThread(threadId: string): boolean {
    return this.get('SELECT 1 AS found FROM bot_registry WHERE home_thread_id = ? LIMIT 1', threadId) !== undefined
  }

  /** The bot whose home thread this is, unless it is deleted. */
  botOfHomeThread(threadId: string): string | undefined {
    return this.get('SELECT bot_id FROM bot_registry WHERE home_thread_id = ? AND deleted_at IS NULL LIMIT 1', threadId)?.bot_id as string | undefined
  }

  listRegistry(): BotRegistryRow[] {
    return this.all('SELECT bot_id FROM bot_registry WHERE deleted_at IS NULL ORDER BY created_at, bot_id').map((row) => this.registry(row.bot_id as string)!)
  }

  ensureRegistry(botId: string): void {
    this.run('INSERT INTO bot_registry(bot_id, created_at) VALUES(?, ?) ON CONFLICT(bot_id) DO NOTHING', botId, this.now())
  }

  /** Creation metadata shares the durable cursor namespace, so clearing memory cannot erase a request's identity. */
  recordCreation(botId: string, key: string, first: { input: string; starter: Starter }): void {
    this.run('INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)', botId, `cursor:${key}`, JSON.stringify({ input: first.input, starter: first.starter }))
  }

  botCreation(key: string): { botId: string; input: string; starter: Starter } | undefined {
    const row = this.get('SELECT bot_id, value FROM bot_memory_state WHERE key = ?', `cursor:${key}`)
    if (!row) return undefined
    // One from before kept its words alone.
    const first = JSON.parse(row.value as string) as string | { input: string; starter?: unknown }
    return { botId: row.bot_id as string, ...(typeof first === 'string' ? { input: first, starter: 'unknown' } : { input: first.input, starter: readStarter(first.starter) }) }
  }

  unfinishedCreations(): Array<{ botId: string; key: string }> {
    return this.all(`SELECT s.bot_id, s.key FROM bot_memory_state s
      JOIN bot_registry b ON b.bot_id = s.bot_id AND b.deleted_at IS NULL
      WHERE substr(s.key, 1, 14) = 'cursor:create:'
      AND NOT EXISTS (SELECT 1 FROM bot_activations a WHERE a.idempotency_key = substr(s.key, 8))`)
      .map((row) => ({ botId: row.bot_id as string, key: (row.key as string).slice(7) }))
  }

  setPublished(botId: string, revision: string): void {
    this.run('UPDATE bot_registry SET revision = ? WHERE bot_id = ? AND deleted_at IS NULL', revision, botId)
    this.changedLaunch(botId)
  }

  setHomeThread(botId: string, threadId: string): void {
    this.run('UPDATE bot_registry SET home_thread_id = ? WHERE bot_id = ?', threadId, botId)
  }

  markDeleted(botId: string): void {
    this.run('UPDATE bot_registry SET deleted_at = ? WHERE bot_id = ? AND deleted_at IS NULL', this.now(), botId)
    this.changedLaunch(botId)
  }

  // -- Command sandbox (bot_sandbox, v19) -------------------------------------------------------

  /** The bot's command sandbox setting, or undefined before it has its row (`BotEngine.upgradeSandboxSettings`). */
  sandboxSetting(botId: string): BotSandboxSetting | undefined {
    const row = this.get('SELECT sandbox, network_json, servers, revision, allowances_json FROM bot_sandbox WHERE bot_id = ?', botId)
    if (!row) return undefined
    let network: unknown
    try {
      network = JSON.parse(String(row.network_json))
    } catch {
      network = undefined
    }
    // A network value this build does not know (a later build's list of sites) is read as the tightest it knows.
    const allowances = sandboxAllowancesOf(row.allowances_json)
    return {
      sandbox: row.sandbox === 'off' ? 'off' : 'on',
      network: isBotSandboxNetwork(network) ? { kind: network.kind } : { kind: 'blocked' },
      servers: row.servers === 'ask' ? 'ask' : 'inside',
      revision: Number(row.revision),
      ...(allowances.length ? { allowances } : {})
    }
  }

  /** The bots that have no sandbox row yet. */
  botsWithoutSandbox(): string[] {
    return this.all('SELECT bot_id FROM bot_registry WHERE deleted_at IS NULL AND bot_id NOT IN (SELECT bot_id FROM bot_sandbox)').map((row) => String(row.bot_id))
  }

  /** A bot's first setting (its upgrade or its creation): kept only when it has none yet. */
  initSandboxSetting(botId: string, setting: Omit<BotSandboxSetting, 'revision'>): BotSandboxSetting {
    this.run('INSERT OR IGNORE INTO bot_sandbox(bot_id, sandbox, network_json, servers, revision, updated_at) VALUES(?, ?, ?, ?, 1, ?)', botId, setting.sandbox, JSON.stringify(setting.network), setting.servers === 'ask' ? 'ask' : 'inside', this.now())
    return this.sandboxSetting(botId)!
  }

  /**
   * The owner's change: `sandbox`, `network` and/or `servers`, applied on the row as it stands. `expectedRevision`, when
   * given, must be the row's revision (`stale` otherwise, and nothing changes). A change that changes nothing keeps the
   * revision.
   */
  setSandboxSetting(botId: string, change: { sandbox?: 'on' | 'off'; network?: BotSandboxNetwork; servers?: BotSandboxServers; addAllowance?: BotSandboxAllowance; removeAllowance?: string; expectedRevision?: number }, fallback: Omit<BotSandboxSetting, 'revision'>): { setting: BotSandboxSetting; changed: boolean } | { stale: BotSandboxSetting } {
    return this.db.transaction(() => {
      const before = this.sandboxSetting(botId) ?? this.initSandboxSetting(botId, fallback)
      if (change.expectedRevision !== undefined && change.expectedRevision !== before.revision) return { stale: before }
      const sandbox = change.sandbox ?? before.sandbox
      const network = change.network ? { kind: change.network.kind } : before.network
      const servers = change.servers ?? before.servers ?? 'inside'
      // An allowance replaces the one for the same reason and network; the oldest go past the limit.
      const kept = (before.allowances ?? []).filter((allowance) => allowance.id !== change.removeAllowance &&
        !(change.addAllowance && allowance.reason === change.addAllowance.reason && allowance.network === change.addAllowance.network))
      const allowances = [...kept, ...(change.addAllowance ? [change.addAllowance] : [])].slice(-MAX_BOT_SANDBOX_ALLOWANCES)
      const same = JSON.stringify(allowances) === JSON.stringify(before.allowances ?? [])
      if (sandbox === before.sandbox && network.kind === before.network.kind && servers === (before.servers ?? 'inside') && same) return { setting: before, changed: false }
      this.run('UPDATE bot_sandbox SET sandbox = ?, network_json = ?, servers = ?, allowances_json = ?, revision = revision + 1, updated_at = ? WHERE bot_id = ?', sandbox, JSON.stringify(network), servers, allowances.length ? JSON.stringify(allowances) : null, this.now(), botId)
      return { setting: this.sandboxSetting(botId)!, changed: true }
    })
  }

  // -- File access (bot_file_access, v20) ---------------------------------------------------------

  /** The bot's file access on this computer: no folders (revision 0) before its first change. */
  fileAccess(botId: string): BotFileAccessSetting {
    const row = this.get('SELECT scope_json, revision FROM bot_file_access WHERE bot_id = ?', botId)
    if (!row) return { scope: BOT_FILE_ACCESS_NONE, revision: 0 }
    return { scope: fileAccessScopeOf(String(row.scope_json)), revision: Number(row.revision) }
  }

  /**
   * The owner's change, worked out by `next` from the setting as it stands, written only when `expectedRevision` is the
   * row's revision (`stale` otherwise, and nothing changes). `also` runs in the same transaction after the write (the
   * ask card's settlement); when it throws, nothing is written. A change that changes nothing keeps the revision.
   */
  setFileAccess<T>(botId: string, expectedRevision: number, next: (before: BotFileAccessSetting) => BotFileAccessScope, also?: (setting: BotFileAccessSetting, changed: boolean) => T): { setting: BotFileAccessSetting; changed: boolean; also?: T } | { stale: BotFileAccessSetting } {
    return this.db.transaction(() => {
      const before = this.fileAccess(botId)
      if (expectedRevision !== before.revision) return { stale: before }
      const scope = next(before)
      const json = JSON.stringify({ v: 1, ...scope })
      const changed = json !== JSON.stringify({ v: 1, ...before.scope })
      if (changed) {
        this.run('INSERT INTO bot_file_access(bot_id, scope_json, revision, updated_at) VALUES(?, ?, ?, ?) ON CONFLICT(bot_id) DO UPDATE SET scope_json = excluded.scope_json, revision = excluded.revision, updated_at = excluded.updated_at',
          botId, json, before.revision + 1, this.now())
      }
      const setting = changed ? this.fileAccess(botId) : before
      return { setting, changed, ...(also ? { also: also(setting, changed) } : {}) }
    })
  }

  /** The launchers parked work met unavailable (`BotSandboxCard.entry`), kept while it waits for the sandbox. */
  sandboxNeeds(activationId: string): Set<string> {
    const row = this.get('SELECT value FROM bot_memory_state WHERE key = ?', `sandbox-needs:${activationId}`)
    try {
      const value = row ? JSON.parse(String(row.value)) as unknown : []
      return new Set(Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [])
    } catch {
      return new Set()
    }
  }

  setSandboxNeeds(botId: string, activationId: string, entries: readonly string[]): void {
    this.run('INSERT OR REPLACE INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)', botId, `sandbox-needs:${activationId}`, JSON.stringify(entries))
  }

  /** Drops what the bot's work no longer waits for: every kept list of work that isn't parked for the sandbox now. */
  dropSandboxNeeds(botId: string): void {
    this.run("DELETE FROM bot_memory_state WHERE bot_id = ? AND key LIKE 'sandbox-needs:%' AND substr(key, 15) NOT IN (SELECT id FROM bot_activations WHERE bot_id = ? AND status = 'blocked' AND end_reason = 'sandbox')", botId, botId)
  }

  /** What waits for the next message of activation `activationId` now (`toolImages`), in place of what was kept before. */
  keepWaitingFiles(botId: string, activationId: string, files: readonly BotWaitingFile[]): void {
    const key = `${WAITING_FILES_KEY}${activationId}`
    if (files.length) this.run('INSERT OR REPLACE INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)', botId, key, this.stateToWrite(activationId, key, files))
    else this.run('DELETE FROM bot_memory_state WHERE bot_id = ? AND key = ?', botId, key)
  }

  /** Read only this activation's files. The message transaction consumes them or leaves them for a retry. */
  waitingFiles(botId: string, activationId: string): BotWaitingFile[] {
    const key = WAITING_FILES_KEY + activationId
    const row = this.get('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?', botId, key)
    return row ? this.openState<BotWaitingFile[]>(key, String(row.value)) ?? [] : []
  }

  /** The chat turns that ended while files still waited for their message. */
  endedChatsWithFiles(): BotActivationRow[] {
    return this.all(`SELECT a.id FROM bot_memory_state s JOIN bot_activations a ON a.id = substr(s.key, ?) AND a.bot_id = s.bot_id
      WHERE substr(s.key, 1, ?) = ? AND a.lane = 'chat' AND a.status IN ('done', 'failed', 'cancelled')`, WAITING_FILES_KEY.length + 1, WAITING_FILES_KEY.length, WAITING_FILES_KEY)
      .flatMap(({ id }) => this.activation(String(id)) ?? [])
  }

  /** Drops what waited for a message no activation will write now. */
  dropWaitingFiles(): void {
    this.run(`DELETE FROM bot_memory_state WHERE substr(key, 1, ?) = ? AND substr(key, ?) NOT IN
      (SELECT id FROM bot_activations WHERE status NOT IN ('done', 'failed', 'cancelled'))`, WAITING_FILES_KEY.length, WAITING_FILES_KEY, WAITING_FILES_KEY.length + 1)
  }

  // -- Grants ----------------------------------------------------------------------------------

  /** The bot's active grant: the latest approval not revoked since. */
  activeGrant(botId: string): BotGrantRow | undefined {
    const row = this.get('SELECT * FROM bot_grants WHERE bot_id = ? AND revoked_at IS NULL ORDER BY grant_id DESC LIMIT 1', botId)
    return row ? { botId, digest: row.digest as string, manifest: JSON.parse(row.manifest_json as string) as BotManifest, approvedAt: row.approved_at as string } : undefined
  }

  /** The grant approved with `digest`, active or replaced since (its latest approval), or undefined. */
  grantByDigest(botId: string, digest: string): Pick<BotGrantRow, 'digest' | 'manifest'> | undefined {
    const row = this.get("SELECT digest, manifest_json FROM bot_grants WHERE bot_id = ? AND digest = ? AND (revoked_at IS NULL OR revoked_at NOT LIKE 'off:%') ORDER BY grant_id DESC LIMIT 1", botId, digest)
    return row ? { digest: row.digest as string, manifest: JSON.parse(row.manifest_json as string) as BotManifest } : undefined
  }

  /** Inactive grant snapshots: older builds exclude these through their existing revoked_at check. */
  disabledPermissions(botId: string): Array<{ id: string; manifest: BotManifest }> {
    return this.all("SELECT revoked_at, manifest_json FROM bot_grants WHERE bot_id = ? AND revoked_at LIKE 'off:%'", botId)
      .map((row) => ({ id: (row.revoked_at as string).slice(4), manifest: JSON.parse(row.manifest_json as string) as BotManifest }))
  }

  keepDisabledPermission(botId: string, id: string, manifest: BotManifest): void {
    this.forgetDisabledPermission(botId, id)
    this.run('INSERT INTO bot_grants(bot_id, digest, manifest_json, approved_at, revoked_at) VALUES(?, ?, ?, ?, ?)', botId, '', JSON.stringify(manifest), this.now(), `off:${id}`)
  }

  forgetDisabledPermission(botId: string, id: string): void {
    this.run('DELETE FROM bot_grants WHERE bot_id = ? AND revoked_at = ?', botId, `off:${id}`)
  }

  // -- Extension connections (Mousse Extensions Rule 7) ---------------------------------------------

  /**
   * The extensions connected to the bot now: those its active grant names (`BotManifest.extensions`) that the owner has
   * not switched off (`extension:<id>` in `disabledPermissions`). The one owner of a bot's extension connections: MMS
   * extension state never stores them.
   */
  botExtensions(botId: string): string[] {
    const named = this.activeGrant(botId)?.manifest.extensions ?? []
    if (!named.length) return []
    const off = new Set(this.disabledPermissions(botId).map((row) => row.id))
    return named.filter((id) => !off.has(botExtensionSwitch(id)))
  }

  /** Whether `extensionId` is connected to the bot and switched on now; read at every call (`botExtensions`). */
  botExtensionConnected(botId: string, extensionId: string): boolean {
    return this.botExtensions(botId).includes(extensionId)
  }

  /**
   * Every bot whose active grant names `extensionId`, with whether it is switched on: the extension page's Bots list.
   * A bot whose grant does not name it is not connected and is not listed.
   */
  listExtensionConnections(extensionId: string): Array<{ botId: string; connected: boolean }> {
    const rows = this.all('SELECT bot_id, manifest_json FROM bot_grants WHERE revoked_at IS NULL ORDER BY bot_id')
    const out: Array<{ botId: string; connected: boolean }> = []
    for (const row of rows) {
      const botId = row.bot_id as string
      if (out.some((entry) => entry.botId === botId)) continue
      const manifest = JSON.parse(row.manifest_json as string) as BotManifest
      if (!manifest.extensions?.includes(extensionId)) continue
      out.push({ botId, connected: this.botExtensionConnected(botId, extensionId) })
    }
    return out
  }

  /**
   * Switches an extension the bot's grant names on or off, keeping the grant and its digest as they are: off keeps an
   * `extension:<id>` row beside the grant (every next skill load and MCP call is refused), on forgets it. Returns
   * `needsGrant` when connecting an extension the active grant does not name: only an owner-approved grant adds one
   * (`BotEngine.setExtensionConnection`). Throws without an active grant.
   */
  setBotExtensionConnection(botId: string, extensionId: string, connected: boolean): { changed: boolean; needsGrant?: true } {
    const grant = this.activeGrant(botId)
    if (!grant) throw new Error('This bot has no approved permissions.')
    const id = botExtensionSwitch(extensionId)
    const off = this.disabledPermissions(botId).some((row) => row.id === id)
    const named = grant.manifest.extensions?.includes(extensionId) === true
    if (connected) {
      if (!named) return { changed: false, needsGrant: true }
      if (!off) return { changed: false }
      this.forgetDisabledPermission(botId, id)
      return { changed: true }
    }
    if (!named || off) return { changed: false }
    this.keepDisabledPermission(botId, id, grant.manifest)
    return { changed: true }
  }

  /** Records an approval, in canonical form; it replaces the earlier grant, if any. */
  approve(botId: string, digest: string, given: BotManifest): BotGrantRow {
    // One form for what is granted: what approval showed is exactly what later answers build on.
    const manifest = canonicalManifest(given)
    return this.db.transaction(() => {
      const at = this.now()
      this.run('UPDATE bot_grants SET revoked_at = ? WHERE bot_id = ? AND revoked_at IS NULL', at, botId)
      this.run('INSERT INTO bot_grants(bot_id, digest, manifest_json, approved_at) VALUES(?, ?, ?, ?)', botId, digest, JSON.stringify(manifest), at)
      heldCalls(this.db)?.grantChanged(botId)
      this.changedLaunch(botId)
      return { botId, digest, manifest, approvedAt: at }
    })
  }

  revoke(botId: string): boolean {
    return this.db.transaction(() => {
      const revoked = this.run('UPDATE bot_grants SET revoked_at = ? WHERE bot_id = ? AND revoked_at IS NULL', this.now(), botId) > 0
      if (revoked) heldCalls(this.db)?.grantChanged(botId)
      if (revoked) this.changedLaunch(botId)
      return revoked
    })
  }

  // -- Threads ---------------------------------------------------------------------------------

  /**
   * A subagent's thread is kept as a context thread under `SUBAGENT_THREAD_KEY`, and the notices thread as a home thread
   * under `NOTICES_THREAD_KEY`, so `bots.db` needs no new version.
   */
  putThread(input: { threadId: string; botId: string; role: BotThreadKind; key: string; activationId?: string }): void {
    const subagent = input.role === 'subagent'
    const chat = input.role === 'notices' ? NOTICES_THREAD_KEY : input.role === 'groups' ? GROUPS_THREAD_KEY : undefined
    this.run(
      'INSERT INTO bot_threads(thread_id, bot_id, role, key, activation_id) VALUES(?, ?, ?, ?, ?) ON CONFLICT(thread_id) DO NOTHING',
      input.threadId, input.botId, subagent ? 'context' : chat ? 'home' : input.role as string, subagent ? `${SUBAGENT_THREAD_KEY}${input.key}` : chat ?? input.key, input.activationId ?? null
    )
  }

  threadRole(threadId: string): BotThreadKind | undefined {
    const row = this.get('SELECT role, key FROM bot_threads WHERE thread_id = ?', threadId)
    return row ? roleOfRow(row) : undefined
  }

  /** A work thread and the one activation that holds it (or held it last); undefined for any other thread. */
  workThread(threadId: string): { botId: string; activationId: string | null } | undefined {
    const row = this.get("SELECT bot_id, activation_id FROM bot_threads WHERE thread_id = ? AND role = 'activation'", threadId)
    return row ? { botId: row.bot_id as string, activationId: str(row.activation_id) } : undefined
  }

  /** The bot's activations recorded on a work thread that have not ended: at most its holder. */
  unfinishedWorkOn(botId: string, threadId: string): string[] {
    return this.all("SELECT id FROM bot_activations WHERE bot_id = ? AND status NOT IN ('done', 'failed', 'cancelled') AND thread_id = ?", botId, threadId).map((row) => String(row.id))
  }

  /** Only reuse a worker once its side effects and continuations are settled. */
  workerSettled(id: string): boolean {
    return !this.unknownCalls(id).length && !this.unreadWorkNotes(id).length && !this.unreadWorkWaits(id).length &&
      !this.get(`SELECT 1 FROM bot_activations a WHERE a.id = ? AND (
        EXISTS (SELECT 1 FROM bot_dispatches WHERE activation_id = a.id AND
          (kind = 'consult' OR ended_at IS NULL OR settled_by IS NULL OR run_id IS NULL OR (child_group IS NOT NULL AND exit_at IS NULL)))
        OR EXISTS (SELECT 1 FROM bot_spend_reservations WHERE activation_id = a.id AND settled_at IS NULL)
        OR EXISTS (SELECT 1 FROM bot_overlays WHERE activation_id = a.id)
        OR EXISTS (SELECT 1 FROM bot_actions WHERE activation_id = a.id AND status IN ('open','approved','running','uncertain'))
        OR EXISTS (SELECT 1 FROM bot_escalations WHERE activation_id = a.id AND status IN ('open','allowed_once'))
        OR EXISTS (SELECT 1 FROM bot_questions WHERE activation_id = a.id AND (status = 'open' OR (status IN ('answered','defaulted') AND read_at IS NULL)))
        OR EXISTS (SELECT 1 FROM bot_reminders WHERE work_id = a.id AND status = 'waiting')
        OR EXISTS (SELECT 1 FROM bot_subagent_runs WHERE activation_id = a.id)
        OR EXISTS (SELECT 1 FROM bot_jobs WHERE activation_id = a.id AND ended_at IS NULL)
        OR EXISTS (SELECT 1 FROM bot_owner_ask_launches WHERE (activation_id = a.id OR work_id = a.id) AND state IN ('reserved','uncertain'))
        OR EXISTS (SELECT 1 FROM bot_activations child WHERE child.bot_id = a.bot_id AND child.lane = 'run'
          AND child.status NOT IN ('done','failed','cancelled') AND json_extract(child.trigger_json, '$.from') = a.id)
      )`, id)
  }

  /** In the transaction that records the successor and its first dispatch. Never rewrite a dispatch's run binding. */
  claimWorker(botId: string, threadId: string, previous: string, next: string): boolean {
    return this.run(`UPDATE bot_threads SET activation_id = ? WHERE thread_id = ? AND bot_id = ?
      AND role = 'activation' AND activation_id = ?`, next, threadId, botId, previous) === 1
  }

  /** The bot's notices thread (`NOTICES_THREAD_KEY`), once its first notice turn made it. */
  noticesThread(botId: string): string | undefined {
    return str(this.get("SELECT thread_id FROM bot_threads WHERE bot_id = ? AND role = 'home' AND key = ?", botId, NOTICES_THREAD_KEY)?.thread_id) ?? undefined
  }

  /** The thread of the bot's chat Group turns (`GROUPS_THREAD_KEY`), once its first one made it. */
  groupsThread(botId: string): string | undefined {
    return str(this.get("SELECT thread_id FROM bot_threads WHERE bot_id = ? AND role = 'home' AND key = ?", botId, GROUPS_THREAD_KEY)?.thread_id) ?? undefined
  }

  /** The threads of every bot's chat Group turns. */
  groupsThreads(): string[] {
    return this.all("SELECT thread_id FROM bot_threads WHERE role = 'home' AND key = ?", GROUPS_THREAD_KEY).map((row) => String(row.thread_id))
  }

  threadBot(threadId: string): string | undefined {
    return str(this.get('SELECT bot_id FROM bot_threads WHERE thread_id = ?', threadId)?.bot_id) ?? undefined
  }

  // -- Activations -----------------------------------------------------------------------------

  /**
   * Whether the mark Mousse set on a message from one of the owner's own bots (`trigger.ownerBot`) holds now
   * (`BotEngine.ownerBotTrusted`): the bot engine sets it. Read again every time such a turn is read, never kept: a
   * computer unpaired since the message came gets no owner trust from then on. Absent: none holds.
   */
  ownerBotTrust?: (row: BotActivationRow) => boolean

  /**
   * A row as the turn-kind rules read it: a message from one of the owner's own bots (`botmsg` with `ownerBot`) reads as
   * the owner's message (`owner_message`) while its mark holds (`ownerBotTrust`). The stored provenance is unchanged.
   */
  private activationOf(raw: Row): BotActivationRow {
    const row = isGroupTurnKey(String(raw.idempotency_key)) ? this.openTurn(activationRowOf(raw)) : activationRowOf(raw)
    if (row.provenance !== 'botmsg' || row.lane !== 'chat' || row.trigger.kind !== 'manual' || !row.trigger.ownerBot || !this.ownerBotTrust) return row
    let trusted = false
    try {
      trusted = this.ownerBotTrust(row)
    } catch {
      trusted = false
    }
    return trusted ? { ...row, provenance: 'owner_message' } : row
  }

  activation(id: string): BotActivationRow | undefined {
    const row = this.get('SELECT * FROM bot_activations WHERE id = ?', id)
    return row ? this.activationOf(row) : undefined
  }

  activationByKey(key: string): BotActivationRow | undefined {
    const row = this.get('SELECT * FROM bot_activations WHERE idempotency_key = ?', key)
    return row ? this.activationOf(row) : undefined
  }

  listActivations(botId?: string): BotActivationRow[] {
    return (botId
      ? this.all('SELECT * FROM bot_activations WHERE bot_id = ? ORDER BY created_at DESC, id', botId)
      : this.all('SELECT * FROM bot_activations ORDER BY created_at DESC, id')).map((row) => this.activationOf(row))
  }

  /** Activations of a bot in `statuses`, oldest first. */
  activationsIn(botId: string, statuses: readonly BotActivationStatus[]): BotActivationRow[] {
    const marks = statuses.map(() => '?').join(', ')
    return this.all(`SELECT * FROM bot_activations WHERE bot_id = ? AND status IN (${marks}) ORDER BY created_at, id`, botId, ...statuses).map((row) => this.activationOf(row))
  }

  /** Activations of a bot's lane in `statuses`, oldest first (two made in the same millisecond in the order they were made). */
  laneActivations(botId: string, lane: BotLane, statuses: readonly BotActivationStatus[]): BotActivationRow[] {
    const marks = statuses.map(() => '?').join(', ')
    return this.all(`SELECT * FROM bot_activations WHERE bot_id = ? AND lane = ? AND status IN (${marks}) ORDER BY created_at, rowid`, botId, lane, ...statuses).map((row) => this.activationOf(row))
  }

  /**
   * The newest turn of the bot's own chat, in the order they were made (two made in the same millisecond keep it): none
   * of a chat Group's, nor a copy an earlier build made of one (`isGroupTurn`). Nor a notice a
   * usage limit stopped, which comes again by itself (`noticeAgain`), nor a turn of the owner's that is not done: what
   * else came has not been passed by it (`BotEngine.chatToRetry`).
   */
  newestOwnChatTurn(botId: string): BotActivationRow | undefined {
    const row = this.get(`SELECT * FROM bot_activations WHERE bot_id = ? AND lane = 'chat' AND idempotency_key NOT GLOB 'botmsg:group-*'
      AND NOT (idempotency_key GLOB 'resume:*' AND COALESCE(json_extract(trigger_json, '$.fromBot.botId'), '') GLOB ?)
      AND NOT (status = 'failed' AND end_reason = 'usage_limit' AND (idempotency_key GLOB 'job:*' OR idempotency_key GLOB 'wake:*' OR idempotency_key GLOB '${THREAD_MESSAGE_KEY_PREFIX}*'))
      AND NOT (status != 'done' AND (idempotency_key GLOB 'chat:*' OR idempotency_key GLOB 'answer:*'))
      AND NOT (status = 'queued' AND (json_extract(trigger_json, '$.noticeAgain') IS NOT NULL OR idempotency_key GLOB 'job:*:again[0-9]*'))
      ORDER BY created_at DESC, rowid DESC LIMIT 1`, botId, `group-${'[0-9a-f]'.repeat(32)}:*`)
    return row ? this.activationOf(row) : undefined
  }

  /** The bot's most recent activation that ended, if any; a notice another turn took in (`merged`) never ran, and is not one. */
  lastEndedActivation(botId: string): BotActivationRow | undefined {
    const row = this.get("SELECT * FROM bot_activations WHERE bot_id = ? AND status IN ('done', 'failed', 'cancelled') AND end_reason IS NOT 'merged' ORDER BY ended_at DESC, created_at DESC LIMIT 1", botId)
    return row ? this.activationOf(row) : undefined
  }

  /** When each of the bot's schedules last ran to an end, and how that run ended, by schedule id. */
  lastScheduleRuns(botId: string): Map<string, { endedAt: string; status: 'done' | 'failed' | 'cancelled' }> {
    // SQLite gives a bare column the values of the row that holds MAX(): each schedule's latest ended run.
    const rows = this.all(
      `SELECT json_extract(trigger_json, '$.scheduleId') AS schedule_id, status, MAX(ended_at) AS ended_at FROM bot_activations
       WHERE bot_id = ? AND status IN ('done', 'failed', 'cancelled') AND ended_at IS NOT NULL AND json_extract(trigger_json, '$.kind') = 'schedule'
       GROUP BY schedule_id`,
      botId
    )
    return new Map(rows.filter((row) => typeof row.schedule_id === 'string').map((row) => [row.schedule_id as string, { endedAt: row.ended_at as string, status: row.status as 'done' | 'failed' | 'cancelled' }]))
  }

  /** The owner's newest message in the bot's chat that none of the chat turns `except` holds; an answer their work took is not one. */
  newestOwnerMessage(botId: string, except: readonly string[] = []): BotMessageRow | undefined {
    const row = this.get(`SELECT m.* FROM bot_messages m WHERE m.bot_id = ? AND m.author = 'owner' AND m.activation_id IS NOT NULL
      AND m.activation_id NOT IN (${except.map(() => '?').join(', ')})
      AND NOT EXISTS (SELECT 1 FROM bot_activations a WHERE a.id = m.activation_id AND a.lane = 'run') ORDER BY m.seq DESC LIMIT 1`, botId, ...except)
    return row ? this.messageOf(row) : undefined
  }

  /** The owner's messages chat turn `activationId` holds, oldest first. */
  ownerMessages(botId: string, activationId: string): BotMessageRow[] {
    return this.all("SELECT * FROM bot_messages WHERE bot_id = ? AND activation_id = ? AND author = 'owner' ORDER BY seq", botId, activationId).map((row) => this.messageOf(row))
  }

  /**
   * The place (`seq`) of the newest owner's message chat turn `activationId` gave its reply to before it went on for one
   * that had joined it unread: that one and those before it are answered, whatever became of the turn. 0: none.
   */
  answeredUpTo(activationId: string): number {
    const reply = `bm_${activationId}_d`
    return Number(this.get(`SELECT MAX(o.seq) AS seq FROM bot_messages r JOIN bot_messages o ON o.id = r.reply_to AND o.author = 'owner'
      WHERE r.activation_id = ? AND substr(r.id, 1, ?) = ? AND r.ask_id IS NULL AND EXISTS (
        SELECT 1 FROM bot_work_notes n JOIN bot_messages later ON later.id = n.from_message AND later.author = 'owner'
        WHERE n.activation_id = r.activation_id AND later.seq > o.seq)`, activationId, reply.length, reply)?.seq ?? 0)
  }

  /** Whether the owner's chat holds a message they sent by `at`: a cleared one holds none. */
  ownerWroteBy(botId: string, at: string | null | undefined): boolean {
    return Boolean(at && this.get("SELECT 1 FROM bot_messages WHERE bot_id = ? AND author = 'owner' AND at <= ? LIMIT 1", botId, at))
  }

  /** Whether the chat has a message that turn `activationId` wrote. */
  botWrote(activationId: string): boolean {
    return this.get("SELECT 1 FROM bot_messages WHERE activation_id = ? AND author = 'bot' LIMIT 1", activationId) !== undefined
  }

  /** The newest message of chat turn `activationId` that says it stopped short: its error line, or words it was cut off in. */
  stoppedShort(botId: string, activationId: string): BotMessageRow | undefined {
    const cut = `bm_${activationId}${CUT_WORDS_MARK}`
    const row = this.get("SELECT * FROM bot_messages WHERE bot_id = ? AND activation_id = ? AND author = 'bot' AND (kind = 'error' OR (substr(id, 1, ?) = ? AND text != '')) ORDER BY seq DESC LIMIT 1", botId, activationId, cut.length, cut)
    return row ? this.messageOf(row) : undefined
  }

  /**
   * What chat turn `activationId` stopped short on (`stoppedShort`) makes room for the answer that takes its place: its
   * words go, a file it had handed over stays. Each row stays, with nothing in it when it had no file, which no chat
   * draws, so every copy of the chat lets go of the words too. Their ids.
   */
  emptyStoppedShort(botId: string, activationId: string): string[] {
    const ids: string[] = []
    for (let row = this.stoppedShort(botId, activationId); row; row = this.stoppedShort(botId, activationId)) {
      this.run("UPDATE bot_messages SET kind = 'text', text = '', error_json = NULL, owner_reaction = NULL, owner_reaction_at = NULL WHERE id = ?", row.id)
      ids.push(row.id)
    }
    return ids
  }

  /**
   * The owner's messages `ids` move to chat turn `to`, which answers them (inside the caller's transaction): its chat
   * pack leaves them out of the recent chat, as they are its request.
   */
  moveOwnerMessages(botId: string, to: string, ids: readonly string[]): void {
    // The journal is the memory store's table, absent where bots run without memory.
    const journal = this.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_journal'") !== undefined
    for (const id of ids) {
      this.run("UPDATE bot_messages SET activation_id = ? WHERE id = ? AND bot_id = ? AND author = 'owner'", to, id, botId)
      if (journal) this.run('UPDATE bot_journal SET activation_id = ? WHERE bot_id = ? AND source_key = ?', to, botId, `bm:${id}`)
    }
  }

  setActivationSelection(id: string, selection: ProviderSelection | null): void {
    this.run('UPDATE bot_activations SET selection_json = ?, reload_pending = 0 WHERE id = ?', selection ? JSON.stringify(selection) : null, id)
  }

  /** `use_model` with scope `now`: this activation's next dispatch runs on the new choice. */
  setModelOverride(id: string, choice: BotModelOverride): void {
    this.run('UPDATE bot_activations SET model_override_json = ?, reload_pending = 1 WHERE id = ?', JSON.stringify(choice), id)
  }

  /** The next dispatch resolves the model again (a usage limit, or a reload). */
  markReload(id: string): void {
    this.run('UPDATE bot_activations SET reload_pending = 1 WHERE id = ?', id)
  }

  /**
   * `start.provenance`: what started it, when its lane, key and trigger do not say (`deriveBotProvenance` otherwise).
   * Apart from the row, so a row built by spreading another activation's (with a new key or lane) never carries that
   * one's provenance.
   */
  insertActivation(row: Pick<BotActivationRow, 'id' | 'botId' | 'revision' | 'grantDigest' | 'trigger' | 'idempotencyKey' | 'status' | 'createdAt'> & { lane?: BotLane }, limits: ActivationLimits, start: { provenance?: BotActivationProvenance; readOutside?: boolean } = {}): void {
    this.run(
      'INSERT INTO bot_activations(id, bot_id, revision, grant_digest, trigger_json, idempotency_key, status, created_at, lane, provenance, read_outside) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      row.id, row.botId, row.revision, row.grantDigest, JSON.stringify(triggerToWrite(row)), row.idempotencyKey, row.status, row.createdAt, row.lane ?? 'run', provenanceToWrite(row, start.provenance), start.readOutside === false ? 0 : 1
    )
    this.run('INSERT INTO bot_counters(activation_id, limits_json) VALUES(?, ?)', row.id, JSON.stringify(limits))
    this.run('INSERT INTO bot_spend(activation_id) VALUES(?)', row.id)
    this.keepInput(row)
  }

  /** Activation `id` read something from outside (`BotActivationRow.readOutside`). */
  markReadOutside(id: string): void {
    this.run('UPDATE bot_activations SET read_outside = 1 WHERE id = ? AND read_outside = 0', id)
  }

  /** Activation `id` answers the notices `merged` too: what reached one of them reached it. */
  private markWithNotices(id: string, merged: readonly string[] | undefined): void {
    if (merged?.some((notice) => this.activation(notice)?.readOutside !== false)) this.markReadOutside(id)
  }

  /**
   * An owner's message joined chat activation `id` (issue #2490 stage 2). The turn keeps its own run token,
   * never another: a message with one (its window's grant, or a newer grant's) changes nothing, so a grant opened later
   * never takes over a turn an ended one started. A message with none (another window, another device) takes it off,
   * so nothing the turn offers from then on is sent on its own. Inside the caller's transaction. True when it took one off.
   */
  narrowOwnerRun(id: string, run: string | undefined): boolean {
    if (run !== undefined) return false
    const row = this.activation(id)
    if (!row || row.trigger.kind !== 'manual' || row.trigger.owner?.run === undefined) return false
    const { run: _dropped, ...owner } = (row.trigger as { owner: BotOwnerTurn }).owner
    return this.run('UPDATE bot_activations SET trigger_json = ? WHERE id = ?', JSON.stringify({ ...row.trigger, owner }), id) > 0
  }

  /** The devices the activation comes from, from now on. */
  setStarter(id: string, starter: Starter): void {
    this.run("UPDATE bot_activations SET trigger_json = json_remove(json_set(trigger_json, '$.starter', ?), '$.nextStarter') WHERE id = ?", starter, id)
  }

  /** The devices the activation comes from, from its next turn on; the turn that runs now keeps its own. */
  setNextStarter(id: string, starter: Starter): void {
    this.run("UPDATE bot_activations SET trigger_json = json_set(trigger_json, '$.nextStarter', ?) WHERE id = ?", starter, id)
  }

  /** A running activation waits for the internet, or no longer does. False when it is not running (or did not wait). */
  setOffline(id: string, offline: boolean): boolean {
    return offline
      ? this.run("UPDATE bot_activations SET end_reason = ? WHERE id = ? AND status = 'running'", BOT_OFFLINE_REASON, id) > 0
      : this.run("UPDATE bot_activations SET end_reason = NULL WHERE id = ? AND status = 'running' AND end_reason = ?", id, BOT_OFFLINE_REASON) > 0
  }

  /**
   * Compare-and-set of an activation's status; false when it was not in `from`. Only a running activation waits for the
   * internet. One that fails or is cancelled (a Stop, a failure, the bot deleted) withdraws the questions it asked and never
   * posted, in the same statement's transaction: no reply carries them now. Work that ends, however it ends, withdraws
   * the question it still waited on: nothing would carry on with its answer. A chat turn that ends done ends the queued
   * notices its first dispatch took in (`merged`) with it, in the same transaction: they were answered. A notice
   * whose turn fails is queued once more in it (`noticeAgain`).
   */
  moveActivation(id: string, from: readonly BotActivationStatus[], to: BotActivationStatus, patch: { endReason?: string | null; result?: string | null; threadId?: string; scratch?: string } = {}): boolean {
    if (to === 'failed' || to === 'cancelled' || to === 'done') return this.db.transaction(() => {
      const moved = this.moveActivationRow(id, from, to, patch)
      if (moved && to !== 'done') this.withdrawUnpostedQuestions(id)
      // The wakes set for a notice are kept while it may still be read again.
      if (moved && !(to === 'failed' && this.noticeAgain(id))) this.forgetWakesSet(id)
      if (moved && to === 'done') for (const merged of this.dispatch(id, 1)?.prompt.merged ?? []) this.moveActivation(merged, ['queued'], 'cancelled', { endReason: MERGED_END_REASON })
      if (moved) {
        this.withdrawWorkQuestions(id)
        heldCalls(this.db)?.endWork(id, to)
        const refusalPrefix = `cursor:action-refusal:${id}:`
        // And the requests `work_note` took (`noteWork`): ended work takes no note, so a retry needs no record.
        const notePrefix = `work-note-request:${id}:`
        this.run('DELETE FROM bot_memory_state WHERE key IN (?, ?) OR substr(key, 1, ?) = ? OR substr(key, 1, ?) = ?', `cursor:action-note:${id}`, `cursor:action-owner:${id}`, refusalPrefix.length, refusalPrefix, notePrefix.length, notePrefix)
        this.run("UPDATE bot_reminders SET status = 'cancelled', delivered_at = ? WHERE work_id = ? AND status = 'waiting'", this.now(), id)
      }
      return moved
    })
    return this.db.transaction(() => this.moveActivationRow(id, from, to, patch))
  }

  /**
   * A notice from a thread (`job:`, `threadmsg:`) or a wake-up (`wake:`) whose turn failed goes to the bot once more, so it
   * is not lost with a turn that broke, and a failure that lasts ends there. A usage limit ends by itself, so a turn that
   * met one does not count as a try (`isNoticeAgain` rows wait for its end). A Stop cancels: it is not tried again. The
   * trigger says which turn it repeats, never the key: a thread names part of its message's key itself.
   */
  private noticeAgain(id: string): boolean {
    const row = this.activation(id)
    if (!row || row.lane !== 'chat' || row.trigger.kind !== 'manual' || !NOTICES_AGAIN.some((start) => row.idempotencyKey.startsWith(start))) return false
    const { of, tries } = row.trigger.noticeAgain ?? { of: row.id, tries: 0 }
    if (tries && row.endReason !== 'usage_limit') return false
    const limits = this.get('SELECT limits_json FROM bot_counters WHERE activation_id = ?', id)?.limits_json
    const first = this.activation(of)
    if (typeof limits !== 'string' || !first) return false
    this.insertActivation({
      id: `act_${randomUUID()}`, botId: row.botId, revision: row.revision, grantDigest: row.grantDigest, status: 'queued', createdAt: this.now(), lane: row.lane,
      idempotencyKey: `${first.idempotencyKey}:again:${randomUUID()}`, trigger: { ...row.trigger, noticeAgain: { of, tries: tries + 1 } }
    }, JSON.parse(limits) as ActivationLimits, { provenance: row.provenance, readOutside: row.readOutside })
    return true
  }

  /** The turns notice `id` was given to again, oldest first (`noticeAgain`). */
  noticeTurnsAgain(id: string): string[] {
    const key = this.activation(id)?.idempotencyKey
    if (!key) return []
    return this.all("SELECT id FROM bot_activations WHERE idempotency_key > ? AND idempotency_key < ? AND json_extract(trigger_json, '$.noticeAgain.of') = ? ORDER BY created_at, rowid", `${key}:again:`, `${key}:again;`, id).map((row) => String(row.id))
  }

  /** Notice turn `id` set wake `wakeId`: kept for each notice it reads until that one is done with, as any of them may be read again. */
  wakeSetBy(id: string, wakeId: string): void {
    for (const notice of this.noticesOf(id))
      this.run('INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?) ON CONFLICT(bot_id, key) DO NOTHING', notice.botId, `${WAKE_SET_KEY}${firstTurnOf(notice)}:${wakeId}`, id)
  }

  /** The wakes that other turns, which failed, set while they read a notice that turn `id` reads. */
  wakesSetBefore(id: string): string[] {
    return this.noticesOf(id).flatMap((notice) => {
      const start = `${WAKE_SET_KEY}${firstTurnOf(notice)}:`
      return this.all('SELECT key FROM bot_memory_state WHERE bot_id = ? AND key >= ? AND key < ? AND value <> ?', notice.botId, start, `${start.slice(0, -1)};`, id).map((entry) => String(entry.key).slice(start.length))
    })
  }

  /** What notice turn `id` reads: its own notice and those it took in. */
  private noticesOf(id: string): BotActivationRow[] {
    return [id, ...(this.dispatch(id, 1)?.prompt.merged ?? [])].flatMap((notice) => this.activation(notice) ?? [])
  }

  private forgetWakesSet(id: string): void {
    const notice = this.activation(id)
    if (!notice) return
    const start = `${WAKE_SET_KEY}${firstTurnOf(notice)}`
    this.run('DELETE FROM bot_memory_state WHERE bot_id = ? AND key >= ? AND key < ?', notice.botId, `${start}:`, `${start};`)
  }

  private moveActivationRow(id: string, from: readonly BotActivationStatus[], to: BotActivationStatus, patch: { endReason?: string | null; result?: string | null; threadId?: string; scratch?: string }): boolean {
    const group = patch.result ? this.ofGroup(id) : undefined
    const marks = from.map(() => '?').join(', ')
    const ended = to === 'done' || to === 'failed' || to === 'cancelled'
    const moved = this.run(
      `UPDATE bot_activations SET status = ?,
         end_reason = CASE WHEN ? THEN ? WHEN end_reason = ? AND ? != 'running' THEN NULL ELSE end_reason END,
         result = CASE WHEN ? THEN ? ELSE result END,
         thread_id = COALESCE(?, thread_id),
         scratch = COALESCE(?, scratch),
         ended_at = CASE WHEN ? THEN ? ELSE ended_at END
       WHERE id = ? AND status IN (${marks})`,
      to,
      patch.endReason !== undefined ? 1 : 0, patch.endReason ?? null, BOT_OFFLINE_REASON, to,
      patch.result !== undefined ? 1 : 0, group ? '' : patch.result ?? null,
      patch.threadId ?? null,
      patch.scratch ?? null,
      ended ? 1 : 0, ended ? this.now() : null,
      id, ...from
    ) > 0
    if (moved && group) this.keepWords(group, resultPlace(id), patch.result!)
    // None now: nor the words of an earlier one.
    const without = moved && patch.result !== undefined && !patch.result ? this.ofGroup(id) : undefined
    if (without) this.run('DELETE FROM bot_memory_state WHERE bot_id = ? AND key = ?', without, resultPlace(id))
    return moved
  }

  /** An ended turn's words that came after its end, when it has none. */
  setLateResult(id: string, text: string): void {
    const group = this.ofGroup(id)
    if (group && this.wordsAt(group, resultPlace(id))) return
    this.db.transaction(() => {
      const set = this.run("UPDATE bot_activations SET result = ? WHERE id = ? AND status IN ('done', 'paused', 'waiting_grant', 'blocked') AND (result IS NULL OR result = '')", group ? '' : text, id) > 0
      if (set && group) this.keepWords(group, resultPlace(id), text)
    })
  }

  deleteActivation(id: string): void {
    const group = this.ofGroup(id)
    if (group) this.dropWords(group, `${GROUP_WORDS_PREFIX}${id}:`)
    for (const table of ['bot_counters', 'bot_spend', 'bot_spend_reservations', 'bot_unknown_calls', 'bot_turn_usage', 'bot_dispatches', 'bot_subagent_runs'])
      this.run(`DELETE FROM ${table} WHERE activation_id = ?`, id)
    this.run('DELETE FROM bot_activations WHERE id = ?', id)
  }

  // -- Work subagents (v15) ----------------------------------------------------------------------

  /**
   * A work subagent's place on its work's counts and spend (`bot_subagent_runs`), written once per (work, child run):
   * a second write, from its turn or the startup pass, changes nothing. True when this call wrote it.
   */
  reserveSubagentRun(row: { activationId: string; childRunId: string; delegationId: string; threadId: string; mainN: number | null; spec: BotSubagentSpec }): boolean {
    return this.run(
      'INSERT OR IGNORE INTO bot_subagent_runs(activation_id, child_run_id, delegation_id, thread_id, main_n, spec_json, reserved_at) VALUES(?, ?, ?, ?, ?, ?, ?)',
      row.activationId, row.childRunId, row.delegationId, row.threadId, row.mainN, JSON.stringify(row.spec), this.now()
    ) > 0
  }

  subagentRun(activationId: string, childRunId: string): BotSubagentRunRow | undefined {
    const row = this.get('SELECT * FROM bot_subagent_runs WHERE activation_id = ? AND child_run_id = ?', activationId, childRunId)
    return row ? subagentRunOf(row) : undefined
  }

  /** The work subagent a child run belongs to, whichever work. */
  subagentRunByRun(childRunId: string): BotSubagentRunRow | undefined {
    const row = this.get('SELECT * FROM bot_subagent_runs WHERE child_run_id = ? LIMIT 1', childRunId)
    return row ? subagentRunOf(row) : undefined
  }

  /** Subagent turns that started and were never charged: the startup pass charges each once. */
  unchargedSubagentRuns(): BotSubagentRunRow[] {
    return this.all('SELECT * FROM bot_subagent_runs WHERE started_at IS NOT NULL AND charged_at IS NULL').map(subagentRunOf)
  }

  /** A work's subagent turns, oldest first. */
  subagentRuns(activationId: string): BotSubagentRunRow[] {
    return this.all('SELECT * FROM bot_subagent_runs WHERE activation_id = ? ORDER BY reserved_at, rowid', activationId).map(subagentRunOf)
  }

  /** A Stop call that reached this turn (`BotSubagentSpec.stops`): written once per call. */
  noteSubagentStop(activationId: string, childRunId: string, call: string, state: string): void {
    const row = this.subagentRun(activationId, childRunId)
    if (!row || row.spec.stops?.some((stop) => stop.call === call)) return
    const spec: BotSubagentSpec = { ...row.spec, stops: [...(row.spec.stops ?? []), { call, state }] }
    this.run('UPDATE bot_subagent_runs SET spec_json = ? WHERE activation_id = ? AND child_run_id = ?', JSON.stringify(spec), activationId, childRunId)
  }

  /** Its turn began (wall-clock milliseconds): only the first start counts. */
  markSubagentStarted(activationId: string, childRunId: string, at: number): boolean {
    return this.run('UPDATE bot_subagent_runs SET started_at = ? WHERE activation_id = ? AND child_run_id = ? AND started_at IS NULL', at, activationId, childRunId) > 0
  }

  /**
   * Its running time counted in its work's (`bot_counters.active_ms`), exactly once: the row and the counter move in one
   * transaction, and only while it is not charged. A count, never a limit. True when this call charged it.
   */
  chargeSubagentRun(activationId: string, childRunId: string, usedMs: number): boolean {
    const used = Math.max(0, Math.ceil(usedMs))
    return this.db.transaction(() => {
      if (!this.run('UPDATE bot_subagent_runs SET used_ms = ?, charged_at = ? WHERE activation_id = ? AND child_run_id = ? AND charged_at IS NULL', used, this.now(), activationId, childRunId)) return false
      this.run('UPDATE bot_counters SET active_ms = active_ms + ? WHERE activation_id = ?', used, activationId)
      return true
    })
  }

  /**
   * Its end, as its work hears it, recorded once; true when this call recorded it (a repeat is recorded already). `told`:
   * its work needs no word of it (it stopped the subagent itself).
   */
  recordSubagentDelivery(activationId: string, childRunId: string, outcome: 'done' | 'failed' | 'stopped', why: string | null, told = false): boolean {
    const now = this.now()
    // A continuation may have told the work already, before the run database handed the end over: that stays told.
    return this.run('UPDATE bot_subagent_runs SET outcome = ?, why = ?, delivered_at = ?, told_at = COALESCE(told_at, ?) WHERE activation_id = ? AND child_run_id = ? AND delivered_at IS NULL', outcome, why, now, told ? now : null, activationId, childRunId) > 0
  }

  /** A work's subagent turns that ended and were recorded, but that it has not been told of yet, oldest first. */
  untoldSubagentRuns(activationId: string): BotSubagentRunRow[] {
    return this.all('SELECT * FROM bot_subagent_runs WHERE activation_id = ? AND delivered_at IS NOT NULL AND told_at IS NULL ORDER BY delivered_at, rowid', activationId).map(subagentRunOf)
  }

  /** Its work was told these subagent turns ended (`untoldSubagentRuns`). */
  markSubagentsTold(activationId: string, childRunIds: readonly string[]): void {
    if (!childRunIds.length) return
    const now = this.now()
    this.db.transaction(() => {
      for (const childRunId of childRunIds) this.run('UPDATE bot_subagent_runs SET told_at = ? WHERE activation_id = ? AND child_run_id = ? AND told_at IS NULL', now, activationId, childRunId)
    })
  }

  // -- Dispatches ------------------------------------------------------------------------------

  dispatch(activationId: string, n: number): BotDispatchRow | undefined {
    const row = this.get('SELECT * FROM bot_dispatches WHERE activation_id = ? AND n = ?', activationId, n)
    return row ? this.dispatchOf(row) : undefined
  }

  /**
   * The queued notices a chat turn of `botId` that has not ended took in (`BotDispatchRow.prompt.merged`): they stay
   * queued while it goes on, and no other turn takes them meanwhile.
   */
  takenNotices(botId: string): Set<string> {
    const rows = this.all(`SELECT d.prompt_json FROM bot_dispatches d JOIN bot_activations a ON a.id = d.activation_id
      WHERE a.bot_id = ? AND a.lane = 'chat' AND d.n = 1 AND a.status NOT IN ('done', 'failed', 'cancelled')`, botId)
    return new Set(rows.flatMap((row) => {
      const merged = (JSON.parse(String(row.prompt_json)) as { merged?: unknown }).merged
      return Array.isArray(merged) ? merged.filter((id): id is string => typeof id === 'string') : []
    }))
  }

  /**
   * Notices a running notice turn read at a step (`BotEngine.noticesToSteer`) join the ones its first dispatch took in
   * (`BotDispatchRow.prompt.merged`): they end `merged` with it when it ends done, and run after it as they were when not.
   */
  addMergedNotices(activationId: string, ids: readonly string[]): void {
    const row = this.get('SELECT prompt_json FROM bot_dispatches WHERE activation_id = ? AND n = 1', activationId)
    if (!row) return
    const prompt = JSON.parse(String(row.prompt_json)) as { merged?: string[] }
    const merged = [...new Set([...(prompt.merged ?? []), ...ids])]
    this.run('UPDATE bot_dispatches SET prompt_json = ? WHERE activation_id = ? AND n = 1', JSON.stringify({ ...prompt, merged }), activationId)
    this.markWithNotices(activationId, ids)
  }

  dispatches(activationId: string): BotDispatchRow[] {
    return this.all('SELECT * FROM bot_dispatches WHERE activation_id = ? ORDER BY n', activationId).map((row) => this.dispatchOf(row)).filter((dispatch) => dispatch !== undefined)
  }

  dispatchByRun(runId: string): BotDispatchRow | undefined {
    const row = this.get('SELECT * FROM bot_dispatches WHERE run_id = ?', runId)
    return row ? this.dispatchOf(row) : undefined
  }

  insertDispatch(row: Pick<BotDispatchRow, 'activationId' | 'n' | 'kind' | 'clientRequestId' | 'threadId' | 'prompt' | 'policyDigest'> & { mainN?: number; send?: BotDispatchRow['send'] }): void {
    const prompt = hasWorkUpdates(row.prompt) ? { ...row.prompt, workTold: row.prompt.workTold ?? 'pending' } : row.prompt
    const group = this.ofGroup(row.activationId)
    if (group) this.keepWords(group, promptPlace(row.activationId, row.n), prompt.text)
    // Stamped here, whoever writes it: a resend of an earlier prompt runs under the generation of now.
    const botId = str(this.get('SELECT bot_id FROM bot_activations WHERE id = ?', row.activationId)?.bot_id)
    const session = botId ? { session: sessionStampInTx(this.db, botId) } : {}
    this.run(
      'INSERT INTO bot_dispatches(activation_id, n, kind, main_n, client_request_id, thread_id, prompt_json, policy_digest, send_json) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)',
      row.activationId, row.n, row.kind, row.mainN ?? null, row.clientRequestId, row.threadId, JSON.stringify({ ...(group ? { ...prompt, text: KEPT_ELSEWHERE, ...APART } : prompt), ...session }), row.policyDigest, row.send && Object.keys(row.send).length ? JSON.stringify(row.send) : null
    )
    this.markWithNotices(row.activationId, row.prompt.merged)
  }

  // -- Private conversations (`memory/sessionGeneration.ts`) --------------------------------------

  /** The stamp of what starts now. */
  sessionStamp(botId: string): BotSessionStamp {
    return this.db.transaction(() => sessionStampInTx(this.db, botId))
  }

  /** Whether a source of the bot's (or, for `history`, its whole history) went since `stamp` was given. */
  sessionEnded(botId: string, stamp: BotSessionStamp | undefined, scope: 'source' | 'history' = 'source'): boolean {
    return sessionEnded(this.db, botId, stamp, scope)
  }

  /** The same for the run a thread's message belongs to: a dispatch, or a subagent's turn. One nothing names has no stamp. */
  runSessionEnded(botId: string, runId: string | undefined): boolean {
    return this.sessionEnded(botId, runId === undefined ? undefined : this.dispatchByRun(runId)?.session ?? readSessionStamp(this.subagentRunByRun(runId)?.spec.session))
  }

  /**
   * The dispatches that ran, or are to run, in a work's own thread, oldest first: whose turn each row of it is, also once
   * another work goes on there. Undefined for any other thread (the chat's, a consult's, a subagent's).
   */
  workerRuns(botId: string, threadId: string): BotWorkerRun[] | undefined {
    if (!this.get("SELECT 1 FROM bot_threads WHERE thread_id = ? AND bot_id = ? AND role = 'activation'", threadId, botId)) return undefined
    return this.all('SELECT activation_id, n, run_id, started_at, ended_at FROM bot_dispatches WHERE thread_id = ? ORDER BY rowid', threadId)
      .map((row) => ({ activationId: row.activation_id as string, n: num(row.n)!, runId: str(row.run_id), started: row.started_at !== null, ended: row.ended_at !== null }))
  }

  /** The thread's conversation when it may be gone on in; undefined when it must start anew (`workerSession`). */
  workerSession(botId: string, threadId: string): BotWorkerSession | undefined {
    return workerSession(this.db, botId, threadId)
  }

  /** In the transaction that starts a dispatch: the thread's conversation is that dispatch's, under its stamp. */
  bindWorkerSession(botId: string, stamp: BotSessionStamp, session: BotWorkerSession): void {
    bindWorkerSessionInTx(this.db, botId, stamp, session)
  }

  /** Whether an unbound thread may still hold a conversation: something ran there, or records of what did are gone. */
  mayHoldSession(botId: string, threadId: string): boolean {
    return sessionsFenced(this.db, botId) || Boolean(this.get('SELECT 1 FROM bot_dispatches WHERE thread_id = ? AND started_at IS NOT NULL LIMIT 1', threadId))
  }

  /** Every private conversation of the bot ends, in the caller's transaction (`resetBot`). */
  endSessions(botId: string): void {
    endSessionsInTx(this.db, botId, 'history')
  }

  /** The next dispatch number of an activation (main and consult dispatches share one sequence). */
  nextDispatchN(activationId: string): number {
    return Number(this.get('SELECT COALESCE(MAX(n), 0) + 1 AS n FROM bot_dispatches WHERE activation_id = ?', activationId)?.n ?? 1)
  }

  /** The activation's latest main dispatch (`start` or `continue`). */
  lastMainDispatch(activationId: string): BotDispatchRow | undefined {
    const row = this.get("SELECT * FROM bot_dispatches WHERE activation_id = ? AND kind IN ('start', 'continue') ORDER BY n DESC LIMIT 1", activationId)
    return row ? this.dispatchOf(row) : undefined
  }

  /** A dispatch whose time is not settled yet made a call at `at` (it only moves forward). */
  checkpointDispatch(activationId: string, n: number, at: number): void {
    this.run('UPDATE bot_dispatches SET checkpoint_at = ? WHERE activation_id = ? AND n = ? AND settled_by IS NULL AND (checkpoint_at IS NULL OR checkpoint_at < ?)', at, activationId, n, at)
  }

  setDispatchRun(activationId: string, n: number, runId: string): void {
    this.run('UPDATE bot_dispatches SET run_id = ? WHERE activation_id = ? AND n = ? AND run_id IS NULL', runId, activationId, n)
  }

  // -- Counters --------------------------------------------------------------------------------

  counters(activationId: string): BotCountersRow & { limits: Record<string, number> } {
    const row = this.get('SELECT * FROM bot_counters WHERE activation_id = ?', activationId)
    if (!row) return { requests: 0, toolCalls: 0, inputTokens: 0, outputTokens: 0, activeMs: 0, limits: {} }
    return {
      requests: num(row.requests) ?? 0,
      toolCalls: num(row.tool_calls) ?? 0,
      inputTokens: num(row.input_tokens) ?? 0,
      outputTokens: num(row.output_tokens) ?? 0,
      activeMs: num(row.active_ms) ?? 0,
      limits: JSON.parse(row.limits_json as string) as Record<string, number>
    }
  }

  /**
   * What a runtime that reserves nothing reported its requests used (Claude Code, Codex, Antigravity): `requests` more
   * model requests, and their tokens and cost, added to the activation's counters and spend. A measurement only: it
   * checks no limit and never refuses, and a runtime that counts or settles through the scopes is never mirrored here.
   */
  recordObservedUsage(activationId: string, usage: { requests: number; input: number; output: number; usdMicros?: number }): void {
    const whole = (value: number | undefined): number => (value !== undefined && Number.isFinite(value) && value > 0 ? Math.round(value) : 0)
    const input = whole(usage.input)
    const output = whole(usage.output)
    const usd = whole(usage.usdMicros)
    const requests = whole(usage.requests)
    if (!requests && !input && !output && !usd) return
    this.db.transaction(() => {
      this.run(
        'UPDATE bot_counters SET requests = requests + ?, input_tokens = input_tokens + ?, output_tokens = output_tokens + ? WHERE activation_id = ?',
        requests, input, output, activationId
      )
      if (input || output || usd)
        this.run(
          'UPDATE bot_spend SET committed_input = committed_input + ?, committed_output = committed_output + ?, committed_usd_micros = committed_usd_micros + ? WHERE activation_id = ?',
          input, output, usd, activationId
        )
    })
  }

  /**
   * One Mousse app or MCP tool call a runtime that counts none itself made (Claude Code, Codex, Antigravity), added to
   * the activation's tool calls. A measurement only: it checks no limit and never refuses.
   */
  recordObservedToolCall(activationId: string): void {
    this.run('UPDATE bot_counters SET tool_calls = tool_calls + 1 WHERE activation_id = ?', activationId)
  }

  // -- Turn usage (v12): what each main turn cost and carried ----------------------------------

  /** A main dispatch began: its row, before any usage is reported. A second start of the same dispatch changes nothing. */
  startTurnUsage(row: BotTurnUsageStart): void {
    this.run(
      `INSERT INTO bot_turn_usage(activation_id, dispatch_n, bot_id, lane, started_by, instance_id, model, context_gen, fresh_context, started_at, gap_ms, system_chars, preamble_chars, prompt_chars)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(activation_id, dispatch_n) DO NOTHING`,
      row.activationId, row.dispatchN, row.botId, row.lane, row.startedBy, row.instanceId ?? null, row.model ?? null, row.contextGen,
      row.freshContext ? 1 : 0, row.startedAt, row.gapMs ?? null, row.systemChars, row.preambleChars, row.promptChars
    )
  }

  /** One usage report of the turn's runtime (a request, or a whole turn where the runtime sums them), added to its row. */
  addTurnUsage(activationId: string, n: number, usage: { input: number; output: number; cacheRead: number; cacheWrite: number; at: number }): void {
    const whole = (value: number): number => (Number.isFinite(value) && value > 0 ? Math.round(value) : 0)
    this.run(
      `UPDATE bot_turn_usage SET reports = reports + 1, input = input + ?, output = output + ?, cache_read = cache_read + ?, cache_write = cache_write + ?,
         last_request_at = MAX(COALESCE(last_request_at, 0), ?) WHERE activation_id = ? AND dispatch_n = ?`,
      whole(usage.input), whole(usage.output), whole(usage.cacheRead), whole(usage.cacheWrite), usage.at, activationId, n
    )
  }

  /**
   * What the runtime said of its context at the end of a request or turn: the prompt it last sent (input, cache read and
   * cache write together), its window, the cache lifetime it wrote, the model it really ran and the plan's usage windows.
   */
  turnContext(activationId: string, n: number, context: { lastPrompt?: number; contextWindow?: number; cacheTtlMs?: number; at?: number; model?: string; quota?: readonly BotQuotaWindow[] }): void {
    const positive = (value: number | undefined): number | null => (value !== undefined && Number.isFinite(value) && value > 0 ? Math.round(value) : null)
    const at = positive(context.at)
    this.run(
      `UPDATE bot_turn_usage SET last_prompt = COALESCE(?, last_prompt), context_window = COALESCE(?, context_window), cache_ttl_ms = COALESCE(?, cache_ttl_ms),
         last_request_at = CASE WHEN ? IS NULL THEN last_request_at ELSE MAX(COALESCE(last_request_at, 0), ?) END, model = COALESCE(?, model), quota_json = COALESCE(?, quota_json)
       WHERE activation_id = ? AND dispatch_n = ?`,
      positive(context.lastPrompt), positive(context.contextWindow), positive(context.cacheTtlMs), at, at,
      context.model ?? null, context.quota?.length ? JSON.stringify(context.quota) : null, activationId, n
    )
  }

  /** The Mousse tools the turn's runtime was offered: how many, and the characters of their names, descriptions and schemas. */
  turnTools(activationId: string, n: number, tools: number, chars: number): void {
    this.run('UPDATE bot_turn_usage SET tools = ?, tools_chars = ? WHERE activation_id = ? AND dispatch_n = ? AND tools IS NULL', tools, chars, activationId, n)
  }

  // -- Jobs (v13): the ledger of work a bot handed to its owner's threads ----------------------

  /**
   * A job handed to `threadId`. A thread that still works on an earlier job of the same bot takes the new message as
   * part of it: that row is kept (and touched), and no second one opens, unless both rows are for different saved asks
   * of the owner: each ask then has its own job on the thread. A follow-up the bot did not hand off (no
   * turn: `activationId` empty, opened when the thread worked again) becomes this hand-off: its turn, request and asker
   * are this one's. `runId`: the run its message started or joined, when known. Returns the job's row.
   */
  openJob(row: Pick<BotJob, 'id' | 'botId' | 'activationId' | 'threadId' | 'title' | 'request' | 'askedBy' | 'ownerAsk'> & { project?: string; runId?: string }): BotJob {
    return this.db.transaction(() => {
      const newest = this.openJobOn(row.botId, row.threadId)
      // Another of the owner's asks sent to a thread that works on something else gets a job of its own there, beside
      // that one: each ask keeps one job and its own report (`bot_jobs_open_by_owner_ask`). A job with no ask becomes the
      // ask's only when it follows the run the ask's message started, or is from before runs were recorded.
      const apart = row.ownerAsk && newest && (newest.ownerAsk ? newest.ownerAsk !== row.ownerAsk : !this.jobFollows(newest, row.runId))
      const mine = apart
        ? this.get('SELECT * FROM bot_jobs WHERE bot_id = ? AND thread_id = ? AND owner_ask_id = ? AND ended_at IS NULL', row.botId, row.threadId, row.ownerAsk!)
        : undefined
      const open = mine ? jobOf(mine) : apart ? undefined : newest
      const now = this.now()
      // A job keeps the owner's ask it was opened for.
      const ask = open?.ownerAsk ?? row.ownerAsk ?? null
      if (open && open.activationId === '' && row.activationId) {
        this.run('UPDATE bot_jobs SET updated_at = ?, title = ?, activation_id = ?, request = ?, asked_by = ?, owner_ask_id = ? WHERE id = ?', now, row.title, row.activationId, row.request, row.askedBy, ask, open.id)
        return this.job(open.id)!
      }
      if (open) {
        this.run('UPDATE bot_jobs SET updated_at = ?, title = ?, owner_ask_id = ? WHERE id = ?', now, row.title, ask, open.id)
        return this.job(open.id)!
      }
      this.run(
        `INSERT INTO bot_jobs(id, bot_id, activation_id, thread_id, title, project, request, asked_by, state, created_at, updated_at, owner_ask_id)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`,
        row.id, row.botId, row.activationId, row.threadId, row.title, row.project ?? null, row.request, row.askedBy, now, now, ask
      )
      return this.job(row.id)!
    })
  }

  /**
   * Ties job `job` to a request it made: `key`, its launch or message, and `runId`, the run that took it. Without a run
   * the row is a marker until the run's own request key, or a later receipt, names it. Kept in the transaction that
   * attaches the job, and dropped when the job ends (`moveJob`); an ask's launches stay in its ledger.
   */
  bindJob(job: Pick<BotJob, 'id' | 'botId'>, bound: { key?: string; runId?: string }): void {
    const attempt = bound.key ?? bound.runId
    if (!attempt) return
    this.run('INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?) ON CONFLICT(bot_id, key) DO UPDATE SET value = excluded.value',
      job.botId, `${JOB_BINDING_KEY}${job.id}:${attempt}`, JSON.stringify({ v: 1, ...(bound.key ? { key: bound.key } : {}), ...(bound.runId ? { run: bound.runId } : { pending: true }) }))
  }

  /** What `bindJob` kept for the job. A row of an unknown version ties it to nothing. */
  jobBindings(job: Pick<BotJob, 'id' | 'botId'>): Array<{ key?: string; runId?: string }> {
    // Every key after `<job>:` sorts before `<job>;`.
    return this.all('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key >= ? AND key < ?', job.botId, `${JOB_BINDING_KEY}${job.id}:`, `${JOB_BINDING_KEY}${job.id};`).flatMap((row) => {
      const bound = JSON.parse(String(row.value)) as { v?: unknown; key?: string; run?: string }
      return bound.v === 1 ? [{ ...(bound.key ? { key: bound.key } : {}), ...(bound.run ? { runId: bound.run } : {}) }] : []
    })
  }

  /** Whether an open job follows run `runId`: it is tied to it, or to no run at all (an older build's). */
  jobFollows(job: Pick<BotJob, 'id' | 'botId'>, runId: string | undefined): boolean {
    const bound = this.jobBindings(job)
    return !bound.length || (runId !== undefined && bound.some((entry) => entry.runId === runId))
  }

  /** Job `job`, on another computer, follows run `runId` there from now on, which turn `by` started (`work`: when that work was sent and the run it began with, for a later run of it, and that it was seen to go on after `runId` ended, or after a run in `goesOnAs` of the thread, which may be one that carried `runId` on): its end is news for the bot. */
  followRemoteRun(job: Pick<BotJob, 'id' | 'botId'>, runId: string, by: string, work: { at?: string; first?: string; goesOn?: true; goesOnAs?: string[] } = {}): void {
    this.run('INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?) ON CONFLICT(bot_id, key) DO UPDATE SET value = excluded.value', job.botId, `${REMOTE_WORK_KEY}${job.id}`, JSON.stringify({ run: runId, at: work.at ?? this.now(), by, ...(work.first ? { first: work.first } : {}), ...(work.goesOn ? { goesOn: true } : {}), ...(work.goesOnAs?.length ? { goesOnAs: work.goesOnAs } : {}) }))
  }

  /** The run `followRemoteRun` kept for the job, since when, and the turn that started it; undefined for work from before Mousse followed it. */
  remoteRunOf(job: Pick<BotJob, 'id' | 'botId'>): { run: string; at: string; by: string; first?: string; goesOn?: true; goesOnAs?: string[] } | undefined {
    const value = this.get('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?', job.botId, `${REMOTE_WORK_KEY}${job.id}`)?.value
    return value === undefined ? undefined : JSON.parse(String(value)) as { run: string; at: string; by: string; first?: string; goesOn?: true; goesOnAs?: string[] }
  }

  /**
   * What a wake of the bot has to do with the end of a run of thread `threadId`, handed on at `since` (`runIds`: the run,
   * and the one a pause or restart handed it on to): `waits`, one is still to tell of it, also while it fired and its turn
   * is not queued yet; or what the wake that told of it said (`settled`: that the thread was done, not only that run). Undefined: none does, as when it was cancelled or gave up.
   */
  wakeOnRun(botId: string, threadId: string, runIds: readonly string[], since: string): 'waits' | { told: string; settled?: true } | undefined {
    const wakes = this.all("SELECT * FROM bot_reminders WHERE bot_id = ? AND wake = 1 AND status <> 'cancelled' AND json_extract(event_json, '$.threadId') = ?", botId, threadId).map(reminderOf)
      .filter((wake) => wake.event?.kind === 'thread' && wake.event.on !== 'archived' && (wake.event.runId === undefined || runIds.includes(wake.event.runId)
        // Set on a run that another carried on: it tells of the run it saw end.
        || (wake.fired?.kind === 'thread' && wake.fired.runId !== undefined && runIds.includes(wake.fired.runId))))
    const tells = ({ fired, dueAt }: BotReminderRow) =>
      // By the run it saw end. One that names none (the thread was archived, or an older build fired it) counts by its time.
      fired?.kind === 'thread' && (fired.runId ? runIds.includes(fired.runId) : dueAt >= since) ? { told: fired.status, ...(fired.settled ? { settled: true as const } : {}) } : undefined
    const told = wakes.filter((wake) => wake.status === 'delivered').flatMap((wake) => tells(wake) ?? [])
    // One that said the thread was done told all there is; one that told of the run alone leaves the end to a wake that still waits.
    return told.find((wake) => wake.settled)
      ?? (wakes.some((wake) => wake.status === 'waiting' && (!wake.fired || tells(wake))) ? 'waits' : told[0])
  }

  /** The wakes that told the bot, since `since`, that thread `threadId` was done, each by the last run it named, when it named one. */
  toldDoneSince(botId: string, threadId: string, since: string): Array<{ runId?: string }> {
    return this.all("SELECT * FROM bot_reminders WHERE bot_id = ? AND wake = 1 AND status = 'delivered' AND json_extract(event_json, '$.threadId') = ?", botId, threadId).map(reminderOf)
      .flatMap(({ fired, dueAt }) => fired?.kind === 'thread' && fired.settled === true && dueAt >= since ? [fired.runId ? { runId: fired.runId } : {}] : [])
  }

  private unbindJob(job: Pick<BotJob, 'id' | 'botId'>): void {
    this.run('DELETE FROM bot_memory_state WHERE bot_id = ? AND ((key >= ? AND key < ?) OR key = ?)', job.botId, `${JOB_BINDING_KEY}${job.id}:`, `${JOB_BINDING_KEY}${job.id};`, `${REMOTE_WORK_KEY}${job.id}`)
  }

  /**
   * Job `id` works again for its owner's ask (a continuation or a restart's recovery on its thread): the same row runs
   * again, its earlier result line kept until the thread reports anew, so the ask keeps one job however often its thread
   * goes idle. A job whose thread is gone stays gone, and one row of the ask open already is returned as it is. Undefined
   * when it can't run again.
   */
  reopenJob(id: string): BotJob | undefined {
    return this.db.transaction(() => {
      const job = this.job(id)
      if (!job || job.state === 'gone') return undefined
      if (!job.endedAt) return job
      if (job.ownerAsk && this.get('SELECT 1 FROM bot_jobs WHERE owner_ask_id = ? AND ended_at IS NULL AND id <> ?', job.ownerAsk, id)) return undefined
      this.run("UPDATE bot_jobs SET state = 'running', ended_at = NULL, updated_at = ? WHERE id = ? AND ended_at IS NOT NULL", this.now(), id)
      return this.job(id)
    })
  }

  /** Whether job `id` has a notice turn issued for run `runId` (`BotIssuedFor.run`): that run's end was reported. */
  noticeIssuedFor(id: string, runId: string): boolean {
    const prefix = `job:${id}:`
    return Boolean(this.get(
      "SELECT 1 FROM bot_activations WHERE substr(idempotency_key, 1, length(?)) = ? AND json_extract(trigger_json, '$.issued.run') = ? LIMIT 1",
      prefix, prefix, runId
    ))
  }

  /**
   * Whether the bot was given a notice of run `runId` of `threadId` for any of its jobs there: its reply is told once,
   * whichever job it was told for. Read on every change of a thread that waits on subagents, so by the key's index.
   */
  replyTold(botId: string, threadId: string, runId: string): boolean {
    return Boolean(this.get(
      `SELECT 1 FROM bot_jobs job JOIN bot_activations turn ON turn.idempotency_key >= 'job:' || job.id || ':' AND turn.idempotency_key < 'job:' || job.id || ';'
       WHERE job.bot_id = ? AND job.thread_id = ? AND json_extract(turn.trigger_json, '$.issued.run') = ? LIMIT 1`,
      botId, threadId, runId
    ))
  }

  /** Whether the bot has job `id`'s notice of run `runId`, or is about to read it: a turn that failed or was stopped may not have. */
  replyGiven(id: string, runId: string): boolean {
    return Boolean(this.get(
      `SELECT 1 FROM bot_activations WHERE idempotency_key >= ? AND idempotency_key < ? AND json_extract(trigger_json, '$.issued.run') = ?
         AND (status NOT IN ('failed', 'cancelled') OR end_reason = 'merged') LIMIT 1`,
      `job:${id}:`, `job:${id};`, runId
    ))
  }

  /**
   * Removes a follow-up row the thread observer opened on its own (no turn, no ask, no notice sent yet) when it turns
   * out to be work of an owner's ask, whose own job takes it over. False when the row is anything else.
   */
  dropObservedFollowUp(id: string): boolean {
    const job = this.job(id)
    const dropped = this.run("DELETE FROM bot_jobs WHERE id = ? AND activation_id = '' AND owner_ask_id IS NULL AND notices = 0", id) > 0
    if (dropped && job) this.unbindJob(job)
    return dropped
  }

  /** The bot's jobs of the owner's ask `ownerAsk`, newest first, ended or not. */
  jobsOfOwnerAsk(botId: string, ownerAsk: string): BotJob[] {
    return this.all('SELECT * FROM bot_jobs WHERE bot_id = ? AND owner_ask_id = ? ORDER BY created_at DESC, rowid DESC', botId, ownerAsk).map(jobOf)
  }

  /** The bot's newest job on `threadId` not ended: the one `openJob` joins. */
  openJobOn(botId: string, threadId: string): BotJob | undefined {
    const row = this.get('SELECT * FROM bot_jobs WHERE bot_id = ? AND thread_id = ? AND ended_at IS NULL ORDER BY created_at DESC LIMIT 1', botId, threadId)
    return row ? jobOf(row) : undefined
  }

  job(id: string): BotJob | undefined {
    const row = this.get('SELECT * FROM bot_jobs WHERE id = ?', id)
    return row ? jobOf(row) : undefined
  }

  /** The bot's jobs whose thread still works or waits for a person, oldest first. */
  openJobsOf(botId: string): BotJob[] {
    return this.all("SELECT * FROM bot_jobs WHERE bot_id = ? AND ended_at IS NULL AND state IN ('running', 'needs_input') ORDER BY created_at, rowid", botId).map(jobOf)
  }

  /** The jobs not ended on `threadId`, of any bot. */
  openJobsOn(threadId: string): BotJob[] {
    return this.all('SELECT * FROM bot_jobs WHERE thread_id = ? AND ended_at IS NULL ORDER BY created_at', threadId).map(jobOf)
  }

  /** The bot's first job on `threadId`, ended or not: the one the call that started the thread opened. */
  firstJobOn(botId: string, threadId: string): BotJob | undefined {
    const row = this.get('SELECT * FROM bot_jobs WHERE bot_id = ? AND thread_id = ? ORDER BY created_at, rowid LIMIT 1', botId, threadId)
    return row ? jobOf(row) : undefined
  }

  /** The bot's newest job on `threadId`, ended or not. */
  latestJobOn(botId: string, threadId: string): BotJob | undefined {
    const row = this.get('SELECT * FROM bot_jobs WHERE bot_id = ? AND thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', botId, threadId)
    return row ? jobOf(row) : undefined
  }

  /** Whether a bot's job that has not ended runs on `threadId`: its notice carries the thread's work on after a restart. */
  hasOpenJobOn(threadId: string): boolean {
    return Boolean(this.get('SELECT 1 AS found FROM bot_jobs WHERE thread_id = ? AND ended_at IS NULL LIMIT 1', threadId))
  }

  /** Every job not ended, oldest first: what the startup pass checks. */
  openJobs(limit = 500): BotJob[] {
    return this.all('SELECT * FROM bot_jobs WHERE ended_at IS NULL ORDER BY created_at LIMIT ?', limit).map(jobOf)
  }

  /** What chat turn `activationId` gave its own work: the title and brief of each it started, and the notes it passed on. */
  workGiven(botId: string, activationId: string): string[] {
    return this.all(`SELECT json_extract(trigger_json, '$.title') || ' ' || json_extract(trigger_json, '$.input') AS text FROM bot_activations
        WHERE bot_id = ? AND lane = 'run' AND json_extract(trigger_json, '$.kind') = 'work' AND json_extract(trigger_json, '$.from') = ?
      UNION ALL SELECT note.text FROM bot_work_notes note JOIN bot_messages said ON said.id = note.from_message
        WHERE note.bot_id = ? AND said.activation_id = ?`, botId, activationId, botId, activationId).map((row) => String(row.text))
  }

  /** The bot's newest jobs, by when they last changed; `since`: only those changed after it. */
  recentJobs(botId: string, limit: number, since?: string): BotJob[] {
    return (since
      ? this.all('SELECT * FROM bot_jobs WHERE bot_id = ? AND updated_at > ? ORDER BY updated_at DESC, created_at DESC LIMIT ?', botId, since, limit)
      : this.all('SELECT * FROM bot_jobs WHERE bot_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT ?', botId, limit)).map(jobOf)
  }

  /**
   * The job moved from `from` to `state` (with its result line, when it has one); false when it was not in `from` any
   * more (another pass moved it first). An ending state keeps its end time; a notice is counted with `notice`.
   */
  moveJob(id: string, from: BotJobState, state: BotJobState, change: { line?: string; notice?: boolean } = {}): boolean {
    const now = this.now()
    const ended = BOT_JOB_ENDED.has(state)
    const moved = this.run(
      `UPDATE bot_jobs SET state = ?, line = COALESCE(?, line), updated_at = ?, ended_at = ?, notices = notices + ? WHERE id = ? AND state = ? AND ended_at IS NULL`,
      state, change.line ?? null, now, ended ? now : null, change.notice ? 1 : 0, id, from
    ) > 0
    if (moved && ended) this.unbindJob(this.job(id)!)
    return moved
  }

  /** The runtime compacted the turn's context. */
  turnCompacted(activationId: string, n: number): void {
    this.run('UPDATE bot_turn_usage SET compactions = compactions + 1 WHERE activation_id = ? AND dispatch_n = ?', activationId, n)
  }

  turnUsage(activationId: string, n: number): BotTurnUsageRow | undefined {
    const row = this.get('SELECT * FROM bot_turn_usage WHERE activation_id = ? AND dispatch_n = ?', activationId, n)
    return row ? turnUsageOf(row) : undefined
  }

  /** The bot's latest turn in `lane` that reached its model, other than `except` (the turn now starting). */
  lastTurnUsage(botId: string, lane: BotLane, except?: { activationId: string; n: number }): BotTurnUsageRow | undefined {
    const row = this.get(
      `SELECT * FROM bot_turn_usage WHERE bot_id = ? AND lane = ? AND last_request_at IS NOT NULL AND NOT (activation_id = ? AND dispatch_n = ?)
       ORDER BY last_request_at DESC LIMIT 1`,
      botId, lane, except?.activationId ?? '', except?.n ?? -1
    )
    return row ? turnUsageOf(row) : undefined
  }

  /** The bot's turns in `lane` that ran in the runtime context `contextGen` (a chat epoch), oldest first. */
  turnUsageOfContext(botId: string, lane: BotLane, contextGen: string): BotTurnUsageRow[] {
    return this.all('SELECT * FROM bot_turn_usage WHERE bot_id = ? AND lane = ? AND context_gen = ? ORDER BY started_at, dispatch_n', botId, lane, contextGen).map(turnUsageOf)
  }

  /** The bot's turns in `lane` since `since` (ms) that reported usage, oldest first. */
  turnUsageSince(botId: string, lane: BotLane, since: number): BotTurnUsageRow[] {
    return this.all('SELECT * FROM bot_turn_usage WHERE bot_id = ? AND lane = ? AND started_at >= ? AND reports > 0 ORDER BY started_at', botId, lane, since).map(turnUsageOf)
  }

  // -- Unknown calls ---------------------------------------------------------------------------

  unknownCalls(activationId: string): Array<{ runId: string; invocationId: string; tool: string; role: 'main' | 'consult'; acknowledged: boolean }> {
    return this.all('SELECT * FROM bot_unknown_calls WHERE activation_id = ? ORDER BY found_at, invocation_id', activationId).map((row) => ({
      runId: row.run_id as string,
      invocationId: row.invocation_id as string,
      tool: row.tool as string,
      role: row.role as 'main' | 'consult',
      acknowledged: row.acknowledged_at !== null
    }))
  }

  putUnknownCall(input: { activationId: string; runId: string; invocationId: string; tool: string; role: 'main' | 'consult' }): number {
    return this.run(
      'INSERT INTO bot_unknown_calls(activation_id, run_id, invocation_id, tool, role, found_at) VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(activation_id, invocation_id) DO NOTHING',
      input.activationId, input.runId, input.invocationId, input.tool, input.role, this.now()
    )
  }

  dropUnknownCall(activationId: string, invocationId: string): number {
    return this.run('DELETE FROM bot_unknown_calls WHERE activation_id = ? AND invocation_id = ?', activationId, invocationId)
  }

  /** Acknowledges exactly the calls named (the ones the owner was shown). */
  acknowledgeUnknownCalls(activationId: string, invocationIds: readonly string[]): number {
    let changed = 0
    for (const id of invocationIds)
      changed += this.run('UPDATE bot_unknown_calls SET acknowledged_at = ? WHERE activation_id = ? AND invocation_id = ? AND acknowledged_at IS NULL', this.now(), activationId, id)
    return changed
  }

  // -- Escalations -----------------------------------------------------------------------------

  escalation(id: string): BotEscalationRow | undefined {
    const row = this.get('SELECT * FROM bot_escalations WHERE id = ?', id)
    return row ? escalationOf(row) : undefined
  }

  escalations(filter: { activationId?: string; status?: BotEscalationStatus; botId?: string } = {}): BotEscalationRow[] {
    const where: string[] = []
    const params: Param[] = []
    if (filter.activationId) { where.push('activation_id = ?'); params.push(filter.activationId) }
    if (filter.botId) { where.push('bot_id = ?'); params.push(filter.botId) }
    if (filter.status) { where.push('status = ?'); params.push(filter.status) }
    // Asks raised in the same millisecond keep the order they were raised in.
    return this.all(`SELECT * FROM bot_escalations ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at, rowid`, ...params).map(escalationOf)
  }

  /**
   * The bot's Not nows to a fingerprint since the owner last allowed it, newest first: the asks the repeat guard reads.
   * Only those answered since the owner last wrote (`ownerLastWroteAt`; all of them when they never have): an older one
   * holds nothing, however few or many came after it.
   */
  deniedSinceAllowed(botId: string, fingerprint: string): BotEscalationRow[] {
    const rows = this.all("SELECT * FROM bot_escalations WHERE bot_id = ? AND fingerprint = ? AND status IN ('allowed_bot', 'allowed_once', 'denied') AND answered_at IS NOT NULL AND answered_at >= ? ORDER BY answered_at DESC, rowid DESC", botId, fingerprint, this.ownerLastWroteAt(botId)).map(escalationOf)
    const allowed = rows.findIndex((row) => row.status !== 'denied')
    return allowed < 0 ? rows : rows.slice(0, allowed)
  }

  /**
   * Writes an open ask; false when the bot already has an open ask with this fingerprint (there is
   * at most one per permission).
   */
  insertEscalation(row: Omit<BotEscalationRow, 'status' | 'amount' | 'answeredAt' | 'appliedAt' | 'cooldownUntil'>): boolean {
    return this.run(
      "INSERT INTO bot_escalations(id, bot_id, activation_id, dispatch_n, tool_call_id, kind, permission_json, reason, status, created_at, expires_at, mode, fingerprint, title, note, message_id) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING",
      row.id, row.botId, row.activationId, row.dispatchN, row.toolCallId, row.kind, JSON.stringify(row.permission), row.reason, row.createdAt, row.expiresAt, row.mode, row.fingerprint, row.title, row.note, row.messageId
    ) > 0
  }

  /** The bot's open ask for a fingerprint, if any. */
  openAsk(botId: string, fingerprint: string): BotEscalationRow | undefined {
    const row = this.get("SELECT * FROM bot_escalations WHERE bot_id = ? AND fingerprint = ? AND status = 'open'", botId, fingerprint)
    return row ? escalationOf(row) : undefined
  }

  /** A Not now on a run ask whose cooldown has not passed at `now`, if any. */
  coolingAsk(botId: string, fingerprint: string, now: string): BotEscalationRow | undefined {
    const row = this.get("SELECT * FROM bot_escalations WHERE bot_id = ? AND fingerprint = ? AND status = 'denied' AND cooldown_until > ? ORDER BY cooldown_until DESC LIMIT 1", botId, fingerprint, now)
    return row ? escalationOf(row) : undefined
  }

  /** The last ask the owner allowed for a fingerprint (About's "granted at"). */
  allowedAsk(botId: string, fingerprint: string): BotEscalationRow | undefined {
    const row = this.get("SELECT * FROM bot_escalations WHERE bot_id = ? AND fingerprint = ? AND status IN ('allowed_bot', 'allowed_once') ORDER BY answered_at DESC LIMIT 1", botId, fingerprint)
    return row ? escalationOf(row) : undefined
  }

  /** A chat turn takes over a run's open ask as its wall: the card it already has stays the same ask. */
  moveAskToWall(id: string, activationId: string, dispatchN: number): void {
    this.run("UPDATE bot_escalations SET activation_id = ?, dispatch_n = ?, mode = 'wall', applied_at = NULL WHERE id = ? AND status = 'open'", activationId, dispatchN, id)
  }

  /** Work that ran out of room takes over the bot's open ask for that limit (a run's ask): its answer goes on with it. */
  moveAsk(id: string, activationId: string, dispatchN: number): void {
    this.run("UPDATE bot_escalations SET activation_id = ?, dispatch_n = ? WHERE id = ? AND status = 'open' AND mode = 'ask'", activationId, dispatchN, id)
  }

  setEscalationMessage(id: string, messageId: string): void {
    this.run('UPDATE bot_escalations SET message_id = ? WHERE id = ? AND message_id IS NULL', messageId, id)
  }

  /**
   * An ask in its current form (an older build's folder ask worded as the one file ask): what it
   * asks for, its fingerprint and its card's words. Only one open ask may hold a fingerprint.
   */
  reword(id: string, ask: { permission: BotAskRequest; fingerprint: string; title: string; note: string }): boolean {
    return this.run('UPDATE bot_escalations SET permission_json = ?, fingerprint = ?, title = ?, note = ? WHERE id = ?', JSON.stringify(ask.permission), ask.fingerprint, ask.title, ask.note, id) > 0
  }

  /**
   * Compare-and-set from `open`: false when it was already answered, expired or cancelled. A Not now keeps where the
   * owner had last written then, the grant it was said under and `given`, the key of what that grant gave (`denialOf`),
   * so a repeat of the ask is told apart from one they wrote about, or one under a grant that gives something else.
   */
  answerEscalation(id: string, status: Exclude<BotEscalationStatus, 'open'>, amount?: number, cooldownUntil?: string, given?: string): boolean {
    const moved = this.run("UPDATE bot_escalations SET status = ?, amount = ?, answered_at = ?, cooldown_until = ? WHERE id = ? AND status = 'open'", status, amount ?? null, this.now(), cooldownUntil ?? null, id) > 0
    const botId = moved && status === 'denied' ? this.get('SELECT bot_id FROM bot_escalations WHERE id = ?', id)?.bot_id : undefined
    if (typeof botId === 'string') {
      const denial = { seq: this.ownerLastWroteSeq(botId), grant: this.activeGrant(botId)?.digest ?? '', ...(given !== undefined ? { given } : {}) }
      this.run('INSERT OR REPLACE INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)', botId, `ask-denied:${id}`, JSON.stringify(denial))
    }
    return moved
  }

  /**
   * Ends every open wall of an activation (it ended, expired, or was trashed). A run's asks stay
   * open for the owner, and so does one a chat turn took over from a run (its card was posted
   * elsewhere): it goes back to being a run's ask.
   */
  closeEscalations(activationId: string, status: 'expired' | 'cancelled'): number {
    this.run(
      "UPDATE bot_escalations SET mode = 'ask' WHERE activation_id = ? AND status = 'open' AND mode = 'wall' AND EXISTS (SELECT 1 FROM bot_messages m WHERE m.ask_id = bot_escalations.id AND (m.activation_id IS NULL OR m.activation_id <> bot_escalations.activation_id))",
      activationId
    )
    return this.run("UPDATE bot_escalations SET status = ?, answered_at = ? WHERE activation_id = ? AND status = 'open' AND mode = 'wall'", status, this.now(), activationId)
  }

  /** Withdraws an activation's open asks (its work ended under a grant that is gone). */
  withdrawActivationAsks(activationId: string): number {
    return this.run("UPDATE bot_escalations SET status = 'withdrawn', answered_at = ? WHERE activation_id = ? AND status = 'open'", this.now(), activationId)
  }

  /** Withdraws every open ask when a bot is deleted or its grant is revoked. */
  withdrawAsks(botId: string): number {
    return this.run("UPDATE bot_escalations SET status = 'withdrawn', answered_at = ? WHERE bot_id = ? AND status = 'open'", this.now(), botId)
  }

  /** The bot's open asks, oldest first. */
  openAsks(botId: string): BotEscalationRow[] {
    return this.escalations({ botId, status: 'open' })
  }

  /** The answered escalation whose continuation has not been applied yet. */
  pendingAnswer(activationId: string): BotEscalationRow | undefined {
    const row = this.get("SELECT * FROM bot_escalations WHERE activation_id = ? AND mode = 'wall' AND (status IN ('allowed_bot', 'allowed_once', 'denied') OR (status = 'withdrawn' AND json_extract(permission_json, '$.ask') = 'let_alone')) AND applied_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 1", activationId)
    return row ? escalationOf(row) : undefined
  }

  /** Every answered wall of an activation whose continuation has not been applied yet, oldest first. */
  pendingAnswers(activationId: string): BotEscalationRow[] {
    return this.all("SELECT * FROM bot_escalations WHERE activation_id = ? AND mode = 'wall' AND (status IN ('allowed_bot', 'allowed_once', 'denied') OR (status = 'withdrawn' AND json_extract(permission_json, '$.ask') = 'let_alone')) AND applied_at IS NULL ORDER BY created_at, rowid", activationId).map(escalationOf)
  }

  markApplied(id: string): void {
    this.run('UPDATE bot_escalations SET applied_at = ? WHERE id = ? AND applied_at IS NULL', this.now(), id)
  }

  // -- Overlays and context generations --------------------------------------------------------

  overlays(activationId: string): Array<{ permission: BotPermissionRequest; amount: number | null }> {
    return this.all('SELECT * FROM bot_overlays WHERE activation_id = ? ORDER BY created_at, escalation_id', activationId).map((row) => ({
      permission: JSON.parse(row.permission_json as string) as BotPermissionRequest,
      amount: num(row.amount)
    }))
  }

  putOverlay(activationId: string, escalationId: string, permission: BotAskRequest, amount?: number): void {
    this.run(
      'INSERT INTO bot_overlays(activation_id, escalation_id, permission_json, amount, created_at) VALUES(?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
      activationId, escalationId, JSON.stringify(permission), amount ?? null, this.now()
    )
  }

  contextGen(botId: string, key: string): number {
    return num(this.get('SELECT gen FROM bot_contexts WHERE bot_id = ? AND key = ?', botId, key)?.gen) ?? 1
  }

  bumpContextGen(botId: string, key: string): number {
    const next = this.contextGen(botId, key) + 1
    this.run('INSERT INTO bot_contexts(bot_id, key, gen) VALUES(?, ?, ?) ON CONFLICT(bot_id, key) DO UPDATE SET gen = excluded.gen', botId, key, next)
    return next
  }

  allThreads(): Array<{ threadId: string; botId: string; role: BotThreadKind; key: string; activationId: string | null }> {
    return this.all('SELECT * FROM bot_threads').map((row) => ({ threadId: row.thread_id as string, botId: row.bot_id as string, role: roleOfRow(row), key: row.key as string, activationId: str(row.activation_id) }))
  }

  /**
   * The threads capture copies at startup (bot-context.md §4): those of bots not deleted (a
   * deleted bot's memory is not added to, and a purge may have removed it), each with the
   * activation and lane of the latest dispatch that ran on it (a home or context thread serves many).
   */
  captureThreads(): Array<{ threadId: string; botId: string; role: BotThreadKind; activationId: string | null; lastActivation: { id: string; lane: BotLane } | null }> {
    // Each thread's latest dispatch, found in one pass over them: `bot_dispatches` has no index by thread.
    return this.all(`SELECT t.*, a.id AS last_id, a.lane AS last_lane FROM bot_threads t
      JOIN bot_registry r ON r.bot_id = t.bot_id AND r.deleted_at IS NULL
      LEFT JOIN (SELECT thread_id, MAX(rowid) AS last FROM bot_dispatches GROUP BY thread_id) l ON l.thread_id = t.thread_id
      LEFT JOIN bot_dispatches d ON d.rowid = l.last
      LEFT JOIN bot_activations a ON a.id = d.activation_id`)
      .map((row) => ({
        threadId: row.thread_id as string,
        botId: row.bot_id as string,
        role: roleOfRow(row),
        activationId: str(row.activation_id),
        lastActivation: typeof row.last_id === 'string' ? { id: row.last_id, lane: row.last_lane === 'chat' ? 'chat' : 'run' } : null
      }))
  }

  dropThread(threadId: string): void {
    this.run('DELETE FROM bot_threads WHERE thread_id = ?', threadId)
  }

  /**
   * Forgets a context thread that went to the trash or is gone, and moves its key to the next
   * generation, in one transaction: a crash never loses the bump.
   */
  retireContextThread(threadId: string): void {
    this.db.transaction(() => {
      const row = this.get("SELECT bot_id, key FROM bot_threads WHERE thread_id = ? AND role = 'context'", threadId)
      if (!row) return
      const stored = row.key as string
      const at = stored.lastIndexOf(':')
      const key = at > 0 ? stored.slice(0, at) : stored
      const gen = at > 0 ? Number(stored.slice(at + 1)) || 1 : 1
      if (this.contextGen(row.bot_id as string, key) <= gen)
        this.run('INSERT INTO bot_contexts(bot_id, key, gen) VALUES(?, ?, ?) ON CONFLICT(bot_id, key) DO UPDATE SET gen = excluded.gen', row.bot_id as string, key, gen + 1)
      this.run('DELETE FROM bot_threads WHERE thread_id = ?', threadId)
    })
  }

  /** Every activation in `statuses`, oldest first. */
  activationsWith(statuses: readonly BotActivationStatus[]): BotActivationRow[] {
    const marks = statuses.map(() => '?').join(', ')
    return this.all(`SELECT * FROM bot_activations WHERE status IN (${marks}) ORDER BY created_at, id`, ...statuses).map((row) => this.activationOf(row))
  }

  /**
   * Inserts an activation unless its idempotency key exists already; true when it was inserted.
   * A repeated schedule occurrence only finds the activation it made before.
   */
  insertActivationOnce(row: Parameters<BotStore['insertActivation']>[0], limits: ActivationLimits, start: { provenance?: BotActivationProvenance; readOutside?: boolean } = {}): boolean {
    const inserted = this.run(
      'INSERT OR IGNORE INTO bot_activations(id, bot_id, revision, grant_digest, trigger_json, idempotency_key, status, created_at, lane, provenance, read_outside) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      row.id, row.botId, row.revision, row.grantDigest, JSON.stringify(triggerToWrite(row)), row.idempotencyKey, row.status, row.createdAt, row.lane ?? 'run', provenanceToWrite(row, start.provenance), start.readOutside === false ? 0 : 1
    )
    if (!inserted) return false
    this.run('INSERT INTO bot_counters(activation_id, limits_json) VALUES(?, ?)', row.id, JSON.stringify(limits))
    this.run('INSERT INTO bot_spend(activation_id) VALUES(?)', row.id)
    this.keepInput(row)
    return true
  }

  setAutoRestarts(id: string, count: number): void {
    this.run('UPDATE bot_activations SET auto_restarts = ? WHERE id = ?', count, id)
  }

  setLimits(activationId: string, limits: ActivationLimits): void {
    this.run('UPDATE bot_counters SET limits_json = ? WHERE activation_id = ?', JSON.stringify(limits), activationId)
  }

  /**
   * Moves a bot's unfinished activations from one grant to its successor; with `only`, just
   * that activation, and the others on the old grant stay where they are.
   */
  regrant(botId: string, fromDigest: string, toDigest: string, revision: string, only?: string): void {
    // Their dispatches that have not started move too: `prepare` checks the dispatch's digest.
    this.run(`UPDATE bot_dispatches SET policy_digest = ? WHERE policy_digest = ? AND started_at IS NULL AND activation_id IN
      (SELECT id FROM bot_activations WHERE bot_id = ? AND grant_digest = ? AND status NOT IN ('done', 'failed', 'cancelled') AND (? IS NULL OR id = ?))`, toDigest, fromDigest, botId, fromDigest, only ?? null, only ?? null)
    this.run("UPDATE bot_activations SET grant_digest = ?, revision = ? WHERE bot_id = ? AND grant_digest = ? AND status NOT IN ('done', 'failed', 'cancelled') AND (? IS NULL OR id = ?)", toDigest, revision, botId, fromDigest, only ?? null, only ?? null)
    this.changedLaunch(botId)
  }

  // -- Chat (bot_messages) ----------------------------------------------------------------------

  /**
   * Inserts a chat row; inside the caller's transaction, so its journal row joins it. False when a
   * row with the same id or client request id exists already. A row takes the next `seq`, or the one given (`placeAbove`).
   * The owner's leaves `PLACES_ABOVE_OWNER` free before its own.
   */
  insertMessage(row: Omit<BotMessageRow, 'seq' | 'tell' | 'tellAt' | 'toldAt'>, seq: number | null = null): boolean {
    // A tool's chip can quote what was asked. No window shows a Group turn's row, so it keeps none.
    const group = isGroupMentionRow(row.id) || this.ofGroup(row.activationId) !== undefined
    if (row.author === 'owner' && !group) seq = this.nextSeq() + PLACES_ABOVE_OWNER
    const inserted = this.run(
      'INSERT INTO bot_messages(seq, id, bot_id, at, author, kind, text, chips_json, ask_id, error_json, activation_id, attachments_json, client_request_id, reply_to, question_id, cards_json, spoken, quotes_json, streamed_as) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
      seq, row.id, row.botId, row.at, row.author, row.kind, group ? '' : row.text, JSON.stringify(group ? [] : row.chips), row.askId, row.error ? JSON.stringify(row.error) : null,
      row.activationId, row.attachments ? JSON.stringify(row.attachments) : null, row.clientRequestId, row.replyTo ?? null, row.questionId ?? null,
      row.cards?.length ? JSON.stringify(row.cards) : null, row.spoken && row.author === 'owner' ? 1 : 0, row.quotes?.length ? JSON.stringify(row.quotes) : null, row.streamedAs ?? null
    ) > 0
    if (inserted && group && row.text) this.keepWords(row.botId, messagePlace(row.id), row.text)
    return inserted
  }

  /** What the bot's own history calls a chat message (`[j12 · …]` in its chat, `memory_read`); undefined when it has no row of it. */
  messageRef(botId: string, messageId: string): string | undefined {
    if (!this.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_journal'")) return undefined
    const row = this.get('SELECT seq FROM bot_journal WHERE bot_id = ? AND source_key = ?', botId, `bm:${messageId}`)
    return row ? `j${String(row.seq)}` : undefined
  }

  // -- The words of chat Groups (`GroupWords`) ---------------------------------------------------

  /** The bot of a chat Group's turn; undefined for any other. */
  private ofGroup(activationId: string | null | undefined): string | undefined {
    const row = activationId ? this.get('SELECT bot_id, idempotency_key FROM bot_activations WHERE id = ?', activationId) : undefined
    return row && isGroupTurnKey(String(row.idempotency_key)) ? String(row.bot_id) : undefined
  }

  private keepWords(botId: string, place: string, text: string): void {
    this.run('INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?) ON CONFLICT(bot_id, key) DO UPDATE SET value = excluded.value', botId, place, JSON.stringify({ words: this.words.seal(place, text) }))
  }

  /** What `keepWords` kept; undefined when there is nothing, as in a row an earlier version wrote. */
  private wordsAt(botId: string, place: string): OpenedWords | undefined {
    const row = this.get('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?', botId, place)
    return row ? this.words.open(place, (JSON.parse(String(row.value)) as { words: string }).words) : undefined
  }

  private dropWords(botId: string, prefix: string): void {
    this.run('DELETE FROM bot_memory_state WHERE bot_id = ? AND substr(key, 1, ?) = ?', botId, prefix.length, prefix)
  }

  private keepInput(row: Pick<BotActivationRow, 'id' | 'botId' | 'trigger' | 'idempotencyKey'>): void {
    if (isGroupTurnKey(row.idempotencyKey)) this.keepWords(row.botId, inputPlace(row.id), row.trigger.input)
  }

  private openTurn(row: BotActivationRow): BotActivationRow {
    // Cleared with the bot's history, or lost: `gone`.
    const input: OpenedWords = isApart(row.trigger) ? this.wordsAt(row.botId, inputPlace(row.id)) ?? { unreadable: 'gone' } : { text: row.trigger.input }
    const result = row.result === '' ? this.wordsAt(row.botId, resultPlace(row.id)) : undefined
    const unreadable = { ...('text' in input ? {} : { input: input.unreadable }), ...(result && 'unreadable' in result ? { result: result.unreadable } : {}) }
    return {
      ...row,
      trigger: { ...row.trigger, input: 'text' in input ? input.text : '' },
      ...(result ? { result: 'text' in result ? result.text : null } : {}),
      ...(Object.keys(unreadable).length ? { wordsUnreadable: unreadable } : {})
    }
  }

  private dispatchOf(raw: Row): BotDispatchRow | undefined {
    const row = dispatchOf(raw)
    const group = row && isApart(row.prompt) ? this.ofGroup(row.activationId) : undefined
    if (!row || !group) return row
    const kept = this.wordsAt(group, promptPlace(row.activationId, row.n))
    return { ...row, prompt: { ...row.prompt, text: kept && 'text' in kept ? kept.text : '' }, ...(kept && 'text' in kept ? {} : { wordsUnreadable: true as const }) }
  }

  private messageOf(raw: Row): BotMessageRow {
    const row = messageOf(raw)
    if (row.text || !(isGroupMentionRow(row.id) || this.ofGroup(row.activationId))) return row
    const kept = this.wordsAt(row.botId, messagePlace(row.id))
    return kept && 'text' in kept ? { ...row, text: kept.text } : row
  }

  /** A value of `bot_memory_state` that holds words of activation `activationId`: sealed whole for a Group's turn. */
  stateToWrite(activationId: string, key: string, value: unknown): string {
    const plain = JSON.stringify(value)
    const group = this.ofGroup(activationId)
    return group ? JSON.stringify({ words: this.words.seal(key, plain) }) : plain
  }

  /** What `stateToWrite` kept. Throws while it can't be read; undefined when a restart lost it. */
  openState<T>(key: string, stored: string): T | undefined {
    const value = JSON.parse(stored) as { words?: unknown }
    if (!isProtectedWords(value?.words)) return value as T
    const opened = this.words.open(key, value.words)
    if ('text' in opened) return JSON.parse(opened.text) as T
    if (opened.unreadable === 'away') throw new GroupWordsUnreadable()
    return undefined
  }

  /**
   * Told of each such cut, in its transaction: a failure undoes it (the saved replies of the bot's Groups hold words of
   * their own, `forgetSavedReplies`). Returns what takes its part back, run when that transaction fails later.
   */
  onGroupWordsCut?: (botId: string, cut: (text: string) => string) => () => void

  /** Runs `cut` over the Group words kept of the bot, for a password its owner had it forget. Those that can't be read now are given up. */
  cutGroupWords(botId: string, cut: (text: string) => string): void {
    this.db.transaction(() => this.cutGroupWordsInTx(botId, cut))
  }

  private cutGroupWordsInTx(botId: string, cut: (text: string) => string): void {
    for (const { key, value } of this.all(`SELECT key, value FROM bot_memory_state WHERE bot_id = ? AND (key GLOB 'group-words:*' OR key GLOB 'group-question:*' OR key GLOB '${WAITING_FILES_KEY}*')`, botId)) {
      const place = String(key)
      const kept = (JSON.parse(String(value)) as { words?: unknown }).words
      if (!isProtectedWords(kept)) continue
      const opened = this.words.open(place, kept)
      if ('unreadable' in opened) {
        // It may hold the password, and nothing could tell later: it goes.
        if (opened.unreadable === 'away') this.run('UPDATE bot_memory_state SET value = ? WHERE bot_id = ? AND key = ?', JSON.stringify({ words: LOST_WORDS }), botId, place)
        continue
      }
      // A question is JSON: only the words in it are cut.
      const text = place.startsWith(GROUP_WORDS_PREFIX) ? cut(opened.text) : cutJson(opened.text, cut)
      if (text !== opened.text) this.keepWords(botId, place, text)
    }
    const undo = this.onGroupWordsCut?.(botId, cut)
    if (undo) this.db.onRollback(undo)
  }

  message(id: string): BotMessageRow | undefined {
    const row = this.get(`SELECT *, ${WORKED_MS} FROM bot_messages WHERE id = ?`, id)
    return row ? this.messageOf(row) : undefined
  }

  /** Replaces a message's cards (an offer's outcome, issue #2490): Mousse's own cards only, never the bot's. */
  setMessageCards(messageId: string, cards: readonly BotCard[]): boolean {
    return this.run('UPDATE bot_messages SET cards_json = ? WHERE id = ?', cards.length ? JSON.stringify(cards) : null, messageId) > 0
  }

  /** Replaces what an error line says (a usage limit met again: its new time), which is turn `activationId`'s from now on. */
  setMessageError(messageId: string, error: BotError, activationId: string): void {
    this.run('UPDATE bot_messages SET error_json = ?, activation_id = ? WHERE id = ?', JSON.stringify(error), activationId, messageId)
  }

  /** Sets the owner's reaction on a message (one per message: a new one replaces it), or removes it (`null`). */
  setOwnerReaction(messageId: string, emoji: string | null, at: string): boolean {
    return this.run('UPDATE bot_messages SET owner_reaction = ?, owner_reaction_at = ? WHERE id = ?', emoji, emoji === null ? null : at, messageId) > 0
  }

  /**
   * The bot's messages the owner reacted to after `since` (all without it), oldest reaction first, at most `limit`: the
   * oldest, so the reactions one turn could not take are the next turn's.
   */
  reactionsSince(botId: string, since: string | undefined, limit: number): BotMessageRow[] {
    const rows = since === undefined
      ? this.all('SELECT * FROM bot_messages WHERE bot_id = ? AND owner_reaction IS NOT NULL ORDER BY owner_reaction_at, seq LIMIT ?', botId, limit)
      : this.all('SELECT * FROM bot_messages WHERE bot_id = ? AND owner_reaction IS NOT NULL AND owner_reaction_at > ? ORDER BY owner_reaction_at, seq LIMIT ?', botId, since, limit)
    return rows.map((row) => this.messageOf(row))
  }

  messageByRequest(clientRequestId: string): BotMessageRow | undefined {
    const row = this.get('SELECT * FROM bot_messages WHERE client_request_id = ?', clientRequestId)
    return row ? this.messageOf(row) : undefined
  }

  deletedSend(request: string): string | undefined {
    return this.get('SELECT bot_id FROM bot_send_tombstones WHERE request = ?', request)?.bot_id as string | undefined
  }

  /** The newest message carrying an ask's card. */
  messageForAsk(askId: string): BotMessageRow | undefined {
    const row = this.get('SELECT * FROM bot_messages WHERE ask_id = ? ORDER BY seq DESC LIMIT 1', askId)
    return row ? this.messageOf(row) : undefined
  }

  /** Every message carrying an ask's card, oldest first. */
  messagesForAsk(askId: string): BotMessageRow[] {
    return this.all('SELECT * FROM bot_messages WHERE ask_id = ? ORDER BY seq', askId).map((row) => this.messageOf(row))
  }

  /** A page of a bot's chat, oldest first: the `limit` rows before `beforeSeq` (the newest without it). */
  messages(botId: string, options: { beforeSeq?: number; limit: number }): BotMessageRow[] {
    const rows = options.beforeSeq === undefined
      ? this.all(`SELECT *, ${WORKED_MS} FROM bot_messages WHERE bot_id = ? AND ${SHOWN_MESSAGE} ORDER BY seq DESC LIMIT ?`, botId, options.limit)
      : this.all(`SELECT *, ${WORKED_MS} FROM bot_messages WHERE bot_id = ? AND seq < ? AND ${SHOWN_MESSAGE} ORDER BY seq DESC LIMIT ?`, botId, options.beforeSeq, options.limit)
    return rows.map((row) => this.messageOf(row)).reverse()
  }

  /** The messages of `botId` only its list has (`LISTED_MESSAGE`), oldest first. */
  listedMessages(botId: string): BotMessageRow[] {
    return this.all(`SELECT * FROM bot_messages INDEXED BY bot_messages_waiting WHERE bot_id = ? AND ${LISTED_MESSAGE} ORDER BY seq`, botId).map((row) => this.messageOf(row))
  }

  /** Message `id` of the bot's chat, when its owner sees it there (`SHOWN_MESSAGE`). */
  shownMessage(botId: string, id: string): BotMessageRow | undefined {
    const row = this.get(`SELECT * FROM bot_messages WHERE id = ? AND bot_id = ? AND ${SHOWN_MESSAGE}`, id, botId)
    return row && this.messageOf(row)
  }

  /** When the oldest message held for `botId`'s owner (`held`) was written; undefined when none is. */
  heldSince(botId: string): string | undefined {
    return str(this.get('SELECT MIN(at) AS at FROM bot_messages INDEXED BY bot_messages_held WHERE bot_id = ? AND held IS NOT NULL', botId)?.at) ?? undefined
  }

  /** The messages held for the owner (`held`), of one bot or of every bot, oldest first. */
  heldMessages(botId?: string): BotMessageRow[] {
    return (botId === undefined
      ? this.all('SELECT * FROM bot_messages WHERE held IS NOT NULL ORDER BY seq')
      : this.all('SELECT * FROM bot_messages INDEXED BY bot_messages_held WHERE bot_id = ? AND held IS NOT NULL ORDER BY seq', botId)).map((row) => this.messageOf(row))
  }

  /**
   * A held message posts (`BotChatProjection.releaseHeld`): it moves to the end of the chat, takes the time it posts,
   * and is told as it was going to be, from now. Its new `seq` comes from the counter every new row's does
   * (`sqlite_sequence`, never handed out twice, deleted rows included), which it moves on: a read mark or a told mark
   * from before a clear never covers a row that comes after it.
   */
  postHeldMessage(id: string, at: string): void {
    this.atEnd((seq) => this.run(`UPDATE bot_messages SET seq = ?, at = ?,
      tell = CASE held WHEN 'quiet' THEN NULL ELSE held END, tell_at = CASE held WHEN 'quiet' THEN NULL ELSE ? END, held = NULL
      WHERE id = ? AND held IS NOT NULL`, seq, at, at, id))
  }

  /**
   * A waiting message comes into the chat (`BotChatProjection.bringUp`): it moves to its end, as the bot says it now. Its
   * owner is there, so nothing more is told of it. False when it was not waiting.
   */
  bringUpMessage(id: string, at: string): boolean {
    return this.atEnd((seq) => this.run('UPDATE bot_messages SET seq = ?, at = ?, waiting = 0, tell = NULL, tell_at = NULL WHERE id = ? AND waiting = 1', seq, at, id))
  }

  /**
   * Where words of the bot that began to show at `since` stand: above the first message its owner sent after that, in
   * one of the places that message left free (`insertMessage`). Undefined when they sent none, or no place is left.
   */
  placeAbove(botId: string, since: string): { seq: number; at: string } | undefined {
    const next = this.get(`SELECT seq, at FROM bot_messages WHERE bot_id = ? AND author = 'owner' AND at > ? AND ${SHOWN_MESSAGE} ORDER BY seq LIMIT 1`, botId, since)
    if (!next) return undefined
    const first = Number(next.seq) - PLACES_ABOVE_OWNER
    const seq = Math.max(first, Number(this.get('SELECT MAX(seq) AS seq FROM bot_messages WHERE seq < ?', Number(next.seq))?.seq ?? 0) + 1)
    return seq < Number(next.seq) ? { seq, at: String(next.at) } : undefined
  }

  /** The next `seq`: from the counter every new row's comes from, never handed out twice, deleted rows included. */
  private nextSeq(): number {
    return Number(this.get(`SELECT MAX(COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'bot_messages'), 0),
      COALESCE((SELECT MAX(seq) FROM bot_messages), 0)) + 1 AS seq`)!.seq)
  }

  /** Runs `move` with the next `seq`, which counts as handed out once a row took it. */
  private atEnd(move: (seq: number) => number): boolean {
    const seq = this.nextSeq()
    if (!move(seq)) return false
    this.run("UPDATE sqlite_sequence SET seq = ? WHERE name = 'bot_messages' AND seq < ?", seq, seq)
    return true
  }

  /** All owner-visible messages of `botId`, oldest first. */
  allShownMessages(botId: string): BotMessageRow[] {
    return this.all(`SELECT * FROM bot_messages WHERE bot_id = ? AND ${SHOWN_MESSAGE} ORDER BY seq ASC`, botId).map((row) => this.messageOf(row))
  }

  /**
   * Owner-visible messages of `botId` containing every lowercased word in `words`, newest first.
   * Uses JavaScript's `toLowerCase()` so Unicode folding matches thread search. When `crossMessage` is true
   * and no single message holds all words, falls back to the newest message with the first word once every word
   * has appeared somewhere in the bot's shown chat. `textOf` extracts searchable text (including card text),
   * and `maxScanned` bounds the number of rows walked for remote callers.
   */
  searchMessages(
    botId: string,
    words: readonly string[],
    options: { limit: number; crossMessage?: boolean; maxScanned?: number; textOf?: (row: BotMessageRow) => string }
  ): BotMessageRow[] {
    if (!words.length || options.limit <= 0) return []
    const stmt = this.db.statement(
      `SELECT * FROM bot_messages WHERE bot_id = ? AND (COALESCE(text, '') != '' OR cards_json IS NOT NULL) AND ${SHOWN_MESSAGE} ORDER BY seq DESC`
    )
    const out: BotMessageRow[] = []
    const seenWords = options.crossMessage && words.length > 1 ? new Set<string>() : null
    const maxScanned = options.maxScanned ?? Number.POSITIVE_INFINITY
    let scanned = 0
    let fallback: BotMessageRow | undefined
    for (const raw of stmt.iterate(botId) as Iterable<Row>) {
      if (scanned >= maxScanned) break
      scanned += 1
      const row = this.messageOf(raw)
      const text = options.textOf ? options.textOf(row) : row.text
      if (!text) continue
      const lower = text.toLowerCase()
      let allMatch = true
      for (const word of words) {
        if (lower.includes(word)) {
          if (seenWords) seenWords.add(word)
        } else {
          allMatch = false
        }
      }
      if (allMatch) {
        out.push(row)
        if (out.length >= options.limit) return out
      } else if (seenWords && !fallback && lower.includes(words[0]!)) {
        fallback = row
      }
    }
    if (!out.length && seenWords && seenWords.size === words.length && fallback) {
      out.push(fallback)
    }
    return out
  }

  lastMessage(botId: string): BotMessageRow | undefined {
    const row = this.get(`SELECT * FROM bot_messages WHERE bot_id = ? AND ${SHOWN_MESSAGE} AND NOT ${EMPTIED_MESSAGE} ORDER BY seq DESC LIMIT 1`, botId)
    return row ? this.messageOf(row) : undefined
  }

  /** The bot's latest message with text, for the preview of its row in the Bots list. */
  lastBotReply(botId: string): BotMessageRow | undefined {
    const row = this.get(`SELECT * FROM bot_messages WHERE bot_id = ? AND author = 'bot' AND COALESCE(text, '') != '' AND ${SHOWN_MESSAGE} ORDER BY seq DESC LIMIT 1`, botId)
    return row ? this.messageOf(row) : undefined
  }

  /** The bot's messages after the owner's read marker, with those only its list has (`LISTED_MESSAGE`). */
  unread(botId: string, readSeq: number): number {
    return Number(this.get(`SELECT COUNT(*) AS n FROM bot_messages WHERE bot_id = ? AND author = 'bot' AND seq > ? AND NOT ${EMPTIED_MESSAGE} AND (${SHOWN_MESSAGE} OR (${LISTED_MESSAGE} AND held IS NULL))`, botId, readSeq)?.n ?? 0)
  }

  /** The 30-day purge: every row of a bot's asks, activations (with their dispatches, counts and spend), grants and context generations. */
  deleteBotRows(botId: string): void {
    for (const row of this.all('SELECT id FROM bot_activations WHERE bot_id = ?', botId)) {
      this.run('DELETE FROM bot_overlays WHERE activation_id = ?', row.id as string)
      this.deleteActivation(row.id as string)
    }
    this.run('DELETE FROM bot_escalations WHERE bot_id = ?', botId)
    this.run('DELETE FROM bot_grants WHERE bot_id = ?', botId)
    this.run('DELETE FROM bot_sandbox WHERE bot_id = ?', botId)
    this.run('DELETE FROM bot_file_access WHERE bot_id = ?', botId)
    this.run('DELETE FROM bot_contexts WHERE bot_id = ?', botId)
    this.run('DELETE FROM bot_reminders WHERE bot_id = ?', botId)
    this.run('DELETE FROM bot_work_notes WHERE bot_id = ?', botId)
    this.run('DELETE FROM bot_questions WHERE bot_id = ?', botId)
    this.run('DELETE FROM bot_actions WHERE bot_id = ?', botId)
    this.run('DELETE FROM bot_jobs WHERE bot_id = ?', botId)
    this.run('DELETE FROM bot_owner_ask_launches WHERE bot_id = ?', botId)
    this.run('DELETE FROM bot_owner_asks WHERE bot_id = ?', botId)
    this.dropChainHolds(botId)
    this.run('UPDATE bot_registry SET model_json = NULL, error_json = NULL WHERE bot_id = ?', botId)
  }

  // -- Questions (bot_questions, v8): a bot's questions to its owner, with answers to tap --------------------------

  /** A new open question; its follow-up is timed once its bubble is shown (`setQuestionMessage`). */
  insertQuestion(row: Pick<BotQuestionRow, 'id' | 'botId' | 'activationId' | 'dispatchN' | 'lane' | 'spec' | 'createdAt'> & { follow?: BotQuestionFollow }): void {
    this.run(
      "INSERT INTO bot_questions(id, bot_id, activation_id, dispatch_n, lane, spec_json, follow_json, status, created_at) VALUES(?, ?, ?, ?, ?, ?, ?, 'open', ?)",
      row.id, row.botId, row.activationId, row.dispatchN, row.lane, JSON.stringify(row.spec), JSON.stringify(row.follow ?? {}), row.createdAt
    )
  }

  question(id: string): BotQuestionRow | undefined {
    const row = this.get('SELECT * FROM bot_questions WHERE id = ?', id)
    return row ? questionOf(row) : undefined
  }

  /** An activation's questions, in the order it asked them. */
  activationQuestions(activationId: string): BotQuestionRow[] {
    return this.all('SELECT * FROM bot_questions WHERE activation_id = ? ORDER BY created_at, rowid', activationId).map(questionOf)
  }

  /**
   * How many questions a bot asked: in one activation, or since a time. One withdrawn before it was shown (its turn
   * stopped at a wall, and its continuation asks it again) is not counted.
   */
  countQuestions(botId: string, input: { activationId?: string; since?: string }): number {
    return Number(this.get("SELECT COUNT(*) AS n FROM bot_questions WHERE bot_id = ? AND (? IS NULL OR activation_id = ?) AND created_at >= ? AND NOT (status = 'withdrawn' AND message_id IS NULL)",
      botId, input.activationId ?? null, input.activationId ?? null, input.since ?? '')?.n ?? 0)
  }

  /** How many of a bot's questions are open (a chat turn's still waiting for its reply included). */
  countOpenQuestions(botId: string): number {
    return Number(this.get("SELECT COUNT(*) AS n FROM bot_questions WHERE bot_id = ? AND status = 'open'", botId)?.n ?? 0)
  }

  /** The bot's chat questions that are open and shown (their bubble is posted), oldest first. */
  openChatQuestions(botId: string): BotQuestionRow[] {
    return this.all("SELECT * FROM bot_questions WHERE bot_id = ? AND lane = 'chat' AND status = 'open' AND message_id IS NOT NULL ORDER BY created_at, rowid", botId).map(questionOf)
  }

  /** The bot's shown chat questions that other turns than `activationId` asked and that were answered, skipped or defaulted after `at`. */
  chatQuestionsSettledSince(botId: string, activationId: string, at: string): BotQuestionRow[] {
    return this.all("SELECT * FROM bot_questions WHERE bot_id = ? AND activation_id <> ? AND lane = 'chat' AND status IN ('answered', 'defaulted') AND message_id IS NOT NULL AND answered_at > ?", botId, activationId, at).map(questionOf)
  }

  /** The bubble carrying a question is posted; `nextAt`: when its first follow-up is due (null: none). */
  setQuestionMessage(id: string, messageId: string, nextAt: string | null = null): void {
    this.run("UPDATE bot_questions SET message_id = ?, next_at = CASE WHEN status = 'open' THEN ? END WHERE id = ? AND message_id IS NULL", messageId, nextAt, id)
  }

  /** Every bot's open questions whose next follow-up is due at or before `at`, soonest first. */
  dueQuestions(at: string): BotQuestionRow[] {
    return this.all("SELECT * FROM bot_questions WHERE status = 'open' AND next_at IS NOT NULL AND next_at <= ? AND message_id IS NOT NULL ORDER BY next_at, rowid", at).map(questionOf)
  }

  /** The open question of any bot whose follow-up is due soonest. */
  nextQuestionDue(botId?: string): BotQuestionRow | undefined {
    const row = this.get(`SELECT * FROM bot_questions WHERE status = 'open' AND next_at IS NOT NULL AND message_id IS NOT NULL
      AND bot_id IN (SELECT bot_id FROM bot_registry WHERE deleted_at IS NULL)
      ${botId === undefined ? '' : 'AND bot_id = ?'} ORDER BY next_at, rowid LIMIT 1`, ...(botId === undefined ? [] : [botId]))
    return row ? questionOf(row) : undefined
  }

  /** An open question's follow-up moves to `nextAt` (an owner's turn running); false when it is not open. */
  setQuestionNext(id: string, nextAt: string | null): boolean {
    return this.run("UPDATE bot_questions SET next_at = ? WHERE id = ? AND status = 'open'", nextAt, id) > 0
  }

  /** Compare-and-set of an open question to `defaulted`: nobody answered in time, and the bot goes with its own default. */
  defaultQuestion(id: string, answer: BotQuestionAnswer): boolean {
    return this.run("UPDATE bot_questions SET status = 'defaulted', answer_json = ?, answered_at = ?, next_at = NULL WHERE id = ? AND status = 'open'", JSON.stringify(answer), this.now(), id) > 0
  }

  /**
   * The owner answered a question the bot had gone ahead on with its default (`late`, once): kept with the default, and
   * their message as the one that answered it, so Forget reaches it. False when it is not defaulted or already has one.
   */
  lateAnswer(id: string, late: BotQuestionLateAnswer, messageId: string): boolean {
    return this.run("UPDATE bot_questions SET answer_json = json_set(answer_json, '$.late', json(?)), answer_message = ? WHERE id = ? AND status = 'defaulted' AND json_extract(answer_json, '$.late') IS NULL",
      JSON.stringify(late), messageId, id) > 0
  }

  /**
   * A chat turn was told `line`, which quotes the question (an owner's late answer to its default): kept with the answer,
   * so forgetting the bubble finds that copy in that turn's request, prompts and captured rows.
   */
  recordQuestionCopy(questionId: string, activationId: string, line: string): void {
    this.run(`UPDATE bot_questions SET answer_json = json_set(answer_json, '$.copies',
      json_insert(COALESCE(json_extract(answer_json, '$.copies'), '[]'), '$[#]', json_object('activationId', ?, 'line', ?))) WHERE id = ? AND answer_json IS NOT NULL`, activationId, line, questionId)
  }

  /**
   * The chat's turn for a question's default was queued with `line` as its input: kept with the answer, as work's
   * answer line is (`markAnswerSent`), so forgetting the bubble finds that copy in that turn.
   */
  markDefaultSent(questionId: string, activationId: string, line: string): void {
    this.run("UPDATE bot_questions SET answer_json = json_set(answer_json, '$.sent', json_object('activationId', ?, 'line', ?)) WHERE id = ? AND status = 'defaulted'", activationId, line, questionId)
  }

  /** The questions the owner's message `messageId` answered, in the order they were asked. */
  questionsAnsweredBy(botId: string, messageId: string): BotQuestionRow[] {
    return this.all('SELECT * FROM bot_questions WHERE bot_id = ? AND answer_message = ? ORDER BY created_at, rowid', botId, messageId).map(questionOf)
  }

  /** Every message about a question: its bubble, and the owner's message that answered it. */
  /**
   * The bot rows that show a question: its bubble (`bot_questions.message_id`, which a reply that asked several shares, its
   * `question_id` naming only the first), its nudges, and the owner's answer.
   */
  messagesForQuestion(questionId: string): BotMessageRow[] {
    return this.all('SELECT * FROM bot_messages WHERE question_id = ? OR id = (SELECT message_id FROM bot_questions WHERE id = ?) ORDER BY seq', questionId, questionId).map((row) => this.messageOf(row))
  }

  /**
   * Compare-and-set of a question to `answered` from `from` (open), with the owner's message that answered it (none for
   * a Skip); false when it was not (answered meanwhile, moved on, or withdrawn).
   */
  answerQuestion(id: string, answer: BotQuestionAnswer, messageId: string | null, from: readonly BotQuestionStatus[] = ['open']): boolean {
    const marks = from.map(() => '?').join(', ')
    return this.run(`UPDATE bot_questions SET status = 'answered', answer_json = ?, answer_message = ?, answered_at = ?, next_at = NULL WHERE id = ? AND status IN (${marks})`,
      JSON.stringify(answer), messageId, this.now(), id, ...from) > 0
  }

  /**
   * Where the owner last wrote in a bot's chat past its questions: the `seq` of their newest message there that answered
   * none, or 0. What they said and still waits (`holdSpoken`) is not counted: nothing has read it.
   */
  ownerWrotePastSeq(botId: string): number {
    const waiting = this.spokenWaits(botId).map((wait) => wait.activationId)
    return num(this.get(`SELECT MAX(seq) AS seq FROM bot_messages WHERE bot_id = ? AND author = 'owner' AND question_id IS NULL
      AND (activation_id IS NULL OR activation_id NOT IN (${waiting.map(() => '?').join(', ')}))`, botId, ...waiting)?.seq) ?? 0
  }

  /** Whether this database holds the memory store's tables: absent where bots run without memory. */
  private hasMemoryState(): boolean {
    return this.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'bot_memory_state'") !== undefined
  }

  /**
   * Words the owner said while a question of the bot's was open (`mayAnswerCard`): kept as their message, for turn
   * `activationId`, which is queued only once the question is gone (`BotChatService.releaseSpoken`).
   */
  holdSpoken(botId: string, wait: BotSpokenWait): void {
    this.run('INSERT INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?) ON CONFLICT(bot_id, key) DO UPDATE SET value = excluded.value',
      botId, `${SPOKEN_WAIT_KEY}${wait.activationId}`, JSON.stringify(wait))
  }

  /** What was said to `botId` and still waits (`holdSpoken`), oldest first. */
  spokenWaits(botId: string): BotSpokenWait[] {
    if (!this.hasMemoryState()) return []
    return this.all("SELECT value FROM bot_memory_state WHERE bot_id = ? AND key >= 'spoken-wait:' AND key < 'spoken-wait;' ORDER BY rowid", botId)
      .map((row) => JSON.parse(row.value as string) as BotSpokenWait)
  }

  /** The bots something said still waits at, for the first look after a start. */
  botsWithSpokenWaits(): string[] {
    if (!this.hasMemoryState()) return []
    return this.all("SELECT DISTINCT bot_id FROM bot_memory_state WHERE key >= 'spoken-wait:' AND key < 'spoken-wait;'").map((row) => row.bot_id as string)
  }

  /** Whether turn `activationId` of `botId` is one that something said still waits for. */
  spokenWaitsFor(botId: string, activationId: string): boolean {
    return this.hasMemoryState() && this.get('SELECT 1 FROM bot_memory_state WHERE bot_id = ? AND key = ?', botId, `${SPOKEN_WAIT_KEY}${activationId}`) !== undefined
  }

  /** It waits no more: its turn is queued, or its messages are gone. Without `activationId`: everything said to the bot. */
  dropSpokenWaits(botId: string, activationId?: string): void {
    if (!this.hasMemoryState()) return
    if (activationId !== undefined) this.run('DELETE FROM bot_memory_state WHERE bot_id = ? AND key = ?', botId, `${SPOKEN_WAIT_KEY}${activationId}`)
    else this.run("DELETE FROM bot_memory_state WHERE bot_id = ? AND key >= 'spoken-wait:' AND key < 'spoken-wait;'", botId)
  }

  /** An activation's questions it never posted are withdrawn (it ended without a reply, or stopped at a wall). */
  withdrawUnpostedQuestions(activationId: string): number {
    return this.run("UPDATE bot_questions SET status = 'withdrawn', answered_at = ?, next_at = NULL WHERE activation_id = ? AND status = 'open' AND message_id IS NULL", this.now(), activationId)
  }

  /**
   * The bot takes back its own open question (`question_withdraw`, issue #1446): compare-and-set on the question, the bot
   * and the activation that asked it, so no other bot's or other work's question is touched, and an answer that came
   * first is kept. Read at once: it is not one the owner forgot, and no continuation says to ask it again. False when it
   * was not this caller's open question. The engine names the activation that asked (`BotEngine.withdrawQuestion`), after
   * deciding that this caller may.
   */
  withdrawOwnQuestion(id: string, botId: string, activationId: string): boolean {
    const at = this.now()
    return this.run("UPDATE bot_questions SET status = 'withdrawn', answered_at = ?, read_at = ?, next_at = NULL WHERE id = ? AND bot_id = ? AND activation_id = ? AND status = 'open'",
      at, at, id, botId, activationId) > 0
  }

  /** Every open or moved-on question of a bot is withdrawn (it was deleted). */
  withdrawQuestions(botId: string): number {
    return this.run("UPDATE bot_questions SET status = 'withdrawn', answered_at = ?, next_at = NULL WHERE bot_id = ? AND status IN ('open', 'moved_on')", this.now(), botId)
  }

  /**
   * Questions a chat turn asked and then stopped at a wall before showing (withdrawn, no bubble), that no continuation
   * told it of yet: the next one says to ask again.
   */
  questionsToAskAgain(activationId: string): BotQuestionRow[] {
    return this.all("SELECT * FROM bot_questions WHERE activation_id = ? AND lane = 'chat' AND status = 'withdrawn' AND message_id IS NULL AND read_at IS NULL ORDER BY created_at, rowid", activationId).map(questionOf)
  }

  /** A continuation told the turn about these questions. */
  /** Questions whose answer the work never read after all (a note it did not take): unread again, so it carries them. */
  markQuestionsUnread(ids: readonly string[]): void {
    for (const id of ids) this.run('UPDATE bot_questions SET read_at = NULL WHERE id = ?', id)
  }

  markQuestionsRead(ids: readonly string[]): void {
    const at = this.now()
    for (const id of ids) this.run('UPDATE bot_questions SET read_at = ? WHERE id = ? AND read_at IS NULL', at, id)
  }

  /** Open questions no reply will ever carry: never posted, of an activation that ended (Mousse stopped in between). */
  withdrawStrandedQuestions(): number {
    return this.run(`UPDATE bot_questions SET status = 'withdrawn', answered_at = ?, next_at = NULL WHERE status = 'open' AND message_id IS NULL
      AND activation_id IN (SELECT id FROM bot_activations WHERE status IN ('done', 'failed', 'cancelled'))`, this.now())
  }

  /** Work ended: the question it still waited on is withdrawn (its bubble then says it is no longer needed). */
  withdrawWorkQuestions(activationId: string): number {
    return this.run("UPDATE bot_questions SET status = 'withdrawn', answered_at = ?, next_at = NULL WHERE activation_id = ? AND lane = 'run' AND status = 'open'", this.now(), activationId)
  }

  /**
   * The question work asked and has not carried on from yet: open, or answered (by the owner, or with its default) with
   * the answer not yet sent to it (`read_at`). Work may ask several (issue #1363): an open one it waits on comes first,
   * then any other open one, then the newest answered one, so work never goes on while a question it waits on is open.
   */
  workQuestion(activationId: string): BotQuestionRow | undefined {
    const row = this.get(`SELECT * FROM bot_questions WHERE activation_id = ? AND lane = 'run' AND read_at IS NULL AND status IN ('open', 'answered', 'defaulted')
      ORDER BY CASE WHEN status = 'open' AND json_extract(spec_json, '$.wait') IS NOT 0 THEN 0 WHEN status = 'open' THEN 1 ELSE 2 END, created_at DESC, rowid DESC LIMIT 1`, activationId)
    return row ? questionOf(row) : undefined
  }

  /** Whether work still has a question open, whose answer it has not had (it waits for every one before it goes on). */
  workQuestionOpen(activationId: string): boolean {
    return Boolean(this.get("SELECT 1 FROM bot_questions WHERE activation_id = ? AND lane = 'run' AND status = 'open' LIMIT 1", activationId))
  }

  /**
   * A question work asked that the owner forgot before the work carried on with it (Forget withdrew it, unread): the work
   * has nothing to go on with. Only Forget withdraws a question of work that has not ended.
   */
  forgottenWorkQuestion(activationId: string): BotQuestionRow | undefined {
    const row = this.get("SELECT * FROM bot_questions WHERE activation_id = ? AND lane = 'run' AND status = 'withdrawn' AND read_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1", activationId)
    return row ? questionOf(row) : undefined
  }

  /**
   * Work's answered question went out with dispatch `n`, as `line` in its prompt: read once, and the line kept with the
   * answer, so a forget finds that copy by the question, not by its words (`answer_json.sent`). With read=false,
   * only the copy is recorded here; the carrying dispatch start marks it read.
   */
  markAnswerSent(questionId: string, n: number, line: string, read = true): void {
    this.run("UPDATE bot_questions SET read_at = CASE WHEN ? THEN ? ELSE read_at END, answer_json = json_set(answer_json, '$.sent', json_object('n', ?, 'line', ?)) WHERE id = ? AND read_at IS NULL", read ? 1 : 0, this.now(), n, line, questionId)
  }

  /**
   * The bot's questions that work waits on now (the work is `blocked` with `question`), and the ones running work asked
   * without waiting (`wait: false`, issue #1372), still open: each needs the owner's answer. Oldest first.
   */
  waitingQuestions(botId: string): BotQuestionRow[] {
    return this.all(`SELECT q.* FROM bot_questions q JOIN bot_activations a ON a.id = q.activation_id WHERE q.bot_id = ? AND q.lane = 'run'
      AND q.status = 'open' AND q.message_id IS NOT NULL AND ((a.status = 'blocked' AND a.end_reason = 'question')
        OR (a.status = 'running' AND json_extract(q.spec_json, '$.wait') = 0)) ORDER BY q.created_at, q.rowid`, botId).map(questionOf)
  }

  /**
   * Work that waits on its question goes on once the run lane is free (`question` to `question_answered`), in the
   * caller's transaction; false when it does not wait on one now (it is still ending its turn, or it ended).
   */
  wakeWork(activationId: string): boolean {
    return this.run("UPDATE bot_activations SET end_reason = 'question_answered' WHERE id = ? AND status = 'blocked' AND end_reason = 'question'", activationId) > 0
  }

  // -- Reminders (bot_reminders, v6): a bot's one-off times; repeating ones are schedules in the shared store --------

  insertReminder(row: Omit<BotReminderRow, 'workId' | 'status' | 'deliveredAt' | 'messageId' | 'activationId' | 'wake' | 'event' | 'fired' | 'chain' | 'exchange' | 'snoozedFrom' | 'ownerSet' | 'ownerBegan' | 'webhookRooted'> & Partial<Pick<BotReminderRow, 'wake' | 'event' | 'chain' | 'exchange' | 'ownerSet' | 'ownerBegan' | 'webhookRooted' | 'snoozedFrom' | 'workId'>>): void {
    this.run(
      "INSERT INTO bot_reminders(id, bot_id, due_at, text, work_title, work_brief, reply_to, created_at, status, wake, event_json, chain, exchange, owner_set, owner_began, webhook_rooted, snoozed_from, work_id, starter) VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      row.id, row.botId, row.dueAt, row.text, row.work?.title ?? null, row.work?.brief ?? null, row.replyTo, row.createdAt,
      row.wake ? 1 : 0, row.event ? JSON.stringify(row.event) : null, row.chain ?? 0, row.exchange ?? 0, row.ownerSet == null ? null : row.ownerSet ? 1 : 0, row.ownerBegan ? 1 : 0, row.webhookRooted ? 1 : 0, row.snoozedFrom ?? null, row.workId ?? null,
      row.starter
    )
  }

  /** Latest wait, retained after delivery until its continuation is dispatched. */
  workWait(workId: string): BotReminderRow | undefined {
    const row = this.get('SELECT * FROM bot_reminders WHERE work_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1', workId)
    return row ? reminderOf(row) : undefined
  }

  /** Delivery is not telling: only model output or completion of a carrying dispatch consumes it. */
  unreadWorkWaits(workId: string): BotReminderRow[] {
    return this.all(`SELECT r.* FROM bot_reminders r WHERE r.work_id = ? AND r.status = 'delivered'
      AND NOT EXISTS (SELECT 1 FROM bot_dispatches d, json_each(d.prompt_json, '$.workWaitIds') told
        WHERE d.activation_id = r.work_id AND ${WORK_TOLD} AND told.value = r.id)
      ORDER BY r.due_at, r.rowid`, workId).map(reminderOf)
  }

  /** Model output or completion consumes an outcome. Continuation admission restores running before this read; inactive terminal work has nobody to tell. */
  unreadWorkActions(workId: string): ActionRow[] {
    return this.all(`SELECT a.* FROM bot_actions a WHERE a.kind = 'mcp' AND a.activation_id = ? AND a.status NOT IN ('open', 'approved', 'running')
      AND EXISTS (SELECT 1 FROM bot_activations w WHERE w.id = a.activation_id AND w.status NOT IN ('done', 'failed', 'cancelled'))
      AND NOT EXISTS (SELECT 1 FROM bot_dispatches d, json_each(d.prompt_json, '$.workActionIds') told
        WHERE d.activation_id = a.activation_id AND ${WORK_TOLD} AND told.value = a.id)
      ORDER BY COALESCE(a.ran_at, a.answered_at, a.created_at), a.rowid`, workId) as unknown as ActionRow[]
  }

  pruneWorkRefusals(): void {
    const prefix = 'cursor:action-refusal:'
    if (!this.get('SELECT 1 FROM bot_memory_state WHERE substr(key, 1, ?) = ? LIMIT 1', prefix.length, prefix)) return
    this.run(`DELETE FROM bot_memory_state AS s WHERE substr(s.key, 1, ?) = ? AND NOT EXISTS (
      SELECT 1 FROM bot_activations a WHERE a.bot_id = s.bot_id AND a.status NOT IN ('done', 'failed', 'cancelled')
      AND substr(s.key, 1, length(? || a.id || ':')) = ? || a.id || ':')`, prefix.length, prefix, prefix, prefix)
  }

  recordWorkRefusal(workId: string, botId: string, id: string, text: string): void {
    this.run('INSERT OR IGNORE INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)', botId,
      `cursor:action-refusal:${workId}:${id}`, JSON.stringify({ at: this.now(), text }))
  }

  /** Mousse updates are neither owner notes nor a reason to start another turn. */
  unreadWorkRefusals(workId: string): Array<{ id: string; at: string; text: string }> {
    const prefix = `cursor:action-refusal:${workId}:`
    return this.all(`SELECT s.key, s.value FROM bot_memory_state s WHERE substr(s.key, 1, ?) = ?
      AND NOT EXISTS (SELECT 1 FROM bot_dispatches d, json_each(d.prompt_json, '$.workRefusalIds') told
        WHERE d.activation_id = ? AND ${WORK_TOLD} AND told.value = s.key) ORDER BY s.rowid`, prefix.length, prefix, workId)
      .map(row => ({ id: String(row.key), ...JSON.parse(String(row.value)) as { at: string; text: string } }))
  }

  /** Confirmation controls replay only; existing carried/read markers are not changed here. */
  confirmWorkDelivery(activationId: string, n: number, why: 'output' | 'completed'): void {
    const needsConfirmation = (dispatch: BotDispatchRow | undefined): boolean => Boolean(dispatch && dispatch.startedAt !== null &&
      dispatch.prompt.workTold !== 'output' && dispatch.prompt.workTold !== 'completed' && hasWorkUpdates(dispatch.prompt))
    // A chat turn or empty continuation costs a read, never BEGIN IMMEDIATE on its first output.
    if (!needsConfirmation(this.dispatch(activationId, n))) return
    this.db.transaction(() => {
      if (!needsConfirmation(this.dispatch(activationId, n))) return
      this.run("UPDATE bot_dispatches SET prompt_json = json_set(prompt_json, '$.workTold', ?) WHERE activation_id = ? AND n = ?", why, activationId, n)
      for (const id of this.dispatch(activationId, n)?.prompt.workRefusalIds ?? []) this.run('DELETE FROM bot_memory_state WHERE key = ?', id)
    })
  }

  /** Pending or carried-but-unconfirmed additions, used only to build the next work prompt. */
  unreadWorkAnswers(activationId: string): BotEscalationRow[] {
    return this.all(`SELECT * FROM bot_escalations WHERE activation_id = ? AND mode = 'wall'
      AND status IN ('allowed_bot', 'allowed_once', 'denied') AND (applied_at IS NULL OR (${unconfirmedDelivery('bot_escalations', 'answers')}))
      ORDER BY created_at, rowid`, activationId).map(escalationOf)
  }
  /**
   * Work's answered questions whose answers it has not had yet, oldest first: unread, or carried by a dispatch that never
   * confirmed it told the model (`workDelivery.questions`, or an older build's single `question`).
   */
  unreadWorkQuestions(activationId: string): BotQuestionRow[] {
    return this.all(`SELECT * FROM bot_questions WHERE activation_id = ? AND lane = 'run'
      AND status IN ('answered', 'defaulted') AND (read_at IS NULL OR (${unconfirmedDelivery('bot_questions', 'question', 'questions')}))
      ORDER BY created_at, rowid`, activationId).map(questionOf)
  }
  /** Notes in a started prompt may have reached the model even without confirmed output. */
  carriedWorkNoteIds(activationId: string): Set<number> {
    return new Set(this.all(`SELECT DISTINCT item.value AS id FROM bot_dispatches d,
      json_each(d.prompt_json, '$.workDelivery.notes') item
      WHERE d.activation_id = ? AND d.started_at IS NOT NULL`, activationId).map(row => num(row.id)!))
  }
  unreadWorkNotes(activationId: string): ReturnType<BotStore['pendingWorkNotes']> {
    return this.all(`SELECT id, text, at, from_message FROM bot_work_notes WHERE activation_id = ?
      AND (applied_at IS NULL OR (${unconfirmedDelivery('bot_work_notes', 'notes')})) ORDER BY id`, activationId)
      .map(row => ({ id: num(row.id)!, text: row.text as string, at: row.at as string, fromMessage: str(row.from_message) }))
  }

  /** A message or wake the bot sent past its chain's limit, kept for the owner's answer (`bot_chain_holds`). */
  holdChainStep(botId: string, kind: BotChainHoldKind, payload: unknown, holdId = `bhold_${randomUUID()}`): BotChainHold {
    const hold: BotChainHold = { holdId, botId, kind, payload, status: 'held', createdAt: this.now() }
    this.run("INSERT INTO bot_chain_holds(hold_id, bot_id, kind, payload_json, status, created_at) VALUES(?, ?, ?, ?, 'held', ?)", hold.holdId, botId, kind, JSON.stringify(payload), hold.createdAt)
    return hold
  }

  /** One held step by id, whatever became of it. */
  chainHold(holdId: string): BotChainHold | undefined {
    const row = this.get('SELECT * FROM bot_chain_holds WHERE hold_id = ?', holdId)
    return row ? chainHoldOf(row) : undefined
  }

  /** What the bot holds for its owner now, oldest first. */
  heldChainSteps(botId: string): BotChainHold[] {
    return this.all("SELECT * FROM bot_chain_holds WHERE bot_id = ? AND status = 'held' ORDER BY created_at, rowid", botId).map(chainHoldOf)
  }

  /** Replaces what a step still held keeps for Continue; false when it is not held any more. */
  updateHeldChainStep(holdId: string, payload: unknown): boolean {
    return this.run("UPDATE bot_chain_holds SET payload_json = ? WHERE hold_id = ? AND status = 'held'", JSON.stringify(payload), holdId) > 0
  }

  /** The held message a repeat under `messageId` joined (its payload's `joined`), whatever became of it since. */
  chainHoldJoinedBy(botId: string, messageId: string): BotChainHold | undefined {
    const row = this.get(`SELECT h.* FROM bot_chain_holds h WHERE h.bot_id = ? AND h.kind = 'message'
      AND EXISTS (SELECT 1 FROM json_each(h.payload_json, '$.joined') j WHERE j.value = ?)`, botId, messageId)
    return row ? chainHoldOf(row) : undefined
  }

  /** Moves a held step to its end; false when it had already left `held` (sent, stopped or failed before). */
  settleChainHold(holdId: string, status: Exclude<BotChainHoldStatus, 'held'>, reason?: string): boolean {
    return this.run("UPDATE bot_chain_holds SET status = ?, reason = ?, settled_at = ? WHERE hold_id = ? AND status = 'held'", status, reason ?? null, this.now(), holdId) > 0
  }

  /** Removes everything the bot held for its owner, and its latest Continue (a reset, a delete, the purge). */
  dropChainHolds(botId: string): void {
    this.run('DELETE FROM bot_chain_holds WHERE bot_id = ?', botId)
    this.run('DELETE FROM bot_memory_state WHERE bot_id = ? AND key = ?', botId, 'chain-renewed')
  }

  /** The owner's Continue gives the bot's chain a new budget from here, as their own message would (`chainBudgetFrom`). */
  renewChainBudget(botId: string): void {
    const seq = num(this.get('SELECT MAX(seq) AS seq FROM bot_messages')?.seq) ?? 0
    this.run('INSERT OR REPLACE INTO bot_memory_state(bot_id, key, value) VALUES(?, ?, ?)', botId, 'chain-renewed', JSON.stringify({ seq, at: this.now() }))
  }

  /**
   * Where the bot's chain limits count from: the owner's newest message, or the owner's latest Continue when that came
   * later (`seq` orders chat rows; `at` is a time, for the wakes it compares).
   */
  chainBudgetFrom(botId: string): { seq: number; at: string } {
    const owner = { seq: this.ownerLastWroteSeq(botId), at: this.ownerLastWroteAt(botId) }
    const value = this.get('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?', botId, 'chain-renewed')?.value
    if (typeof value !== 'string') return owner
    try {
      const renewed = JSON.parse(value) as { seq?: unknown; at?: unknown }
      return {
        seq: typeof renewed.seq === 'number' && renewed.seq > owner.seq ? renewed.seq : owner.seq,
        at: typeof renewed.at === 'string' && renewed.at > owner.at ? renewed.at : owner.at
      }
    } catch {
      return owner
    }
  }

  /** When the owner last wrote to a bot (their newest message in its chat), or '' when they never have. */
  ownerLastWroteAt(botId: string): string {
    return str(this.get("SELECT MAX(at) AS at FROM bot_messages WHERE bot_id = ? AND author = 'owner'", botId)?.at) ?? ''
  }

  /**
   * Where the owner last wrote to a bot: the `seq` of their newest message in its chat, or 0 when they never have. `seq`
   * orders every chat's rows together, so what came after it is known even within one millisecond.
   */
  ownerLastWroteSeq(botId: string): number {
    return num(this.get("SELECT MAX(seq) AS seq FROM bot_messages WHERE bot_id = ? AND author = 'owner'", botId)?.seq) ?? 0
  }

  /**
   * Whether the owner wrote to a bot (a message, or a tapped answer) after they said Not now to `ask`: their newest row
   * comes after the one they had written last then (`answerEscalation`). An ask denied by an older build kept no row, so
   * its answer's time is compared instead. The repeat guard for asks (issue #1363).
   */
  ownerWroteSinceDenial(ask: Pick<BotEscalationRow, 'id' | 'botId' | 'answeredAt'>): boolean {
    const last = this.ownerLastWroteSeq(ask.botId)
    const kept = this.denialOf(ask)
    if (kept) return last > kept.seq
    return Boolean(ask.answeredAt && this.get("SELECT 1 FROM bot_messages WHERE bot_id = ? AND author = 'owner' AND seq = ? AND at > ?", ask.botId, last, ask.answeredAt))
  }

  /**
   * What a Not now to `ask` kept (`answerEscalation`): the `seq` of the owner's newest row then, the digest of the
   * grant it was said under (absent: kept by a build that wrote only the `seq`), and the key of what that grant gave
   * (absent: kept before it was written). Undefined when it kept nothing.
   */
  denialOf(ask: Pick<BotEscalationRow, 'id' | 'botId'>): { seq: number; grant?: string; given?: string } | undefined {
    const value = this.get('SELECT value FROM bot_memory_state WHERE bot_id = ? AND key = ?', ask.botId, `ask-denied:${ask.id}`)?.value
    if (typeof value !== 'string') return undefined
    try {
      const kept = JSON.parse(value) as unknown
      if (typeof kept === 'number') return { seq: kept }
      if (kept && typeof kept === 'object' && typeof (kept as { seq?: unknown }).seq === 'number')
        return {
          seq: (kept as { seq: number }).seq,
          ...(typeof (kept as { grant?: unknown }).grant === 'string' ? { grant: (kept as { grant: string }).grant } : {}),
          ...(typeof (kept as { given?: unknown }).given === 'string' ? { given: (kept as { given: string }).given } : {})
        }
    } catch { /* unreadable: kept nothing */ }
    return undefined
  }

  /** How many chat rows activation `activationId` left whose id starts with `prefix` (offers of one turn). */
  countMessagesWithPrefix(activationId: string, prefix: string): number {
    return num(this.get('SELECT COUNT(*) AS n FROM bot_messages WHERE activation_id = ? AND substr(id, 1, ?) = ?', activationId, prefix.length, prefix)?.n) ?? 0
  }

  /**
   * How many receipts kept under `owner` (`bot_memory_state` rows whose value says `at`) were kept at or after `since`
   * (ISO): the offered messages this computer kept in the last hour, whether their chat rows are still there or not.
   */
  countReceiptsSince(owner: string, since: string): number {
    return num(this.get("SELECT COUNT(*) AS n FROM bot_memory_state WHERE bot_id = ? AND json_extract(value, '$.at') >= ?", owner, since)?.n) ?? 0
  }

  /**
   * Bot `botId`'s newest chat rows whose id starts with `prefix`, written at or after `since` (ISO), at most `limit`.
   * Read by the id's own index (`+bot_id` keeps the planner off the bot's): only rows with that prefix are looked at,
   * so a long chat with none costs nothing.
   */
  recentRowsWithPrefix(botId: string, prefix: string, since: string, limit: number): BotMessageRow[] {
    const end = prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)
    return this.all('SELECT * FROM bot_messages WHERE id >= ? AND id < ? AND +bot_id = ? AND at >= ? ORDER BY seq DESC LIMIT ?', prefix, end, botId, since, limit).map((row) => this.messageOf(row))
  }

  /** How many of bot `botId`'s chat rows whose id starts with `prefix` came after row `afterSeq`. */
  chatRowsAfter(botId: string, prefix: string, afterSeq: number, sinceAt = ''): number {
    return num(this.get('SELECT COUNT(*) AS n FROM bot_messages WHERE bot_id = ? AND substr(id, 1, ?) = ? AND seq > ? AND at >= ?', botId, prefix.length, prefix, afterSeq, sinceAt)?.n) ?? 0
  }

  /**
   * Whether bot `botId`'s chat got a message from another bot reading exactly `text` (`botMessageRowText`: the sender's
   * name and the message) after row `afterSeq` (loop detection).
   */
  botMessageRowAfter(botId: string, text: string, afterSeq: number, sinceAt = ''): boolean {
    return this.get("SELECT 1 AS hit FROM bot_messages WHERE bot_id = ? AND substr(id, 1, 10) = 'bm_botmsg_' AND text = ? AND seq > ? AND at >= ? LIMIT 1", botId, text, afterSeq, sinceAt) !== undefined
  }

  /**
   * Whether bot `botId`'s chat got a message from another bot reading exactly `text` at or after `at` (ISO): the repeat
   * guard for a message from a bot of another computer, whose owner's last word is a time there.
   */
  botMessageRowSince(botId: string, text: string, at: string): boolean {
    return this.get("SELECT 1 AS hit FROM bot_messages WHERE bot_id = ? AND substr(id, 1, 10) = 'bm_botmsg_' AND text = ? AND at >= ? LIMIT 1", botId, text, at) !== undefined
  }

  /** Every bot's waiting wakes on an event that has not happened yet, oldest first. */
  waitingEventWakes(): BotReminderRow[] {
    return this.all("SELECT * FROM bot_reminders WHERE status = 'waiting' AND wake = 1 AND event_json IS NOT NULL AND fired_json IS NULL ORDER BY created_at, id").map(reminderOf)
  }

  /**
   * A waiting wake's event happened (or it ended without it): kept with the wake, which is now due at `dueAt`. False when
   * it was no longer waiting, or had fired already.
   */
  fireWake(id: string, fired: BotWakeFired, dueAt: string): boolean {
    return this.run("UPDATE bot_reminders SET fired_json = ?, due_at = ? WHERE id = ? AND status = 'waiting' AND wake = 1 AND fired_json IS NULL", JSON.stringify(fired), dueAt, id) > 0
  }

  /**
   * A waiting wake on an event that has not happened yet now waits on `event`, until `dueAt`: a background command the
   * runner kept, starting once the owner let it through. False when it no longer waits, or its event happened.
   */
  rearmWake(id: string, event: BotWakeEvent, dueAt: string): boolean {
    return this.run("UPDATE bot_reminders SET event_json = ?, due_at = ? WHERE id = ? AND status = 'waiting' AND wake = 1 AND fired_json IS NULL", JSON.stringify(event), dueAt, id) > 0
  }

  quoteContextForgotten(botId: string, messageId: string): boolean {
    return !!this.get('SELECT 1 FROM bot_memory_state WHERE bot_id = ? AND key = ?', botId, `quote-private:${messageId}`)
  }

  messageForgotten(botId: string, messageId: string): boolean {
    return !!this.get('SELECT 1 FROM bot_journal WHERE bot_id = ? AND source_key = ? AND redacted_at IS NOT NULL', botId, `bm:${messageId}`)
  }

  reminderForMessage(botId: string, messageId: string): BotReminderRow | undefined {
    const row = this.get('SELECT * FROM bot_reminders WHERE bot_id = ? AND message_id = ?', botId, messageId)
    return row ? reminderOf(row) : undefined
  }

  snoozedCopy(botId: string, reminderId: string): BotReminderRow | undefined {
    const row = this.get("SELECT * FROM bot_reminders WHERE bot_id = ? AND snoozed_from = ? AND status != 'cancelled' LIMIT 1", botId, reminderId)
    return row ? reminderOf(row) : undefined
  }

  reminder(id: string): BotReminderRow | undefined {
    const row = this.get('SELECT * FROM bot_reminders WHERE id = ?', id)
    return row ? reminderOf(row) : undefined
  }

  /** Finished commands from the same turn whose output has yet to be shown on a reply. */
  unreportedWatcherResults(botId: string, startedBy: string): BotReminderRow[] {
    return this.all(`SELECT * FROM bot_reminders
      WHERE bot_id = ? AND wake = 1 AND fired_json IS NOT NULL
        AND status IN ('waiting', 'delivered') AND json_extract(event_json, '$.startedBy') = ?
        AND json_extract(event_json, '$.resultMessageId') IS NULL
      ORDER BY created_at, rowid`, botId, startedBy).map(reminderOf)
  }

  /** Give each result to one visible reply. A waiting wake keeps this link when it is delivered. */
  attachWatcherResult(id: string, messageId: string): void {
    this.run("UPDATE bot_reminders SET event_json = json_set(event_json, '$.resultMessageId', ?) WHERE id = ? AND json_extract(event_json, '$.resultMessageId') IS NULL", messageId, id)
  }

  /** A bot's reminders still to come, soonest first. */
  waitingReminders(botId: string): BotReminderRow[] {
    return this.all("SELECT * FROM bot_reminders WHERE bot_id = ? AND status = 'waiting' ORDER BY due_at GLOB '+*', due_at, id", botId).map(reminderOf)
  }

  /** Every bot's reminders due at or before `at`, oldest first. */
  dueReminders(at: string): BotReminderRow[] {
    // ISO timestamps with years above 9999 start with '+'. Sort them after four-digit years.
    // Wait for work to park. Keep orphaned and ended work eligible so delivery can cancel its reminder.
    return this.all(`SELECT r.* FROM bot_reminders r WHERE r.status = 'waiting' AND (r.due_at GLOB '+*', r.due_at) <= (?, ?)
      AND NOT EXISTS (SELECT 1 FROM bot_activations a WHERE a.id = r.work_id
        AND a.status NOT IN ('done', 'failed', 'cancelled') AND (a.status != 'blocked' OR a.end_reason IS NOT 'waiting'))
      ORDER BY r.due_at GLOB '+*', r.due_at, r.id`, Number(at.startsWith('+')), at).map(reminderOf)
  }

  /** The soonest reminder still to come, of any bot. */
  nextReminder(botId?: string): BotReminderRow | undefined {
    return this.nextReminders(botId, 1)[0]
  }

  /** The `limit` soonest reminders still to come, of any bot, soonest first. */
  nextReminders(botId: string | undefined, limit: number): BotReminderRow[] {
    return this.all(`SELECT * FROM bot_reminders WHERE status = 'waiting'
      AND bot_id IN (SELECT bot_id FROM bot_registry WHERE deleted_at IS NULL)
      AND (work_id IS NULL OR EXISTS (SELECT 1 FROM bot_activations a WHERE a.id = work_id AND a.status = 'blocked' AND a.end_reason = 'waiting'))
      ${botId === undefined ? '' : 'AND bot_id = ?'} ORDER BY due_at GLOB '+*', due_at, id LIMIT ?`, ...(botId === undefined ? [] : [botId]), limit).map(reminderOf)
  }

  /** A cancelled reminder waits again (the owner's Undo on its row): only one still cancelled. */
  restoreReminder(id: string): boolean {
    return this.run("UPDATE bot_reminders SET status = 'waiting', delivered_at = NULL WHERE id = ? AND status = 'cancelled'", id) > 0
  }

  /** Moves a waiting reminder on; false when it was not waiting (delivered or cancelled meanwhile). */
  settleReminder(id: string, status: 'delivered' | 'cancelled', result: { messageId?: string; activationId?: string } = {}): boolean {
    return this.run(
      "UPDATE bot_reminders SET status = ?, delivered_at = ?, message_id = ?, activation_id = ? WHERE id = ? AND status = 'waiting'",
      status, this.now(), result.messageId ?? null, result.activationId ?? null, id
    ) > 0
  }

  // -- Notes to work (bot_work_notes, v6): what the owner added while a piece of work ran -------------------------

  /** `fromMessage`: the owner's message the note came from, so forgetting that message removes the note too. */
  addWorkNote(activationId: string, botId: string, text: string, fromMessage?: string): void {
    this.run('INSERT INTO bot_work_notes(activation_id, bot_id, text, at, from_message) VALUES(?, ?, ?, ?, ?)', activationId, botId, text, this.now(), fromMessage ?? null)
  }

  /** The notes a piece of work has not been given yet, oldest first. */
  pendingWorkNotes(activationId: string): Array<{ id: number; text: string; at: string; fromMessage: string | null }> {
    return this.all('SELECT id, text, at, from_message FROM bot_work_notes WHERE activation_id = ? AND applied_at IS NULL ORDER BY id', activationId)
      .map((row) => ({ id: num(row.id)!, text: row.text as string, at: row.at as string, fromMessage: str(row.from_message) }))
  }

  /** Marks these notes consumed, inside the caller's transaction. */
  applyWorkNotes(ids: readonly number[]): void {
    const at = this.now()
    for (const id of ids) this.run('UPDATE bot_work_notes SET applied_at = ? WHERE id = ? AND applied_at IS NULL', at, id)
  }

  /** A deleted bot's reminders never fire. */
  cancelReminders(botId: string): number {
    return this.run("UPDATE bot_reminders SET status = 'cancelled', delivered_at = ? WHERE bot_id = ? AND status = 'waiting'", this.now(), botId)
  }

  deleteMessages(botId: string): void {
    this.dropSpokenWaits(botId)
    this.run('DELETE FROM bot_messages WHERE bot_id = ?', botId)
  }

  /** The applets the bot's chat shows, oldest first: those of its newest 200 messages that have any. */
  chatApplets(botId: string): ShownApplet[] {
    return this.all("SELECT attachments_json FROM bot_messages WHERE bot_id = ? AND author = 'bot' AND instr(attachments_json, '\"applet\"') > 0 ORDER BY seq DESC LIMIT 200", botId).reverse()
      .flatMap((row) => json<BotMessageRow['attachments']>(row.attachments_json) ?? [])
      .flatMap(({ applet }) => (applet?.threadId ? [{ threadId: applet.threadId, reference: applet.reference }] : []))
  }

  /** The words, cards and files of the bot's messages that name `part`, as they are stored. */
  wordsNaming(botId: string, part: string): string {
    return this.all("SELECT ifnull(text, '') || char(10) || ifnull(cards_json, '') || char(10) || ifnull(attachments_json, '') AS words FROM bot_messages WHERE bot_id = ? AND instr(words, ?) > 0", botId, part)
      .map((row) => row.words as string).join('\n')
  }

  /** The bot's threads, for the delete and the purge. */
  botThreads(botId: string): Array<{ threadId: string; role: BotThreadKind; activationId: string | null }> {
    return this.all('SELECT * FROM bot_threads WHERE bot_id = ? ORDER BY role, thread_id', botId).map((row) => ({ threadId: row.thread_id as string, role: roleOfRow(row), activationId: str(row.activation_id) }))
  }
}
