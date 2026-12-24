# Changelog

What changed in each version of Mousse, newest first. The app shows this list in Settings and, after an update, in "What's new".

Add one line under Unreleased for each change people will notice. Write plain, simple English, one short line per change, with no jargon and no em dashes. Each build files the Unreleased lines under its own version, so nobody moves them at release time. Put the changes people will notice most first: "What's new" shows the first 8 lines of each version.

## Unreleased

- When a workflow step waits for your permission or an answer, a card now shows in the thread, on your phone too, and the app on your computer notifies you. Press Allow or Refuse, or answer it there. It no longer runs out after an hour. Before, you could only answer from the command line.
- A message is no longer lost when Mousse restarts while it is still making the chat's worktree. It runs after the restart.
- A new Group opens as soon as you press Create, and Mousse sets it up while you go on. Before, a window stayed in the way and asked you to check on it.
- While Mousse is on screen, a Group that becomes available from another of your devices now shows up by itself, usually within half a minute. Before, it could take several presses of Refresh Groups.
- One Group that can't be reached no longer hides your other Groups. It stays in the list, and opening it says why.
- A chat no longer refuses Archive because of a queued message that nobody can see.
- Antigravity chats take much less disk space on Windows. Leftover log files from chats that have ended are now folded back into the saved chat in the background, and your chats stay as they were.
- A message waiting in a chat with no messages yet now shows, and you can send, edit or remove it. Before, for example after you pressed Stop on the first message, the next one waited there without you knowing.
- When an agent needs you to sign in or solve a captcha in its browser, a question card now shows in the thread, on your phone too. It stays after the agent stops, and once you press Done, hand the tab back or the sign-in page closes itself, the agent goes on by itself. Before, the request was lost when the agent's turn ended.
- Browser tabs opened by an agent no longer pile up. It goes from page to page in one tab, and what it leaves open closes after its next turn in the browser. A page you clicked or typed in, or opened yourself, stays as you left it.
- When you click or type in a browser tab, it is yours right away, so an agent no longer takes the keyboard from you. Hand back, or your next message to the agent, lets it go on from there.
- Workflows can use the browser again: open a page, look at it, and click or type in it. Before, each such step was refused. They need the browser tools to be on in Settings, under Skills & MCP.
- A picture sent without words from your phone now shows as just the picture. Before, the words "[Image attachment]" stood under it.
- A thread can be deleted right after you cancel or refuse a workflow that was waiting in it. Before, you had to restart Mousse first.
- When an agent asks you to do something in a browser tab, the request always shows. Before, it could stay hidden while many tabs were open, and the agent waited without you knowing.
- The computers of your Mousse ID now connect to each other by themselves, with nothing to accept. A new one can do nothing on the others until you allow it there. The ones you have now keep the access they had.
- In Devices you now ask another computer for the access you want. Someone there says yes or no, and you see the answer. You can lower your own access yourself, and only the other computer can raise it again.
- Allowing another computer to use this one is now enough. It can run threads here right away, with nothing to turn on there. Two computers where this was missing fix it by themselves.
- Run on now also shows the computers you can't use yet, with the reason. Click one to open its card and ask for access.
- A request for access stays open while the other computer is away or restarts, and you can take it back. "You can use it" and the switch for automatic computers are gone.
- A terminal you also open on your phone gets its full width back on this computer when the phone leaves it, or when you click, scroll or type in it here. Before, it stayed as narrow as the phone until you resized the pane.
- Starting vim in a terminal that shows on your phone and your computer at once no longer types a stray letter into it.
- While you use a terminal on your phone, this computer now shows the same picture, smaller where it must be, until you click or type there. Before, long lines and vim looked broken.
- A message you send stops showing the small clock as soon as Mousse has it. Before, the clock stayed until the thread's folder was ready, which could take seconds.
- When files are in the way of a thread's worktree, the thread names them. Sending again shows the same reason, not "Something went wrong".
- An open Group stays open when its server refuses access for a moment, for example just after you took a screenshot. Its messages come back by themselves, and what you were writing stays.
- A new chat takes its first message at once, also while its worktree is still being made. You can stop it from the first moment, and its small clock goes right away.
- After you stop a chat while its worktree is being made, the next message always finishes the worktree. Before, it sometimes failed because of a file that Git had only just created.
- Switching between devices and opening your Mousse ID on the Devices page is now quicker and calmer: old and new words no longer overlap, everything moves together, and all cards have the same color.
- Opening something on another computer just as the two are paired again no longer hangs for 30 seconds. It now tells you right away that the two were paired again.
- After you pair two computers again, opening something on the other one works right away. Before, it could hang for up to a minute although the computer showed as connected.
- Pictures in replies from another computer's thread now update when the file changes there, once you open the thread again or scroll back to them.
- A Claude sign-in of a local proxy that hit its limit no longer shows as "Sign-in expired" when Mousse may not read its usage. It shows its last known limits, or "Limit reached".
- A computer you let use this one later can now reach it from anywhere, also through your relay. Before, that only worked once the two had connected directly.
- A computer that another one of your Mousse ID turned away too early now tries again by itself. Before, it stayed offline until Mousse restarted.
- When another computer allows this one to use it after you asked, this one can now reach it by itself on the same network. Before, it went offline as soon as that computer stopped using this one.
- Asking to use another computer no longer gets lost now and then, and after Allow the computer connects right away. Before, it could stay offline.
- Your other computers show as connected again after Mousse restarts. Before, one that connected at just that moment could stay offline.
- A computer of your own Mousse ID connects again by itself after it signs out and in. Before, another of your computers could keep waiting for an Allow and show it as offline.
- When you type a folder path in New project, the box now lists the folders there, also on another computer. Tab or a click goes into one, and it tells you when a folder does not exist.
- Typing the address and code of a computer that already uses this one no longer stops it from using this one. Before, the two were left connected in one direction only.
- A computer you pair again by address and code connects right away. Before, it could show offline for a minute or more.
- Tagging a bot in a Group works also when Mousse was slow to start. Before, the tag could go out as plain words that no bot saw.
- A bot that an earlier version had silenced in a Group answers again when you tag it. Before, it stayed silent until you removed it and added it again.
- Phones and computers on other networks connect directly again, instead of always through the relay.
- On networks with IPv6, your computer no longer gives your paired devices the address it always keeps. It gives them only the one that changes from time to time.
- Computers paired by invitation over your own relay now connect directly by themselves.
- When Claude compacts a thread while it works, the thread now shows it, and a message you steer in waits for it. Before, each such message made Claude start the compaction over, and the chat only showed "Thinking".
- A message you steer in now takes its place in the reply as soon as the agent has it, with what the agent does next below it. While it still waits, it always says for what.
- Two of your computers in the same Mousse ID connect through the relay again after their old pairing by hand was removed on only one of them.
- The Devices page has a new look. Each device has its own card, a phone looks like a phone, every way the two connect has its own row, and changes move smoothly.
- The Mousse relay now shows in Devices whether it runs directly (QUIC) or over TCP, and how fast it is. Diagnostics explains a poor connection in plain words, with a report you can copy for your agent.
- Queueing a message with a picture from your phone uses much less mobile data: the picture is no longer sent back to the phone each time.
- Your Mousse ID now opens in a window of its own, with how much relay data you used, your devices, your picture and username, which you can now change there, and Sign out.
- Devices still says when a computer from your Mousse ID was last seen after Mousse restarts. Before, that was lost if the computer was away.
- Add a device now ends the links and codes it made by itself when you leave the page, so they no longer pile up.
- Devices go by their real names. Before, one from your Mousse ID could stay "Windows x64" or "Android arm64".
- On a Mac, macOS no longer mixes Mousse up with other apps when it checks the Local Network permission. Before, it could keep blocking your other computers on the same network although Mousse was allowed.
- An open Group no longer closes by itself and shows the New bot screen when networking restarts, the connection drops or the Groups cannot be read for a moment.
- In voice chat, speaking while a reply is on its way now stops the old reply and gets you one fresh answer. Nothing you say is lost, and a question or approval on your screen now waits for your click instead of taking what you say as the answer.
- A message that waits for Retry because its folder could not be set up is no longer lost when you send another one, when a subagent finishes or when Retry is refused, and it runs before the messages that wait after it.
- A message you send just before you open another thread now goes to the thread you wrote it in. If it cannot be sent, it comes back there with its pictures, and the other thread's draft stays as it was.
- An edited message that cannot be sent is now kept in the composer, with its pictures and files.
- When another of your computers goes offline, a thread that was working there no longer says "Working" with a running clock. It says it was working when that computer went offline.
- When a message to another computer gets no answer, Mousse now says one clear thing: first that it is checking, then that the message did not arrive and is back in the message box.
- Double-clicking the pencil on a waiting message now opens it for editing. Before, the second click closed it again.
- The buttons of a waiting message now always show. After a Stop it says "Not sent: the reply was stopped", with a Send now button, and the message box says plainly what Enter and Ctrl+Enter do.
- Messages in the corner no longer cover the Stop and Send buttons, in threads, bot chats and Groups, where they could stay for good under your pointer. One that only says a computer is offline no longer offers a report.
- A long chat no longer crashes its window when you scroll up after a panel opens beside it.
- When Mousse restarts or closes just as it stops an agent, that agent no longer stays behind on your computer, frozen and using memory.
- Mousse now opens right away after a crash or a forced quit, and a file left behind by the last run can no longer keep it from starting.
- The messages waiting in the queue now run after every turn that ends, also one sent from your phone, one whose phone lost its connection, and a workflow that failed to start.
- After a Stop, the messages waiting in the queue always stay there until you send one of them or a new message, also when your phone added one or a workflow was still starting.
- A message you send or queue after a Stop no longer waits for ever when Mousse restarts right then, or when the workflow you stopped fails to start.
- A message you stop before its turn has started no longer runs when Mousse restarts right after.
- A queued message you stop before its turn has started goes back into the queue and waits for you there. Before, it was gone.
- Stopping a message before its turn has started no longer marks the reply before it as interrupted.
- After a Stop, a waiting message you send with Send now is no longer held again when the turn it was to join fails to start.
- A message you send from your phone after a Stop now runs right away, and what waited in the queue follows. Before, it only joined the waiting messages, and nothing ran.
- When you stop a thread, work it started on another computer that is offline is still stopped once that computer is back, also when a message sent there in the meantime was refused.
- A bot answers again when the file with a chat's details was damaged. Before, it stayed silent there for good.
- When you stop a bot in a Group, it no longer answers that same message again after Mousse restarts.
- On Linux, a Mousse you start from another app's terminal now opens itself. Before, when that app was an AppImage, that app could open instead.
- A message another agent sends to a thread now shows as one small line you can click to read, not as a big message in your chat. While it waits it stays apart from your own queued messages.
- Commands that Claude's subagents run in the background no longer fill the chat with "finished" rows and the line that Claude did not respond. The thread still shows Waiting while the subagents work.
- Threads, pictures and files on another of your computers open and send again when the two connect through Mousse's relay. Before, that computer answered "refused this request" a minute after connecting, whatever you had allowed. Update both computers.
- A subagent that runs on another of your computers now shows its real agent, model and computer, and clicking it opens its thread.
- A thread started from here on another of your computers now notifies you on this one too, and the agent that started it sees it as its own.
- When an agent here writes in a thread on another of your computers, its name above the message now opens its own thread.
- Messages you send in a Group show up right away, with a small clock until they are delivered, and you can keep typing. Channels keep themselves up to date, so the refresh button is gone.
- A bot in a Group can now ask the channel a question. Anyone who may mention it can answer in the message, and the first answer counts for everyone.
- What a bot is asked and says in a Group is now encrypted in its records on this computer. Records from before stay as they are, and a bot that runs on Antigravity still leaves the copy Antigravity saves itself.
- The text of messages you and your bots send in Groups is no longer kept unencrypted on this computer, and what earlier versions kept is wiped.
- A thread linked to a pull request of another repository shows that pull request, with its repository's name, instead of an error or this repository's pull request with the same number.
- Updating Claude Code or another agent from the downloads list no longer sits on Updating forever. It says when it waits for chats to finish, can be cancelled while it waits, and stops with a clear reason after a few minutes.
- A message to a thread whose folder is on a disk that stopped answering now fails within half a minute instead of hanging. It says which folder on which computer, and keeps your message for Retry. Fork says the same.
- A message waiting in the queue of a thread with its own worktree now says so when the project's folder is missing, and offers Retry. Before, it stayed Queued and nothing told you why.
- A scheduled run that waited for its thread and then could not start is now shown as failed. Before, it stayed queued and could run much later.
- What you type while a window still says Connecting is now kept when the window reloads or closes.
- Threads, lists and terminals of your other computers now update sooner and catch up by themselves after a lost connection, and Mousse writes far less to your disk while they are connected.
- Sign in on an MCP server works again when the earlier sign-in has ended. Before, the browser page it opened could not finish.
- Archiving or removing a profile no longer fails because another of your computers waits on one of its agents. When it is refused because work there did not end in time, the profile opens again by itself once that work ends.
- Updating all your computers: a computer you retried no longer shows Downloading forever when Mousse restarts meanwhile, and a computer whose update never started takes the next one again.
- A question or approval that was answered or closed while Mousse's window had lost its connection no longer stays on screen once the window is connected again.
- A message you queue for a thread on another computer no longer stays stuck when that computer doesn't answer. The queue says so after 10 seconds, you can remove the message or put it back in the composer, and it clears by itself once the computer answers.
- A worktree that cleanup trimmed no longer stays "Trimmed" after a thread works in it again, so it can be trimmed again and a nearly full drive gets that space back.
- Grok's usage no longer says "Session expired" when Grok only could not be reached, for example while you are offline. It now says "Not reachable".
- A message one agent sends another thread now goes into the reply that thread is writing, instead of waiting for it to end. It never cuts off a running command. When it can't go in, it goes first in the queue, ahead of what you queued there. An agent can still ask to wait its turn, and you can still move it.
- An agent's note to a subagent on another of your computers now reaches that subagent while it works. Before, a note to all subagents started a stray turn on this computer, whose words could come back as the subagent's answer.
- An agent that waits for another thread to be done now also waits while that thread watches a pull request, instead of being woken too early.
- A turn that was stopped or failed is no longer recorded as finished when saving how it ended fails the first time, for example because the drive is full for a moment.
- Work a bot does for a webhook now has the same limits as any other webhook run. A thread a bot starts for you no longer gets those limits by mistake, so it can use the browser, change the theme and set schedules.
- For agents and bots to work with threads or schedules on another of your computers, both computers now need this version.
- Bots can now read Mousse's settings and change one when you ask, such as a notification, a shortcut, the font or your default model. The chat shows each change, with Undo. What agents and bots are allowed to do stays yours to change.
- The project menu of a new thread now lists the projects of all your computers, whichever one is selected. Pick a project the selected computer does not have and the thread moves to one that has it, or add the project to the computer you wanted.
- On a Linux computer without a screen, a picture in a chat no longer stops Mousse's service.
- After Mousse restarts, a thread whose subagents still work shows Waiting again instead of looking finished.
- A database error while an agent waits on a thread, or archiving a profile while one of its agents starts a thread, no longer stops Mousse and your other profiles.
- A subagent on another computer now really stops when you stop it, also when only its background work or its own subagents are still running, and its answer is no longer lost when that computer misses one request.
- An agent that waits for news about a pull request is now woken when Mousse stops watching it, for example because it can no longer be read. Before, it kept waiting and nothing told it.
- Cloning a repository now shows what Git is doing, how far along it is, the size and the speed, on this computer or another one. You can cancel it, a slow clone is no longer cut off after a minute, and if it fails Mousse says why and what to do next.
- Mousse no longer stops when an agent's question runs out of time while the database fails, or when another program holds the automations list at that moment.
- While an agent works in a folder, the Git buttons that would change it are now off and say why, and Undo and Redo there are refused. Push and Fetch keep working, and Push always sends the branch you asked for. A branch that another worktree has checked out can no longer be renamed under it.
- Saving a file you have open is now refused, with your text kept, when the thread has moved to another folder or the file changed on disk.
- A save can no longer leave a file half written, and a file that is not UTF-8 text now opens read-only instead of being damaged by an edit.
- An agent on another of your computers can now read a thread whose link you or an agent sends it, and the thread that started it.
- What you let another computer do on this one now stays when you pair it, add it or sign it in again. If a new pairing gives it less than it had, Devices tells you and can give it back.
- Bots can now make pictures without you picking an image model first, with an account you already have such as Codex or OpenRouter. The limit of 20 a day is gone, and the chat shows which account made each picture.
- Bots can now lay out a card their own way, with pictures, tables and charts.
- When another computer's limit makes a subagent or thread you start there run in a stricter mode, the chat that started it now says so, and where to change it. A message that computer refuses now names the access it gives this one.
- Picking an extension's panel from the + menu now opens it, in threads and with bots, and closing its tab closes it. Before, nothing happened.
- A message you queued on another computer's thread no longer stays "Queued" after it was sent or removed there, and messages now show in the order you sent them.
- A reply running on another computer now shows live, without falling behind and starting over.
- A bot's cards and any applet can now show pictures from the web.
- Messages you send in a row now sit close together, and the end of a chat no longer slides under the "Working" pill above the message box.
- Applets in a side chat now load and work there, and asking for a fix writes in that side chat.
- Opening or reviewing a side chat's changes now shows them beside the main thread, instead of nothing or the side chat in its place.
- Agents are now told shortly before a background command runs out of time and can give it more, so a long build or test run is not cut off.
- Auto is back in the permission menu for chats on another computer, and a chat set to Auto there now shows as Auto. Both computers need this version.
- Full access no longer stops to ask about a command Claude Code itself finds risky or is not sure it understands: it runs. You are still asked when your own or your organization's Claude Code settings say so.
- Changing the pause that ends your turn now works at once in a voice chat that is already open.
- Voice chat now closes the first time you ask, without asking if you are sure.
- Agents and bots can now archive a thread they started once its work is merged or dropped, without you asking.
- Undo now shows which files it will change before it does anything, and its button no longer goes missing after a quick reply.
- Voice replies can now use lists. You see 1, 2, 3 on screen and hear first, second, third.
- Voice chat no longer goes silent when a numbered list starts right under the line before it, and it now says an answer that is only a number.
- A terminal now opens right away while an agent is working, and you can send messages, save files and commit while one stays open.
- The terminal now works like the one that comes with your system: full color, copy and paste, links you can open, emoji and 10,000 lines to scroll back to.
- A terminal you open on another computer now keeps running while you are away from it.
- Files you edit before you send a message now always stay as you left them when you undo that message.
- Mousse no longer opens a profile last used with a version older than 0.1.4. It tells you so and leaves the data as it is. Open the profile once with Mousse 0.3.0 first, then with this version.
- The file list, open files, Changes, the branch name and file search now follow every change right away, also one made in a terminal or another editor.
- A message you send reaches the agent sooner, most of all right after a push, a fetch or a new branch. Each open Claude thread sends its history once more on its next message.
- A bot that read something from outside now asks you once before it looks up a password it keeps for you, then carries on.
- New versions for Mac now come ready to download for Macs with an Apple chip only. On an Intel Mac, you can still build Mousse from its source code.
- Settings > Devices is new. It shows this computer and one device side by side: what each may do on the other, and every way they connect, which you add, turn off or test in one place.
- Agents and bots that read a page in the browser now also see what is typed in its fields, passwords too. A saved password Mousse types for them stays hidden.
- A thread that has been working for a long time no longer looks stuck on "Running tools" when you open it: you see its latest steps, with none missing in between.
- Groups from your other devices no longer show up as "Group a1b2c3" entries that refuse to open on a device that can't join them yet.
- Your Groups on this computer are no longer lost when networking restarts or is turned off, and signing in to another Mousse ID never shows the last account's Groups.
- A bot can now remember a password you give it. It looks the password up when it needs it, so it is not sent along with every message.
- The older Spaces chat and the local agent group chats are gone from the Chats tab, with their commands. Groups and your bots stay as they are. Chats you made there stay on disk but no longer show.
- Voice chat now speaks the replies in a new chat, instead of staying on Thinking.
- `mousse-cli update` now picks the newest version made for your computer, instead of failing when the latest one is not out for it.
- When you write while a bot is still answering, you get one fresh reply that covers everything, not the old answer with more added under it.
- On Linux and macOS, Stop now ends a Claude Code that does not close by itself, along with the commands it left running.
- Bots follow fewer rules: a bot can now tell you which model it runs on and what stopped it, and sign in to a site in its browser.
- A reply can now hold up to ten applets.
- In voice mode, an email, draft or long list you ask for now goes in the chat as normal text, and the agent just says it is there instead of reading it all aloud.
- When you ask another model for a review in a thread, the main agent now gets its answer with your next message by itself. Remove it above the message box, or use a side chat to keep it separate.
- The sidebar's Working list opens faster when you point at it, even while the mouse is still moving.
- Clicking outside a window such as New thread, Search, New project or an image preview no longer closes it. Press Escape or its close button.
- Clicking New thread no longer flashes its small menu for a moment, and the project picker now fades out when it closes.
- A link to a thread on another of your computers now shows as that thread's name while you write, not as a long address.
- The three dots under Working now say "Waiting…" until the agent starts its reply. "Thinking…" shows only while it thinks.
- With Group by status on, the open thread now leaves Working as soon as its work ends.
- A message you send while the agent works now goes in before it starts more tools, on every provider, and the button that skips the wait is now called Send now.
- The line under a bot's name in its chat opens the list of its jobs and threads again, in place of the separate jobs button.
- Mousse no longer freezes for several seconds when it tidies up the storage of a thread that just finished.
- Group channels now show their recent messages at once when you open them again, even after a restart, and stay where you were reading when new ones arrive.
- Browser tabs now share the room as you open more, with short names and each site's icon.
- Links that open a new tab, and middle clicks, now work on every page in the browser, and closing a page keeps the tabs you opened from it.
- Right-clicking a page in the browser now offers links, images, text editing, search and page actions.
- An Antigravity thread no longer looks busy for up to an hour after its reply when a command it had asked for was canceled.
- You can now pick an element of a page, or take a picture of the whole page, and add it to the chat.
- Clicking a page the agent is using now lights up Take control.
- Other computers on your Mousse ID account now keep their saved identity when networking restarts, so links to them keep working.
- Files an agent attaches to its reply now show as small previews, the same as files you send, and a video opens in a player over the chat.
- On a Mac, Mousse now tells you when macOS may be blocking it on your local network, and opens the setting that fixes it.
- Claude Code models stay selectable with a note when your gateway does not list them.
- A message sent while the window is reconnecting to Mousse now waits and sends by itself once it reconnects, with Cancel, instead of failing with "Something went wrong".
- A bot's chat header shows again what the bot is working on under its name: typing, the job or thread it runs, or what it is waiting on you for.
- On a Mac, only one Mousse background service runs at a time now, and the networking helper has only the permissions it needs.
- Usage History counts thread worktrees under their project, lists chats without a project as No project, names new Antigravity sessions after their thread, and estimates Gemini costs.
- Each device now shows once in Devices, however many times it was paired, and there is one Remove that ends both sides and says which computers it couldn't reach.
- Pairing a device again right after you removed it, or after a restart, no longer hangs or leaves only one of the two connected.
- Adding a device is one page: the code to scan is already there, and a link, an address or an SSH name from the other computer goes in the same box.
- Changing what a device may do here now applies at once, without the device dropping off and coming back.
- When Mousse opens on a thread of another computer, that thread now keeps updating. Before, it could stop after ten minutes, or after the other computer was away, until you opened it again.
- If you lower a device's access, turn it off or remove it while its threads still run here, Mousse asks before it changes anything.
- What needs you in Devices, such as a device asking to connect or one to pair again, is listed at the top in plain words with its button.
- Turn on Tailscale or a tunnel on two paired computers and they now use it by themselves. A device is no longer held to the way it was paired over, and nobody types an address.
- When connecting to a device fails, Mousse now says what went wrong and what to do in plain words, never with an internal code.
- A bot can be on all your devices, also ones you add later: turn it on in New bot or in the bot's About. Pairing a phone no longer asks about bots.
- What a device may do with your bots now follows its Access: every device you let in can chat with the bots you share with it, and one with Full control can also set them up. The separate switch for bots is gone.
- A tunnel added by its https:// link no longer says "Couldn't connect from here".
- A paired device now shows once, says when the other computer stopped letting this one in, and one Remove clears it for good on both computers.
- When another computer removes this one, it now leaves your device list by itself, and pairing the two again right away always works.
- Pairing by hand with a computer that Mousse ID already connected now finishes instead of waiting forever.
- Computers signed in to the same Mousse ID now also connect straight over your own network, without turning anything on, so they keep working while Mousse's servers are away.
- Signing out of Mousse ID no longer breaks the pairing of a computer or phone you had paired by hand, and signing in no longer asks about a computer you already paired.
- A pairing that expired, was declined or was given up now goes away by itself instead of staying half finished.
- Adding an SSH route to a Linux computer running the AppImage now connects.
- A command line command whose output is closed early, for example piped into `head`, now stops quietly instead of showing an error window and staying open.
- Cua Driver for computer use now updates along with Mousse, by itself, between agents' turns. Settings shows its version, and a failed update says why, with Retry.
- Group bots whose device was removed or unlinked now appear as Inactive and cannot be mentioned or added to channels.
- Dragging the side panel or the sidebar wider or narrower is smoother in chats with long replies.
- A bot holds its updates while you type and sends them after your message, and what it sent while you were away shows in one "While you were away" view.
- Using your own Cloudflare tunnel now gives you a box to paste its address right in the setup, then makes the link.
- Long dictations from your phone now show up about as fast as short ones, because your computer transcribes them while you talk.
- What a bot needs from you shows one thing at a time above the message box, with Skip on questions, and bots no longer send "Still need your answer" reminders.
- Starting networking over now keeps your saved local network and route settings, and Settings shows local network discovery as off whenever the network helper is not serving it.
- Computers can read the Mousse relay list from the live Mousse Plus server again and reconnect over relays.
- Resizing the side panel keeps the latest messages in view during a reply.
- Right-click a tab in the side panel to close it, the others or all of them, or to reopen the last one you closed.
- A bot's chat shows one live bubble at most, with "+2 more" when several things run, and says what the bot is doing in one place.
- Bots now reply in one message: a question sits inside the reply, a job's report is no longer followed by a second reply, and bots ask fewer questions.
- Hosted Group chats stay connected while idle instead of dropping and reconnecting behind proxies.
- Bots no longer say "Waiting for internet" when your computer is only busy, and when the internet is really gone they show it once and carry on by themselves when it is back.
- Files agents explicitly hand over now show as openable chips under the reply on any device, and home-relative file paths (`~/...`) open from chat on this computer.
- Stopping a thread no longer freezes Mousse for a few seconds when the computer is busy.
- Threads, subagents and background work cut off by an update, a restart or a crash now carry on by themselves, with a note that Mousse restarted. After you quit Mousse they wait for Continue. You can turn this off in Settings.
- Devices already connected over your local network are no longer probed every minute in the background.
- A computer on your Mousse ID account now keeps its Mousse relay route listed under Devices routes when connected over another route, so you can see and pick it.
- Answering an approval for Claude's background work after its reply no longer blocks your next message to that thread.
- A message shows as sending as soon as you click Send, even while its files are getting ready.
- A quote opens the folded reply it points to and highlights the quoted words.
- Local threads show when they are opening or refreshing a saved conversation.
- Phones and computers on the newest network engine reach computers on older Mousse builds through Mousse relays again.
- The takeaway note above the message box now goes away once it is sent.
- On macOS and Linux, threads no longer show a false "Drive not connected" warning for folders on your main drive when the computer is busy.
- Settings → Storage now lists every worktree by state, with its size, last use and why, and lets you restore, trim, keep ready, forget or remove each one.
- You can now name extra folders to trim per project, such as .venv, in Settings → Storage.
- Bots and threads remember how you left the side panel, including its width and whether it was open. Threads also remember when you hide the info card.
- Browser observations now include bounded visible page text, distinguish pending navigations and failed captures, refuse blind clicks when the model cannot see images, and deliver browser pictures to Gemini Helium on Antigravity.
- Group channels hide the Refresh messages button while live updates are connected, showing it with Retry only when reconnecting or unavailable.
- A message from your phone waits for an approval card restored after a restart, then runs after you answer it.
- Clicking the reply count on a finished turn's Worked for line now opens only the hidden replies, keeping tool calls and thoughts collapsed, and agents are guided not to bury answers before trailing tool calls.
- Disk usage now counts the built-in browser's data, with a button that clears its cache and keeps your sign-ins, and shows what Other is made of.
- When a drive holding worktrees has less than 10 GB free, Mousse trims dependency folders from the worktrees used longest ago until there is room again.
- A finished dispatch's worktree is now saved and removed right away, and a thread whose worktree folder is missing comes back from its latest turn.
- Settings → Storage no longer shows the browser captures rule, the paused cleanup notice or the recommended rules notice, which no longer did anything.
- Picking Browser in a bot's side panel now shows one new tab instead of two.
- A bot's request for help in a browser tab now leaves an Open tab and Resume card in chat that stays open past provider timeouts, and asks the bot to look at the page again after you resume.
- Deleting a thread is faster, and its worktrees are now saved instead of kept on disk, so they no longer fill it up.
- Mousse ID now says Limited or Offline instead of Connected when Plus or its relay is not fully working.
- Bug reports still go through when one Mousse Plus server is down.
- A phone's routes in Settings → Devices no longer list this computer's tunnels and relays, so removing one there can't turn them off for every device. Manage them in Reach this computer.
- Worktrees unused for 14 days (subagents after 1 day) are now saved and removed to free space, and come back with their files when you use the thread.
- A bot's header now names the work it is doing, not work held for hours, and its work list shows each task's status in full with tooltips beside the list.
- A bot's automation run that was cut off and left waiting for you now ends when the automation runs again, so it no longer sits held for hours.
- When a thread a bot started asks you several questions at once, the bot can show them as one card in its chat, and one Send passes all your answers to the thread as yours.
- When a phone or another computer picks a model this computer refuses, it now shows the reason instead of "couldn't confirm".
- A bot's side panel opens again after you have looked at an automation run on the Automations page.
- Storage cleanup now frees space by deleting node_modules and build folders from worktrees unused for 3 days (subagents after 1 day); the next build installs them again.
- A bot that hands your request off to work now always says what it is doing, and a longer reply it writes then is no longer cut to nothing.
- When you message a bot while it is still answering, the reply it already wrote now shows instead of being dropped.
- Read aloud and voice chat now softly highlight the sentence being spoken without shifting text or covering find matches.
- Limits now loads remote limits, merges Codex accounts, shows OpenRouter balance, hides local servers, and is compact.
- Personal bots can now use local models and API-key providers again, and providers that cannot run bots show up in the bot model picker with the reason why.
- Read aloud and voice chat now briefly point to code, diagrams, large tables, applets, images, files, formulas, and links instead of skipping them, keep supported voice expression tags, and speak with smoother pauses.
- Local file links and inline code chips in chat now look quieter so replies are easier to read, and web links show each site's own favicon when available with the monochrome icon as a fallback.
- Inline review cards at the end of a chat now leave room below them so the floating background-work pill does not cover them.
- Typing in a bot or Group chat no longer jumps the messages on each keystroke or pops up Go to latest when you are already at the bottom.
- A bot's browser tabs now show even when the thread right panel is closed.
- Opening a new browser tab from your phone no longer crashes the desktop app while the phone controls the browser.
- Hosted Mousse Groups now receive new messages live without a manual refresh, and if live updates drop they quietly reconnect and check for new messages in the background.
- Group chats now use the same message box as personal bot chats, with emoji, dictation, keyboard shortcuts, and the `@` bot picker built in. Attachments stay hidden until Groups support files.
- Group chats now open a bot picker when you type `@`, send resolved bot mentions when the Group engine supports them, and show a plain notice instead of silently ignoring `@Name` when it does not or when the bot is not in the channel.
- Read-only reviews and subagents on OpenCode now work in your own folder and can only read, instead of running in a separate copy.
- Group channel messages now use the same rounded chat bubbles, grouped sender layout, hover actions (read aloud, copy, reply), and expandable bot run details as personal bot chats.
- Same-network discovery now keeps recent announcements so dropped queries do not lose nearby computers, and stops retrying blocked outbound dials when an inbound direct connection already works.
- Forking from any finished turn now works even when that turn has no code checkpoint, and applets in forked threads and side chats render, save state, and can be edited.
- Tabs a bot opens appear beside yours without switching away from your page. The bot can keep using them on later runs.
- Settings now detects Windows Firewall block rules for mousse-helper.exe and active Public networks, and shows plain steps to allow Mousse.
- Opening a busy Group channel now keeps the last messages on screen, spaces out retries with jitter, pauses retries while the window is hidden, avoids duplicate opens and reconnect refreshes, and stops pass supply from getting stuck behind a full queue.
- Ask to close voice chat out loud and it asks you to confirm before ending once its reply finishes speaking.
- Voice chat and Read Aloud speeds now step by 25% up to 3x, work without blocking on approval prompts in Ask or read-only modes, and carry over when Read Aloud runs on another computer.
- Offered messages passed from a bot on another computer now fold behind the bot message chip and show that bot's face, colour and clean message text instead of a raw quote header.
- Background command and system notices no longer show up as queued messages on phones or desktop, consecutive command finishes collapse into one expandable row, and waiting steers keep live thinking in place.
- Search in the sidebar, Command Palette, and agent tools now covers personal bot chats, matches multi-word queries across messages and titles, and shows matching archived threads while searching.
- Creating a Mousse Plus Group now retries once after a dropped connection if Plus never received it, and records why setup stalled.
- You can now join a Group by pasting an invite link or code from the Join button in the Groups sidebar or from the Create a new Group dialog.
- Bots in a Group now show their own picture in lists, replies and mentions.
- The subagents list beside a thread on another computer keeps up again: running subagents show, rows no longer stick on Starting, and finished ones stay listed.
- Groups now show an Invite people button in the header and settings, list pending invites you can copy or revoke in the session, and explain invite and join errors in plain words.
- You can mute a thread to silence its notifications and badge count, or hide it for a set time, until it replies, or forever, and bring it back from the Hidden filter or search.
- Short or quiet dictation clips are recognized more reliably with Moonshine speech models instead of coming back empty or cut off.
- In voice chat you can always talk over a reply to stop it, and the Interrupt by voice setting is gone.
- Voice chat's "One moment" style updates now start at once and no longer hold up the reply.
- Read Aloud and voice replies sound calmer: natural pauses at commas, dashes, colons and sentence ends, and no clipped word endings.
- Kokoro read aloud sounds more natural: English words are pronounced the way the voice was trained, and short replies no longer sound rushed.
- Short spoken words like "yes" or "stop" are recognized more often with Parakeet speech models.
- Reading aloud with another computer's voice starts the next sentence sooner and keeps natural pauses.
- Voice chat replies start sooner: spoken messages think at the lowest level, and a bot's chat keeps its warm Claude process.
- Selecting text shows only Read aloud and Reply, Review with… in a message footer is now an icon button, and message timestamps and actions always sit below their message.
- A message you send while Claude starts a turn by itself, after a background task, now goes into that turn instead of waiting until it ends.
- A device paired with IP now connects right away instead of showing offline until Mousse restarts.
- A message you send while the agent thinks, writes or only reads files now goes in at once; it waits only for a command or an edit that is running.
- Type /sidechat in a thread to open a new side chat, and add a question to send it there right away.
- The phone app lists archived threads under Archived again, not with the open ones.
- Group settings now show message retention of 0 as Forever instead of 0 days, and let admins set it back to Forever.
- When making a new thread's worktree was stopped halfway, trying again now also works in projects with symbolic links or very many files. Before, it failed every time.

