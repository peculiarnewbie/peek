# Setup, Service, Tailscale & Security

Platform installation details, Windows service mode, Tailscale Serve, self-updates, and the security model for **peek**.

## Windows

### Logon task (default)

```powershell
peek install
```

Windows asks for administrator rights once so peek can:
- Add a Windows Firewall rule (private networks and Tailscale addresses only; `--no-token` restricts it to Tailscale only).
- Copy itself to `%LOCALAPPDATA%\Programs\peek\peek.exe` and create an elevated, hidden logon task logging to `%APPDATA%\peek\peek.log` (elevation lets peek inject input into Administrator windows like Task Manager and installers).

Flags passed after `install` are saved for that installation. Re-running `peek install` without flags keeps existing flags; `peek install --defaults` clears them. `peek uninstall` removes everything.

From a source checkout, `.\scripts\install-autostart.ps1` (from an elevated PowerShell) runs the built binary in place (`-Remove` undoes it, `-PeekArgs '...'` sets flags).

### Windows Service (login screen, lock screen & UAC)

A logon task only runs inside your user session and cannot see or control the login screen, lock screen, or UAC secure desktop. Install peek as a Windows service to cover all of them:

```powershell
peek install --service
```

- The service runs as `SYSTEM` in Session 0 (listening and keeping connections alive) and spawns a Session 1 screen worker that follows Windows onto the secure desktop and back.
- On sign-out or user switch, connections stay open and resume on the login screen.
- Binary: `%ProgramFiles%\peek\peek.exe`. Config, token, paired browsers, and log (`peek.log`): `%ProgramData%\peek` (readable only by Administrators and the user who ran `peek install --service`).
- Existing token and paired browsers migrate automatically from `%APPDATA%\peek`.
- For login-screen access over Tailscale, enable **Run unattended** in Tailscale's settings.
- **Ctrl+Alt+Del** from the toolbar requires enabling Windows' software SAS policy for services:

  ```powershell
  reg add HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System /v SoftwareSASGeneration /t REG_DWORD /d 1 /f
  ```

> **Trust note:** anyone with the access token or a paired browser can sign in at the login screen and approve UAC prompts. Keep tokens and paired browsers on devices you trust as much as the PC itself.

## Linux (Wayland)

peek supports Wayland compositors that implement the wlroots protocols (**niri**, **sway**, **Hyprland**, **river**). GNOME and KDE Plasma do not expose these protocols.

### Keyboard input (`/dev/uinput`)

Keys are injected through `/dev/uinput`. Check write access with `getfacl /dev/uinput` (look for `user:<you>:rw-`). If missing, add a udev rule as root:

```sh
echo 'KERNEL=="uinput", SUBSYSTEM=="misc", TAG+="uaccess", OPTIONS+="static_node=uinput"' \
  | sudo tee /etc/udev/rules.d/60-peek-uinput.rules
sudo udevadm control --reload && sudo udevadm trigger --name-match=uinput
```

Without it, screen viewing, mouse input, and typed text still work.

### Autostart (systemd user service)

```sh
peek install
```

Copies peek to `~/.local/share/peek/peek` and writes `~/.config/systemd/user/peek.service`. View logs with `peek logs` or `journalctl --user -u peek`. `peek uninstall` removes both.

### Firewall

If a firewall is enabled (e.g. `ufw`), allow port `9182` on Tailscale and your LAN (not needed when connecting via `tailscale serve`):

```sh
sudo ufw allow in on tailscale0 to any port 9182 proto tcp
sudo ufw allow from 192.168.0.0/16 to any port 9182 proto tcp
```

## Hosted client & Tailscale Serve

`https://peek.peculiarnewbie.com` (and `https://next.peek.peculiarnewbie.com` for `next`/Blood builds) is a single static client that connects directly from your browser to each paired machine over Tailscale. Machine lists and tokens stay in your browser; nothing relays through the site.

1. Enable **HTTPS Certificates** once per tailnet in the Tailscale admin console under **DNS** (note: machine and tailnet names appear in Certificate Transparency logs).
2. Run `peek pair` on each machine. If Tailscale Serve isn't already forwarding to peek, `peek pair` configures `tailscale serve --bg http://127.0.0.1:9182` (or use `--serve-port 8443` / `10000` if port 443 is already taken by another app). On Linux you may need `sudo tailscale set --operator=$USER` once.
3. Open the printed link or scan the QR code (valid once, for 5 minutes). In Chrome, allow **Local network access** when prompted.

Manage pairings with `peek clients` and `peek unpair <id>`.

To install the direct machine page as a standalone PWA on a phone/tablet, open `https://<machine>.<tailnet>.ts.net/` in Chrome and pick **Install app** / **Add to home screen**. Never expose peek with `tailscale funnel`.

## Self-update & channels

Installed hosts check for updates every 6 hours and show an **Update** button on the machine card and in Settings. Updates download from GitHub Releases, verify against `SHA256SUMS`, swap the binary atomically, and restart.

```sh
peek update                    # update to the latest on the current channel
peek update --check            # check without installing
peek update --rollback         # revert to the previous binary
peek update --channel next     # switch to nightlies (https://next.peek.peculiarnewbie.com)
peek update --channel stable   # switch back to stable
```

## Security

- **Authentication:** every WebSocket and provider request requires either the host's access token (`%APPDATA%\peek\token`, `%ProgramData%\peek\token`, or `~/.config/peek/token`) or a paired browser token (stored hashed in `clients.json`).
- **Network scope:** connections from non-private, non-link-local, non-Tailscale addresses are refused.
- **Origin checks:** WebSockets are only accepted from the host's own page (matching `Origin`) or the configured `--web` origin (`none` disables hosted origins).
- **Transport:** encrypted by Tailscale's WireGuard tunnel (and HTTPS via Tailscale Serve for the hosted client); plain HTTP on a LAN.
- **Plugins & `--view-only`:** plugins run with peek's privileges (`SYSTEM` under the Windows service). Remote plugin install from a browser defaults to **off** for the Windows service (`peek plugin remote-install on|off`). `--view-only` blocks desktop input, clipboard, plugin changes, and provider actions.
- **`--no-token` mode:** only accepts connections from a Tailscale IP *to* the host's Tailscale IP (plus loopback) with an IP, `localhost`, bare hostname, or `*.ts.net` `Host` header (blocking DNS rebinding). The hosted client still requires a paired token.
