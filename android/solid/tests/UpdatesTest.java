package dev.peek.app;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.util.Base64;
import org.json.JSONArray;
import org.json.JSONObject;

/** What an update may be, and what a patch may do. Runs on the JVM: see updates.py. */
final class UpdatesTest {
    static final String CERT = "c".repeat(64), A = "a".repeat(64), B = "b".repeat(64);
    static KeyPair pair;
    static int checks;

    interface Action { void run() throws Exception; }
    interface Change { void to(JSONObject body); }

    static void ok(boolean value, String what) {
        if (!value) throw new AssertionError(what);
        checks++;
    }

    static void rejects(String what, Action action) {
        try { action.run(); }
        catch (Exception expected) { checks++; return; }
        throw new AssertionError("Accepted: " + what);
    }

    static JSONObject body() {
        return new JSONObject().put("scope", Release.SCOPE).put("name", "0.5.0").put("certificate", CERT)
                .put("apk", new JSONObject().put("version", 5).put("size", 1000).put("sha256", A))
                .put("patches", new JSONArray().put(new JSONObject()
                        .put("from", 4).put("fromSha256", B).put("size", 90).put("sha256", B)));
    }

    static String sign(String body, KeyPair with) throws Exception {
        Signature signer = Signature.getInstance("SHA256withECDSA");
        signer.initSign(with.getPrivate());
        signer.update(body.getBytes(StandardCharsets.UTF_8));
        return Base64.getEncoder().encodeToString(signer.sign());
    }

    static Release verify(JSONObject body) throws Exception {
        String text = body.toString();
        return Release.verify(new JSONObject().put("body", text).put("signature", sign(text, pair)).toString(),
                Base64.getEncoder().encodeToString(pair.getPublic().getEncoded()), CERT);
    }

    static void rejects(String what, Change change) {
        rejects(what, () -> { JSONObject body = body(); change.to(body); verify(body); });
    }

    public static void main(String[] args) throws Exception {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        pair = generator.generateKeyPair();
        String key = Base64.getEncoder().encodeToString(pair.getPublic().getEncoded());

        Release release = verify(body());
        ok(release.version == 5 && release.size == 1000 && release.name.equals("0.5.0"), "reads a release");
        ok(release.file().equals("peek-app-5.apk"), "APK name");
        ok(release.file(release.patchFrom(4)).equals("peek-app-4-5.patch"), "patch name");
        ok(release.patchFrom(3) == null, "no patch from another version");
        verify(body().put("patches", new JSONArray()));

        String text = body().toString();
        rejects("another key", () -> Release.verify(new JSONObject().put("body", text)
                .put("signature", sign(text, generator.generateKeyPair())).toString(), key, CERT));
        rejects("changed bytes", () -> Release.verify(new JSONObject().put("body", text + " ")
                .put("signature", sign(text, pair)).toString(), key, CERT));
        rejects("no signature", () -> Release.verify(new JSONObject().put("body", text).toString(), key, CERT));
        // Peek Hosted's feed is signed with the same key.
        rejects("the hosted app's scope", b -> b.put("scope", "dev.peek.hosted/hosted/1"));
        rejects("another certificate", b -> b.put("certificate", A));
        rejects("a path for a name", b -> b.put("name", "../0.5.0"));
        for (Object bad : new Object[]{0, -1, 1.5, "5", 3_000_000_000L})
            rejects("version " + bad, b -> b.getJSONObject("apk").put("version", bad));
        rejects("too large", b -> b.getJSONObject("apk").put("size", Release.MAX_APK + 1));
        rejects("checksum", b -> b.getJSONObject("apk").put("sha256", "A".repeat(64)));
        rejects("missing patches", b -> b.remove("patches"));
        rejects("patch from itself", b -> b.getJSONArray("patches").getJSONObject(0).put("from", 5));
        rejects("patch as large as the app", b -> b.getJSONArray("patches").getJSONObject(0).put("size", 1000));
        rejects("patch checksum", b -> b.getJSONArray("patches").getJSONObject(0).put("sha256", "../x"));

        // Made by patch.py: args = old, new, patch, a real pair or a small one.
        File old = new File(args[0]), wanted = new File(args[1]), patch = new File(args[2]);
        File out = File.createTempFile("peek", ".apk"), broken = File.createTempFile("peek", ".patch");
        try {
            String sha = Delta.sha256(wanted);
            Delta.apply(old, patch, out, sha, wanted.length(), () -> {});
            ok(Files.mismatch(out.toPath(), wanted.toPath()) == -1, "patch makes the new APK");
            Delta.verify(out, wanted.length(), sha);
            rejects("another base", () -> Delta.apply(patch, patch, out, sha, wanted.length(), () -> {}));
            rejects("another target", () -> Delta.apply(old, patch, out, A, wanted.length(), () -> {}));
            rejects("another size", () -> Delta.apply(old, patch, out, sha, wanted.length() + 1, () -> {}));
            rejects("cancelled", () -> Delta.apply(old, patch, out, sha, wanted.length(),
                    () -> { throw new java.io.IOException("Cancelled."); }));
            byte[] bytes = Files.readAllBytes(patch.toPath());
            Path target = broken.toPath();
            Files.write(target, java.util.Arrays.copyOf(bytes, bytes.length / 2));
            rejects("half a patch", () -> Delta.apply(old, broken, out, sha, wanted.length(), () -> {}));
            // Steps that reach outside the old file or past the new one.
            long[][] steps = {{1, old.length() - 1, 2}, {1, -1, 1}, {1, Long.MAX_VALUE, 1}, {1, 0, -1}, {1, 0, wanted.length() + 1}, {9, 0, 1}};
            for (long[] step : steps) {
                var raw = new java.io.ByteArrayOutputStream();
                raw.write(bytes, 0, 24);
                try (var data = new java.io.DataOutputStream(new java.util.zip.GZIPOutputStream(raw))) {
                    data.writeByte((int) step[0]);
                    data.writeLong(step[1]);
                    data.writeLong(step[2]);
                    data.writeByte(0);
                }
                Files.write(target, raw.toByteArray());
                rejects("step " + java.util.Arrays.toString(step),
                        () -> Delta.apply(old, broken, out, sha, wanted.length(), () -> {}));
            }
        } finally {
            out.delete();
            broken.delete();
        }
        System.out.println("PASS " + checks);
    }
}