- Group settings now lay out your bots with full-width names and descriptions, clear mention summaries, themed Add and Who can mention dialogs, and a confirmation before removing a bot.

- Groups stay listed across refreshes and connection blips, new Groups show up right away, and a channel that cannot open says why and retries.
- A note Mousse sends the agent while it works, such as your answer to its question or a subagent's result, no longer shows as raw markup in the Steer block.
- A background helper now opens in the side panel beside its chat and shows what it writes, kept up to date after the turn ends.
- Creating a Group no longer warns you to check its status when setup just takes a little longer.
- Joining a Group no longer fails when your computer's clock runs a little behind the Group's server.
- Computers linked through your Mousse ID now show their real name instead of a generic label like "Linux x64".
- Opening a remote subagent that runs on this computer now opens it directly instead of showing a pairing error.
- The title bar has one pencil: rest on it for Thread, Quick chat (Ctrl/Cmd+Alt+N) and New project…, and click it to start a thread.
- A long message sent into a running reply no longer leaves the chat on blank space when it folds.
- Typing in a bot chat no longer lags in long chats.
- Your messages and subagents start right away again when many agents are busy, instead of waiting up to minutes.
- Ask another model to review a reply: Review with… on a reply or selected text, @ a model, or type "ask <model>" and press Tab.
- The model you ask for a review now sits in your message where you typed it, so Backspace removes it, and you can pick how hard it thinks.
- Reviews by Antigravity now start read-only instead of failing, and an agent that cannot be kept read-only reviews in a copy of its own.
- A review shows right in the chat with its answer, and you can send its takeaways to your next message.
- Agents can start a subagent that already knows the conversation so far, on exactly the model you named.
- A message you send while the agent works now goes in at once, shows what it waits for, and offers Send now.
- A message you send while the agent works no longer also shows a "Steered" banner above the composer; it shows in the reply.
- Switching back to a thread now opens it where you left off reading, instead of at the bottom.
- A bot's list of threads it started keeps them after its chat is reset, and threads on hold get their own heading.
- A file a reply on another computer handed you now opens in the Files side panel instead of a popup.
- A bot's picture saved again under the same name now shows the new version instead of the old one.
- Opening a thread from a link now keeps the sidebar on the list you picked and scrolls to that thread.
- Subagents keep the icon and model they ran on after you switch the parent thread's model.
- The Threads tab's project filter now takes several projects, and "All projects" unticks or ticks them all.
- The sidebar keeps the list you picked (Projects or Threads) after a project path, a bot's "See all" or a thread link shows another one.
- Links in a bot chat open in that bot's browser, and Ctrl/Cmd+click opens them in your own browser.
- You can now stop a bot while it works on a wake-up, a thread's update or another bot's message.
- Your replies in a bot chat now keep their quote after they are sent, even right under the message they answer.
- Turns and Git actions start sooner when many threads are open.
- Pinned threads stay at the top of the Threads list while Group by status is on, even while they work.
- A bot you add to a Group now answers when people mention it, also right after you add it. In Group info, choose which tools it may use there: none until you do.
- You can let your bot use its memory in a Group, in Group info. It then reads what it saved from your private chats, which can show in its answers, and keeps notes for that Group alone, encrypted on your computer. It is off until you switch it on.
- Opening a web page no longer refuses sites whose names start with fc or fd, and never reaches devices on your own network.
- Jumping to a removed message in a bot chat now says it is no longer available.
- New long bot replies stay expanded while you stay in the chat, and fold when you come back.
- Two of your computers now stay connected when the Wi-Fi drops out for a few seconds, once both have this version.
- After a longer network drop, your computers now find each other on the local network again sooner.
- A bot on another computer no longer stops taking new chats because one of its chats is busy.
- An agent waiting on another thread is now still told when that thread finishes, even if the first try to tell it fails.
- Agents can now see why a subagent or watched thread is still waiting, and whether its last run paused, failed or was stopped.
- A bot chat no longer jumps while older messages load or replies arrive, and your own scroll stops Go to latest.
- Reduced disk and CPU work on turns by indexing `effects(run_id)` and masking only the latest reply for sidebar previews.
- Opening a thread that takes a moment to load now shows a quiet loading indicator instead of a blank screen.
- Opening a long chat whose newest messages fit in less than a screen no longer jumps down when older messages load above them.
- Mousse uses less graphics power while replies stream and dialogs cover running tasks.
- You can finish creating a Group on Mousse servers after updating the desktop app.
- Create a Group from the Groups list with no setup first: it turns on networking for you, never the old Bridge.
- Antigravity turns no longer stop after 15 minutes while a long command runs, and a command that never ends is named in the error.
- Uploads from another device report progress sooner and save it in larger batches.
- Provider launch settings and sign-out state are saved with each provider entry.
- Antigravity uses agy, and Grok Build is the Grok agent in Providers.
- Requests to another computer now ask for an update when that computer cannot do what you asked.
- Thread links wrapped alone in inline code now appear as clickable thread chips.
- Agent notes fold behind the turn summary and group into one expandable row when shown.
- Markdown checklists now keep normal text styling, nesting, bullets, hanging alignment, and themed checkboxes.
- Empty Projects sidebar and new chats now offer direct Open folder and Clone repository actions.
- Worktree cleanup can now remove large ignored dependency and build folders while preserving other ignored files.
- Computers can reconnect when their clocks differ by up to 30 seconds.
- Computers signed in with your Mousse ID connect automatically. Change access in Settings → Devices.
- Sidebar filter: "All projects" toggles all, Bot picks several bots, and Archived hides unticked projects.
- In bot chats, a reply quote shows a photo icon and "photo" or "3 photos" instead of the file names.
- Read Aloud starts playing right away, pauses smoothly, and reads markdown, links, dates, numbers, and nested brackets naturally without speaking punctuation or paths.
- Cancelling a bot terminal restart or retry no longer opens a shell on a computer from an earlier move.
- The Working section grows smoothly on hover again instead of stuttering for over a second.
- After you submit a sign-in code, Mousse shows progress and confirms when you are signed in.
- Finished background helpers no longer show as working again when a new turn starts.
- Antigravity sign-in no longer opens a blank page: sign in with Google, then paste the code it shows.
- This computer uses one switch for thread access, and bot faces use one style with no Labs toggle.
- Phones you allow on your Mousse ID account appear in Devices, where you can inspect and remove the routes they use.
- On Linux, the window uses less GPU while a thread works or a reply streams, with the same rounded corners.
- A bot message that was sent just before the computer stopped can be recovered when the device reconnects.
- Antigravity 1.6 and later can use less memory when two chats run at the same time.
- Add one of your bots to a chat Group, and choose who can mention it there.
- Cancel a Group while it is being created, leave a hosted Group or delete one you own.
- Transfer Group ownership to another member from Group info.
- Groups on your own server can now set how long messages are kept, mute a channel for yourself, let only admins post in a channel, and leave or delete a Group. A channel says when older messages were removed.
- Live messages in an open chat Group now highlight mentioned bots as they arrive.
- Create a Group on your own server: connect it with its setup link and code, and see your devices in Group info.
- A phone on your Mousse ID account no longer gets "forbidden" from this computer until you restart it.
- Agents reading a page no longer see any part of a password or its length, even after Show password.
- Reminders under a bot's reply are compact rows with a live countdown, Pause, and Cancel with Undo. Asking a bot for its reminders shows the same rows.
- Pause works on the reminders of a bot on another computer, and a row says why when Pause, Resume or Cancel fails.
- A bot chat message's time sits at the end of its last line when there is room.
- Dictation sent to another computer is much faster when Mousse's window there is hidden or covered.
- Mousse uses less memory in plain chats by waiting to load unused panels and code highlighting.
- Thread links from bots and agents open on all your computers. Older ones open when this computer lists the thread.
- Pointing at a thread link underlines it instead of drawing a box around it.
- Hide all in a provider's model list now hides every model. With a filter typed, it hides only the ones that match.
- Error reports are sent anonymously through Mousse, no GitHub account needed. File with gh still uses your own.
- In the side panel browser, agents fill a field by its label and are told about CAPTCHAs, cookie walls and sign-ins.
- An open chat Group now shows new messages and member changes as they happen.
- Opening a thread shows its own model in the model picker at once, not the model of the thread you had open before.
- Sent messages no longer get stuck on "Sending…": a small clock shows until sent, or "Not sent" with Retry.
- Your message now shows above the agent's Thinking row when a queued message starts its turn.
- A phone on your Mousse ID account can be allowed on your other computers too, from one Allow.
- Turning Networking back on works again on a computer that joined another computer's network.
- Agents can search any folder by its full path and run commands like `npm run format`. Whole-disk searches stay refused.
- Pages with a CAPTCHA, cookie wall, or sign-in or access error now open with a short note instead of failing.
- Mousse's own browser no longer tells sites it is automated, the same as the browser in the side panel.
- Browser actions now say when nothing checked their result, instead of always saying it worked.
- Agents fill forms more reliably: empty fills clear, typing goes at the end, and shortcuts reach the page.
- A bot's browser screenshots are saved to its files, not sent to you on their own. The bot shows one when it chooses.
- Every browser view has one take-over button: press it to use the page yourself, and again to hand it back.
- A subagent can take its parent's browser tab and hand it back. It goes back by itself when the subagent stops.
- Nightly builds now offer a newer stable release when there is one, and stay on nightly after installing it.
- Reloading an in-app browser tab from another device reloads just that tab, not the whole Mousse window.
- The account menu and Devices scramble your Mousse ID email until you click it, like provider emails.
- With Asks first on, a bot can use a connected extension's tools again. Only tools that change things ask first.
- An agent can fall back to a model with no price data, such as a local model, without the costlier-fallback switch.
- Groups on your own server can now add and edit channels, change who may add channels or invite, and share invite links.
- A bot's list of running work and threads no longer gets cut off by the pane around it.
- The + next to Groups creates a Group hosted by Mousse Plus, and the new Group shows in the sidebar with #general.
- While a connection runs through the Mousse relay, Devices shows what is left this month and when it resets.
- Devices names relays as your relay or the Mousse relay, not by address, and uses a trusted relay without asking.
- A Claude Code workflow now shows its phases and agents while it runs: above the message box, in Nest and in the chat.
- A message to a bot that waits for your permission no longer counts as Not now. The ask stays open until you answer it.
- The sidebar's Working section now shows two threads at rest and grows only while you point at it.
- A long thread title in the sidebar no longer pops a tooltip over the list; its side card shows it in full.
- Appearance settings have separate controls for window transparency and for frosted glass on menus and dialogs.
- On Linux Wayland desktops, Mousse now runs natively on Wayland. The translucent window has no background blur there.
- Pairing again with a device makes a fresh pairing, and the old one's access goes with it.
- The account menu now says to sign in again when this computer has no email saved for your Mousse ID.
- A message you send while an agent runs a tool now waits for it, and is never read as you declining it.
- A message sent while an approval or question waits no longer answers it. It goes in once you answer the card.
- An empty message box no longer opens far too tall in the side panel.
- A phone you blocked on your Mousse ID account now shows Blocked on its row, with Unblock to let it ask again.
- A thread on another computer you read before opens at once from its copy here. A slow update says "Syncing…".
- A phone's level now changes at once on its row, and Remove from your account opens Devices.
- The app no longer freezes for seconds on long threads while the disk is busy.
- With a connected Groups profile, you can read and send channel messages in Chats.
- A watched browser page no longer freezes for up to ten seconds after a click, and shows the new page once it loads.
- A thread's shared browser pages are tabs in its side panel, and opening the panel never opens a page by itself.
- A bot's side panel now works like a thread's, and hiding its browser preview no longer closes the page.
- Files you choose for a page's upload go only to that upload; if the page asks again, you choose again.
- A Mousse ID phone's level changes on its row, it is removed in the dashboard, and Sign in shows with networking off.
- In a narrow bot chat, the buttons under the message box stay on the right.
- Opening a running thread no longer leaves you scrolled into blank space below its latest reply.
- Google sign-in pages now offer to restart sign-in in your default browser.
- Copy link on a thread now makes a link that opens the same thread on any of your computers, and says why when it can't.
- A phone or computer that forgot this computer can pair with it again through the relay, with a new link and code.
- A phone on your Mousse ID account asks before it can use a computer. Allow it there, or let phones in without asking.
- Your account is called Mousse ID, and a free account shows Free instead of Plus.
- The sidebar's Working section grows on hover only when it hides threads, and slides smoothly.
- Settings, Devices lists the phones signed in to your Mousse ID account, and tells you when a new one joins.
- A message with a file or thread link sent to a thread on another computer no longer shows twice in the chat.
- The old networking account is gone, with its hosted relay and phone sign-in. Mousse ID replaces it.
- Mousse ID now shows in the sidebar account menu and setup, with the linked email, Manage in dashboard and Sign out.
- Signing in to Mousse ID now finishes in your browser, with Paste code if it does not come back on its own.
- Devices tells you when two computers claim to be the same one, and lets a computer start again as a new one.
- The threads sidebar gives most of its height to the list or Working section you point at, or that holds your thread.
- Pi threads now load rarely used tools only when they need them, so every new thread starts with a much smaller prompt.
- Tagging a bot on another computer no longer makes the bot offer it to the bots of the computer you wrote from.
- A document or applet in the side panel shows one tab, not a second row of it, and its tab icon says what it is.
- Mousse now runs on Electron 44 (Chromium 152), so the in-app browser keeps up with current Chrome.
- Mousse now needs macOS 13 or later. Macs on macOS 12 stay on the version they have.
- Closing a bot's browser tab from another of your computers now closes it there, from its tab or its floating preview.
- A private or expiring thread's lock and clock now sit before its title in its card, not on lines of their own.
- Settings, Speech picks which computer to set up from a dropdown instead of a row of tabs.
- A bot can ask you to step in on its browser page, such as to type a code, and your phone shows it.
- Files you send in a thread show as tiles in one scrolling row: a PDF shows its first page, a sound plays in place.
- A picture a bot of another computer saves again under the same name now shows its new version in the chat.
- Picking a second account of a provider now runs the chat on it, and the model button names the account.
- Typing from a phone into a bot's page is refused once the focused field changes, as in a thread's browser.
- A thread link in the chat of a bot on another computer opens that thread, or says which computer it looked on.
- Sign in to Mousse ID in Settings, Devices with email or Google, and see how much of your free allowance is used.
- Settings, Labs, Advanced has a Mousse ID address field, for testing another server.
- Stop shows progress immediately and clears when the thread stops, even if its activity updates late.
- A direct link to a phone stays up through short pauses, and reconnects at once after a quick switch back.
- Closing a bot's browser tab or dismissing its floating preview now closes it at once, even from another computer.
- A bot and its helpers can close any tab in the bot's own browser.
- A message with a thread link sent to a thread on another computer no longer shows twice in the reply.
- In-app browser pages get only a few safe permissions, and give the same answer when they ask and when they check.
- Closing a Bash terminal from your phone no longer waits several seconds for the shell to exit.
- Typing into a thread's browser from another device stops if the focused field changes, so passwords stay put.
- A thread you opened before in a side panel shows its messages at once, not "Connecting" again.
- A key pasted in a chat now gets one quiet hint to save it as a secret and never holds up Send
- A secret an agent asks for can be answered from any of your computers, and its card clears on all of them
- Agents can show you a saved key or share it with another thread, after you allow it on a card
- When you paste a key in chat and say to use it, agents give one short heads up at most, then use it

