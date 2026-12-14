from peek import button, define_plugin, settings, text, view_only

label = settings.get("label", "Count")
count = 0


def card():
    return [text(f"{label}: {count}"), button("Increment", "increment")]


def increment(_):
    global count
    count += 1


define_plugin(
    card=card,
    stats=card,
    app={"snapshot": lambda: {"t": "counter", "label": label, "count": count, "viewOnly": view_only}},
    actions={"increment": increment},
    queries={"echo": lambda value: value[:500] if isinstance(value, str) else ""},
)
