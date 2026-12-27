package dev.peek.app;

import android.app.Activity;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.graphics.Bitmap;
import android.graphics.ImageDecoder;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.util.Log;
import android.widget.Toast;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.util.UUID;
import java.util.function.Consumer;

/** Images on the clipboard. Android's holds only an address: this hands out the image behind it, to
 *  the apps Android lets read it. */
public final class ClipImages extends ContentProvider {
    /** As on the host (MAX_CLIPBOARD_IMAGE in server.rs). */
    static final int MAX = 8 << 20;
    private static final byte[] PNG = {(byte) 0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'};

    private static File folder(Context context) {
        return new File(context.getCacheDir(), "clipboard");
    }

    /** Puts an image from a machine on the clipboard, in place of the one before. */
    static synchronized void copy(Context context, byte[] png) throws IOException {
        if (png.length > MAX || !isPng(png)) throw new IOException("Not an image to copy");
        File folder = folder(context);
        File[] old = folder.listFiles();
        if (old != null) for (File file : old) file.delete();
        Files.createDirectories(folder.toPath());
        String name = UUID.randomUUID() + ".png";
        Files.write(new File(folder, name).toPath(), png);
        Uri uri = new Uri.Builder().scheme("content").authority(context.getPackageName() + ".clipboard").appendPath(name).build();
        context.getSystemService(ClipboardManager.class)
                .setPrimaryClip(ClipData.newUri(context.getContentResolver(), "Peek", uri));
    }

    public static void fetch(Context context, String base, String id) {
        StreamTransport.clipImage(base, id, png -> {
            try {
                copy(context, png);
            } catch (IOException | RuntimeException e) {
                Log.w("Peek", "clipboard image: " + e);
            }
        });
    }

    /** Reads an image pasted here, as a PNG. The answer comes on the UI thread, and only if there is one. */
    public static void read(Activity activity, Uri uri, Consumer<byte[]> answer) {
        new Thread(() -> {
            byte[] png;
            String problem = null;
            try {
                png = png(activity, uri);
                if (png.length > MAX) problem = "This image is too large to paste.";
            } catch (IOException | RuntimeException | OutOfMemoryError e) {
                Log.w("Peek", "pasted image: " + e);
                png = null;
                problem = "Could not read this image.";
            }
            byte[] image = png;
            String say = problem;
            activity.runOnUiThread(() -> {
                if (say != null) Toast.makeText(activity, say, Toast.LENGTH_LONG).show();
                else answer.accept(image);
            });
        }, "Peek pasted image").start();
    }

    private static byte[] png(Context context, Uri uri) throws IOException {
        try (InputStream in = context.getContentResolver().openInputStream(uri)) {
            if (in == null) throw new FileNotFoundException();
            byte[] file = in.readNBytes(MAX + 1);
            if (isPng(file) && file.length <= MAX) return file;
        }
        Bitmap bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(context.getContentResolver(), uri),
                (decoder, info, source) -> decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE));
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)) throw new IOException("Could not compress");
        return out.toByteArray();
    }

    private static boolean isPng(byte[] file) {
        return file.length > PNG.length && java.util.Arrays.equals(file, 0, PNG.length, PNG, 0, PNG.length);
    }

    private File file(Uri uri) throws FileNotFoundException {
        String name = uri.getLastPathSegment();
        if (name == null || !name.matches("[0-9a-f-]{36}\\.png")) throw new FileNotFoundException();
        return new File(folder(getContext()), name);
    }

    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!"r".equals(mode)) throw new FileNotFoundException("Read only");
        return ParcelFileDescriptor.open(file(uri), ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override public Cursor query(Uri uri, String[] columns, String selection, String[] args, String order) {
        String[] names = columns == null ? new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE} : columns;
        MatrixCursor cursor = new MatrixCursor(names, 1);
        try {
            File file = file(uri);
            MatrixCursor.RowBuilder row = cursor.newRow();
            for (String name : names) {
                row.add(OpenableColumns.DISPLAY_NAME.equals(name) ? "image.png"
                        : OpenableColumns.SIZE.equals(name) ? (Object) file.length() : null);
            }
        } catch (FileNotFoundException none) { /* No rows. */ }
        return cursor;
    }

    @Override public String getType(Uri uri) { return "image/png"; }
    @Override public boolean onCreate() { return true; }
    @Override public Uri insert(Uri uri, ContentValues values) { return null; }
    @Override public int delete(Uri uri, String selection, String[] args) { return 0; }
    @Override public int update(Uri uri, ContentValues values, String selection, String[] args) { return 0; }
}
