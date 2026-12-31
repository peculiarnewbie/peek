# Comparing the browser Kit

Run `./test.sh shots` from the web package after building. Chromium renders
the shipping Solid components and Blood Kit with the same synthetic records
and the shipping styles. No real camera, pairing key or desktop is used.
The script leaves both PNGs for each comparison in
`../../.out/shots/screenshots/{shipping,blood}-<state>-<width>.png`.
The two viewports are 1366×768 and 390×844 at DPR 1. Counts include any
pixel where at least one RGB channel differs.

30 of 42 comparisons matched exactly. Welcome, Machines, Plugins, Keyboard
settings, Machines settings, Plugins settings, connecting, live, paused,
blocked, the keyboard dock, empty stats, the direct pairing prompt and
the scanner matched at both widths. Shortcuts also matched at desktop width
and the provider page at phone width.

| State | 1366 | 390 | Observed difference |
| --- | ---: | ---: | --- |
| stream | 141 | 141 | Text rasterization inside the 33×8 px tail of the Stream breadcrumb |
| general | 69 | 69 | Text rasterization inside the 24×11 px tail of the General breadcrumb |
| toolbar | 0 | 31,697 | The Favorite row has an empty control slot. In one column the grid adds its 8 px gap above Shortcut A and shifts the following rows |
| keys | 4,171 | 2,751 | The fixed Send keys menu and the toolbar composite their shadows differently from the nested, absolutely positioned menu. Labels and rows align |
| provider | 30 | 0 | The machine name is an underlined link instead of a button. The phone layout hides the name |
| picker | 98,563 | 89,734 | Dialog surface and underlying provider header, as described below |
| approve | 107,431 | 89,349 | Same dialog and header differences. The destination in the formatted approval sentence is plain text instead of bold |

In the reference fixture the picker stylesheet precedes the global styles,
so `.panel` wins and the translucent surface blends down to RGB 24/24/24.
The Blood build applies `.machine-picker` last, using its opaque 26/26/25.
This two-level difference covers most of each dialog. The picker fixtures
also include the provider header behind the dimmed backdrop.
Both settings breadcrumbs have identical wording and position. Only glyph
edges differ. The Kit writes the slash and name as one text node.

These are static fixtures. They cover the main screens, without exhaustively
enumerating every focus state, permission, error, confirmation, grid, filter,
provider, preset, mode of the dock or live chart. The separate browser flows
exercise more states and compare the desktop canvas after each ACK.
