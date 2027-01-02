package dev.peek.hosted;

import java.net.URI;

public class RoutesTest {
    public static void main(String[] args) {
        String home = "https://peek.peculiarnewbie.com/";
        String link = home + "pair?host=pc.tail123.ts.net%3A8443#code=ABCD-EFGH-2345";
        assert link.equals(Routes.link(link, true));
        assert link.equals(Routes.link(link.replace("pair?", "pair/?name=Work&"), false));
        for (String bad : new String[]{"http://pc.tail.ts.net", "https://evilts.net", "https://ts.net",
                "https://x.ts.net:65536", "https://evil@pc.ts.net", "https://pc.ts.net.evil.test"})
            assert !Routes.machine(URI.create(bad)) : bad;
        for (String bad : new String[]{"file:///etc/passwd", "javascript:alert(0)", link.replace("https:", "http:"),
                link.replace(".com/", ".com.evil/"), link.replace("pc.tail", "x%40pc.tail"),
                link.replace("pc.tail", "a.ts.net%2Fpc"), link.replace("ts.net", "ts.net.local"),
                link.replace("#code", "&code"), link.replace("ABCD", "AB%00CD")})
            assert Routes.link(bad, false) == null : bad;
        assert Routes.link(home + "screen/desk/files/my-folder", false) != null;
        assert Routes.link(home + "screen/desk/files", true) == null;
        assert Routes.link(home + "screen/../other", false) == null;
        for (String bad : new String[]{"/../credentials", "/assets/../index.html", "/sw.js", "/%2e%2e", "//a", "/_headers"})
            assert Routes.asset(bad) == null : bad;
        assert Routes.asset("/pair").equals("pair/index.html");
        assert Routes.asset("/docs/").equals("docs/index.html");
        assert Routes.asset("/assets/Js-1.js").equals("assets/Js-1.js");
        assert !Routes.document("/assets/Js-1.js");
        System.out.println("Hosted links, network policy and asset routing passed");
    }
}
