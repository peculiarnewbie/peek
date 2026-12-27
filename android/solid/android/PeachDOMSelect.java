package dev.peach.core;

import android.app.AlertDialog;
import android.content.Context;
import android.widget.ArrayAdapter;
import android.widget.Spinner;
import java.util.function.BiConsumer;
import org.json.JSONObject;

/** One's own opens a Material dialog, which this app leaves out. The same, with Android's. */
final class PeachDOMSelect extends PeachDOMPicker {
    private final BiConsumer<String, String> emit;
    private Props spec;
    private AlertDialog picker;

    PeachDOMSelect(Context context, BiConsumer<String, String> emit) {
        super(context);
        this.emit = emit;
    }

    void configure(Props props) {
        close();
        spec = props;
        int at = selected();
        setText(at < 0 ? "" : spec.options[at].label);
        setContentDescription(spec.label);
        setEnabled(!spec.disabled);
    }

    private int selected() {
        for (int i = 0; i < spec.options.length; i++) if (spec.options[i].key.equals(spec.selection)) return i;
        return -1;
    }

    @Override void open() {
        if (picker != null || !isEnabled()) return;
        Option[] options = spec.options;
        String[] labels = new String[options.length];
        for (int i = 0; i < labels.length; i++) labels[i] = options[i].label;
        AlertDialog.Builder builder = new AlertDialog.Builder(getContext(), android.R.style.Theme_DeviceDefault_Dialog_Alert);
        var list = new ArrayAdapter<String>(builder.getContext(), android.R.layout.simple_list_item_single_choice, labels) {
            @Override public boolean areAllItemsEnabled() { return false; }
            @Override public boolean isEnabled(int i) { return !options[i].disabled; }
        };
        picker = builder.setSingleChoiceItems(list, selected(), (dialog, i) -> {
            close();
            emit.accept("change", "{\"key\":" + JSONObject.quote(options[i].key) + ",\"eventCount\":" + (spec.acknowledged + 1) + "}");
        }).create();
        picker.setOnDismissListener(dialog -> { if (picker == dialog) picker = null; });
        picker.show();
    }

    void close() {
        AlertDialog open = picker;
        picker = null;
        if (open != null) open.dismiss();
    }

    @Override public CharSequence getAccessibilityClassName() { return Spinner.class.getName(); }

    @Override protected void onDetachedFromWindow() {
        close();
        super.onDetachedFromWindow();
    }

    static final class Props {
        final String selection, label;
        final boolean disabled;
        final int acknowledged;
        final Option[] options;

        Props(PeachContainerRecord in) {
            selection = in.string("");
            label = in.string("");
            disabled = in.flag();
            acknowledged = (int) in.number();
            options = new Option[in.count()];
            for (int i = 0; i < options.length; i++) options[i] = new Option(in);
        }
    }

    private static final class Option {
        final String key, label;
        final boolean disabled;

        Option(PeachContainerRecord in) {
            key = in.string("");
            label = in.string("");
            disabled = in.flag();
        }
    }
}