- A bot that hits its provider's rate limit through a gateway now pauses with one note, not an error on every try.
- An agent waits 10 minutes for a secret, then carries on. The request stays open a day, and a late answer reaches it.
- A full-size picture from a bot on another computer opens faster on the phone.
- A paired phone can answer a thread's request for a secret.
- A message sent from your phone or another computer while a reply is starting now joins it instead of failing.
- In the browser, an agent waits for a scroll to stop before clicking, and says so when a box it ticks does not change.
- From your phone you can now send a thread videos and files up to 2 GB.
- From your phone you can now send a bot videos and files up to 2 GB.
- You can now close a browser a bot's thread left open, and a bot can close its own old tabs.
- Pictures and files from another computer load faster: each comes in one stream instead of many small pieces.
- A bot only says it closed a tab once it is really closed, and can close a browser its thread's subagents left open.
- Answers to approvals and questions on another computer now get through when it is busy, and retry when it is offline.
- Tooltips in the bot checklist and other small popups now open beside the popup instead of covering it.
- A photo copied and pasted into a message is sent as its own file when the clipboard has it, not as a much larger PNG.
- On Linux, the command line tool and Connect over SSH keep working after Mousse closes or restarts.
- Antigravity now shows its signed-in email, hidden until clicked, like the other AI providers.
- A computer id this computer does not know now says so, instead of "The delegation is invalid or expired".
- Calls to another computer no longer stay busy for minutes after a wake; short busy spells retry quietly.
- After an update, Mousse shows what changed since the version you used before.
- Settings lists what changed in every version.
- Mousse no longer gets busy and slow while windows check on long threads.
- Every device now shows which version of Mousse it runs, in Devices and in bots.
- The Usage tab shows the current limits of your other computers.
- Paired devices can read this computer's provider limits, split by account.
- The command line tool now works on Linux computers with no screen attached.
- The window no longer keeps reconnecting and retrying many times a second.
- A bot's reply time no longer covers its copy and reply buttons.
- The To-dos card no longer fails for a thread on another computer with a long task list.
- Deleting a thread also removes its agents' scratch folders, its pasted files and its saved message text.
- Deleting a thread now also removes the copy of the chat that Claude Code, Codex and Pi keep themselves.
- The in-app browser is a real browser tab now: Google sign-in works and stays signed in, and agents, your phone and your other computers share the same tab.
- One toggle button in the browser toolbar takes a tab over from the agent and hands it back.
- Your Mousse ID now shows its picture and username in the sidebar and in Settings.
- You can now change your Mousse ID picture to one of the 12 swirls in Settings → Devices.
- The New Thread project picker stays open after a double-click on New Thread or a drag that starts inside the picker.
- A Mousse ID picture or username changed elsewhere now shows as soon as you press Refresh in Settings, and a picture that failed to load tries again when you are back online.
- Each device's Routes in Settings → Devices now lets you choose which ways it may use to reach this computer.
- A terminal closed right after it opened no longer takes 7.5 seconds to end now and then.
- On a Mac with Apple's own Git, messages and Git actions now start a little sooner.
- Settings, Devices no longer warns about Local Network access while a device is connected over your network, and no longer blames a firewall when your other computer is only set not to use this one. It says so instead.
- For a device that connects to this computer, Add a way no longer claims that it isn't on a relay.
- When two of your computers update at about the same time, neither shows the other as Failed any more. It follows the update already running there and shows how it ended. A computer that did fail now says why in the same window.
- Typing, streaming replies and switching chats are smoother.
- The record Mousse keeps of its runs now grows more slowly on disk. An earlier version can open it after `mousse-cli engine prepare-downgrade`.

