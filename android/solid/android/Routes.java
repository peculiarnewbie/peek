package dev.peek.app;

import android.content.Intent;
import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;

/** What may come in as a link or a shared text, and which addresses can be a machine. */
public final class Routes {
    private static final Pattern SCREEN = Pattern.compile("/screen/[A-Za-z0-9_-]{1,96}(?:/[a-z0-9-]{1,32}(?:/[A-Za-z0-9_-]{1,96})?)?/?");
    /** A full name, as pairing asks for (hosted.ts): *.ts.net, or a name of one's own. Not an IP address. */
    private static final Pattern NAME = Pattern.compile("(?i)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?");

    public static boolean machine(URI uri) {
        if (uri == null || !"https".equals(uri.getScheme()) || uri.getRawUserInfo() != null || uri.getHost() == null) {
            return false;
        }
        boolean allowed = NAME.matcher(uri.getHost()).matches()
                || (BuildConfig.TEST_HOST && "peek.test".equalsIgnoreCase(uri.getHost()) && (uri.getPort() == 19321 || uri.getPort() == 19322));
        return allowed && uri.getPort() != 0 && uri.getPort() <= 65535;
    }

    public static String rewriteUrl(String url) {
        if (!BuildConfig.TEST_HOST || url == null) return url;
        return url.replaceFirst("^https://peek\\.test:1932([12])(?=/|$)", "http://127.0.0.1:1932$1");
    }

    private static String value(String query, String name) {
        if (query != null) {
            for (String part : query.split("&")) {
                if (part.startsWith(name + "=")) {
                    return URLDecoder.decode(part.substring(name.length() + 1), StandardCharsets.UTF_8);
                }
            }
        }
        return "";
    }

    /** Returns { pathname, search, hash } for a recognized intent, or null. */
    public static String[] parseIntent(Intent intent) {
        if (intent == null) return null;
        String action = intent.getAction();
        if ("dev.peek.app.FAVORITE".equals(action)) return new String[]{"/", "?favorite", ""};
        if ("dev.peek.app.A".equals(action)) return new String[]{"/", "?shortcut=a", ""};
        if ("dev.peek.app.B".equals(action)) return new String[]{"/", "?shortcut=b", ""};
        if ("dev.peek.app.UPDATES".equals(action)) return new String[]{"/", "?updates", ""};
        if (!Intent.ACTION_VIEW.equals(action) && !Intent.ACTION_SEND.equals(action)) return null;
        boolean share = Intent.ACTION_SEND.equals(action);
        String text = share ? intent.getStringExtra(Intent.EXTRA_TEXT) : intent.getDataString();
        return parseLink(text, share);
    }

    public static String[] parseLink(String text, boolean shared) {
        if (text == null || text.length() > 2048) return null;
        try {
            URI uri = URI.create(text.trim());
            if (!"https".equals(uri.getScheme()) || !"peek.peculiarnewbie.com".equals(uri.getRawAuthority())) return null;
            String path = uri.getRawPath();
            if ("/pair".equals(path) || "/pair/".equals(path)) {
                String host = value(uri.getRawQuery(), "host");
                String code = value(uri.getRawFragment(), "code");
                URI dest = URI.create("https://" + host);
                if (host.length() > 260 || !host.equals(dest.getRawAuthority()) || !machine(dest)
                        || !code.matches("(?i)[A-Z0-9]{4}-?[A-Z0-9]{4}-?[A-Z0-9]{4}")) return null;
                return new String[]{"/pair", "?host=" + URLEncoder.encode(host, StandardCharsets.UTF_8), "#code=" + code};
            }
            if (!shared && (SCREEN.matcher(path).matches() || "/plugins".equals(path) || "/plugins/".equals(path))) {
                return new String[]{path, "", ""};
            }
        } catch (IllegalArgumentException ignored) {}
        return null;
    }
}
