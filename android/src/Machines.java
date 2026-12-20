package dev.peek.android;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;

import org.json.JSONObject;
import org.json.JSONException;

import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

/** The list needs only metadata. Opening a connection unwraps its one token off the UI thread. */
final class Machines {
    private static final String KEY = "peek.pairing";
    private final SharedPreferences prefs;

    Machines(Context context) {
        prefs = context.getSharedPreferences("machines", Context.MODE_PRIVATE);
    }

    static final class Machine {
        final String id, base, host, os, sealed;
        final long added;
        String alias;
        int preset, monitor, width, height;

        Machine(JSONObject obj) throws JSONException {
            id = obj.getString("id");
            base = obj.getString("base");
            host = obj.getString("host");
            os = obj.getString("os");
            sealed = obj.getString("sealed");
            added = obj.optLong("added", System.currentTimeMillis());
            alias = obj.optString("alias", "");
            monitor = obj.optInt("monitor", 0);
            width = obj.optInt("width", 0);
            height = obj.optInt("height", 0);
            preset = obj.optInt("preset", 1);
            if (preset < 0 || preset >= Wire.NAMES.length) preset = 1;
        }

        String label() { return alias.isEmpty() ? host : alias; }

        String token() throws Exception {
            String[] values = sealed.split(":");
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, key(), new GCMParameterSpec(128, Base64.decode(values[0], 0)));
            cipher.updateAAD((id + "|" + base).getBytes(StandardCharsets.UTF_8));
            return new String(cipher.doFinal(Base64.decode(values[1], 0)), StandardCharsets.UTF_8);
        }
    }

    static Machine paired(String base, JSONObject about, JSONObject reply) throws Exception {
        String id = about.getString("id"), token = reply.getString("token");
        if (!id.matches("[0-9a-f]{16}") || !id.equals(reply.getString("id")) || !token.matches("[0-9a-f]{64}"))
            throw new JSONException("Invalid host response");
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, key());
        cipher.updateAAD((id + "|" + base).getBytes(StandardCharsets.UTF_8));
        String sealed = Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP) + ":"
                + Base64.encodeToString(cipher.doFinal(token.getBytes(StandardCharsets.UTF_8)), Base64.NO_WRAP);
        String host = reply.getString("name").replaceAll("\\p{Cntrl}", "").trim();
        if (host.isEmpty() || host.length() > 150) host = base.substring(base.indexOf("//") + 2);
        return new Machine(new JSONObject().put("base", base).put("id", id).put("host", host)
                .put("os", about.optString("os")).put("sealed", sealed));
    }

    private static synchronized SecretKey key() throws Exception {
        KeyStore store = KeyStore.getInstance("AndroidKeyStore");
        store.load(null);
        if (store.containsAlias(KEY)) return (SecretKey) store.getKey(KEY, null);
        KeyGenerator gen = KeyGenerator.getInstance("AES", "AndroidKeyStore");
        gen.init(new KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build());
        return gen.generateKey();
    }

    boolean hasSaved() { return !prefs.getAll().isEmpty(); }

    List<Machine> list() {
        List<Machine> result = new ArrayList<>();
        for (var entry : prefs.getAll().entrySet()) {
            if (entry.getKey().equals("launch")) continue;
            try { result.add(new Machine(new JSONObject(entry.getValue().toString()))); }
            catch (JSONException ignored) { /* One damaged entry must not hide other machines. */ }
        }
        result.sort(Comparator.comparingLong((Machine m) -> m.added).reversed());
        return result;
    }

    void save(Machine m) {
        try {
            JSONObject value = new JSONObject().put("base", m.base).put("host", m.host).put("id", m.id)
                    .put("alias", m.alias).put("os", m.os).put("sealed", m.sealed).put("added", m.added)
                    .put("preset", m.preset).put("monitor", m.monitor)
                    .put("width", m.width).put("height", m.height);
            prefs.edit().putString(m.id, value.toString()).apply();
        } catch (JSONException impossible) { throw new AssertionError(impossible); }
    }

    boolean opensOnLaunch(Machine m) { return m.id.equals(prefs.getString("launch", "")); }

    void launch(Machine m) {
        prefs.edit().putString("launch", m == null ? "" : m.id).apply();
    }

    void forget(Machine m) {
        if (opensOnLaunch(m)) launch(null);
        prefs.edit().remove(m.id).apply();
    }
}
