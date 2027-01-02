package dev.peek.android;

import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.Arrays;

/** Run with assertions enabled. No emulator, SDK or network required. */
public final class ProtocolTest {
    private static void rejects(Runnable action) {
        try { action.run(); }
        catch (IllegalArgumentException | java.nio.BufferUnderflowException expected) { return; }
        throw new AssertionError("Invalid input accepted");
    }

    public static void main(String[] args) {
        String key = "ABCD-EFGH-2345";
        PairLink hosted = PairLink.parse("https://peek.peculiarnewbie.com/pair?host=desk.ts.net%3A8443&name=PC#code=" + key, "");
        assert hosted.base.equals("https://desk.ts.net:8443");
        assert hosted.code.equals("ABCDEFGH2345") && hosted.validCode();
        PairLink own = PairLink.parse("http://192.168.1.13:9320/#code=" + key, "");
        assert own.base.equals("http://192.168.1.13:9320") && own.code.equals(hosted.code);
        assert PairLink.parse("100.99.2.4", key).base.equals("http://100.99.2.4:9182");
        assert PairLink.parse("computer.ts.net", key).base.equals("https://computer.ts.net");
        assert PairLink.parse("https://[::1]:8443", key).base.equals("https://[::1]:8443");
        assert !PairLink.parse("127.0.0.1", "123").validCode();
        for (String bad : new String[]{"http://public.example", "http://100.128.1.1", "http://192.169.1.1",
                "http://10.0.0.256", "https://desk@other.example", "https://desk/other",
                "file:///etc/hosts", "foo:80000", "https://peek/pair?host=x%40y#code=x"})
            rejects(() -> PairLink.parse(bad, key));

        ByteBuffer data = ByteBuffer.allocate(64).order(ByteOrder.LITTLE_ENDIAN);
        data.put((byte)1).putInt(-1).putShort((short)1920).putShort((short)1080).putShort((short)2)
            .putInt(3000).put((byte)70).put((byte)8);
        for (int format : new int[]{Wire.FMT_WEBP, Wire.FMT_JPEG}) {
            data.putShort((short)7).putShort((short)30).putShort((short)1800).putShort((short)992)
                .put((byte)format).putInt(3).put(new byte[]{1, 2, 3});
        }
        byte[] valid = Arrays.copyOf(data.array(), data.position());
        Frame frame = new Frame(valid);
        assert frame.sequence == 4294967295L && frame.width == 1920 && frame.height == 1080;
        assert frame.parts.length == 2 && frame.parts[0].offset == 30 && frame.parts[1].offset == 46;
        for (int i = 0; i < valid.length; i++) {
            byte[] small = Arrays.copyOf(valid, i);
            rejects(() -> new Frame(small));
        }
        for (int field : new int[]{0, 6, 9, 16, 18, 20, 22, 24, 25, 29}) {
            byte[] broken = valid.clone();
            broken[field] = (byte) 255;
            rejects(() -> new Frame(broken));
        }
        assert Wire.PROTOCOL == 4;
        assert Wire.NAMES[1].equals("Balanced") && Wire.QUALITY[1].equals("med");
        System.out.println("Pairing links, wire version, stream presets and frame validation passed");
    }
}
