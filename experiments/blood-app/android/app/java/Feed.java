package dev.peek.blood;

import org.json.JSONObject;
import static java.nio.charset.StandardCharsets.UTF_8;

/** Only the locally signed test build has an update source. */
final class Feed {
    private final MainActivity activity;
    private Updates updates;
    private long request;
    Feed(MainActivity activity) { this.activity = activity; }

    void call(long id, String method) {
        if (!Build.TEST) { activity.event(id,42,null); return; }
        if (updates == null) updates = new Updates(activity,this::onEvent);
        if (method.equals("install") || method.equals("download")) request = id;
        updates.call((int)id,method);
    }

    private void onEvent(String name,Object value) {
        if (!(value instanceof JSONObject obj)) return;
        switch (name) {
            case "update" -> {
                Object data = obj.opt("result");
                activity.event(obj.optLong("id"),42,data == null ? null : data.toString().getBytes(UTF_8));
            }
            case "updateProgress" -> activity.event(request,53,obj.toString().getBytes(UTF_8));
            case "updateInstall" -> activity.event(request,54,obj.toString().getBytes(UTF_8));
            case "updateNotice" -> activity.event(request,55,obj.toString().getBytes(UTF_8));
        }
    }
    void permission() { if (updates != null) updates.onNotificationPermission(); }
    void close() { if (updates != null) updates.close(); }
}
