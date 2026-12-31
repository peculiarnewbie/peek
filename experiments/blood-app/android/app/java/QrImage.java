package dev.peek.blood;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.qrcode.QRCodeWriter;

/** Encode the private pairing link in memory. Only pixels cross back to pkg/ui. */
final class QrImage {
    static byte[] render(String link) {
        try {
            var matrix = new QRCodeWriter().encode(link,BarcodeFormat.QR_CODE,256,256);
            byte[] pixels = new byte[256*256*4];
            for (int y=0, p=0; y<256; y++) for (int x=0; x<256; x++) {
                byte c = (byte)(matrix.get(x,y) ? 0 : 255);
                pixels[p++] = c;
                pixels[p++] = c;
                pixels[p++] = c;
                pixels[p++] = -1;
            }
            return pixels;
        } catch (Exception failed) { return null; }
    }
}
