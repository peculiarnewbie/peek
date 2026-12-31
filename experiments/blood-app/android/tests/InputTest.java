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

    private int scanY, cardY = 700;
    @Override public void onCreate(Bundle args) {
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

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            app = (MainActivity) startActivitySync(new Intent(getTargetContext(), MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            SystemClock.sleep(1300);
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
            result.putString("status", error.getClass().getSimpleName());
            finish(0, result);
        }
    }
}