## 0.2.1-nightly.20261213.280 (2026-12-13)

- On Linux, the AppImage opens again in a Wayland session.
- Opening another computer's bot browser now says why it could not open.
- The browser shared between you and a bot hands control back more reliably.

## 0.2.1-nightly.20261212.278 (2026-12-13)

- Bots can now run on OpenCode, within their permissions.
- Videos, sounds and PDFs show in place in a bot's chat, with one file menu.
- Files can be opened full screen and zoomed with keys, in Files and bot views.
- A bot and its owner share one list of browser tabs, with a handover between them.
- Agents read busy web pages in full and type, pick and click more like a person.
- Sign-in pop-ups open as windows, and links that open new tabs open as in-app tabs.
- Web pages in the in-app browser stop hanging on passkey requests that cannot work.
- A bot's browser shows in its side panel, and its preview shows in the chat.
- Pictures a bot's reply shows from outside its files folder now open on other devices.
- A bot of another computer offers its Files in the side panel.
- Pausing a bot keeps cut-off work and held messages in order for when you resume.
- Read aloud on another computer reads the whole reply without dropping parts.
- New phones get Full access by default.
- Devices shows more accurate results for direct connections between computers.
- Trust folder and retry fixes a thread whose project folder Git refuses.
- A failed Git command's error now says which command failed and why.
- The guided setup shows how to create a bot and turn meeting notes into an email.
- Files and desktop controls stay readable in light mode.
- The hover sidebar opens flush against the rail, with no gap.
- An AppImage update no longer keeps the old copy mounted.
- On Linux, video no longer crashes the app under Xwayland.
- The app stalls and repaints less, so it feels quicker.

