package dev.peek.blood;

import android.app.Instrumentation;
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

    @Override public void onCreate(Bundle args) { start(); }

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

    @Override public void onStart() {
        Bundle result = new Bundle();
        try {
            app = (MainActivity) startActivitySync(new Intent(getTargetContext(), MainActivity.class)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            SystemClock.sleep(1300);
            tap(500,700);
            SystemClock.sleep(800);
            tap(450,1100);
            tap(942,175);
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
            tap(175,2190);
            tap(530,2190);
            SystemClock.sleep(800);
            runOnMainSync(() -> {
                EditText edit = (EditText)app.getCurrentFocus();
                InputConnection c = edit.onCreateInputConnection(new EditorInfo());
                c.setComposingText("pe",1);
                c.setComposingText("peek",1);
                c.commitText("peek ✓",1);
                c.finishComposingText();
            });
            SystemClock.sleep(600);
            runOnMainSync(() -> ((EditText)app.getCurrentFocus()).onEditorAction(EditorInfo.IME_ACTION_SEND));
            SystemClock.sleep(500);
            result.putString("status", "delivered");
            finish(-1, result);
        } catch (Exception error) {
            result.putString("status", error.getClass().getSimpleName());
            finish(0, result);
        }
    }
}
