// Native QR scanner bridge replacing browser BarcodeDetector + WebRTC getUserMedia.
import { createSignal, onSettled, Show } from "solid-js";
import { parseLink } from "../../../client/src/hosted";

declare const peekHost: any;

export const [canScan] = createSignal(true);
const [close, setClose] = createSignal<(() => void) | null>(null);
/** For Android's Back. */
export const scanOpen = () => !!close();
export const closeScan = () => close()?.();

export function QrScan(props: { onLink: (host: string, code: string) => void; onClose: () => void }) {
  const [note, setNote] = createSignal("Point the camera at the QR code that peek pair shows.");
  const [refused, setRefused] = createSignal(false);
  onSettled(() => {
    setClose(() => () => props.onClose());
    const off = peekHost.onQr((event: { kind: string; url?: string; message?: string }) => {
      if (event.kind === "cancel") {
        props.onClose();
        return;
      }
      if (event.kind === "error" || event.kind === "refused") {
        setRefused(event.kind === "refused");
        setNote(event.message || "Camera access is unavailable.");
        return;
      }
      if (event.kind === "code" && event.url) {
        const link = parseLink(event.url);
        try {
          if (link && new URL(event.url).origin === peekHost.location.origin) {
            peekHost.call("qrStop", {});
            peekHost.navigator.vibrate(15);
            props.onLink(link.host, link.code);
            return;
          }
        } catch {}
        // Android draws the camera over this page, so it has to say it.
        peekHost.call("qrNote", { text: "That is not a peek pairing code. Point the camera at the one that peek pair shows." });
      }
    });
    peekHost.call("qrStart", {});
    return () => {
      off();
      setClose(null);
      peekHost.call("qrStop", {});
    };
  });
  return (
    <div id="qrscan" role="dialog" aria-label="Scan a pairing QR code">
      <div class="qrframe" />
      <p class="qrnote">{note()}</p>
      <Show when={refused()}>
        <button class="btn" tabindex={-1} onClick={() => { peekHost.call("appSettings", {}); props.onClose(); }}>Open Android's settings</button>
      </Show>
      <button class="btn alt" tabindex={-1} onClick={() => props.onClose()}>Cancel</button>
    </div>
  );
}
