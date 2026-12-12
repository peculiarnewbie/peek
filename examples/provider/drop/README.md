# Drop

Send text, HTTP(S) links or one file at a time between machines paired in
the same hosted Peek browser. The sender selects a machine and approves
each delivery. You can also open the inbox from the machine's own client.

## Try it

Use a current Peek host and Node.js on both machines. Install the whole
folder on each, including its local copy of the [SDK](../../../sdk/).

```sh
peek plugin check examples/provider/drop
peek plugin add --link examples/provider/drop
```

1. On the hosted site, open **Drop** on the sending machine. Paste text or
   a link, or choose **This device** to select a file from the device
   running the browser.
2. To send from the remote host instead, set **Optional folder to send
   files from** in its Drop settings to a trusted, absolute folder path.
   Choose **Host folder**. Drop lists up to 100 non-hidden regular files
   from the top level. It skips symbolic links and does not enter subfolders.
   Anyone with write access to that machine through Peek can read those
   files. Leave this setting empty if you only want browser uploads.
3. Choose another paired machine running Drop. Review the destination and
   message or filename and size, then press **Allow once**. Keep Peek open
   until you see the receipt. Cancelling an approval sends nothing. If a
   transfer loses its reply, check the receiving inbox before retrying.
4. Open the receiver's **Drop** to copy text, download a file, forward an
   item or delete it. Links are displayed as text and never opened for you.
   A download leaves its original in the inbox.

## Storage and permissions

- The host keeps up to 100 items and 256 MiB of files in Drop's plugin
  data folder. New deliveries are refused when full. There is no automatic
  expiry. Deleting an item removes it for every viewer. Removing the
  plugin normally keeps its data unless you choose to delete it.
- One file can be at most 64 MiB. The filename is a display label. The
  receiver stores files under generated IDs so equal names do not overwrite
  each other. Each download uses a fresh, one-use offer. Drop does not run
  received files or write to the sender's shared folder.
- Text and links must fit in a 4 KiB JSON operation. The hosted client
  mediates the transfer, including files from a remote folder or forwarded
  from an inbox. No public sharing link, external storage service or direct
  network connection between the two hosts is needed.
- View-only sessions can read and download inbox items. They cannot send,
  receive new writes, remove items or read the optional outbound folder.
  A receiver exposes only a delivery receipt, never its inbox or file paths,
  to the sending plugin.
