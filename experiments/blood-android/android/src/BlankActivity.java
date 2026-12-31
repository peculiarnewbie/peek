package dev.peek.blood;

import android.app.Activity;
import android.os.Bundle;
import android.widget.TextView;

/** One line of text and no native code: the least a launch takes on a phone, for measure.py. */
public final class BlankActivity extends Activity {
    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        TextView text = new TextView(this);
        text.setText("peek");
        text.setPadding(60, 400, 0, 0);
        setContentView(text);
    }
}
