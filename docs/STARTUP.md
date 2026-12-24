# Mousse MMS launch on startup

Mousse Main Service (MMS) can start automatically when you log in (or at boot on servers)
using platform-native mechanisms. The `mousse-cli service install` command delegates to
`src/mms/startup/`; this document describes what it does and how to install, verify,
or remove autostart manually.

## Multiple profiles and background work

Start one MMS daemon for an installation home, not one daemon per profile. It owns the profile service graphs, scheduled occurrences, and durable workflow recovery. GUI disconnect and profile switching leave background work running. A waiting scheduled workflow retains its occurrence and receipt until terminal completion; the next claim resumes the same run. Stopping the daemon joins owned work before it lets go of the home.

Keep `MOUSSE_HOME` stable across GUI, CLI, and autostart. Separate development worktrees use isolated homes by default. Back up the installation home, including profiles and migration records, before upgrading. Use [the support guide](implementation/agent-platform/usage-and-support.md) for profile removal, browser setup, and workflow recovery behavior.

The new networking asks once, when a profile's networking is first turned on, whether to install this entry
([net/engine-login-start.md](net/engine-login-start.md)).

## Overview

| Platform | Mechanism | Config location |
|----------|-----------|-----------------|
| Windows | Task Scheduler (`ONLOGON`), registry fallback | Task `MousseMMS` or `HKCU\...\Run\MousseMMS` |
| Linux (Debian/Ubuntu, Fedora/RHEL, etc.) | systemd user unit | `~/.config/systemd/user/mousse-mms.service` |
| macOS | launchd LaunchAgent | `~/Library/LaunchAgents/com.ryspa.mousse.mms.plist` |

All platforms run the same command:

```text
<path-to-mousse-cli> service run
```

`MOUSSE_HOME` is set to your Mousse data directory (typically `~/.mousse`) so the
service finds configuration and state.

### CLI commands

```bash
mousse-cli service install    # detect platform and install autostart
mousse-cli service uninstall  # remove autostart
mousse-cli service status     # show whether autostart is configured (via startup API)
```

`service install` requires the path to the `mousse-cli` binary and your home directory;
the CLI passes these automatically. The unit (Linux) or LaunchAgent (macOS) is written under
your own home directory, where `systemctl --user` and `launchctl` look, while `MOUSSE_HOME`
in it names Mousse's data directory.

Run from an AppImage, the Linux unit names `$MOUSSE_HOME/bin/mousse-cli`, a small script that starts the
AppImage file. The AppImage's own mount is gone once the command ends, so the unit never names a path in it.
An update that renames the file points the script at the new one.

`mousse-cli service install --headless` adds `Environment=ELECTRON_DISABLE_SANDBOX=1` to the
Linux unit. An unpacked headless build has no setuid Chromium sandbox helper and, on recent
Linux, user namespaces are restricted for unprivileged users, so it would not start without
the opt-out. The service shows no windows and runs no renderer, so the sandbox protects
nothing it uses. The daemon removes the variable from its own environment right after it
starts, so terminals, agents and tools it launches do not inherit it. Adding a machine from the
app uses this flag.

---

## Windows

### Primary: Task Scheduler

On install, Mousse creates a logon task named **MousseMMS** that runs:

```text
"<cliPath>" service run
```

Manual install (replace the path):

```powershell
schtasks /Create /F /SC ONLOGON /TN "MousseMMS" /TR "\"C:\path\to\mousse-cli.exe\" service run"
```

Manual uninstall:

```powershell
schtasks /Delete /F /TN "MousseMMS"
```

### Fallback: registry Run key

If Task Scheduler creation fails (for example, insufficient rights), install falls back to:

```text
HKCU\Software\Microsoft\Windows\CurrentVersion\Run
```

Value name: **MousseMMS**

Manual registry install:

```powershell
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v MousseMMS /t REG_SZ /d "\"C:\path\to\mousse-cli.exe\" service run" /f
```

Manual registry uninstall:

```powershell
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v MousseMMS /f
```

### Verify on Windows

1. Open **Task Scheduler** → Task Scheduler Library → look for **MousseMMS**.
2. Or check the registry Run key in `regedit` under the path above.
3. Run `mousse-cli service status` for a summary.

### Troubleshooting (Windows)

- **Task exists but service does not start**: open the task’s **History** tab in Task
  Scheduler; confirm the CLI path is correct and that `mousse-cli service run` works when
  run manually in a terminal.
- **Only registry entry**: you may be on the registry fallback; ensure the quoted path in
  the Run value is valid.
- **Permission errors**: try installing from an elevated PowerShell, or use the registry
  fallback manually.

---

