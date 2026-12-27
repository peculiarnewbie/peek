package dev.peek.app;

import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** The name a host gives a download. It sends both forms, which Android's URLUtil.guessFileName cannot read. */
final class FileName {
    private static final Pattern ENCODED = Pattern.compile("(?i);\\s*filename\\*\\s*=\\s*UTF-8''([^;\\s]+)");
    private static final Pattern PLAIN = Pattern.compile("(?i);\\s*filename\\s*=\\s*(?:\"([^\"]*)\"|([^;\\s]+))");

    static String of(String disposition) {
        String name = "";
        if (disposition != null) {
            Matcher encoded = ENCODED.matcher(disposition), plain = PLAIN.matcher(disposition);
            try {
                if (encoded.find()) name = URLDecoder.decode(encoded.group(1).replace("+", "%2B"), StandardCharsets.UTF_8);
            } catch (IllegalArgumentException notEncoded) { /* The other form, then. */ }
            if (name.isBlank() && plain.find()) name = plain.group(1) != null ? plain.group(1) : plain.group(2);
        }
        name = name.replaceAll("[/\\\\\\p{Cntrl}]", "_").strip();
        return name.isEmpty() || name.matches("\\.+") ? "download" : name;
    }

    private FileName() {}
}
