package dev.peek.android;

import android.app.Activity;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.content.res.ColorStateList;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

final class Ui {
    static final int BG = 0xff101212, PANEL = 0xff1c1f20, LINE = 0xff353a3b;
    static final int INK = 0xfff4f6f5, MUTED = 0xffa2abaa, GREEN = 0xff86e1ae, TINT = 0xff203b30;
    static final int ERROR = 0xffffa69d, MATCH = -1, WRAP = -2;
    final Activity activity;
    final float density;

    Ui(Activity activity) {
        this.activity = activity;
        density = activity.getResources().getDisplayMetrics().density;
    }

    int dp(int size) { return Math.round(size * density); }

    LinearLayout row() {
        LinearLayout v = new LinearLayout(activity);
        v.setGravity(Gravity.CENTER_VERTICAL);
        return v;
    }

    LinearLayout column() {
        LinearLayout v = new LinearLayout(activity);
        v.setOrientation(LinearLayout.VERTICAL);
        return v;
    }

    void add(LinearLayout parent, View v, int w, int h, int top, float weight) {
        LinearLayout.LayoutParams p = new LinearLayout.LayoutParams(w > 0 ? dp(w) : w, h > 0 ? dp(h) : h, weight);
        p.topMargin = dp(top);
        parent.addView(v, p);
    }

    void block(LinearLayout parent, View child, int top) { add(parent, child, MATCH, WRAP, top, 0); }
    void fill(LinearLayout parent, View child) { add(parent, child, 0, WRAP, 0, 1); }
    void pad(View view, int x, int y) { view.setPadding(dp(x), dp(y), dp(x), dp(y)); }

    GradientDrawable box(int color, int radius) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setCornerRadius(dp(radius));
        drawable.setColor(color);
        return drawable;
    }

    void action(View view, int color, int radius, Runnable callback) {
        view.setBackground(new RippleDrawable(ColorStateList.valueOf(0x24ffffff), box(color, radius), box(Color.WHITE, radius)));
        view.setOnClickListener(v -> callback.run());
        view.setFocusable(true);
    }

    TextView text(String value, int sp, int color, boolean medium) {
        TextView v = new TextView(activity);
        v.setText(value);
        v.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
        v.setTextColor(color);
        v.setTypeface(Typeface.create(medium ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
        v.setIncludeFontPadding(false);
        v.setLineSpacing(dp(3), 1);
        return v;
    }

    TextView single(String value, int sp, int color, boolean medium) {
        TextView v = text(value, sp, color, medium);
        v.setSingleLine(true);
        v.setEllipsize(TextUtils.TruncateAt.END);
        return v;
    }

    TextView button(String label, boolean primary, Runnable callback) {
        TextView v = single(label, 16, primary ? BG : INK, true);
        v.setGravity(Gravity.CENTER);
        v.setMinHeight(dp(52));
        action(v, primary ? GREEN : PANEL, 16, callback);
        pad(v, 14, 8);
        return v;
    }

    EditText field(String hint, int type) {
        EditText v = new EditText(activity);
        v.setTextColor(INK);
        v.setHintTextColor(0xff899290);
        v.setHint(hint);
        v.setSingleLine(true);
        v.setInputType(type);
        v.setTextSize(16);
        v.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        v.setMinHeight(dp(54));
        GradientDrawable bg = box(PANEL, 14);
        bg.setStroke(dp(1), LINE);
        v.setBackground(bg);
        v.setOnFocusChangeListener((view, hasFocus) -> bg.setStroke(dp(1), hasFocus ? GREEN : LINE));
        pad(v, 15, 12);
        return v;
    }

    void hideKeyboard() {
        activity.getSystemService(InputMethodManager.class).hideSoftInputFromWindow(
                activity.getWindow().getDecorView().getWindowToken(), 0);
    }

    View icon(String name, int color) { return new Glyph(activity, name, color); }

    View iconButton(String name, String label, Runnable callback) {
        View v = icon(name, INK);
        v.setContentDescription(label);
        action(v, Color.TRANSPARENT, 24, callback);
        return v;
    }

    static final class Glyph extends View {
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        private final String name;

        Glyph(Activity context, String name, int color) {
            super(context);
            this.name = name;
            paint.setStyle(Paint.Style.STROKE);
            paint.setStrokeCap(Paint.Cap.ROUND);
            paint.setStrokeJoin(Paint.Join.ROUND);
            paint.setStrokeWidth(1.8f);
            paint.setColor(color);
        }

        void line(Canvas c, float x, float y, float xx, float yy) { c.drawLine(x, y, xx, yy, paint); }

        @Override protected void onDraw(Canvas c) {
            float scale = Math.min(getWidth(), getHeight()) / 46f;
            c.translate(getWidth() / 2f - 12 * scale, getHeight() / 2f - 12 * scale);
            c.scale(scale, scale);
            switch (name) {
                case "monitor" -> {
                    c.drawRoundRect(2, 3.5f, 22, 17, 2, 2, paint);
                    line(c, 12, 17, 12, 21);
                    line(c, 8, 21, 16, 21);
                }
                case "add" -> { line(c, 4, 12, 20, 12); line(c, 12, 4, 12, 20); }
                case "back" -> { line(c, 4, 12, 20, 12); line(c, 4, 12, 11, 5); line(c, 4, 12, 11, 19); }
                case "more" -> {
                    paint.setStyle(Paint.Style.FILL);
                    for (int i = 5; i <= 19; i += 7) c.drawCircle(i, 12, 1.65f, paint);
                }
                case "fit" -> {
                    for (int i = 0; i < 4; i++) {
                        line(c, 3, 3, 3, 9);
                        line(c, 3, 3, 9, 3);
                        c.rotate(90, 12, 12);
                    }
                }
                case "keys" -> {
                    c.drawRoundRect(1, 4, 23, 20, 2, 2, paint);
                    for (int i = 5; i <= 20; i += 5) {
                        line(c, i, 8, i, 8.1f);
                        line(c, i, 12, i, 12.1f);
                    }
                    line(c, 8, 16, 16, 16);
                }
            }
        }
    }
}
