package dev.peek.blood;

import android.app.Instrumentation;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.util.Arrays;
import android.content.Intent;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.*;
import android.view.inputmethod.*;
import android.widget.EditText;

/** Test APK only. All events are dispatched directly to our own Activity.
 * The recorder checks the resulting messages. Coordinates are for the POCO in portrait. */
public final class InputTest extends Instrumentation {
    private MainActivity app;
    private long down;
    private String probe = "";

    private int scanY, cardY = 700;
    @Override public void onCreate(Bundle args) {
        if (args != null) probe = args.getString("probe","");
        if (args != null) scanY = Integer.parseInt(args.getString("scanY","0"));
        if (args != null) cardY = Integer.parseInt(args.getString("cardY","700"));
        start();
    }

    private void touch(int action, int... xy) {
        runOnMainSync(() -> {
            int n = xy.length / 2;
            var points = new MotionEvent.PointerCoords[n];
            var ids = new MotionEvent.PointerProperties[n];
            for (int i=0; i<n; ++i) {
                ids[i] = new MotionEvent.PointerProperties();
                ids[i].id = i;
                ids[i].toolType = MotionEvent.TOOL_TYPE_FINGER;
                points[i] = new MotionEvent.PointerCoords();
                points[i].x = xy[2*i];
                points[i].y = xy[2*i+1];
                points[i].pressure = 1;
            }
            long t = SystemClock.uptimeMillis();
            if (action == MotionEvent.ACTION_DOWN) down = t;
            MotionEvent e = MotionEvent.obtain(down, t, action, n, ids, points, 0, 0, 1, 1, 0, 0,
                    InputDevice.SOURCE_TOUCHSCREEN, 0);
            app.dispatchTouchEvent(e);
            e.recycle();
        });
        SystemClock.sleep(30);
    }

    private void tap(int x, int y) { touch(0,x,y); touch(1,x,y); }

    private static native boolean still(ByteBuffer data, ByteBuffer rgba, int w, int h);

    private static void codecs(Bundle result) {
        System.loadLibrary("trial");
        int w=960, h=540;
        int[] rgb=new int[w*h];
        for (int i=0; i<rgb.length; ++i)
            rgb[i]=0xff000000 | ((i%w*19 & 255)<<16) | ((i/w*9 & 255)<<8) | (i%31*7);
        Bitmap source=Bitmap.createBitmap(rgb,w,h,Bitmap.Config.ARGB_8888);
        for (var format : new Bitmap.CompressFormat[]{Bitmap.CompressFormat.JPEG, Bitmap.CompressFormat.WEBP_LOSSY}) {
            var stream=new ByteArrayOutputStream();
            source.compress(format, 80, stream);
            byte[] data=stream.toByteArray();
            ByteBuffer bytes=ByteBuffer.allocateDirect(data.length).put(data).rewind();
            ByteBuffer output=ByteBuffer.allocateDirect(w*h*4);
            var opt=new BitmapFactory.Options();
            opt.inBitmap=Bitmap.createBitmap(w,h,Bitmap.Config.ARGB_8888);
            opt.inMutable=true;
            long[][] samples=new long[2][24];
            for (int i=-4; i<24; ++i) for (int pass=0; pass<2; ++pass) {
                int method=(pass+i)&1;
                output.rewind();
                long start=System.nanoTime();
                if (method==0) {
                    if (!still(bytes,output,w,h)) throw new IllegalStateException("NDK decode");
                } else BitmapFactory.decodeByteArray(data,0,data.length,opt).copyPixelsToBuffer(output);
                if (i>=0) samples[method][i]=System.nanoTime()-start;
            }
            for (int m=0; m<2; ++m) {
                Arrays.sort(samples[m]);
                result.putLong(format+(m==0?"_ndk_us":"_bitmap_us"),(samples[m][11]+samples[m][12])/2000);
            }
        }
    }

    private static String qr(Bundle result) {
        String link="https://peek.peculiarnewbie.com/pair?host=peek.test%3A19321#code=ABCD-EFGH-2345";
        byte[] pixels=QrImage.render(link);
        var y=ByteBuffer.allocate(256*256);
        for(int i=0;i<pixels.length;i+=4)y.put(pixels[i]);
        String url=new QrDecoder().read(y.flip(),256,256,256);
        if(!link.equals(url))throw new IllegalStateException("QR");
        result.putString("qr","decoded");
        return url;
    }