## 0.2.1-nightly.20261211.275 (2026-12-11)

- Your own messages now show their formatting, as replies do.
- Side panel videos fit the panel, show a loader and explain unsupported formats.
- A local bot's browser shows inside its side panel, with no second panel.
- Bot faces on thread rows show the whole head, without a circle crop.
- A bot answers threads on computers it reaches only one way.
- The Extensions marketplace has clickable rows and an official badge.

## 0.2.1-nightly.20261210.274 (2026-12-11)

- Bots work in their own in-app browser tabs, shown in the Browser panel.
- Each bot gets its own browser session, tied to its home thread.
- An agent works in the browser tab its thread shows.
- Phones and other computers can watch and use in-app browser tabs.
- A bot can sign in with a password you saved for the site, without seeing it.
- In-app browser pages take file uploads from bots and threads.
- Dropdowns on pages in the bot or thread browser now open and can be chosen.
- In voice chat, you can ask to change speaking speed and voice settings.
- Voice chat checks it heard speech before cutting off a reply.
- Spoken replies are shorter, with short cues while tools run.
- New English read-aloud voices are available.
- Local read-aloud voices run faster.
- Read aloud skips non-Latin text and emoji in English voices.
- The bot checklist badge counts only open items and folds finished ones under Done.
- A bot reply shows each handed file once.
- Quoting selected words blinks only those words, not the whole message.
- A phone's speech goes on to your chosen computer when this one cannot serve it.
- A full wallpaper store makes room by dropping an unused image.

