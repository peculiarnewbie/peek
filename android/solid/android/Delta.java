package dev.peek.app;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.DataInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.zip.GZIPInputStream;

/**
 * Applies a patch made by patch.py: copies from the installed APK and literal bytes, in order.
 * Couch's delta format under a name of our own. The caller checks the result again as a whole APK.
 */
final class Delta {
    private static final byte[] MAGIC = "PEEKAP01".getBytes(StandardCharsets.US_ASCII);
    private static final int END = 0, COPY = 1, ADD = 2;

    interface Step { void check() throws IOException; }

    static void apply(File base, File patch, File output, String targetSha256, long targetSize, Step step)
            throws Exception {
        byte[] buffer = new byte[64 * 1024];
        try (InputStream raw = new BufferedInputStream(new FileInputStream(patch), buffer.length);
             RandomAccessFile from = new RandomAccessFile(base, "r")) {
            DataInputStream header = new DataInputStream(raw);
            byte[] magic = new byte[MAGIC.length];
            header.readFully(magic);
            long length = from.length();
            if (!Arrays.equals(magic, MAGIC) || header.readLong() != length || header.readLong() != targetSize) {
                throw new IOException("The patch is for another version.");
            }
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            long left = targetSize;
            try (DataInputStream ops = new DataInputStream(new BufferedInputStream(new GZIPInputStream(raw, buffer.length)));
                 OutputStream out = new BufferedOutputStream(new FileOutputStream(output), buffer.length)) {
                for (int op; (op = ops.readUnsignedByte()) != END; ) {
                    if (op != COPY && op != ADD) throw new IOException("Damaged patch.");
                    long offset = op == COPY ? ops.readLong() : 0;
                    long count = ops.readLong();
                    if (count <= 0 || count > left || offset < 0 || (op == COPY && count > length - offset)) {
                        throw new IOException("Damaged patch.");
                    }
                    left -= count;
                    if (op == COPY) from.seek(offset);
                    while (count > 0) {
                        step.check();
                        int chunk = (int) Math.min(buffer.length, count);
                        if (op == COPY) from.readFully(buffer, 0, chunk);
                        else ops.readFully(buffer, 0, chunk);
                        out.write(buffer, 0, chunk);
                        digest.update(buffer, 0, chunk);
                        count -= chunk;
                    }
                }
                if (left != 0 || ops.read() != -1) throw new IOException("Damaged patch.");
            }
            if (!targetSha256.equals(hex(digest.digest()))) throw new IOException("The patched app did not match.");
        }
    }

    static String sha256(File file) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        try (InputStream input = new FileInputStream(file)) {
            byte[] buffer = new byte[64 * 1024];
            for (int count; (count = input.read(buffer)) != -1; ) digest.update(buffer, 0, count);
        }
        return hex(digest.digest());
    }

    static void verify(File file, long size, String sha256) throws Exception {
        if (!file.isFile() || file.length() != size || !sha256.equals(sha256(file))) {
            throw new IOException("The download was incomplete or damaged. Try again.");
        }
    }

    private static String hex(byte[] bytes) {
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) out.append(Character.forDigit((b >> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
        return out.toString();
    }
}
