package dev.peek.app;

import android.app.Activity;
import android.content.ContentValues;
import android.net.Uri;
import android.provider.MediaStore;
import android.util.Log;
import android.webkit.MimeTypeMap;
import android.widget.Toast;
import java.io.IOException;
import java.io.InputStream;
import java.util.Locale;

/** Files saved to the phone's Downloads. */
public final class Downloads {
    public interface Work { void run() throws IOException; }

    /** Says how it went. */
    public static void inBackground(Activity activity, Work work) {
        new Thread(() -> {
            String result = "Saved to Downloads.";
            try {
                work.run();
            } catch (IOException | RuntimeException failed) {
                Log.w("Peek", "save: " + failed.getClass().getName());
                result = "Could not save the file. Try again.";
            }
            String message = result;
            activity.runOnUiThread(() -> Toast.makeText(activity, message, Toast.LENGTH_LONG).show());
        }, "Peek file download").start();
    }

    /** `length` is -1 when the sender did not say. */
    public static void save(Activity activity, String name, InputStream in, long length) throws IOException {
        // Android adds an ending of its own to a name that does not fit the type.
        String type = MimeTypeMap.getSingleton().getMimeTypeFromExtension(
                name.substring(name.lastIndexOf('.') + 1).toLowerCase(Locale.ROOT));
        ContentValues fields = new ContentValues();
        fields.put(MediaStore.Downloads.DISPLAY_NAME, name);
        fields.put(MediaStore.Downloads.MIME_TYPE, type == null ? "application/octet-stream" : type);
        fields.put(MediaStore.Downloads.IS_PENDING, 1);
        var resolver = activity.getContentResolver();
        Uri pending = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, fields);
        if (pending == null) throw new IOException("Downloads");
        try {
            try (var out = resolver.openOutputStream(pending)) {
                if (out == null) throw new IOException("Downloads");
                long total = in.transferTo(out);
                if (length >= 0 && total != length) throw new IOException("Cut short");
            }
            fields.clear();
            fields.put(MediaStore.Downloads.IS_PENDING, 0);
            if (resolver.update(pending, fields, null, null) != 1) throw new IOException("Downloads");
        } catch (IOException | RuntimeException failed) {
            resolver.delete(pending, null, null);
            throw failed;
        }
    }

    private Downloads() {}
}