    private void cache(Bundle result) throws Exception {
        java.io.File path=java.io.File.createTempFile("tile-",null,app.getCacheDir());
        try(var file=new java.io.RandomAccessFile(path,"rw")){
            byte[] block=new byte[16384];
            long[] times=new long[15];
            for(int j=0;j<times.length;j++){
                long start=System.nanoTime();
                for(int i=0;i<510;i++){
                    file.seek(i*16384L);
                    if(j==0) file.write(block); else file.readFully(block);
                    var crc=new java.util.zip.CRC32();
                    crc.update(block);
                    if(crc.getValue()==0)throw new IllegalStateException();
                }
                if(j==0)file.getFD().sync();
                times[j]=(System.nanoTime()-start)/1000;
            }
            result.putLong("tiles_sync_us",times[0]);
            Arrays.sort(times,1,times.length);
            result.putLong("tiles_read_us",times[7]);
        } finally { path.delete(); }
    }

    private android.view.accessibility.AccessibilityNodeInfo search(
            android.view.accessibility.AccessibilityNodeInfo node, String title, boolean clickable) {
        if (node == null || !"dev.peek.blood".equals(String.valueOf(node.getPackageName()))) return null;
        if ((title.equals(String.valueOf(node.getText())) || title.equals(String.valueOf(node.getContentDescription())))
                && (!clickable || node.isClickable()) && node.isVisibleToUser()) return node;
        for (int i=0; i<node.getChildCount(); i++) {
            var result = search(node.getChild(i),title,clickable);
            if (result!=null) return result;
        }
        return null;
    }

    private android.view.accessibility.AccessibilityNodeInfo find(String title, boolean clickable) {
        var ui = getUiAutomation(android.app.UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES);
        for (int i = 0; i < 25; i++) {
            var root = ui.getRootInActiveWindow();
            var node = search(root,title,clickable);
            if (node != null) return node;
            SystemClock.sleep(100);
        }
        throw new IllegalStateException("missing " + title);
    }

