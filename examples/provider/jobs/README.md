# Jobs

This Node plugin simulates a queue of three jobs. Running a job moves it to
Completed in memory. Restarting the provider resets the queue.

From the repository root, choose a new folder for the standalone copy. The
generator copies the provider, page and SDK helpers and writes a manifest.
It refuses to overwrite an existing folder. No package install is needed.

```sh
node examples/provider/jobs/create.mjs ./jobs
peek plugin check ./jobs
peek plugin dev ./jobs
```

Open the printed URL and try **Review queue** and **Run next**. The card,
Stats and app share the same queue. Edit `page/index.html` to reload the
app without resetting the queue. Press Ctrl+C to stop the preview.

To try hosted navigation, settings and a second machine, run
`peek plugin add --link ./jobs` on the host.

1. Choose **Review queue** on the hosted machine card. The card uses
   `openApp('Review queue', 'queue')` to open the Queue tab.
2. Switch to **Completed**, then use Back and Forward. The page reads
   `onContext`, requests changes with `setRoute` and falls back to local tabs
   with older clients. The direct client keeps the route in its panel.
3. Under **Settings → Shortcuts**, pin **Run next** for this machine.
   Open its desktop toolbar, run one job, then check Completed. A view-only
   machine still lets you review the queue and disables the shortcut.
4. Choose **Plugin settings** in Jobs to change the queue title. The page
   shows this button and **Screen** when the client supports them.
5. Pair a second machine running this same Jobs provider. In **Another
   machine**, choose **Read queue totals** to pick it and read its totals, or
   choose **Run next there** to request the write after Peek asks for approval.
   The page receives only a one-use handle and the totals. It never receives
   the other machine's name, host or token. A view-only source or destination
   disables the write operation.

See [the provider](provider.mjs) for the shared card and Stats view,
toolbar callback, remote operation declarations and action. [The page](page/index.html)
renders snapshots and uses `pickMachine` followed by `invokeMachine`.