## 0.2.1-nightly.20261209.270 (2026-12-10)

- A new Extensions marketplace adds side panels, skills, tools and bot connections.
- Local dictation is more accurate, trims silence and guards against repeated words.
- Dictation has new settings for language, filler words and a shared vocabulary.
- Read aloud keeps punctuation and natural pauses.
- Agents reply in a read-aloud friendly way when you speak to them.
- Short voice replies that arrive late are still spoken.
- Tag a bot of another computer from the @ list.
- A phone can answer a bot's questions.
- A reply's quote in a thread takes you to the quoted message, which blinks twice.
- Threads with an open question show in Needs me while the agent keeps working.
- A bot's chat shows one sign of work at a time and never acts on a message twice.
- A long typing status no longer scrolls a bot's chat sideways.
- Notice rows are tidier, with one row per thread and provider logos.
- Stop from a paired device or agent ends the right run and nothing else.
- Another device's stale change can no longer overwrite a bot's newer settings.
- Quick actions are kept for every project on this computer.
- Sites in the in-app browser stop offering passkey sign-ins that cannot work.
- Mousse's own Antigravity install stays put when Google ships a new release.

## 0.2.1-nightly.20261209.266 (2026-12-09)

- The composer keeps focus after a new thread's first message.
- A phone that stops waiting no longer cancels a speech download it joined.
- Direct connections between computers are used by default.

