# Groups: where a team works

**Status:** agreed with the owner on 25 December 2026, and ready to build. Implementation has started. Section 11 records the foundation chosen for the first proof and what remains untested.

**Who reads this:** whoever is in charge of Groups, called the lead here, and the people and agents who build it with them. It stands on its own. Agents start at section 13 and come back here for the reasons.

**Points marked (default)** were proposed while writing and not discussed one by one. The lead may change them. Everything else was decided with the owner of Mousse. Agents don't reopen decisions; they raise a problem when a decision can't work.

## 1. What we are building

A Group is where a team works, not only where it talks. People and the Group's bots share the same channels. Work is started, followed and finished without leaving the chat. It looks and feels like Slack, on purpose: nobody should have to learn it.

Two uses come first:

1. **A VPS.** One person or a small team runs the Group server on a rented machine, and hosting providers can offer it ready-made.
2. **A business on its own servers**, the way people run Nextcloud, behind the network it already trusts.

**Who comes first:** teams of up to about 20 people. Larger companies come later, and what only they need waits.

The first team is ours: two people and one Group bot that knows the repository, does work, and passes reminders between them.

Four rules shape everything:

- **It is as good as Slack on day one.** There is no smaller first version.
- **It is as useful self-hosted as on Plus.** Plus sells convenience, never features.
- **We make things possible. We don't police them.** No warnings about what people's plans, providers or employers allow, and no limits "for their own good". We say plainly what something does, once, where it is chosen.
- **Get 90% right, and improve the last 10% over time.** Rare trouble such as theft, a hacked account or a lost device gets the simplest answer that works, not a feature of its own. Stricter choices can come later for organizations that need them. Agents add no safeguards, buttons or steps for such cases, and don't ask about them.

## 2. The first release

How messages, finding things, people and work look and behave, and in what order they are built, is decided in [Groups: one design for the whole interface](groups-interface.md).

The first release is complete when all of this works, **on the desktop and on the phone, self-hosted and on Plus, in light and dark.** The only things left for later are optimizations (section 7) and the short list in section 12.

