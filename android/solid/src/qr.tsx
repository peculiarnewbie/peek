// Native QR scanner bridge replacing browser BarcodeDetector + WebRTC getUserMedia.
import { createSignal, onSettled } from "solid-js";
import { parseLink } from "../../../client/src/hosted";

declare const peekHost: any;

export const [canScan] = createSignal(true);

export function QrScan(props: { onLink: (host: string, code: string) => void; onClose: () => void }) {
  const [note, setNote] = createSignal("Point the camera at the QR code that peek pair shows.");
  onSettled(() => {
    const off = peekHost.onQr((event: { kind: string; url?: string; message?: string }) => {
      if (event.kind === "cancel") {
        props.onClose();
        return;
      }
      if (event.kind === "error") {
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
        setNote("That QR code is not a peek pairing link. Point the camera at the QR code that peek pair shows.");
      }
    });
    peekHost.call("qrStart", {});
    return () => {
      off();
      peekHost.call("qrStop", {});
    };
  });
  return (
    <div id="qrscan" role="dialog" aria-label="Scan a pairing QR code">
      <div class="qrframe" />
      <p class="qrnote">{note()}</p>
      <button class="btn alt" tabindex={-1} onClick={() => props.onClose()}>Cancel</button>
    </div>
  );
}
