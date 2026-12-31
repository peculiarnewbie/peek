# Comparing the browser Kit

Run `./test.sh shots` from the web package after building. Chromium renders
the shipping Solid components and Blood Kit with the same synthetic records
and the shipping styles. No real camera, pairing key or desktop is used.
The script leaves both PNGs for each comparison in
`../../.out/shots/screenshots/{shipping,blood}-<state>-<width>.png`.
The two viewports are 1366×768 and 390×844 at DPR 1. Counts include any
pixel where at least one RGB channel differs.

29 of 42 comparisons matched exactly. Welcome, Machines, Plugins, Keyboard
settings, Machines settings, Plugins settings, connecting, live, paused,
blocked, the keyboard dock, empty stats, the direct pairing prompt and
the scanner matched at both widths. Shortcuts also matched at desktop width.

| State | 1366 | 390 | Observed difference |
| --- | ---: | ---: | --- |
| stream | 141 | 141 | Confined to a 33×8 area of the Stream heading |
| general | 69 | 69 | Confined to a 24×11 area of the General heading |
| toolbar | 0 | 31,697 | At phone width Shortcut A and the following rows start 8 px lower |
| keys | 4,171 | 2,751 | Send keys menu shadow and edges around the toolbar and menu |
| provider | 2,692 | 2,152 | Machines link, star, Screen button and attribution replace the machine back button and app tabs |
| picker | 100,564 | 91,811 | Same header under the overlay and a slightly lighter dialog surface, including RGB 26/26/25 versus 24/24/24 |
| approve | 109,432 | 91,426 | Same surface and header differences, destination name lacks bold emphasis |

These are static fixtures. They cover the main screens, without exhaustively
enumerating every focus state, permission, error, confirmation, grid, filter,
provider, preset, mode of the dock or live chart. The separate browser flows
exercise more states and compare the desktop canvas after each ACK.
