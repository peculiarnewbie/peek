package dev.peek.hosted;

import android.util.Base64;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import org.json.JSONObject;

/** All URLs are constructed locally. Verify the exact bytes before trusting metadata. */
final class Release {
    final int version, size;
    final String digest, name;

    private Release(JSONObject body) throws Exception {
        JSONObject apk = body.getJSONObject("apk");
        name = body.getString("name");
        version = apk.getInt("version");
        size = apk.getInt("size");
        digest = apk.getString("sha256");
        if (!Build.SCOPE.equals(body.getString("scope")) || !Build.CERT.equals(body.getString("certificate"))
                || !name.matches("[0-9]{1,6}\\.[0-9]{1,6}\\.[0-9]{1,6}")
                || version < 1 || size < 1 || size > 8 * 1024 * 1024 || !digest.matches("[a-f0-9]{64}"))
            throw new IOException("Incompatible release");
    }

    static Release check() throws Exception {
        JSONObject envelope = new JSONObject(new String(fetch("hosted.json", 8192), StandardCharsets.UTF_8));
        String body = envelope.getString("body");
        Signature verifier = Signature.getInstance("SHA256withECDSA");
        verifier.initVerify(KeyFactory.getInstance("EC").generatePublic(
                new X509EncodedKeySpec(Base64.decode(Build.KEY, Base64.DEFAULT))));
        verifier.update(body.getBytes(StandardCharsets.UTF_8));
        if (!verifier.verify(Base64.decode(envelope.getString("signature"), Base64.DEFAULT)))
            throw new IOException("Invalid release signature");
        return new Release(new JSONObject(body));
    }

    byte[] download() throws Exception {
        byte[] bytes = fetch("peek-hosted-" + version + ".apk", size);
        StringBuilder hex = new StringBuilder(64);
        for (byte b : MessageDigest.getInstance("SHA-256").digest(bytes))
            hex.append(Integer.toHexString((b & 255) + 256).substring(1));
        if (bytes.length != size || !digest.contentEquals(hex)) throw new IOException("Invalid APK");
        return bytes;
    }

    private static byte[] fetch(String file, int limit) throws IOException {
        HttpURLConnection connection = (HttpURLConnection)new URL(Build.FEED + file).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setUseCaches(false);
        connection.setConnectTimeout(6000);
        connection.setReadTimeout(12000);
        try {
            if (connection.getResponseCode() != 200 || connection.getContentLengthLong() > limit)
                throw new IOException("Unavailable update");
            try (var input = connection.getInputStream()) {
                byte[] bytes = input.readNBytes(limit + 1);
                if (bytes.length > limit) throw new IOException("Oversized update");
                return bytes;
            }
        } finally {
            connection.disconnect();
        }
    }
}