## Linux (systemd user units)

Debian/Ubuntu, Fedora, RHEL, and most modern Linux desktops use **systemd**. Mousse writes
a **user** unit (no root required):

**File:** `~/.config/systemd/user/mousse-mms.service`

```ini
[Unit]
Description=Mousse Main Service
After=network.target

[Service]
ExecStart=/path/to/mousse-cli service run
Restart=on-failure
RestartPreventExitStatus=75
Environment=MOUSSE_HOME=/home/you/.mousse

[Install]
WantedBy=default.target
```

Exit code 75 means that another Mousse service already runs the home folder: systemd does not try again then.

From an AppImage the unit also has `KillMode=process`, and the desktop app adds that line to an older unit when it starts
the service. systemd then stops only the service, which ends its agents and commands itself. Without it systemd also stops
the program that serves the AppImage's files, and the service crashes or a dead mount stays in `/tmp`. A `KillMode=` of
your own, in the unit or in a drop-in, is kept.

If the service dies hard (killed, out of memory), the next one first ends the agents and background commands it left. It
knows them by the id systemd gave that run. What you started in a terminal is not ended for this.

Install then runs:

```bash
systemctl --user daemon-reload
systemctl --user enable --now mousse-mms
```

### Manual install

```bash
mkdir -p ~/.config/systemd/user
# edit ~/.config/systemd/user/mousse-mms.service (contents as above)
systemctl --user daemon-reload
systemctl --user enable --now mousse-mms
```

### Manual uninstall

```bash
systemctl --user disable --now mousse-mms
rm ~/.config/systemd/user/mousse-mms.service
systemctl --user daemon-reload
```

### Headless servers and VPS (linger)

User systemd services normally stop when you log out. For MMS to run at boot **without**
an interactive login (common on VPS/servers), enable **lingering** for your user:

```bash
loginctl enable-linger $USER
```

On Fedora/RHEL you may need `sudo`; on Debian/Ubuntu the same command usually works for
your own user. After enabling linger, re-enable the unit:

```bash
systemctl --user enable --now mousse-mms
```

### Verify on Linux

```bash
systemctl --user is-enabled mousse-mms
systemctl --user is-active mousse-mms
systemctl --user status mousse-mms
```

### Troubleshooting (Linux)

- **`systemctl: command not found`**: this host may not use systemd; autostart via this
  module is not supported.
- **Unit enabled but inactive after reboot**: enable linger (see above) or ensure you log
  in graphically if you expect a desktop session.
- **Logs**:

  ```bash
  journalctl --user -u mousse-mms -f
  journalctl --user -u mousse-mms --since today
  ```

- **Wrong CLI path**: edit the unit file, then `systemctl --user daemon-reload` and
  `systemctl --user restart mousse-mms`.

---

## macOS

Mousse installs a **LaunchAgent** (per-user, at login):

**File:** `~/Library/LaunchAgents/com.ryspa.mousse.mms.plist`

The plist runs `mousse-cli` with arguments `service` and `run`, sets `RunAtLoad`, keeps
the process alive on non-successful exit, and sets `MOUSSE_HOME`.

Install uses:

```bash
launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.ryspa.mousse.mms.plist
```

On older macOS, fallback:

```bash
launchctl load -w ~/Library/LaunchAgents/com.ryspa.mousse.mms.plist
```

### Manual uninstall

```bash
launchctl bootout gui/$UID ~/Library/LaunchAgents/com.ryspa.mousse.mms.plist
rm ~/Library/LaunchAgents/com.ryspa.mousse.mms.plist
```

### Verify on macOS

```bash
launchctl print gui/$UID/com.ryspa.mousse.mms
ls ~/Library/LaunchAgents/com.ryspa.mousse.mms.plist
```

### Troubleshooting (macOS)

- **Agent not loading**: open **Console.app**, filter for `com.ryspa.mousse.mms` or
  `mousse`; fix paths in the plist if the CLI moved.
- **Permission or path issues**: ensure the CLI path in the plist is absolute and
  executable (`chmod +x` if needed).
- **After macOS upgrade**: try `launchctl bootout` then `bootstrap` again, or use
  `launchctl load -w` on older systems.

---

## API reference

The startup module exports:

```ts
export type StartupPlatform = 'windows' | 'linux-systemd' | 'macos'
export function detectPlatform(): StartupPlatform
export async function installStartup(opts: { cliPath: string; homeDir: string }): Promise<void>
export async function uninstallStartup(): Promise<void>
export async function startupStatus(): Promise<{ installed: boolean; detail: string }>
```

Errors include a **manual command** string when a system tool fails, so you can retry the
same step by hand.