**Groups is in every build of both apps already.** The owner decided on 27 December 2026 ([#4253](https://github.com/mousse-agent/mousse/issues/4253)) to remove the switch that hid it. Finished pieces reach people as they land, and nothing in this list has to be done first. What a person can see and do still depends on their account, their Groups and their channels.

### Messages

- [ ] Appear at once when sent, in order, never twice, also after being offline
- [ ] Time on every message, day separators, "new" line, jump to the latest
- [ ] Reply to a message with its quote, as in the bot chat
- [ ] A side panel of replies under a message, as in Slack, with "also send to channel"
- [ ] Reactions, with the same emoji panel as the bot chat
- [ ] Edit and delete, shown as edited or removed
- [ ] Formatting, code blocks, lists, links with a preview
- [ ] Mention a person, a bot, `@channel` and `@here`, with suggestions while typing
- [ ] Images, videos and files: paste, drop, preview, download
- [ ] Dictation in the message box, and voice messages
- [ ] Pin, save for later, copy, copy link, forward
- [ ] Drafts that follow you to your other devices; send later
- [ ] Mark as unread from a message, "remind me about this", follow or mute the replies under a message

### Channels and people

- [ ] Public and private channels: make, rename, topic, archive, leave, browse
- [ ] Private messages between two people, and small groups of people, read only by those people **(default)**
- [ ] Profile, picture, status, who is online, who is typing
- [ ] Owner, admin and member, with what each may do
- [ ] Mute, and notification settings for each channel; do not disturb
- [ ] Channel sections and starred channels
- [ ] A name for a few people at once, such as `@design`
- [ ] Hand over, rename and delete a Group; the last owner hands over before leaving

### Finding things

- [ ] Search over messages, files and people, with filters
- [ ] Quick switcher from the keyboard
- [ ] One place for mentions, replies and reactions to you
- [ ] Unread counts that are right on every device within a second

### Notifications

- [ ] Desktop and phone, with sender and text, also from a self-hosted server
- [ ] Read on one device clears the others

### Bots and work

- [ ] Add a Group bot in one dialog, on any computer (section 4)
- [ ] Any admin can look after a bot on a Group computer, provider sign-in included
- [ ] It answers in channels, in replies and in a private chat
- [ ] Work threads the channel can open and steer
- [ ] Work on your own machine, with the result in your private chat
- [ ] Thread links shared read only, with control given or asked for by right-click, and from a menu on the phone
- [ ] A work card in the channel that shows progress and asks its questions with buttons
- [ ] Repeating work for the bot, such as every Monday at 9
- [ ] Start your own thread from a discussion, and send its result back
- [ ] Other programs can post in a channel, GitHub ready-made

### Running a server

- [ ] Installed by a prompt, by commands, or by following a guide, with or without Plus
- [ ] Updates itself at a quiet hour and goes back when an update fails; a business can choose the moment
- [ ] Writes to the admins only when they must act: disk filling up, no backup since Tuesday
- [ ] Backup, restore and moving

### The standard for the interface

- **Groups is the same chat, not a copy of it.** The bot chat already has replies, reactions, an emoji panel, files, images, dictation, voice, find, message grouping and motion. Groups uses those same parts. A part that only knows bots is made shared first, then used by both.
- Follow [mousse-ui](../../moostack/skills/mousse-ui/SKILL.md). A person can't tell which of the two chats they are in by its quality.
- Never shown: an ID in place of a name, "Check now", "Refresh", a status page for something that should just happen.
- Problems are said calmly, in one line, with what the person can do. Red is only for loss.
- Every screen opens at once with what the device already has, and works offline for reading and writing.

## 3. What was decided

### Network and hosting

| Decision | Meaning |
|---|---|
| One open server everywhere | A self-hosted server and Plus run the same `mousse-spaces`. |
| Plus is not in the middle | It helps create and find a Group. After that the app talks to the Group's server. If that server refuses or is gone, the app asks Plus again where the Group is. |
| One WebSocket per server | It carries all of a device's Groups there. |
| A Group is its own unit | It lives on one server and can move to another. |
| No artificial limits | A server uses the whole machine it runs on. |
| Retries | Nothing polls while all is well. After a failure or a lost answer the app tries again by itself, with growing pauses, and stops once it is settled. |

**Finding a Group never needs an account.** People on self-hosted servers have none, so the open software can't rely on one. A person's device and a Group computer find a Group the same way, by proving that they are in it:

1. Before a Group moves, everything connected is told the new address.
2. Whoever was off asks the old server, which keeps a signed "moved to" note.
3. If the old server is gone, Plus answers, for Groups it knows. It checks the proof of being in the Group, not a Mousse ID. A company can run the same directory itself, or use a domain name that points to the new server.
4. If there is neither, an admin sends a new link, or pastes the prompt again on a Group computer. Everything already there stays.

The proof is the Group's own signed list of who is in it, also an older copy, because somebody who was off has no newer one. So a removed person could still learn the new address. It gives them nothing: the server refuses them, and they have no keys. The address itself counts only when an admin of the Group signed it, and the app also asks the directory when the old server answers but has stood still.

### Invites

- One link lets in one person. The link is enough; nobody approves the join.
- The sender chooses how long it lasts: 24 hours unless changed, 7 days at most.
- Everyone sees who joined and how, as a small grey line in `general`: "Sam joined with a link from Ana". It pings nobody and doesn't count as unread. Many joins at once fold into one line.
- A link works without a domain name. It carries the server's key fingerprint, and can carry more than one address. **(default)**
- **Older messages** open at once up to the moment the link was made. Newer ones follow as soon as one member's device or the Group's bot is online. The app says "Getting the latest messages". Anything faster would let a stranger or a server do the same.
- A trusted service may let people in by itself. That is the open way in for a company login or a script. It can add a person, visibly, but never gets keys: older messages come from a member's device or the bot, after it has checked the join.

### Identity

**A person is a signed list of devices, not a key.** We call it the ledger. People never see the word.

- Each device makes its own key and never copies it.
- Only a device on the ledger, the recovery code, or a service the person trusts can add an entry. Plus is such a service for everyone who signs in to it.
- The ledger holds no secrets. All the person's devices keep a copy, and so does every Group server they use.
- An entry counts only when both sides signed it: the ledger lists the device, and the device says it belongs to this ledger.
- One ledger per Mousse profile. The app refuses to sign a second one. Two people on one Mac have two profiles, so two ledgers. Pairing two computers never joins two people.
- A device that joined as somebody else by mistake leaves that identity for the right one. Nothing is merged.
- Without Plus, lose every device and the recovery code, and you join as a new person.
- **With Plus, signing in is enough.** No tap on another device, no code, nothing to confirm. Somebody who loses every device signs in again and is still the same person. Older messages come as soon as another device of theirs, somebody in that chat, or the Group's bot is online.
- **Without Plus,** a new device is added by scanning a code on an old one, or with the recovery code.
- **A lost device** is removed from any other device of the person. That is all there is to it.

### Encryption

- End-to-end, always, with no switch.
- New members can read older messages of the channels they are in.
- The server can't search. Search runs on the person's devices, or they ask the Group bot, which has its own copy.
- **Removing somebody** closes the server to them at once. Every device and bot then changes the keys of a channel before it sends anything there. That way it also holds for private channels the admin isn't in.
- A company key that can read messages, visible to everyone, comes later with company login. The foundation leaves room for it.

### Bots

**A Group has its own bots. Personal bots do not join Groups.** Section 14 says why.

- A Group bot has a Group avatar, its own notes, folders and accounts. It runs on the one computer it was set up on and does not move by itself.
- **Added once.** It belongs to the Group, so it shows on everyone's devices.
- **Being in a channel is the permission.** Whoever is in a channel with the bot may use everything that bot can do there.
- It speaks when it is mentioned.
- **What it may do on its own is up to whoever sets it up,** merging and deploying included. The same permission modes as for any other bot apply; Mousse adds no rule of its own for Groups.
- **It runs on whatever its computer is signed in to:** a personal plan, a team plan or an API key. We neither restrict that nor comment on it.
- It keeps notes for each channel, and shared notes for the Group. What it learns in a private channel stays in that channel, and shared notes are never written from one. Anyone in a channel can ask what it remembers and correct it.
- **Files work the same way.** Each channel and private chat has its own working files, sessions and results. A project folder given to several channels is shared by them, and the dialog says so. Moving a file from a private channel elsewhere is something a person of that channel does.
- A personal bot can message a Group bot only when its owner asks for it. The message goes through the owner's private chat with the Group bot, marked as theirs, so the two computers need no pairing and the owner sees all of it. A Group bot can never start such an exchange or ask a personal bot for anything.

**Who controls a bot** depends on whose computer it runs on:

| | A Group computer, such as a VPS | Somebody's own computer, such as Sam's Mac |
|---|---|---|
| Belongs to | The Group. No person is responsible for it | Sam |
| Name, look, instructions, usual model | Any admin | Sam and any admin |
| Provider, accounts, folders, allowed models | Any admin | Sam. They can let the admins do it too, with one switch |
| Restart, update, disconnect the computer | Any admin | Sam |
| Remove the bot from the Group | Any admin | Sam and any admin |
| Pick an allowed model for one thread | Everyone in the channel | Everyone in the channel |

Members can add bots when the Group allows it; admins always can.

**Nobody shares a profile or a login for this.** A Group computer has a Mousse profile of its own that no person uses, and no Mousse ID or Google account is made for it. It is known to the Group by its own key, not as anyone's device.

- Settings of a bot live in the Group, encrypted, like its messages. An admin changes them in the app; the bot's computer hears it, checks that an admin signed it, and follows.
- **Signing in to a provider** works from any admin's app: the bot's computer starts the sign-in, the admin finishes it in their own browser, and the login stays on that computer. A key that is typed in is locked so that only that computer can open it. Admins can replace either, and nobody can read them back.
- Somebody who stops being admin loses all of this at once. The computer fetches the newest list of admins before it follows a change, takes each change once, and checks again when a sign-in is finished. The bot's page shows which account it is signed in with and who did it, so an account of somebody who left can be replaced.
- What this gives is a fixed list of actions. A terminal, the files of that machine and its other profiles are not reachable through a Group. Whoever wants those uses SSH, or pairs it as their own computer, apart from this.
- A Group always has an owner, so a Group computer is never without somebody who can change it.

**A computer people also use**, such as a Mac two partners share, can be a Group computer too. The Group then has its own profile next to theirs, and theirs stay as they are: their Mousse IDs, bots, threads and settings. Profiles on one computer share some things today, so for the Group's profile this holds:

- **Its own sign-ins.** It never uses, changes or signs out the ones the other profiles or the terminal use. Until now every profile got them by itself. That is a bug: a profile shares a sign-in only when a person chose it there. The fix is being built outside this plan, in four pieces, and package 17 waits for them. After it a new profile starts empty, and a bot without a sign-in in its own profile doesn't run.
- **Its own GitHub (default).** That fix leaves GitHub, git passwords and SSH keys to the whole macOS user, so a Group bot there would push as the person whose Mac it is. Package 17 gives the bot its own: its commits and pushes use the account chosen when it was set up, and "Use this computer's GitHub" is a choice, never the start. Without one it can't push.
- **Restart and disconnect touch the Group's profile only.** One Mousse service runs all profiles, so updating Mousse, or restarting all of it, is done by somebody with access to that computer.
- **Folders are allowed by somebody with access to that computer,** in Mousse there or with `mousse-cli`, so over SSH too. Admins choose among the allowed ones from the Group. The bot can't run that command to give itself more.
- **Whatever is done at that computer works from the command line too:** folders, sign-ins, restart, update, disconnect.
- **Setup adds a profile** to the Mousse that is already there. It installs no second one and changes no other profile.

On a machine that nobody else uses, such as a VPS, admins do all of this from the Group.

**Small grey lines** tell the bot's channels what changed, as when somebody renames a chat in WhatsApp:

- "Ana changed Scout's model to Opus"
- "Scout can now use GitHub"
- "Ben signed Scout in to ChatGPT"
- "Scout has 20% of its usage left, back at 18:00". The bot's page always shows the number; the channel hears it when it runs low and when it is used up.

### Where work runs

- **Shared work** runs on the bot's own computer, in a thread everyone in the channel can open.
- **Local work** runs on your computer, in your project, as a normal thread of yours. Only you can ask for it.
- You choose per project, once: shared, mine, or ask me each time. Saying "do it on my machine" in a message wins over the setting.

### Shared threads

- A thread link in a channel shares that one thread, read only, and nothing else of the person's.
- By right-click the owner gives control, or a reader asks for it. The owner approves.
- It opens while the owner's computer is off, from an encrypted copy that computer posted. **(default)**
- **Sharing ends.** The dialog says whether the link shows the thread as it is now or stays live. The owner stops sharing or takes control back at any time. Leaving the channel ends both, also for an instruction that still waits. What somebody already read or downloaded stays with them.

### Open source and Plus

- The features are the same. The one exception is a join link for a verified company domain, which comes after the first release.
- Plus sells convenience: nothing to install, sign in and it works, backups and scaling done for you.
- Someone with time, or with an AI to help, can set up everything themselves for free.
- `mousse-spaces` gets the MIT licence. It has none today.

## 4. The flows

### Making a Group

1. Name it and press Create. It opens at once and can be written in.
2. If the answer is lost, the app finds out by itself. Trying again never makes a second Group.
3. If it truly failed, one calm line says why, with **Try again** and **Remove**. What was written there already stays through every try. **Remove** first offers to keep it.

### Inviting a friend

1. Ana makes a link and picks how long it lasts.
2. Sam opens it. The app shows the Group's name, who invited them, and the server's address. One button: Join.
3. The Group opens with its history (see "Older messages" in section 3). Everyone sees the grey line.
4. A used or expired link says so and names the person to ask for a new one.
5. Wrong person? An admin removes them from the grey line itself, and they get nothing new from that moment.

### Adding a phone, losing a phone

1. The computer shows a code, the phone scans it, and all Groups are there. With Plus, signing in on the phone does the same.
2. A lost phone is removed on any other device. That device tells every Group server, and goes on trying the ones it can't reach.
3. The removed phone can't read anything new. The other devices change nothing, also those that were offline.

### Setup by prompt

**Anything that has to be set up on another machine is handed over as a prompt.** The person copies it, pastes it into any agent on that machine, and the agent does the whole setup. It is done when the machine shows up where the person is waiting.

- Two buttons: **Copy prompt**, and below it **Copy command** for a machine without an agent. Both end in the same place.
- The prompt is complete: what to install, how to connect, how to sign the bot's model in, which folders, starting with the computer, how to check that it works, and what to do when a step fails.
- It holds a one-time code that runs out after an hour. The first computer that uses it keeps it: running it there again goes on where it stopped, also after the hour, and no other computer can use it.
- The dialog shows the name of the computer that connected. The wrong one is removed there with one click.
- The waiting dialog follows along live: "Installing", "Connecting", "Ready". A question only the person can answer, such as signing in to a model, is said there too.
- It is used for a bot's computer, for a self-hosted Group server on a VPS, and for moving a Group to another server.

### Setting up a Group bot

One dialog, whichever computer it is. Nobody adds a computer to a Group first.

1. In the Group: **Add a bot**. Say what it should do. Name and look are suggested.
2. **Where should it run?** The Group's computers come first, then your own with Mousse, also those that are off.
3. **Another computer**, such as a new VPS or an office machine: copy the prompt, paste it there, and watch it appear. It becomes a **Group computer**, unless you choose "only mine". The next bot needs one click, as the computer is already in the list.
4. Choose folders, accounts and channels. The dialog says who can use it: "Everyone in #dev (5 people)".
5. The bot says hello in its channels, and a grey line says who added it.

What follows from it:

- **A Group computer is not one of your devices.** It is not on your ledger and can't open your Groups or private chats. It sees only the channels its bots are in.
- **One machine can serve several Groups.** Each gets a profile of its own there, made by the setup.
- **For a friend's computer, the friend adds the bot.** "Ask Sam to add it" sends them the filled-in dialog.
- **Computer off during setup:** the bot shows "Waiting for Sam's Mac" and starts when it is there.
- **With Plus** it is the same dialog, and your signed-in computers are already in the list. Later Plus can offer "Run it for me" as a paid convenience.
- **The bot's page** always says where it runs, what it can reach and what is left of its usage.
- **Somebody leaves:** bots on a Group computer go on as if nothing happened. Bots on that person's own computer stop, with a grey line. Notes stay with the Group, so a bot can be set up again elsewhere, also when a computer is lost.

### Asking the bot in a channel

1. Mention it. It answers in the replies under the message.
2. A question gets an answer. Real work gets a work thread that everyone in the channel can open and steer.
3. Real work has one **work card** in the channel that updates itself: "Fixing the login, 3 files changed, checks running", with the pull request and a picture of the result. When the bot needs a yes or an answer, the card and the phone show it with buttons. Anyone in the channel may answer; the first answer counts, and the card says whose it was.
4. "Send it to me" puts the answer in the private chat with the bot, and the channel shows only "Sent to Ana". An answer from a private channel goes only to somebody who is in that channel, and is marked with it.
5. **Every request shows where it stands:** waiting, working, done, failed, cancelled. Whoever asked can cancel.
6. **Computer off, or usage used up:** requests wait. Before it starts one, the bot reads the message as it is now, and checks that the person is still in the channel.
7. **The bot is removed:** waiting work is cancelled, running work stops, and nothing more goes out. The channel sees what was already done.

### Work on your own machine

1. Sam writes "build this on my machine", in a channel or in their private chat with the Group bot.
2. The bot passes the job on to Sam's Mousse. It never connects to Sam's computer.
3. **The instruction is Sam's own message,** checked on that computer. The discussion comes along as something to read, not as orders. One message starts one job.
4. The first time for a project it shows the job and asks: this once, always for this project, or no. "Always" covers Sam's own words only. If the bot or somebody else added to the job, Sam sees what and says yes first.
5. It runs as a normal thread in Sam's project: Sam's agent, plan, limits and permission mode, in a worktree of its own.
6. The result shows in Sam's private chat with the bot, but stays on Sam's own devices. Neither the bot nor the channel gets it until Sam presses **Share**.
7. Computer off: the job waits and says which computer it waits for.

### Meetings, tasks and reminders

1. When something in a channel concerns a person (a meeting, a task, a deadline, someone asking for them), the bot says so in their private chat: "From #design: meeting Thursday at 3. Remind you?"
2. Only a yes makes it a reminder. "Remind my partner to review this" works the same way, and names who asked.
3. From a private channel it tells only people who are in it, and checks that again when the reminder is due.
4. It shows the date and the person's own local time, and follows when the meeting is moved or cancelled.

### Taking a discussion into your own work

1. Select messages, or all replies under one, and choose **Start a thread with this**. Your own agent starts in your project, with the messages, pictures and files to read. It works without a Group bot, and no personal bot joins the Group.
2. **Send to channel** in any thread posts an answer, a set of changes or a picture, with a link back to the discussion.

### Other programs in a channel

1. In a channel's settings: **Let a program post here** gives a command and a web address. Failed builds, deployments and alarms arrive under a name and picture of their own. GitHub is ready-made: choose the repository and what to hear about.
2. A program can write to that one channel and read nothing.
3. The command encrypts before it sends. A web address is answered by a Group computer, because the Group's server may not see the words.

### When devices disagree

| Case | What happens |
|---|---|
| Edited on one device, deleted on another | Deleted wins. Replies stay under "Message removed", and quotes of it lose their text |
| Read on a phone that was offline | Only what was really read counts as read. Newer messages stay unread. Marking as unread moves the place back |
| The same draft changed on two devices | Both are kept |
| A message to be sent later, two devices on, or the Group moving | Sent once |
| The same reaction from two of your devices | Counts once |
| An upload that stops | Goes on by itself. A file that is gone is asked for again. Nothing broken ever shows as sent |
| Somebody comes back to the Group | They get the public channels. Private channels and control are given again |
| Two profiles on one Mac | Badges, notifications and a click on one stay with the right profile |

## 5. Rules that must hold

Each of these gets an automated test.

1. No secret key leaves the device that made it.
2. A Group accepts a key for one person only, for good.
3. A Group accepts a ledger only if it continues the one it already has. A removal is never undone by an older copy.
4. No message is stored or sent readable to the server, to Plus or to a trusted service. Section 12 names the one way around it.
5. An app shares Group keys only with someone whose invite and join are both signed, and with a device only when it is on that person's list. The Group's server can't add a reader.
6. What a bot learned in a private channel is never used outside it. Two things are allowed: a private answer and a reminder to somebody who is in that channel at that moment. This is kept by what the bot is given to read, files and results included, not by telling it to be careful.
7. A Group bot has no way to read a personal bot's memory, chats or files, or to start talking to one.
8. A job runs on a person's computer only when that person's own signed message asked for it, checked on that computer. Nobody else's words become part of the instruction without that person's yes.
9. Results of local work leave the person's own devices only when the person shares them. The Group bot doesn't get them before that either.
10. In one thread the bot does one thing at a time. A message that arrives meanwhile steers it.
11. Everything works on a self-hosted server without a Plus account, except verified domain links.
12. While all is well, nothing asks a server again on a timer.
13. A bot's computer changes a setting only when somebody who may do so at that moment signed it, checked against the newest list of admins, once per change, and accepts nothing outside the fixed list of actions.
14. Finding, opening and following a moved Group works without an account. Only proof of being in the Group counts.
15. Adding, using, restarting or removing a Group's profile changes nothing in the other profiles of that computer: no sign-in, setting, bot, thread or running work. A Group bot never commits or pushes with a person's GitHub account unless that was chosen for it.
16. A join, a removal, a change of role or a used link that was confirmed is never lost, also when the server is lost the next second.
17. Leaving or being removed from a channel ends everything that came with it: reading, control of shared threads, waiting requests to the bot, reminders from it.
18. Nothing a person wrote is thrown away without asking them.

## 6. How the bot keeps up with many people

One bot, never many copies of it:

- **A front desk per channel** reads messages in order. Four quick messages in a row are read by one reader, so the last answer knows the first three.
- **Real work gets its own thread.** Threads run side by side, as many as suit the computer. Others wait in line, and the bot says so. Channels take turns, so one busy channel doesn't use up every place.
- **Notes stay fresh.** A thread reads the channel's notes when it starts and again before it answers. Notes are written one at a time, with who said it and when.
- **Two people disagree in one thread:** the bot asks which to follow.
- A second bot makes sense for different access, such as one for finance, not for speed.

## 7. Scale that holds up on day one

Adding room for Groups works like adding a relay to Plus today: start another server, and it takes its share.

| On day one | Meaning |
|---|---|
| A server uses its whole machine | All cores. One busy Group never slows another. Today one lock serves all Groups, the whole Group file is checked on every request, and two threads do the work |
| More servers | New Groups go to the server with the most room |
| Moving a Group | To another server, also from Plus to your own and back. A pause of seconds, and every app and Group computer follows by itself (section 3) |
| Emptying a server | All its Groups move away, so a machine can be replaced without anyone noticing |
| Backups | Every Group is copied elsewhere all the time. A server that is lost comes back on another one with at most a minute of messages missing **(default)**. The devices that still have those messages send them again. Who is in the Group is copied before it is confirmed, so it is never missing (rule 16) |
| One machine only | Somebody with one VPS chooses where the copy goes, also a computer they already have. It is encrypted, so it is safe there. After a restore the server first asks the devices for anything newer about who is in the Group, and takes no message or join before that |
| The same for self-hosters | Backup, restore and move are commands in the open server, also by prompt |

**Targets (default)**, on one machine with 4 cores and 8 GB, with encrypted messages:

- Many small Groups on one server: 5,000 devices connected, 100,000 messages in a channel.
- A Group of 100 people works as well as one of 5. There is no limit above that, and nothing in the design may stand in the way of 1,000, but it isn't tested for the release.
- 20 messages a second for half an hour, with files going through and devices coming back. A quiet Group on the same server doesn't notice. A second server doubles the room.
- 95 of 100 messages reach everyone online within 300 ms. The last test of the live part measured 200 to 295 ms with 1,500 devices.
- A Group opens from the device's own copy at once. Creating one takes under 2 seconds.

Measure first. When a target can't be met, bring the numbers to the lead rather than lowering it.

**Left for later, because they only save resources:** QUIC, compression, sending less to people who aren't looking, spreading one Group over several servers.

## 8. What goes away

Nobody uses Groups yet, so nothing is converted and no old version is supported. The server and both apps move together.

| Today | Then |
|---|---|
| Your own bot is added to a Group, with switches for its memory and tools | **Gone from the desktop** ([#4247](https://github.com/mousse-agent/mousse/issues/4247)): the dialogs, the switches and the bridge that answered for personal bots. What was saved for them stays, protected and unused, until its owner deletes it ([what stays](../group-chats.md#bots-in-a-group)). Group bots are written fresh |
| Plus passes, renewed about every 5 minutes, keep a hosted chat open | The Group's server checks the ledger itself. Plus passes remain for making a Group and for limits. Finding one needs the Group's own proof, not an account |
| Adding a device to each self-hosted Group with a comparison code | The ledger |
| A server is either self-hosted or managed by Plus | One mode, with trusted services as an option |
| "Private Groups never accept Plus passes" and the pass-based device binding in [group membership across devices](group-membership-across-devices.md) | Any server may trust a service its owner chose. That plan put off a signed device list until there was end-to-end encryption; this is that moment |
| One live connection per Group ([#4034](https://github.com/mousse-agent/mousse/pull/4034)) | One per server ([#4049](https://github.com/mousse-agent/mousse/issues/4049)) |
| Support for older servers ([#4042](https://github.com/mousse-agent/mousse/pull/4042)) | None for what exists today. From the first release on, apps and servers say which versions they work with, because a phone updates by itself and a VPS may not. An unknown kind of message shows a calm line and is kept |
| Text messages of 16 KiB with no times, edits, files or reactions | The new message format |

Before anything on Plus is deleted, the Groups there are counted and the owner of Mousse says yes.

## 9. The work

**There are no waves.** A package starts as soon as everything in its "Needs" column works. What needs nothing starts at once, side by side. Each package is cut into slices with the [slice skill](../../moostack/skills/slice/SKILL.md).

**Week one proves that it fits together.** One small team takes package 2 on real devices: make a Group, invite somebody, let them join while the inviter is off, send an encrypted message, reconnect a phone, remove it. The tests of section 11 run beside it. When one fails, the lead decides what changes before anything that depends on it is built.

| | Package | Repositories | Needs | Ends when |
|---|---|---|---|---|
| 1 | **Clear the ground.** Remove the switch that hid Groups in both apps (section 2). Remove personal bots from Groups and support for old versions. Add the licence | `mousse`, `mousse-client`, `mousse-spaces` | Nothing | Both apps show Groups in a normal build, with no switch left. None of the old bot code is left; personal bots work as before |
| 2 | **One complete path, and the foundation.** The path of week one. The design: ledger, encryption, message format for all of section 2, joins, a bot, a Group computer and a program as members, moving, restoring, trusted services, versions; with room for calls, guests and imported history (section 12) | All | Nothing | The path works on real devices, section 11 is answered, and the design is written into this document |
| 3 | **One shared chat.** Make the bot chat's parts usable by both chats. Show the main chat, the channel list and the replies on made-up data, on desktop and phone. Every other screen is made by the package that owns it | `mousse`, `mousse-client` | Nothing | The lead has seen it and says it is as good as the bot chat |
| 4 | **The test bench.** Two people, several devices, a self-hosted server and a Plus-like one, with real apps; failures, and the load of section 7 | All | Nothing | One command runs it |
| 5 | **A server that uses its machine.** One lock per Group, check a file when it is opened and not on every request, all cores, wake only the Group concerned, no caps on messages or Groups | `mousse-spaces` | Nothing | The load of section 7 holds; it is measured again with encryption in package 22 |
| 6 | **One connection per server.** Many Groups on one WebSocket, each with its own access and place | `mousse-spaces`, both apps | Settle [#4034](https://github.com/mousse-agent/mousse/pull/4034) | [#4049](https://github.com/mousse-agent/mousse/issues/4049) is done |
| 7 | **Identity and encryption** as one shared library for desktop, phone and bot computers | `mousse-spaces`, used by both apps | 2 | Rules 1 to 5 hold in tests, and a new phone has every Group after one scan |
| 8 | **Making a Group,** all the way through both apps, Plus and the open server | All but `mousse-net` | 6, 7 | It can be written in at once. When the answer is lost, the app restarted or the network gone in the middle, there is one Group, and what was written is in it |
| 9 | **Messages.** Sending, replies, edits, reactions, offline, order, and "When devices disagree" in section 4 | `mousse-spaces`, both apps | 3, 6, 7 | That part of section 2 is ticked on both apps |
| 10 | **People and channels.** Links without a domain, joining, grey lines, roles, private channels, removing, handing over a Group | `mousse-spaces`, both apps | 7, 8 | A friend on another network joins a VPS from a link alone. Somebody who is removed reads nothing new, also in a private channel the admin isn't in |
| 11 | **Finding things.** Search, unread, mentions, quick switcher, saved, reminders on a message | Both apps | 9, 10 | That part of section 2 is ticked on both apps |
| 12 | **Files.** Sent apart from the chat connection, encrypted, any size the server has room for | `mousse-spaces`, both apps | 9 | A 1 GB video goes through while the chat stays quick, also when the network drops halfway |
| 13 | **Notifications.** A small free service for every server, self-hosted ones too, as only the app's publisher can send them on iPhone and Android. It never sees words. A page says what it does learn | New small service, both apps | 9 | A self-hosted server's message shows on a locked phone |
| 14 | **Installing and running a server.** Released files, prompt, commands, a guide; updates itself, warns its admins | `mousse-spaces` | 5, 8 | Somebody follows the guide on a closed company network without Plus, and by prompt on a fresh VPS. A failed update goes back by itself |
| 15 | **Backup, restore, moving.** Apps and Group computers follow by themselves | `mousse-spaces`, both apps | 10, 14 | Remove a phone, kill the server at that moment, restore an older copy: the phone stays out. A Group moves while people write in it, and a phone that was off finds it |
| 16 | **Plus.** Placement, emptying a server, signing in on a new device, limits | `mousse-plus`, `mousse-spaces` | 15 | A Group moves from Plus to a VPS and back. Adding a server adds room |
| 17 | **Group computers.** The dialog, setup by prompt, what admins control, sign-ins, own GitHub, folders | `mousse`, `mousse-client`, `mousse-spaces` | 10, and the profile fix (section 3) | A fresh VPS is set up by pasting one prompt. Rules 13 and 15 hold, on a Mac with two personal profiles in use. A second admin changes model and provider while the first is away |
| 18 | **The Group bot at work.** Front desk, notes and files per channel, private chat, work card, requests, usage, repeating work, reminders | `mousse`, `mousse-client` | 9, 17 | Rules 6, 7, 10 and 17 hold in the flows of section 4, not only in tests of their own |
| 19 | **Work on your own machine,** and taking a discussion into your own work | `mousse`, `mousse-client` | 18 | Rules 8 and 9 hold, on two computers of two people |
| 20 | **Shared threads.** Reading, control, and the end of both | `mousse`, `mousse-client`, `mousse-spaces` | 9, 10 | Somebody opens a shared thread, gets control, leaves the channel, and has neither |
| 21 | **Other programs in a channel,** GitHub ready-made | `mousse`, `mousse-spaces` | 10, 17 | A failed build shows in a channel, and the server never saw its words |
| 22 | **The release** | All | All | Section 10 passes. Our own team works in it for a week **(default)**. What they find is fixed. Groups is in both apps before that (section 2) |

### Work that is under way

There are open drafts by bvsr365 in `mousse`, `mousse-client` and `mousse-net`, and on the Plus side, for live updates and large Groups. Most of it stays: changes told by the server, large lists in parts, watches that go on where they stopped.

- [#4034](https://github.com/mousse-agent/mousse/pull/4034) waits, because there will be one connection per server ([#4049](https://github.com/mousse-agent/mousse/issues/4049)). #4041, #4042 and #4043 are built on top of it.
- [#4042](https://github.com/mousse-agent/mousse/pull/4042) isn't needed, as older servers aren't supported.
- What to fix in #4014, #4015, #4031 and #4041 is in issues [#4050](https://github.com/mousse-agent/mousse/issues/4050) to [#4053](https://github.com/mousse-agent/mousse/issues/4053).
- Trying again after a failure or a lost answer is allowed. Only asking on a timer while all is well isn't.

## 10. How we know it is done

Checked with real apps on real devices, not with the tests alone:

1. Every box in section 2 is ticked, on both apps, on both kinds of server. Each has a screenshot or a video.
2. Twenty Groups made in a row open without a click, ten on each kind of server. In five more the answer is cut off after the server made the Group, and there is still one Group with everything in it.
3. A friend on another network joins from a link, reads the history and gets a notification on a locked phone.
4. A phone that was off for a week catches up by itself, with no other device on.
5. A removed device reads nothing new, also after the server was lost and restored from an older copy. The server's files hold no readable message.
6. Pull the network, kill the server, restart the computer in the middle of sending, creating and joining: nothing is lost, doubled or stuck.
7. Four messages in ten seconds from two people get answers that know of each other.
8. A question that fishes for a private channel's content gets nothing, because the bot was never given it. That includes files it made there.
9. A bot, a server and a move are each set up by pasting one prompt on a machine that never had Mousse.
10. The targets of section 7 are met with encryption on, with the numbers written down, or the lead has decided otherwise.
11. Next to Slack, on desktop and phone, none of these takes longer or needs an explanation **(default)**: catch up after a day away; send a message with a picture; answer under a message; find something from last week; fix a typo in what was just sent; make a channel and add three people; invite somebody new; share a file from the phone; mute a channel; see what people wanted from you. The lead records them in Slack in week one, and repeats them with every package that touches them.

## 11. To prove before the foundation is designed in full

These six questions guide the first proof. Section 11.6 separates what ran from what remains open.

1. The encryption library (OpenMLS) runs on the phones, and a Group of 100 people with several devices each stays quick. Say what happens at 1,000.
2. A new member reads the messages up to the making of the link with nobody online, and the newer ones as soon as one device or the bot is.
3. Two devices change the ledger at the same moment while apart. The result is the same everywhere, and a removal wins.
4. A phone shows a notification for an encrypted message without the server, Apple or Google learning its words.
5. A Group bot can be kept to its folders on a Mac and on Linux, so that a message in a channel can't make it read the rest of the disk, or the files of another channel.
6. A server is restored from a copy made before a removal, with somebody offline. The removed device stays out, and everyone can still read each other.

### 11.1 Decision for the first proof

On 27 December 2026 the council chose **C, signed logs and a separate key for each channel**, by two votes to one. The server orders the messages. Devices decide who can read them from signed changes. A second machine, called the **keeper**, records changes of access before the server confirms them. It can copy ordinary messages in batches. That distinction is what makes C worth trying on one rented server.

This selects the design to prove. It does not settle the wire format or clear any release check. The original C allowed a join to finish while the keeper slept and let a link alone open history. Both conflict with section 5. The rules below replace those parts of C.

| Proposal | Why build it or pass it over | Votes |
|---|---|---|
| A. Every publication goes through an independent journal. Each channel uses MLS. | Strongest answer to a stale server. Every message and file also waits for another machine. Keep its checks on restart and its way of giving history only to the person who joined. | 1 |
| B. Merge signed changes to membership and use MLS keys for each period of membership. | Reopening without an up-to-date second copy can undo a removal. A link containing the current key also opens messages written after it was made. Keep the separate types for people, computers and programs, and the way a channel determines a bot's access to files. | 0 |
| C. One ordered Group log, device lists that merge, channel keys sealed separately to each reader. | The chat can catch up from stored records. A change of readers costs work in proportion to the number of devices. The key format needs independent review. | 2 |

The eight marks below, in order, cover ownership, enforcement by shared code, future features, replaceable parts, transition, recovery, confidentiality and proof. **M** means met, **P** partly met and **N** not met. They grade the proposals as written, before the changes here. There is no combined score.

| Reviewer | A | B | C | Choice |
|---|---|---|---|---|
| 1 | M M M P M M M P | P P M M M N P P | M P P M P P P P | C |
| 2 | M M M P M M M M | P P P P P N N P | P P P M M N N P | A |
| 3 | M M M P M M M P | M P P P P P P M | M M M M P P M P | C |

### 11.2 Who decides

Desktop, phone and bot computers will run the same Rust code from `mousse-spaces`. Server and clients replay the same access rules. These are responsibilities to test separately, regardless of how many crates hold them.

| Part | Owns | Test without |
|---|---|---|
| Device key store | Device signing and decryption keys. Only the public keys leave it. | A server |
| `groups-log` | A pure decision from signed entries about people, roles, channels and which changes require fresh keys | A database or network |
| `groups-keys` | Sealing, opening and verifying key records for the exact recipients supplied by the log | UI or role policy |
| `groups-content` | Reading one record and combining changes into the chat | Secrets or a server |
| `groups-client` | Durable drafts, outgoing work, confirmed receipts, one connection per server and each device's searchable copy | A particular app or transport |
| `groups-server` | One ordered writer per Group, stored encrypted records, position and retry indexes | Readable message content |
| Keeper | Independently durable access history, current writer generation and invitation deposits | The serving disk |
| `groups-push` | Opaque delivery addresses and sealed notifications | The chat database |

**People.** The first signed entry identifies the person. Later entries name the earlier entries they have seen. Adding a device takes the signatures of both the new device and an authorized device, recovery credential or trusted issuer. The same key can never identify a second person. Pairing a computer for thread access adds nothing here. A Plus sign-in may authorize an addition to that person's list, visibly. This is the trust in Plus described in section 12.

A valid removal permanently retires the named device key. A grant by a device removed at the same time falls away, including additions that depend on that grant. Two valid simultaneous removals both stand. A grant known to precede the removal of its issuer still stands. A later independent grant can admit a new key after seeing the removal. When two devices remove each other, recovery can add a new device. The result must depend only on the signed entries, in either order. Recovery restores the person and their roles. A recovery code authorizes only the addition of a device. It cannot decrypt history. A current reader supplies history to the new device. If no reader or usable copy remains, signing in cannot recreate the lost contents.

**Groups.** A Group starts with a signed first entry, made locally. Each proposed change names its operation ID and the position and hash the author saw. The server checks the author's current authority and orders accepted changes by generation, position and predecessor hash. A grant based on a view before the relevant removal cannot put anyone back. A new grant after the removal can. Retries return the original receipt. Reuse of an ID with different intent is refused. Demotion or removal closes the unused links that depended on that authority.

Each private channel has a separate signed log. Commit its changes by hash in Group order. A participant verifies only the proofs they need. A guest must learn no other channel's name, keys or roster. Losing Group membership ends all channel grants even where the removing admin has no access. Coming back grants no old private access or thread control.

### 11.3 Confirming access and restoring a server

A self-hoster designates a second failure domain during setup. It may be an existing computer running the open keeper, or an always-on service. Plus provides one separately from the Group server. A second folder on the same VPS cannot do this job. A storage service is an option only if it can enforce a single conditional append and durable recovery. Storage alone cannot decide who receives an invitation deposit.

1. The server checks the signed intent, records it as pending and immediately stops affected access on a removal. It serializes competing changes. Pending grants give no rights.
2. The keeper checks the previous hash and writer generation, records the signed change and its dependencies durably, then returns a receipt. This includes device changes, roles, joins, removals, spent links, private grants and the key records needed to resume. A join and spending its link are one change.
3. The server records the receipt before saying the change succeeded. If either answer is lost, resume by the same ID. A joiner's device alone is insufficient as the second copy. The joiner may be offline during recovery.
4. On **every start**, including a normal reboot, prove current state to the keeper with a fresh challenge. During recovery accept only evidence and reconciliation. Ask returning devices for newer signed entries. Check the complete confirmed history, reject gaps and fence the previous writer before opening. Neither an owner override nor a token in a machine image proves freshness. If the keeper has itself rolled back, stay closed until an independent current copy can be established.
5. Moving follows the same rule. Copy the encrypted data, drain the final difference, then commit the admin-signed new addresses, pins and successor generation once. Before that point the old writer can resume. Afterwards only the destination writes. Keep positions and receipts. Devices follow the signed address chain as in section 3.

**Open product decision.** Section 12 promises that one working server is enough. Sections 3 and 4 let Sam join while Ana is offline. If Ana's laptop holds the second copy and sleeps, this design makes Sam wait even when the VPS is running. It also makes a restart wait. The proposal is to recommend an always-on keeper independent of the inviter and wait for it during outages. This changes the availability promise and needs the owner's decision before rollout. The proof must still require independent confirmation and a fresh check on every start.

During the proof, local reading and drafting continue. A running server may continue ordinary chat only while it can establish that it is the sole current writer. Keep unsynced messages on the sending devices. Report backup lag over a minute to admins. The one-minute recovery target remains unproven during an outage.

**First decision to test.** An older signed list can be genuine and still omit a removal. A disconnected device cannot tell. Test a partition, a restored machine including its memory, an old writer still alive after takeover and a server withholding a confirmed removal. A stale writer must not expose newly submitted content to an old reader. A check after uploading ciphertext under an obsolete key is too late. If C needs the keeper on every publication to meet this requirement, return to A and measure the cost before building dependent features. Do not claim uninterrupted service or silently weaken rule 16.

### 11.4 Keys, links and history

Use established implementations of standard HPKE (RFC 9180) to seal a random channel key separately to each eligible device and bot. The candidate suite uses P-256, HKDF-SHA256 and AES-256-GCM. The maker signs the key record, its channel, the covered log positions, its recipients and its predecessor references. Validate the audience against the logs. Keep content keys, signing keys, notification keys and any future call keys separate. Never export a device's private key.

A removal, lost device, bot departure or new invitation ends the old key's use for new messages. The next sender supplies a fresh key before sending. A private channel needs no help from the admin who removed the member. Concurrent valid keys at the same position must remain readable. Bind each message to its author, operation, channel, key and access history. A stale attempt keeps its intent and ID while the client refreshes access and seals it again. A permanent refusal leaves the person's work available locally.

**One link, one recipient.**

1. Reserve the public channel positions at link creation. An eligible holder prepares encrypted history up to those positions, with the original signatures, excluding private content and revocable shares. Reuse sealed pages where the allowed contents are unchanged. Never include a key that opens later messages.
2. Put the secret part of the link in its fragment. Place the separately wrapped history key with the keeper. Neither the server's stored copy nor possession of the link alone should open the history. Activate the invitation only after the deposit is durable.
3. Check the signed invitation, expiry, issuer's current rights, joining person's signed request and proof from their device. Spend the link and admit the winner atomically. Release the wrapped deposit sealed to that device alone. Persist the answer so that an identical authenticated retry after a lost reply recovers it. Refuse a second claimant.
4. The winner can read the prefix with the inviter offline. A current device or bot in each channel checks the signed join and current rights before providing the missing interval. Verify original authorship at each recorded position. A trusted service can admit a person but cannot issue history keys.

The keeper must release deposits only as agreed. Test expired and spent links, a competing claimant, loss of the winner's response and a post-link message sent before redemption. This design does not automatically recover from unnoticed theft of a channel key. Require an independent protocol review before fixing the format. Reconsider MLS for chat if the review or phone measurements rule out sealed channel keys. Calls retain their own MLS group and media connection.

### 11.5 What crosses a connection

- **Write locally first.** Save the full intent in the encrypted client store before clearing the composer or connecting. In a new Group, create the local identity, first channel and pending messages together. Reopen to the same work. Retry in order using stable IDs. A scheduled message shares its ID across the person's devices. Resolve uncertain results before repeating outside effects.
- **One WebSocket per server.** Each attached Group has separate permissions, queues and progress. Resume only the affected Group after a gap. Keep one reconnect loop with increasing, randomized pauses after failures. A signal during an attempt survives until it finishes. No healthy polling. Silence in a quiet Group alone cannot prove a move.
- **One independently readable row.** Sign the outer version, Group, channel, author, ID, key reference, observed log positions, class and sealed body commitment. Keep text, names, file names, links, quotes and fallback content inside. The server sees identifiers, membership, times, size, addresses, who should be alerted, and which message a reply, a reaction or a change belongs to ([decided 31 December 2026](groups-interface.md#what-is-signed)). Retain an unsupported row for a newer app. Isolate a damaged row. Unknown essential authority changes stop dependent writes until the client understands them.
- **Content.** Durable events cover messages, edits, removals, reactions, replies, pins, questions, answers, work, reminders and shares. State records cover names, settings, topics, statuses and work cards. Typing and presence expire. A person's private stream holds read positions, drafts, saved items and schedules. Apply section 4's conflict table. Keep original import attribution separate from the importer's signature. Files use resumable encrypted chunks over HTTPS and become visible after completion.
- **Computers.** Distinguish a person, a Group computer, a personally hosted installation and a write-only program. Each bot has its own identity. Bind every turn, file tool, extension, subprocess, note and result to the Group, bot and channel. A current signed grant is required before starting work, changing settings, acting externally or sending a result. Only the person's own signed instruction starts work on their device. A revocable share carries a reference, with separate keys. Withdrawal stops future release and queued control. A program can post encrypted records using a channel's public delivery key without any reading key.
- **Notifications.** Send a signed encrypted preview to an opaque address. The phone checks it against a small separate set of current notification keys and a replay record. Never open the chat database from the notification handler. Use generic text when verification or key access fails. Respect lock-screen privacy. The main app synchronizes the actual message.

### 11.6 Evidence and next checks

| Experiment | Observed | Still to show |
|---|---|---|
| OpenMLS 0.10 with SQLite | A bulk addition at 300 devices took 5 ms on Linux and 22 ms on Android emulation. At 3,000 it took 57 and 131 ms. The tested codec rewrote 650 KB or 6.3 MB per message with five old epochs. | Catch-up at 3,000 did not finish on Android. Physical phones and iOS MLS remain unchecked. |
| Standard HPKE on Linux | Five batches per size, 32 bytes per recipient, all opened and compared. Median serial sealing took 1.96 ms for 4 devices, 204 ms for 400 and 2.04 s for 4,000. Each result used 113 bytes before addressing and framing. | Key generation, opening, signatures, disk and network are outside those timings. Measure the first send after a change on both phones against section 7. |
| Offline join | An external MLS join worked with current group information. A sealed history sample opened the prefix. | Older information failed after a key change. The sample did not prove one-use admission or the original authorship of the gap. |
| Concurrent changes and recovery | A one-round signed SQLite model converged in both orders. A stale backup readmitted a removed phone. A current independent copy kept it out. | Real key changes, multiple rounds, two independent machines and loss during confirmation. |
| Phone previews | Android 15 emulation passed 25 checks with local delivery. A direct call to an iOS extension opened a test preview in 3.5 ms. | Simulated iOS push did not invoke the extension. Real delivery and locked physical phones remain unchecked. |
| Channel folders | Linux isolated synthetic scopes. The existing Mac profile exposed unrelated temporary files and blocked Git. A more restrictive trial passed the tested commands. | The actual bot still selects files by bot ID. Prove the full path with real provider tools and subprocesses on both systems. |

**What happens after a removal.** Three local experiments tested section 11.3. The one-server requirement and rule 16 still stand. None of the three designs met both.

- **One server (17 scenarios).** Ordinary restarts, joining with the inviter offline and a planned move all worked. A deliberate restore started closed. But a machine booting silently from Monday's image looked exactly like an ordinary restart on Monday. It had no record of Tuesday's confirmed removal while the laptop that made it was offline. Opening immediately or after a delay let the removed phone back in. Asking every device on Monday's list missed a laptop added on Tuesday. A returning device could supply the missing signed change and receipt, but could not prove there were no later changes.
- **Server and keeper (29 scenarios).** A restored machine with its memory could resume an apparently valid four-second lease and serve a removed phone. Checking only at startup missed that case. Checking before and after upload still left the old server holding a message the phone could decrypt if the removal happened between checks.
- **Proposal A's publication step (22 scenarios).** The sender also sealed the message to the journal. The journal checked the writer and readers in the same transaction that accepted the message, before releasing it to the server. This kept the phone out in the same race. Delivery stopped when the journal was unreachable. Restoring both copies to the same old state still let the phone read new messages.

With 30 ms added per network round trip on each link, median time to acknowledge a short message was 33 ms with one server, 65 ms with sealed publication and 125 ms with two checks. One sender sent 80 messages per path in sequence. All processes shared one machine and used RAM-backed storage. The first keeper model simulated content encryption. The publication and single-server experiments used JWE. Independent failures, power loss, production encryption and phone performance remain untested.

**First proof, in order.** These are proposed commands for package 4. They do not exist yet. Every denial needs a successful case for an authorized participant.

1. `groups-bench restore` runs a server and keeper on independent machines. Stop either before and after confirmation. Restore an older copy with the confirmer off. Check the receipts, spent link, active writer, withheld removal and surviving readers.
2. `groups-bench path --both` runs section 10's creation, offline invite, interrupted join, sending, phone catch-up and removal on self-hosted and Plus-like servers. Repeat with a private channel and a Group computer. Check the server, backup, logs and notification payloads for known test words.
3. `groups-bench devices` repeats on physical phones, including locked delivery, two profiles and a week offline. Check provider and folder isolation on Linux and macOS. Use a test push project for delivery. Ask before any production change.
4. `groups-bench load` measures section 7 with encryption, including the first message after a membership change, interrupted uploads and a quiet neighbouring Group. Record the observed results even when a target is missed.

**Transition.** Both apps include Groups in every build, with no switch. Keep separate store identities and paths. Leave earlier files intact and refuse incompatible versions. Move the desktop service and phone bridge to the same client before retiring their separate retries and watches. Retire the personal bot bridge before adding the new bots. Inventory any hosted data and get approval before deletion. Version negotiation and self-hosting stay.

## 12. Left out, and still open

**Calls and screen sharing come after the first release.** Our own team would use them at once, and they need a plan of their own. What is settled now:

- Voice, video and screen sharing, in channels and private chats, encrypted end to end, self-hosted and on Plus.
- **As Discord does it:** a call has a connection of its own beside the chat, and a server that passes the streams on without being able to hear or see them.
- **Saving bandwidth belongs here,** QUIC included: nothing is sent while nobody speaks, and video is sent only as large as it is shown. [Discord's calls](https://github.com/discord/dave-protocol/blob/main/protocol.md) run on WebRTC and not on QUIC, so that plan compares the two.
- **Calls between two people come first (default).** They are the smallest useful step, and may not need a server in the middle.

A call has its own MLS group and media keys. The chat determines who may take part. A Group can name a second address for calls on another machine. The message format has a place for "a call started" and "a call ended".

**Also not in the first release:** canvases, workflow builder, channels shared by two companies, an app directory, company login, a company key that can read messages, join links for a verified company domain. The foundation must not make them impossible.

**Two things come soon after, and the foundation leaves room for them now,** because they are costly to add later:

- **Guests,** who see only the channels they were given. They never get keys, names or member lists of others.
- **History from Slack.** A message can say who wrote it, when, and who brought it in. It never looks as if that person signed it.

**Known and accepted:**

- A Group is as available as its one server. Backups and moving are what we do about it.
- A server that is off doesn't know of a removed device until it is back.
- All profiles on a computer run as one macOS user, so an agent with full access in one could read another's files. People who don't trust each other use separate macOS accounts. A Group bot is kept to its folders (section 11, test 5).
- Plus, or somebody who can sign in as a person, could add a device for that person. That is the price of signing in and being done. We say so, and don't claim that Plus can't.
- Whoever runs a bot's computer can read what that bot reads. The bot's page says where it runs.

**Still to decide, with the release:** what a free Plus account includes for Groups.

## 13. For the agents who build it

- Read [AGENTS.md](../../AGENTS.md) and the skills it names for your kind of work before you edit. Load `mousse-ui` for anything seen, `test-the-claim` for tests.
- One lead keeps this document current, hands out packages, and brings the pieces together. Everyone else has one package or slice, with a clear end.
- **Decisions live here.** When something has to change, change this document first, then the code. Product questions go to the lead in one short question with a proposal.
- Packages 1 to 5 can start together. In week one, package 2 comes first when there are too few hands.
- Look for work that exists before writing any: open drafts, the bot chat's parts, `mousse-net` for keys and pairing. No second version of something we have.
- A change people see has a picture or a video from the real app, before and after.
- A package is done when what its row says was seen to work, on every repository it names. Tests alone don't make it done.
- One review per pull request by someone who didn't write it; two for identity, encryption and permissions.
- **Ask first:** every deployment of Plus, every release, and deleting anything of a user's. Merges follow [AGENTS.md](../../AGENTS.md).
- Say what doesn't work. A target missed and reported is fine; one quietly lowered is not.

## 14. Why Group bots, and not your own

What others do, from their documentation and from what people say about them. No product was tried by hand.

- **Claude in Slack** uses [its own accounts in channels, and yours only in a private chat](https://claude.com/docs/claude-tag/concepts/agent-identity). Notes [belong to the channel](https://claude.com/docs/claude-tag/users/memory). Each thread has [its own session](https://claude.com/docs/claude-tag/concepts/how-it-works).
- **ChatGPT group chats** [never use personal memory](https://openai.com/index/group-chats-in-chatgpt/) and make no new memories.
- **OpenClaw** advises [a second agent](https://docs.openclaw.ai/channels/groups) when personal and public must never mix.
- **Telling a model to be careful is not enough.** In [MuPPET](https://arxiv.org/html/2606.23217v1), GPT 5.5 leaked private details in 14% of answers one-to-one and 27% in groups. In a second test, the strictest instructions still let about 9% leak, and the answers got worse.
- **Connecting something personal goes wrong.** One product was accused of leaking after [an admin connected their own Gmail](https://ai.engineer/talks/ohKt066uFhg-viktor-ai-coworker-that-lives-in-slack) for the team.
- **Access is the loudest complaint** in [the discussion of Claude in Slack](https://news.ycombinator.com/item?id=48648039): everyone in a channel gets all of the bot's access. That is our rule too, so the dialog says who can use the bot.
- **Public question, private answer** is what [Grok Bot on X](https://docs.grok.com/grok-bot/tag-on-x) does.
- **Slack's own advice** is to [never carry one person's private context into a channel](https://docs.slack.dev/ai/building-for-multiplayer/).
## [New proposed architecture](groups-permissions-architecture.md)
