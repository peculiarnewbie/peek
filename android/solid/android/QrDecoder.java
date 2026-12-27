package dev.peek.app;

import com.google.zxing.BarcodeFormat;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.LuminanceSource;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.ReaderException;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import java.nio.ByteBuffer;
import java.util.List;
import java.util.Map;

/** Finds a QR code in the brightness part of a camera picture, on the phone itself. */
final class QrDecoder {
    private static final Map<DecodeHintType, Object> HINTS = Map.of(
            DecodeHintType.TRY_HARDER, true, DecodeHintType.POSSIBLE_FORMATS, List.of(BarcodeFormat.QR_CODE));
    private final QRCodeReader reader = new QRCodeReader();
    private byte[] pixels = {}, half = {};
    private int turn;

    /** The text of a code, or null. Pictures take turns: as they are, as light on dark (some terminals
     *  show a code so), and both again at half size, which reads a close code that is blurred or has
     *  gaps between its lines. */
    String read(ByteBuffer luma, int rowStride, int width, int height) {
        // The last row can end before a whole stride.
        int size = Math.min(luma.remaining(), rowStride * height);
        if (size < rowStride * (height - 1) + width) return null;
        if (pixels.length != rowStride * height) pixels = new byte[rowStride * height];
        luma.get(pixels, 0, size);
        int look = turn++ & 3;
        LuminanceSource source = look < 2
                ? new PlanarYUVLuminanceSource(pixels, rowStride, height, 0, 0, width, height, false)
                : halved(rowStride, width / 2, height / 2);
        if ((look & 1) != 0) source = source.invert();
        try {
            return reader.decode(new BinaryBitmap(new HybridBinarizer(source)), HINTS).getText();
        } catch (ReaderException none) {
            return null;
        } finally {
            reader.reset();
        }
    }

    private LuminanceSource halved(int stride, int w, int h) {
        if (half.length != w * h) half = new byte[w * h];
        for (int y = 0; y < h; y++) {
            for (int x = 0, at = 2 * y * stride; x < w; x++, at += 2) {
                half[y * w + x] = (byte) ((pixels[at] & 255) + (pixels[at + 1] & 255)
                        + (pixels[at + stride] & 255) + (pixels[at + stride + 1] & 255) + 2 >> 2);
            }
        }
        return new PlanarYUVLuminanceSource(half, w, h, 0, 0, w, h, false);
    }
}
