import type { Release } from './worker.ts';

// All interpolated values have passed the registry's integer and hex checks.
export function landing(release: Release) {
  const { apk } = release;
  const preview = 'viewer' in release;
  const hosted = release.scope === 'dev.peek.hosted/hosted/1';
  const title = preview ? 'Android preview' : hosted ? 'Peek Hosted for Android' : 'Earlier Peek for Android';
  const download = preview ? 'peek-' + apk.version + '.apk' : hosted ? 'apk' : 'peek-android-' + apk.version + '.apk';
  return page({
    title, download,
    intro: preview ? 'This older preview opens a view-only USB test desktop. <a href="/android/">Get Peek for Android</a> to connect to your own machines.'
    : hosted ? 'The same Peek you use in your browser, with the Solid client bundled in the APK. Open your machines, desktop and plugins over Tailscale.'
    : 'View and control your computer over Wi-Fi or Tailscale. Save your machines and choose one to open as soon as you launch Peek.',
    size: Math.ceil(apk.size / 1024) + ' KiB',
    version: `${preview ? 'Preview' : 'Early access · ' + release.name} · Build ${apk.version}`,
    rows: preview ? `<div class="row">Viewer ${release.viewer.version}<small>${Math.ceil(release.viewer.size / 1024)} KiB</small></div>` : '',
    checksums: `<small>APK</small><code>${apk.sha256}</code>
${preview ? `<small>Viewer</small><code>${release.viewer.sha256}</code>` : `<small>Signing certificate</small><code>${release.certificate}</code>`}`,
    notes: preview ? '<p>Open Peek Preview to check for updates to this experiment.</p>' :
    hosted ? `<p>Connect Tailscale on this device. Open a pairing link, scan the QR code in <strong>Peek Hosted</strong> or enter your machine’s full Tailscale name and one-time code.</p>
    <p>Peek Hosted runs in Android System WebView. Pair once for this app, even if you already use Peek in Chrome. Long-press its icon and choose <strong>Check for updates</strong> to look for a signed APK. Android asks before installing it.</p>
    <p>Need a plain HTTP connection on your LAN? The <a href="/android/native">earlier Android app</a> installs separately and keeps its own machines.</p>` :
    '<p>Open <strong>Peek</strong> and paste a pairing link from your computer, or enter its address and one-time code. Use HTTPS or a trusted network.</p><p>This native app installs separately from Peek Preview. Pair your machines again. To update, download the latest APK here and install it over this version.</p>',
    manifest: (preview ? 'release' : hosted ? 'hosted' : 'native') + '.json',
  });
}

type Page = {
  title: string; intro: string; download: string; size: string; version: string; rows?: string;
  checksums: string; notes: string; manifest: string;
};
export function page(p: Page) {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${p.title} · peek</title>
<link rel="icon" href="/icon-192.png">
<style>
*{box-sizing:border-box}html{color-scheme:dark;background:#0e0e0e;color:#f5f4ee;font:16px/1.55 system-ui,sans-serif}
body{margin:auto;max-width:610px;padding:clamp(24px,6vw,64px) 22px}header,footer,.row,header a,.download{display:flex;align-items:center}
header,footer,.row{justify-content:space-between;gap:12px}a{color:inherit;text-underline-offset:4px}
header a{font-size:24px;font-weight:650;letter-spacing:-1px;text-decoration:none;gap:9px}header span,small,footer{color:#aaa9a2;font-size:14px}
h1{font-size:clamp(32px,7vw,46px);letter-spacing:-.05em;line-height:1.12;margin:52px 0 15px}
p{color:#c4c3bc;margin:0 0 24px}.download{background:#b1e8c7;color:#13281c;border-radius:12px;font-weight:650;text-decoration:none;padding:14px 18px;gap:12px;justify-content:center}
.download:hover{background:#c9f3d9}.download span{font-weight:450;font-size:14px}
section{margin:34px 0 24px;border-block:1px solid #333;padding:20px 0}.row+.row{margin-top:10px}
strong{font-weight:550}.verified{color:#a4daba;font-size:14px}details{margin-top:20px}summary{cursor:pointer;color:#c4c3bc}code{display:block;overflow-wrap:anywhere;font-size:13px;margin:10px 0;user-select:all}
</style>
<header><a href="/"><svg width="27" height="27" viewBox="0 0 26 26" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="4" width="22" height="16" rx="4"/><circle cx="13" cy="12" r="3" fill="#84dca6" stroke="none"/><path d="M9 23H17"/></svg>peek</a><span>Android 13 and newer</span></header>
<main><h1>${p.title}</h1>
<p>${p.intro}</p>
<a class="download" href="/android/${p.download}"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>Download APK <span>${p.size}</span></a>
<section><div class="row"><strong>${p.version}</strong><span class="verified">✓ Signature verified</span></div>
${p.rows ?? ''}
<details><summary>SHA-256 checksums</summary>${p.checksums}</details></section>
${p.notes}
</main>
<footer><a href="/android/${p.manifest}">Signed manifest</a><a href="/docs/">Peek docs</a></footer>
</html>`;
}
