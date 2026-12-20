package dev.peek.android;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Typeface;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.View;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import java.util.List;
import static dev.peek.android.Ui.*;
import dev.peek.android.Machines.Machine;

public final class MainActivity extends Activity {
    private final Handler main = new Handler(Looper.getMainLooper());
    private final OnBackInvokedCallback back = this::back;
    private FrameLayout root;
    private Ui ui;
    private Machines machines;
    private Viewer viewer;
    private int page;
    private boolean form, started, handlingBack, pairing;
    private final Runnable refresh = this::refreshCards;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getSplashScreen().setOnExitAnimationListener(splash -> splash.remove());
        machines = new Machines(this);
        if (machines.hasSaved()) Transport.warm();
        ui = new Ui(this);
        root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            var pad = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
            view.setPadding(pad.left, pad.top, pad.right, pad.bottom);
            return WindowInsets.CONSUMED;
        });
        if (!shared(getIntent()) && !launchMachine(getIntent())) home();
        setContentView(root);
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (!shared(intent) && !form && viewer == null) launchMachine(intent);
    }

    private boolean launchMachine(Intent intent) {
        if (!Intent.ACTION_MAIN.equals(intent.getAction())) return false;
        for (Machine machine : machines.list()) {
            if (machines.opensOnLaunch(machine)) {
                open(machine);
                return true;
            }
        }
        return false;
    }

    private boolean shared(Intent intent) {
        if (!Intent.ACTION_SEND.equals(intent.getAction()) || pairing) return false;
        String text = intent.getStringExtra(Intent.EXTRA_TEXT);
        if (text == null || text.length() > 2048) return false;
        try {
            PairLink link = PairLink.parse(text, "");
            if (!link.validCode()) return false;
            pairForm(link.base, link.code);
            return true;
        } catch (IllegalArgumentException invalid) { return false; }
    }

    @Override protected void onStart() {
        super.onStart();
        started = true;
        if (viewer != null) viewer.resume();
        else if (!form) refreshCards();
    }

    @Override protected void onStop() {
        started = false;
        main.removeCallbacks(refresh);
        if (viewer != null) viewer.stop();
        super.onStop();
    }

    @Override protected void onDestroy() {
        ++page;
        main.removeCallbacksAndMessages(null);
        super.onDestroy();
    }

    private void back() {
        if (pairing) return;
        if (viewer != null && viewer.back()) return;
        home();
    }

    private void changePage(boolean intercept) {
        ++page;
        main.removeCallbacks(refresh);
        if (form || viewer != null) ui.hideKeyboard();
        if (viewer != null) viewer.leave();
        viewer = null;
        form = false;
        cards = null;
        root.removeAllViews();
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        if (intercept != handlingBack) {
            if (intercept) getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT, back);
            else getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(back);
            handlingBack = intercept;
        }
    }

    private LinearLayout pageBody() {
        ScrollView scroll = new ScrollView(this);
        scroll.setVerticalScrollBarEnabled(false);
        scroll.setFillViewport(true);
        LinearLayout body = ui.column();
        body.setPadding(ui.dp(23), ui.dp(26), ui.dp(23), ui.dp(32));
        body.setFocusableInTouchMode(true);
        scroll.addView(body, MATCH, WRAP);
        root.addView(scroll, MATCH, MATCH);
        return body;
    }

    private LinearLayout brand(LinearLayout page, boolean showBack) {
        LinearLayout bar = ui.row();
        if (showBack) {
            ui.add(bar, ui.iconButton("back", "Machines", this::back), 46, 46, 0, 0);
        } else {
            View mark = ui.icon("monitor", GREEN);
            mark.setBackground(ui.box(TINT, 14));
            ui.add(bar, mark, 44, 44, 0, 0);
        }
        TextView word = ui.text("peek", 26, INK, true);
        word.setLetterSpacing(-.05f);
        ui.pad(word, 11, 0);
        ui.fill(bar, word);
        ui.block(page, bar, 0);
        return bar;
    }

    private TextView title(String text) {
        TextView v = ui.text(text, 33, INK, true);
        v.setLetterSpacing(-.04f);
        return v;
    }

    private LinearLayout cards;

    private void home() {
        List<Machine> list = machines.list();
        if (list.isEmpty()) {
            pairForm("", "");
            return;
        }
        changePage(false);
        LinearLayout body = pageBody();
        brand(body, false);
        LinearLayout heading = ui.row();
        ui.fill(heading, title("Machines"));
        View add = ui.icon("add", BG);
        add.setContentDescription("Add machine");
        ui.action(add, GREEN, 24, () -> pairForm("", ""));
        ui.add(heading, add, 48, 48, 0, 0);
        ui.block(body, heading, 35);
        cards = ui.column();
        ui.block(body, cards, 10);
        for (Machine m : list) {
            LinearLayout card = ui.row();
            ui.action(card, PANEL, 20, () -> open(m));
            card.setPadding(ui.dp(16), ui.dp(18), ui.dp(5), ui.dp(18));
            View icon = ui.icon("monitor", GREEN);
            icon.setBackground(ui.box(TINT, 14));
            ui.add(card, icon, 46, 46, 0, 0);
            LinearLayout detail = ui.column();
            detail.setPadding(ui.dp(13), 0, 0, 0);
            ui.block(detail, ui.single(m.label(), 19, INK, true), 0);
            TextView address = ui.single(m.base.substring(m.base.indexOf("//") + 2), 13, MUTED, false);
            ui.block(detail, address, 5);
            TextView status = ui.single("Checking connection…", 13, MUTED, false);
            status.setTag(m);
            ui.block(detail, status, 6);
            if (machines.opensOnLaunch(m))
                ui.block(detail, ui.single("Opens on launch", 13, MUTED, false), 5);
            ui.fill(card, detail);
            ui.add(card, ui.iconButton("more", "Manage " + m.label(), () -> manage(m)), 48, 48, 0, 0);
            card.setTag(status);
            ui.block(cards, card, 14);
        }
        Transport.mark("ready");
        if (started) refreshCards();
    }

    private void refreshCards() {
        main.removeCallbacks(refresh);
        if (cards == null || !started) return;
        int current = page;
        for (int i = 0; i < cards.getChildCount(); i++) {
            TextView status = (TextView) cards.getChildAt(i).getTag();
            Machine m = (Machine) status.getTag();
            Transport.IO.execute(() -> {
                String result;
                try { result = m.id.equals(Transport.about(m.base).getString("id")) ? "Online" : "Host changed"; }
                catch (Exception e) { result = "Unreachable"; }
                String value = result;
                main.post(() -> {
                    if (page != current) return;
                    status.setText("●  " + value + (m.os.isEmpty() ? "" : "   ·   " + Character.toUpperCase(m.os.charAt(0)) + m.os.substring(1)));
                    status.setTextColor(value.equals("Online") ? GREEN : MUTED);
                });
            });
        }
        main.postDelayed(refresh, 30000);
    }

    private void manage(Machine m) {
        new AlertDialog.Builder(this).setTitle(m.label()).setItems(
                new String[]{"Rename", "Pair again", "Forget machine",
                        machines.opensOnLaunch(m) ? "Show machines on launch" : "Open on launch"}, (dialog, which) -> {
                    if (which == 3) {
                        machines.launch(machines.opensOnLaunch(m) ? null : m);
                        home();
                    } else if (which == 1) pairForm(m.base, "");
                    else if (which == 2) new AlertDialog.Builder(this).setTitle("Forget " + m.label() + "?")
                            .setMessage("This removes access from this phone. To revoke the credential, unpair it on the host too.")
                            .setNegativeButton("Cancel", null)
                            .setPositiveButton("Forget", (d, n) -> { machines.forget(m); home(); }).show();
                    else {
                        EditText name = ui.field(m.host, InputType.TYPE_CLASS_TEXT);
                        name.setText(m.alias);
                        name.setFilters(new InputFilter[]{new InputFilter.LengthFilter(64)});
                        new AlertDialog.Builder(this).setTitle("Rename machine").setView(name)
                                .setNegativeButton("Cancel", null)
                                .setPositiveButton("Save", (d, n) -> {
                                    m.alias = name.getText().toString().trim();
                                    machines.save(m);
                                    home();
                                }).show();
                    }
                }).show();
    }

    private void pairForm(String base, String key) {
        boolean canBack = !machines.list().isEmpty();
        changePage(canBack);
        form = true;
        LinearLayout body = pageBody();
        brand(body, canBack);
        ui.block(body, title("Add a machine"), 38);
        ui.block(body, ui.text("Run peek pair on the computer. Paste its pairing link or enter the address and code below.",
                16, MUTED, false), 12);
        ui.block(body, ui.text("Machine address or link", 14, INK, true), 32);
        EditText address = ui.field("computer.tailnet.ts.net or LAN IP",
                InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        address.setImeOptions(EditorInfo.IME_ACTION_NEXT);
        ui.block(body, address, 10);
        ui.block(body, ui.text("One-time code", 14, INK, true), 22);
        EditText code = ui.field("XXXX-XXXX-XXXX", InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_CAP_CHARACTERS
                | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        code.setTypeface(Typeface.MONOSPACE);
        code.setLetterSpacing(.08f);
        code.setFilters(new InputFilter[]{new InputFilter.AllCaps(), new InputFilter.LengthFilter(24)});
        code.setImeOptions(EditorInfo.IME_ACTION_DONE);
        ui.block(body, code, 10);
        TextView note = ui.text("", 14, MUTED, false);
        TextView error = ui.text("", 15, ERROR, false);
        ui.block(body, note, 12);
        TextView submit = ui.button("Pair machine", true, () -> {});
        ui.block(body, submit, 24);
        ui.block(body, error, 15);
        address.addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            public void onTextChanged(CharSequence s, int start, int before, int count) {}
            public void afterTextChanged(Editable editable) {
                boolean local = false;
                try {
                    PairLink link = PairLink.parse(editable.toString(), "");
                    if (!link.code.isEmpty()) {
                        address.setText(link.base);
                        code.setText(link.code);
                    }
                    local = link.base.startsWith("http:");
                } catch (IllegalArgumentException ignored) {}
                note.setText(local ? "Unencrypted connection. Only use a trusted local network." : "Codes expire after 5 minutes.");
                note.setTextColor(local ? 0xffffcc87 : MUTED);
            }
        });
        address.setText(base);
        code.setText(key);
        code.setOnEditorActionListener((v, action, event) -> {
            if (event == null || event.getAction() == android.view.KeyEvent.ACTION_DOWN) submit.performClick();
            return true;
        });
        submit.setOnClickListener(v -> {
            if (pairing) return;
            PairLink link;
            try {
                link = PairLink.parse(address.getText().toString(), code.getText().toString());
                if (!link.validCode()) throw new IllegalArgumentException("Enter the 12 characters shown by Peek.");
            } catch (IllegalArgumentException invalid) {
                error.setText(invalid.getMessage());
                return;
            }
            ui.hideKeyboard();
            error.setText("");
            pairing = true;
            address.setEnabled(false);
            code.setEnabled(false);
            submit.setText("Pairing…");
            int current = page;
            Transport.IO.execute(() -> {
                try {
                    Machine m = Transport.pair(link);
                    for (Machine old : machines.list()) if (old.id.equals(m.id)) {
                        m.alias = old.alias;
                        m.monitor = old.monitor;
                        m.preset = old.preset;
                    }
                    machines.save(m);
                    main.post(() -> {
                        if (current != page) return;
                        pairing = false;
                        home();
                    });
                } catch (Exception ex) {
                    main.post(() -> {
                        if (current != page) return;
                        pairing = false;
                        address.setEnabled(true);
                        code.setEnabled(true);
                        submit.setText("Pair machine");
                        error.setText(Transport.message(ex));
                    });
                }
            });
        });
    }

    private void open(Machine m) {
        Transport.mark("down");
        changePage(true);
        viewer = new Viewer(ui, machines, m, this::home, () -> pairForm(m.base, ""));
        root.addView(viewer.layout, MATCH, MATCH);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

    }
}
