package dev.peek.hosted;

import java.net.URI;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;

/** Rebuild external intents from recognized fields. No caller can supply a WebView URL. */
final class Routes {
    static final String ORIGIN = "https://peek.peculiarnewbie.com";
    static final String HOME = ORIGIN + "/";
    private static final Pattern SCREEN = Pattern.compile("/screen/[A-Za-z0-9_-]{1,96}(?:/[a-z0-9-]{1,32}(?:/[A-Za-z0-9_-]{1,96})?)?/?");
    private static final Pattern TAIL = Pattern.compile("(?i)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+ts\\.net");

    static boolean machine(URI uri) {
        return "https".equals(uri.getScheme()) && uri.getRawUserInfo() == null && uri.getHost() != null
                && (TAIL.matcher(uri.getHost()).matches() || Build.testHost(uri))
                && uri.getPort() != 0 && uri.getPort() <= 65535;
    }

    private static String value(String query, String name) {
        if (query != null) for (String part : query.split("&")) {
            if (part.startsWith(name + "="))
                return URLDecoder.decode(part.substring(name.length() + 1), StandardCharsets.UTF_8);
        }
        return "";
    }

    static String link(String text, boolean shared) {
        if (text == null || text.length() > 2048) return null;
        try {
            URI uri = URI.create(text.trim());
            if (!"https".equals(uri.getScheme()) || !"peek.peculiarnewbie.com".equals(uri.getRawAuthority())) return null;
            String path = uri.getRawPath();
            if (path.equals("/pair") || path.equals("/pair/")) {
                String host = value(uri.getRawQuery(), "host");
                String code = value(uri.getRawFragment(), "code");
                URI dest = URI.create("https://" + host);
                if (host.length() > 260 || !host.equals(dest.getRawAuthority()) || !machine(dest)
                        || !code.matches("(?i)[A-Z0-9]{4}-?[A-Z0-9]{4}-?[A-Z0-9]{4}")) return null;
                return HOME + "pair?host=" + URLEncoder.encode(host, StandardCharsets.UTF_8) + "#code=" + code;
            }
            if (!shared && (SCREEN.matcher(path).matches() || path.equals("/plugins") || path.equals("/plugins/")))
                return ORIGIN + path;
        } catch (IllegalArgumentException invalid) { /* Invalid percent escape or host. */ }
        return null;
    }

    static boolean screen(String path) { return SCREEN.matcher(path).matches(); }
    static boolean document(String path) {
        return path.equals("/") || path.equals("/index.html") || screen(path)
                || path.matches("/(?:docs|changelog|pair|plugins)(?:/(?:index\\.html)?)?");
    }

    static String asset(String path) {
        if (screen(path)) return "plugins/index.html"; // Client-only TanStack shell, route from location.
        if (path.matches("/(?:docs|changelog|pair|plugins)")) path += "/";
        if (path.endsWith("/")) path += "index.html";
        if (!path.matches("/[A-Za-z0-9_./-]+") || path.contains("..") || path.contains("//")
                || path.equals("/sw.js") || path.equals("/_headers")) return null;
        return path.substring(1);
    }
}