## 0.2.1-nightly.20261209.265 (2026-12-09)

- Replies show when they finished in their action row.
- A new command regenerates the open thread's title.
- Bots on other computers can answer and be tagged without being shared.
- Pi threads compact their context, keeping tasks, running work and recent files.
- Antigravity threads show how much context they use.
- Pictures sent while steering a reply are resized and checked before sending.
- Long paths, links and code wrap inside reply table cells.
- PowerShell commands show like other commands in the chat.
- Repeated background command rows collapse into one with a count.
- Group by status moved into the thread filter menu.
- Threads stay in Input and Needs me while a question is open.
- Right-clicking a link offers Copy link.
- Mousse no longer jumps in front of other apps when a web page loads.
- The pull request panel shows outside images.
- Offline computers show in a compact list in updates.
- Agents use the in-app browser more reliably, including keys and clicks on sharp screens.
- An Antigravity sign-in check now says what to do instead of posing as a reply.
- Direct connections between computers can be used.
- A phone's dictation and read aloud follow this computer's Run on choice.
- Saving threads does less disk work.

## 0.2.1-nightly.20261208.261 (2026-12-08)

- The thread list is grouped by status by default.
- A project whose folder is gone is marked in the sidebar.
- A thread whose project folder is gone says so instead of failing.
- A failed worktree setup says why, and how to trust a folder Git refuses.
- Local llama.cpp thinking models offer Off, Low, Medium and High.
- Cohere Transcribe 2 Nano is available as a local dictation model.
- An agent's background commands open to show the command, with Copy and run time.
- Background commands and monitors work in a thread with no project.
- A terminal on a chat with no project opens while the agent works.
- Save as shows a download icon and progress while it saves.
- Edit is hidden in threads whose folder has no Git.
- Wake-up rows with folded work between them collapse into one.
- Pictures sent as web data save correctly, and broken saved ones show again.
- A stray click outside no longer closes a dialog with typed text.
- Text typed right after a thread chip no longer joins its link.
- Pairing a device asks how it will connect first.
- Bots on local models use a smaller setup, and can run on unchecked local models.
- Bot chats no longer post empty messages or a line above each command.
- A bot's chat on Antigravity can use Mousse tools again.
- On Linux, networking starts after an update on KDE Plasma 6.
- On Linux, agents and tools start on the right display.
- A stale connection-failed notice clears when you switch threads.

## 0.2.1-nightly.20261207.257 (2026-12-07)

- Phones given access to bots keep it, and switching Off to Use gives every bot.

## 0.2.1-nightly.20261207.256 (2026-12-07)

- The Mousse relay switch for older devices turns on again and keeps its priority.

## 0.2.1-nightly.20261207.255 (2026-12-07)

- Voice chat can ignore other voices, found in settings search.
- Stop and Send in dictation keep the last word.
- Voice chat no longer mistakes its own speaker sound for you talking.
- Kokoro read aloud keeps every word at faster speeds, and starts sooner.
- Voice chat reads finished lines sooner, at line breaks.
- A phone signed in to your account finds every bot it was given.

## 0.2.1-nightly.20261207.253 (2026-12-07)

- Behind-the-scenes fixes and upkeep.

## 0.2.1-nightly.20261206.252 (2026-12-07)

- Voice chat can use speech on another computer, and Stop ends it at once.
- An update spoken aloud never cuts off a message being read.
- Speaking over an update stops only the update, not the reply.

## 0.2.1-nightly.20261206.251 (2026-12-06)

- Web fetch reads sites that serve only data files.
- A note to a subagent by name now reaches it.
- Pi threads keep a steady setup from their first turn.

## 0.2.1-nightly.20261206.250 (2026-12-06)

- Behind-the-scenes fixes and upkeep.

## 0.2.1-nightly.20261206.248 (2026-12-06)

- Sign-in pop-ups a site opens now show in the bot browser.

## 0.2.1-nightly.20261205.247 (2026-12-06)

- Local model servers show the Mousse mark.
- Live replies to other bots now show.
- A bot chat scrolled to the end stays there as approvals or late content arrive.
- Device links stay responsive on slow disks.
- Windows shows how to fix the firewall for local network access.
- Settings lists another computer's models for a project's default model.
- A failed agent update shows plain text.
- Limit trends show the chosen computer's own readings.
- The Working section stays pinned above Archived.
- On Windows, agents installed with npm are found more reliably.
- Clicks in a watched browser tab are no longer lost during a resize.

## 0.2.1-nightly.20261205.245 (2026-12-05)

