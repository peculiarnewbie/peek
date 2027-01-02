package dev.peek.hosted;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLConnection;
import java.net.URLStreamHandler;
import java.nio.file.Files;
import java.nio.file.Path;

/** Runs in a disposable app_process VM with the signed APK on its class path. */
public final class FeedTest {
    private static byte[] manifest, apk;
    private static String filename;
    private static final String BASE = "https://peek.peculiarnewbie.com/android/";

    public static void main(String[] args) throws Exception {
        manifest = Files.readAllBytes(Path.of(args[0]));
        apk = Files.readAllBytes(Path.of(args[1]));
        filename = Path.of(args[1]).getFileName().toString();
        // Only the test VM supplies local HTTP responses. No phone or WebView proxy changes.
        URL.setURLStreamHandlerFactory(scheme -> !"https".equals(scheme) ? null : new URLStreamHandler() {
            protected URLConnection openConnection(URL url) {
                String address = url.toString();
                if (!address.equals(BASE + "hosted.json") && !address.equals(BASE + filename))
                    throw new AssertionError("Unexpected feed address");
                byte[] bytes = address.endsWith(".json") ? manifest : apk;
                return new HttpURLConnection(url) {
                    public void connect() {}
                    public boolean usingProxy() { return false; }
                    public void disconnect() {}
                    public int getResponseCode() { return 200; }
                    public long getContentLengthLong() { return bytes.length; }
                    public InputStream getInputStream() { return new ByteArrayInputStream(bytes); }
                };
            }
        });
        var release = Release.check();
        if (release.download().length != apk.length) throw new AssertionError("Missing bytes");
        manifest[manifest.length / 2] ^= 1;
        try { Release.check(); throw new AssertionError("Accepted damaged manifest"); }
        catch (Exception expected) { /* fail closed */ }
        apk[42] ^= 1;
        try { release.download(); throw new AssertionError("Accepted damaged APK"); }
        catch (IOException expected) { /* fail closed */ }
        System.out.println("Android release verification passed, both corruptions rejected");
    }
}
