package dev.peek.app;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.Base64;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * One signed release. The feed only carries facts about files: their addresses are built here.
 * The signature covers the exact bytes of the body, so nothing is read from it before it is checked.
 */
final class Release {
    static final String SCOPE = "dev.peek.app/app/1";
    static final int MAX_APK = 90_000_000;

    /** A smaller download that turns one particular installed APK into this release. */
    static final class Patch {
        final int from;
        final String fromSha256, sha256;
        final long size;

        private Patch(JSONObject data, int target, long full) throws Exception {
            from = positive(data.get("from"), target - 1);
            fromSha256 = digest(data.getString("fromSha256"));
            sha256 = digest(data.getString("sha256"));
            size = positive(data.get("size"), (int) full - 1);
        }
    }

    final String name, sha256;
    final int version;
    final long size;
    final Patch[] patches;

    private Release(JSONObject body, String certificate) throws Exception {
        if (!SCOPE.equals(body.getString("scope")) || !certificate.equals(body.getString("certificate"))) {
            throw new IOException("This release is for another app.");
        }
        name = body.getString("name");
        if (!name.matches("[0-9]{1,6}\\.[0-9]{1,6}\\.[0-9]{1,6}")) throw new IOException("Invalid release name.");
        JSONObject apk = body.getJSONObject("apk");
        version = positive(apk.get("version"), 2_100_000_000);
        size = positive(apk.get("size"), MAX_APK);
        sha256 = digest(apk.getString("sha256"));
        JSONArray list = body.getJSONArray("patches");
        if (list.length() > 8) throw new IOException("Invalid release details.");
        patches = new Patch[list.length()];
        for (int i = 0; i < patches.length; i++) patches[i] = new Patch(list.getJSONObject(i), version, size);
    }

    static Release verify(String envelope, String key, String certificate) throws Exception {
        JSONObject signed = new JSONObject(envelope);
        String body = signed.getString("body");
        Signature verifier = Signature.getInstance("SHA256withECDSA");
        verifier.initVerify(KeyFactory.getInstance("EC")
                .generatePublic(new X509EncodedKeySpec(Base64.getDecoder().decode(key))));
        verifier.update(body.getBytes(StandardCharsets.UTF_8));
        if (!verifier.verify(Base64.getDecoder().decode(signed.getString("signature")))) {
            throw new IOException("The release signature is not valid.");
        }
        return new Release(new JSONObject(body), certificate);
    }

    Patch patchFrom(int installed) {
        for (Patch patch : patches) if (patch.from == installed) return patch;
        return null;
    }

    String file() { return "peek-app-" + version + ".apk"; }
    String file(Patch patch) { return "peek-app-" + patch.from + "-" + version + ".patch"; }

    private static String digest(String value) throws IOException {
        if (!value.matches("[0-9a-f]{64}")) throw new IOException("Invalid checksum.");
        return value;
    }

    private static int positive(Object value, int limit) throws IOException {
        if (!(value instanceof Integer number) || number < 1 || number > limit) {
            throw new IOException("Invalid release details.");
        }
        return number;
    }
}