- Watch and use a remote thread's browser, which loads local pages from that computer.
- Open local tabs and see terminals running on another computer.
- Send files, pictures, short videos and voice replies to threads on another computer.
- Files handed over by another computer's thread or bot open here like local ones.
- A bot of another computer has a Terminal tab that opens a shell in its folder.
- Bots of other computers send and receive files up to 50 MiB, including SVG.
- Videos play in the bot file viewer.
- Fork, schedule and read threads on another computer from agent tools.
- The command line tool works on threads of another computer.
- The automations inbox includes runs on your other computers.
- Errors on another computer's thread say which computer and why.
- A failed turn on another computer offers Roll back there.
- Messages from your own bots are trusted as your own.
- Files attached from outside a thread's folder are kept with the thread.
- Delete answers once a thread is in the trash.
- Cleanup no longer keeps worktrees for files Mousse can restore.
- Clear cookies and Clear cache clear the open tab's session.
- Claude sign-in check failures are explained.
- New threads are created faster.

## 0.2.1-nightly.20261205.240 (2026-12-05)

- A subagent call now says subagent, not thread.

## 0.2.1-nightly.20261204.238 (2026-12-05)

- New chats remember the last computer, model and permission mode.
- Reply tables keep readable columns and scroll sideways.
- Hover a thread's pull request count to see its pull requests, checks and review.
- The sidebar can group threads by status.
- Thread rows are tighter, with no branch name.
- Text size, margins and wrap can be set for Markdown files.
- Manage projects and quick actions across computers in Settings.
- Agents and bots can hand you files, shown as chips under the reply.
- Background work lists each task by name, with its own Stop.
- Tapping a reply quote takes you to the quoted message.
- Right-click a picture to save it.
- Videos can be previewed before sending.
- A bot's work for you shows one live bubble until its report replaces it.
- Bots can steer the threads they started, and wait on threads on other computers.
- A bot's memory gauge shows your part, and a full memory says what to free.
- A thread shows Done only once its work has settled.
- The permission shield keeps its mode and stays usable during a turn.

## 0.2.0 (2026-12-04)

- You can reply to any message in a thread.
- Background work now shows as a small panel above the message box.
- Videos play in a pop-out viewer.
- PDF, Word, Excel and PowerPoint files can be previewed in Files and bot panes.
- Right-click a file link to show it in its folder or copy its path.
- Pick which project copy to work in before sending, and new chats reuse the last one.
- Grok Build replaces the Grok CLI as a provider.
- The model picker shows each provider's logo on every row.
- A new Connections page in Settings lists your devices and this computer.
- You can give a device a nickname that only this computer sees.
- Agents can watch pull requests and wake up on new or edited comments.
- A thread now lists the scheduled jobs its agent created.
- Chats delete faster, and threads load while others are still saving.
- Thread titles are better, and Regenerate title gives a different one.
- Fixed updates that could get stuck and fail to install.

## 0.1.5 (2026-12-02)

- A floating pill window offers dictation, voice chat and quick questions to your bot.
- The pill can record long meetings and write meeting notes, with computer audio on Windows.
- Voice chat now works in the message box of threads and bot chats.
- Threads, projects, bots and terminals on your other computers work like local ones.
- Pair computers by name or IP address, add a Windows computer over SSH, or pair your phone.
- Personal bots can move to another of your computers and be shared with your phone.
- Bots run commands in a sandbox you can turn on or off, with network access as an option.
- Share named secrets with a thread or bot using /secform, with expiry and single use.
- Connect GitHub from Settings, and clone your repositories when making a project.
- Roll any provider tool back to the version that last worked, in one click.
- Signed macOS builds now update themselves, and background services can update too.
- Local model servers can be connected as a provider.
- OpenCode runs with Ask and Auto-accept edits modes and names its threads.
- Failed provider requests are retried up to 10 times before the turn gives up.
- Search threads also finds threads on your other computers by their messages.
- Long threads load older messages a few turns at a time, without jumping.
- Plan mode is gone; read-only subagents take its place.
- Command-line tools start in about 0.1 seconds instead of about 2.

## 0.1.4 (2026-11-26)

- Pair your computers on the same network or over the internet, and pick what each may do.
- Side chats let you ask a question beside a thread without adding to it.
- Thread rows show two lines with status, branch and model, and a card when you hover.
- Search and filter threads by computer, project or bot, including what messages say.
- One search box now finds threads, archived threads, bots, chats and messages.
- New thread lets you pick a project from a grid, and Add project can clone from GitHub.
- Agents can use apps on your computer, after a short setup card.
- OpenCode and Antigravity are now available as agent providers.
- The Usage page shows history, limit trends and Antigravity limits.
- New threads start and get their titles faster, and long threads open quicker.
- Agents can start background commands and watches that report back to the thread.
- A finished reply folds in place, and folds you open stay open.
- Bots can use every tool a thread can, keep a checklist, and work with no time limit.
- Bots ask before sending or changing things, and can keep pasted keys as secrets.
- Bot faces have new colours, bigger eyes and a mascot on the empty Bots page.
- The window is frameless with a rounded chat pane, and opens on your last view at startup.
- The computer stays awake while threads, subagents or bots are working.
- On Windows, a tray icon shows Mousse keeps running after you close its window.
- Drag files out of Mousse into Finder or Explorer.
- Errors have a Report button that drafts a GitHub issue for you.

## 0.1.3 (2026-11-16)

- Make, chat with and schedule personal bots that keep their memory.
- Bots can use the browser, ask you questions with answers to tap, and remind you later.
- Bot chats read like a messenger, with emoji reactions, find, and slash commands.
- Pick a character and eye shape for each bot's face.
- Agents can start and manage threads and subagents on your other computers.
- Phones and other computers can chat with a computer's bots.
- Edit an earlier message, or fork a thread from any finished turn.
- The new /goal command keeps a thread working until the goal is met.
- Reply to selected text, and send messages while a reply is still running.
- Choose which hunks and lines to commit, and revert files or hunks from the Changes tab.
- Themes with your own CSS, custom fonts, and an optional frosted glass composer.
- Back and forward buttons and the open thread's path now sit in the title bar.
- The update button also updates Claude Code, Codex and other agent tools.
- Threads are stored in a faster database, and long threads open at their newest page.
- Replies stream more smoothly, and the app uses less memory and graphics power.
- Read aloud starts in about 2 seconds and uses much less memory.
- A shortcut (Ctrl/Cmd+Shift+Space) starts and finishes dictation.
- Describe an automation in words, and read every run in one inbox.
- Choose a toast, system notification or sound for each thread event.
- Threads can be private to one computer or delete themselves after a set time.

## 0.1.2 (2026-11-03)

- Claude Code, Codex, Cursor, Grok, Antigravity and other coding agents now run inside Mousse.
- You can sign in a second Claude Code or Codex account from the app.
- Use Mousse from your phone to follow threads, read live replies and send messages.
- Sign in with a Mousse ID in one click, and your phones and computers join without a code.
- See and run threads on your other computers from the same list, and add one over SSH.
- Open a thread's folder on another computer in your editor, including JetBrains IDEs and Zed.
- Read messages aloud and dictate messages with local speech models.
- Update Mousse from inside the app, from stable or nightly releases.
- A new side panel shows the thread's Git state, pull requests, checks and subagents.
- Stage, commit, pull and manage branches in the app, with a suggested commit message.
- Create a pull request from Mousse, start a thread from one, and get told about its reviews.
- Review a turn's changes as full diffs and leave line comments for the agent.
- Press Ctrl/Cmd+K for a command palette, Ctrl/Cmd+F to find text, and rebind shortcuts.
- Find files by name, search file contents and mention folders in your message.
- Replies show Mermaid diagrams, math, GitHub callouts and code highlighting in every language.
- Each thread has a permission mode, and approval requests show inline with Approve and Deny.
- Subagents show as cards in the chat, and Stop now stops them too.
- Scheduled jobs pick their model and mode, and can be started by a webhook.
- A run that hits a usage limit pauses and continues when the limit resets.
- New chats work in their own copy of the project, and deleted threads can be restored.

## 0.1.1 (2026-08-19)

- Your own prompts stay pinned at the top of the chat as you scroll.
- The app remembers your default model.
- Thread titles come from your first words unless you pick a model to write them.
- You can define your own agent modes in files, with their own permissions.
- Added a new dark theme in the style of VS Code.
- The chat shows more reliably when a reply is running or finished.

## 0.1.0 (2026-08-11)

- Mousse is a desktop app for chatting with AI coding agents on your projects.
- Work in many threads at once, each with its own conversation and model.
- Agents can read and edit files, run commands and use a built-in browser.
- Agents can start subagents, follow their progress and stop them.
- Type a new message while a reply is running to queue it or steer the agent.
- Stop a reply at any time, and paste images into your message.
- Each thread can work in its own copy of the project, so changes stay apart.
- Undo, revert or fork a thread from any message.
- Edit files in a built-in code editor, and use a terminal that keeps its history.
- Sign in with ChatGPT, Grok and other providers, and see your subscription usage.
- Keep a task list that you and the agent can both edit.
- Use Mousse from the command line, with the same threads and models.
- Chat with your agents from messaging apps using slash commands.
- Choose an appearance theme, with a see-through glass window option.