    private void click(String title) {
        var node = find(title, true);
        if (!node.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK))
            throw new IllegalStateException("action " + title);
        SystemClock.sleep(400);
    }

    private void reader(Bundle out) {
        click("Settings");
        click("Keyboard");
        if (!find("Keyboard",true).isChecked()) throw new IllegalStateException("unchecked");
        find("The Super key",false);
        click("General");
        find("Clipboard images",false);
        click("Stream");
        find("Frame rate",false);
        click("Close settings");
        click("Plugins");
        click("Machines");
        find("Settings",true);
        out.putString("actions","settings keyboard general stream close plugins machines");
    }

    private void download(Bundle out) throws Exception {
        String name = "peek-test-" + java.util.UUID.randomUUID() + ".txt";
        byte[] payload = "Peek Blood local download".getBytes(java.nio.charset.StandardCharsets.UTF_8);
        var base = android.provider.MediaStore.Downloads.EXTERNAL_CONTENT_URI;
        var resolver = app.getContentResolver();
        app.command(36,0,0,name.getBytes(java.nio.charset.StandardCharsets.UTF_8),payload);
        for (int i=0; i<40; i++) {
            SystemClock.sleep(100);
            try (var rows = resolver.query(base,new String[]{"_id"},
                    "_display_name=? AND owner_package_name=? AND is_pending=0",
                    new String[]{name,app.getPackageName()},null)) {
                if (rows==null || !rows.moveToFirst()) continue;
                var uri = android.content.ContentUris.withAppendedId(base,rows.getLong(0));
                try (var in = resolver.openInputStream(uri)) {
                    if (!Arrays.equals(in.readAllBytes(),payload)) throw new IllegalStateException("contents");
                } finally {
                    if (resolver.delete(uri,null,null)!=1) throw new IllegalStateException("cleanup");
                }
                out.putString("download","verified and deleted");
                return;
            }
        }
        throw new IllegalStateException("download");
    }

    private static void fixture(String command) throws java.io.IOException {
        var conn = (java.net.HttpURLConnection)new java.net.URL("http://127.0.0.1:19321/"+command).openConnection();
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(2000);
        conn.setReadTimeout(2000);
        try {
            if (conn.getResponseCode()!=200) throw new IllegalStateException("fixture");
        } finally { conn.disconnect(); }
    }

    private void clipboard(Bundle result) throws Exception {
        var cb = app.getSystemService(android.content.ClipboardManager.class);
        if (!app.hasWindowFocus() || cb.hasPrimaryClip()) {
            result.putString("clipboard","skipped, occupied or unfocused");
            return;
        }
        fixture("exercise");
        tap(500,cardY);
        SystemClock.sleep(1100);
        try {
            for (String kind : new String[]{"clip","image"}) {
                if (!app.hasWindowFocus() || cb.hasPrimaryClip()) throw new IllegalStateException("occupied");
                fixture(kind);
                SystemClock.sleep(500);
                if (!app.hasWindowFocus() || !cb.hasPrimaryClip()) throw new IllegalStateException("not received");
                var clip = cb.getPrimaryClip();
                if (!"Peek".equals(clip.getDescription().getLabel().toString())) throw new IllegalStateException("ownership");
                var item = clip.getItemAt(0);
                if (kind.equals("clip") ? !"peek synthetic clipboard".equals(item.getText().toString())
                        : !"dev.peek.blood.clipboard".equals(item.getUri().getAuthority()))
                    throw new IllegalStateException("contents");
                try {
                    runOnMainSync(() -> {
                        long t = SystemClock.uptimeMillis();
                        for (int a : new int[]{KeyEvent.ACTION_DOWN,KeyEvent.ACTION_UP}) {
                            app.dispatchKeyEvent(new KeyEvent(t,t,a,KeyEvent.KEYCODE_V,0,KeyEvent.META_CTRL_ON));
                        }
                    });
                    SystemClock.sleep(600);
                } finally {
                    if (app.hasWindowFocus() && cb.hasPrimaryClip()
                            && cb.getPrimaryClipDescription().getTimestamp() == clip.getDescription().getTimestamp())
                        cb.clearPrimaryClip();
                }
            }
            result.putString("clipboard","received, pasted and removed");
        } finally { fixture("plain"); }
    }

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            app = (MainActivity) startActivitySync(new Intent(getTargetContext(), MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            SystemClock.sleep(1300);
            if (!probe.isEmpty()) {
                switch (probe) {
                    case "reader" -> reader(result);
                    case "download" -> download(result);
                    case "clipboard" -> clipboard(result);
                    default -> throw new IllegalArgumentException();
                }
                finish(-1,result);
                return;
            }
            if (scanY != 0) {
                String url = qr(result);
                byte[] fixture = new org.json.JSONObject().put("kind","code").put("url",url)
                        .toString().getBytes(java.nio.charset.StandardCharsets.UTF_8);
                runOnMainSync(() -> app.scannedFixture = fixture);
                tap(500,scanY);
                SystemClock.sleep(1600);
                if (app.scannedFixture != null) throw new IllegalStateException("Scan control missed");
                result.putString("status","delivered");
                finish(-1,result);
                return;
            }
            tap(500,cardY);
            SystemClock.sleep(800);
            tap(450,1100);
            tap(540,175);
            SystemClock.sleep(300);
            tap(715,175);
            SystemClock.sleep(300);
            tap(600,1100);
            // Scroll, then a separate pinch past the automatic scale threshold.
            for (boolean zoom : new boolean[]{false,true}) {
                touch(0,410,1100);
                touch(5 | 256,410,1100,670,1100);
                for (int n=1;n<=6;n++) {
                    int dx=zoom?n*40:0, dy=zoom?0:n*32;
                    touch(2,410-dx,1100+dy,670+dx,1100+dy);
                }
                touch(6 | 256,410,1100,670,1100);
                touch(1,410,1100);
                SystemClock.sleep(400);
            }
            qr(result);
            cache(result);
            tap(530,2190);
            SystemClock.sleep(800);
            runOnMainSync(() -> {
                if (!(app.getCurrentFocus() instanceof EditText edit)) return;
                InputConnection c = edit.onCreateInputConnection(new EditorInfo());
                c.setComposingText("pe",1);
                c.setComposingText("peek",1);
                c.commitText("peek ✓",1);
                c.finishComposingText();
            });
            SystemClock.sleep(600);
            if (!(app.getCurrentFocus() instanceof EditText)) throw new IllegalStateException("No focused editor");
            runOnMainSync(() -> ((EditText)app.getCurrentFocus()).onEditorAction(EditorInfo.IME_ACTION_SEND));
            SystemClock.sleep(500);
            codecs(result);
            result.putString("status", "delivered");
            finish(-1, result);
        } catch (Exception error) {
            if (error instanceof IllegalStateException) result.putString("where",error.getMessage());
            result.putString("status", error.getClass().getSimpleName());
            finish(0, result);
        }
    }
}
