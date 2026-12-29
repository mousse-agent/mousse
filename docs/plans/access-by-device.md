# Access by device

What another device may do on this computer: one mode for each device, checked in one place. The words are the [glossary](../GLOSSARY.md)'s.

**Status:** built. It replaces "Access by person", which gave a mode to a person and asked whose each device is. Whose a device is says nothing about what it should be able to do, and nobody wants to fill it in. What that plan built and this one keeps (one gate, what a reader gets, who started the work, asking the thread that started you, a thread keeps its mode) is described here as it is.

## 1. The modes

| Mode | The device may |
|---|---|
| **Off** | Do nothing. It only knows this computer exists |
| **Read-only** | Read threads and chats, in all projects or in the ones ticked |
| **Full** | Do everything, as somebody sitting at this computer can |

- **One mode per device, and each direction has its own.** A laptop can have Full on a server while the server is Off on the laptop.
- **Every device starts at Off** until somebody picks a mode, one on the Mousse ID too. Pairing asks for the mode and nothing else, and nothing is chosen beforehand.
- **A mode is changed on the computer it is for, or from a device with Full there.** Lowering it stops whatever the device has going there, at once. A pick is saved as it is made; it is asked about first only when it stops running work, or when a device lowers itself.
- **Projects belong to Read-only.** It is all projects until some are ticked. What was ticked is kept while the device is Off or Full, and is ticked again when it goes back. Full has none: it runs commands, and nothing on a normal computer keeps those inside one folder.
- Nothing runs with less than was asked for: it is allowed, or it is refused. Nobody is asked to approve single requests.

## 2. Access isn't passed on

A, B and C are paired. Work that A started on B wants to reach C.

| Case | What C does |
|---|---|
| A has Full on C, B has Full on C | Runs it |
| A may only read on C, B has Full | Answers what A may read, and nothing else |
| A is Off on C | Refuses |
| C doesn't know A | Refuses |
| B's own work, nobody else in it | B's mode alone counts |
| C itself started the work on B | B's mode alone counts |

**How.** Each piece of work keeps the devices it came from (`Starter`: this computer, or one or more devices). When it calls another computer, the call names them by their network identity: the public key on the engine, the node id on the old network. C looks each one up among its own devices and takes the lowest of their modes and B's. Projects are the ones all of them may read.

- B can only name more devices, never fewer rights than it has: a name can lower what C allows and never raise it.
- B itself still needs Full for A there, or A's work could not run on B at all.
- Work whose starter isn't known stays on B.
- C has to understand the names. An older Mousse refuses them, and the work is told so.
- **A phone with Full counts as the computer it is connected to.** It is a remote control for it, so it is not named.
- **A turn that several devices wrote in** names all of them, from the moment each one joined. So any device with Full can write into a running turn, and from then on the turn reaches only as far as every one of them may.
- **The thread that started a thread can always be asked** (section 5). That needs no mode, since it answers for itself.

What a device did or was refused stays in the log of the computer it did it on, under the device's name.

## 3. Rules that must hold

Each has an automated test.

1. A device below Full changes nothing here, whichever way it comes: a call, a live view, a tunnel, a saved result, an agent, a bot.
2. Anything not listed as reading needs Full, and what isn't listed at all can't be opened from outside.
3. Only this computer, or a device with Full here, changes a mode. An account, a server or the other side of a pairing can't.
4. Work reaches another computer only as far as every device it came from may go there.
5. With ticked projects, nothing of the others leaves the computer: no name, title, count, search hit or live update. What can't be placed is left out.
6. A turn runs in its thread's mode. If that isn't possible, it is refused and nothing starts.
7. Lowering a mode or removing a device ends what it has going at once: open views and terminals, running turns, queued messages, goals, schedules, and the "Always allow" rules made from it.
8. Everything works without an account. A device taken off the Mousse ID loses its access.
9. Every change and every refusal is logged where it arrived. What the gate refuses again within the hour writes nothing. A thread in a project a device may not see is answered as one that isn't there, and that isn't logged as a refusal.

## 4. How it works

```
net_device_access  node, level (off | read | full), projects (null = all)
```

- **Storage.** One row per pairing, in the network database. A pairing without a row is Off, and the page shows it as new. Several pairings with one device share an answer: every change is written to all of them (`pairingsOf`), and a new pairing takes over what the device had.
- **One gate** (`AccessGate`). Everything another computer can open goes through it, by its name, on both networks. `READS` is what Read-only opens and `REACHABLE` is all that can be opened at all. All else in it needs Full, changing modes and pairings too.
- **What a reader gets.** One fixed, small set of fields, written out field by field: a project's id, name and order; a thread's id, title, project, times and whether it is working; its messages and what is attached. Never bots, models, devices, folders or settings.
- **The way out** (`WorkExit`). There is one way for work to reach another computer. It takes the starter, refuses one that isn't known, and puts the names on each call.
- **Lowering** (`revokeDevice`) ends what section 3 rule 7 lists. A turn this computer started goes on when a device that wrote in it is lowered, and reaches no other computer any more.

**The update.** Each device keeps the mode and the projects it has. The people and their names go.

## 5. Asking the thread that started you

A thread that a thread on another computer started can ask that one for what it lacks, with `message_parent`. The message waits here, the other computer reads it over the connection it holds, and it arrives there as a quoted note, once. The answer comes back as an ordinary message. No mode is needed for it on the other computer. The tool is there only in turns from the same devices as the thread's first one.

## 6. What the pages show

- **Settings, Devices.** The devices on the Mousse ID in a row of their own, then the ones paired by hand. Each device has two cards: the left one says and changes what the device may do here, the right one what this computer may do there. Projects are ticked under Read-only. What a device did here is in its details.
- **Another computer's Devices page** is that computer's own, for a device with Full there. Its requests are answered from it with the same question and buttons, for that computer alone. Its devices are updated from it too: to the version that computer runs, or back to the one the device kept, with the 10-second countdown on the device. The request names no version. Never from afar: the computer in use, and a device of the older networking, which may be updated over SSH.
- **Pairing** asks for the mode, in the app and in `mousse-cli`.
- **Lowering a device** says first what it ends: "Stops 2 turns and 1 schedule."
- **Where work can run.** Computers this one can't start work on are greyed out, with the reason.

## 7. What it doesn't protect against

- **Full is Full.** A device with Full can run commands here, so it can also use this computer's keys, or the `mousse` command. The names on a call are only as honest as the computer that sends them. Give Full only to a device you would hand the unlocked computer to.
- **What another computer writes back can carry a trick.** It arrives quoted, as data. That lowers the risk and doesn't remove it.
- **Reading is reading.** Whoever can read a project can read all its threads contain.

## 8. What was rejected

- **Modes for people.** You had to say whose each device is, and two of your own devices could not differ.
- **A signature on the first message that opens doors later.** It proves that something was asked for once, not that what is asked now was meant.
- **Asking before each request from another computer.** People say yes without reading.
- **Full for some projects.** Nothing holds a shell inside a folder.
- **A full turn passing its access on to where it runs.** Work a laptop starts on a server would then hold the laptop's rights on the laptop.
