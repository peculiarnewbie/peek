package dev.peek.android;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Locale;

/** Both forms emitted by peek pair, plus a manually typed host and code. */
final class PairLink {
    final String base, code;

    private PairLink(String base, String code) {
        this.base = base;
        this.code = code;
    }

    static PairLink parse(String text, String typedCode) {
        String value = text.trim();
        if (value.isEmpty() || value.length() > 2048) throw invalid();
        URI uri = address(value);
        String host = param(uri.getRawQuery(), "host");
        String code = param(uri.getRawFragment(), "code");
        if (host != null) {
            if (!"/pair".equals(uri.getPath()) || !host.matches("[a-zA-Z0-9.:-]+")) throw invalid();
            uri = address("https://" + host);
        }
        String name = uri.getHost();
        if (name == null || uri.getRawUserInfo() != null || uri.getRawQuery() != null
                || !(uri.getPath().isEmpty() || uri.getPath().equals("/"))) throw invalid();
        name = name.toLowerCase(Locale.ROOT);
        boolean local = privateAddress(name);
        int port = uri.getPort();
        if (port == 0 || port > 65535 || uri.getRawAuthority().endsWith(":")) throw invalid();
        boolean bare = host == null && !value.contains("://");
        String scheme = bare && local ? "http" : uri.getScheme().toLowerCase(Locale.ROOT);
        if (!scheme.equals("https") && !(scheme.equals("http") && local)) throw invalid();
        if (bare && local && port == -1) port = 9182;
        if (port == (scheme.equals("https") ? 443 : 80)) port = -1;
        String base = scheme + "://" + name + (port == -1 ? "" : ":" + port);
        String key = code == null ? typedCode : code;
        return new PairLink(base, key.replaceAll("[\\s-]", "").toUpperCase(Locale.ROOT));
    }

    boolean validCode() { return code.matches("[2-9A-HJ-NP-Z]{12}"); }

    private static URI address(String value) {
        try {
            URI uri = URI.create(value.contains("://") ? value : "https://" + value);
            if (uri.getHost() == null || uri.getUserInfo() != null
                    || !("https".equalsIgnoreCase(uri.getScheme()) || "http".equalsIgnoreCase(uri.getScheme())))
                throw invalid();
            return uri;
        } catch (IllegalArgumentException e) {
            throw invalid();
        }
    }

    private static String param(String query, String name) {
        if (query == null) return null;
        for (String part : query.split("&")) {
            if (part.startsWith(name + "="))
                return URLDecoder.decode(part.substring(name.length() + 1), StandardCharsets.UTF_8);
        }
        return null;
    }

    // Never silently downgrade a DNS name or public address to cleartext.
    private static boolean privateAddress(String host) {
        if (host.equals("localhost") || host.equals("[::1]")) return true;
        String[] parts = host.split("\\.", -1);
        if (parts.length != 4) return false;
        for (String p : parts) if (!p.matches("0|[1-9][0-9]{0,2}") || Integer.parseInt(p) > 255) return false;
        int a = Integer.parseInt(parts[0]), b = Integer.parseInt(parts[1]);
        return a == 127 || a == 10 || a == 192 && b == 168 || a == 172 && b >= 16 && b < 32
                || a == 100 && b >= 64 && b < 128;
    }

    private static IllegalArgumentException invalid() {
        return new IllegalArgumentException("Use a Tailscale HTTPS name, a private IP address or a Peek pairing link.");
    }
}
