// Window half of Huginn Voice (Rune GUI plugin): runs once per Desktop window.
// Displays the color-tiered Huginn pill above the prompt box (green = best mic e.g. DJI,
// blue = secondary e.g. Sonos Ace, grey = fallback laptop mic), handles the hotkey/slash
// command, and inserts transcribed phrases and final replacements into the active composer.

const plugin = require("@opencode/plugin");
const { applyFinal, joinText } = require("./text");

function tierTag(tier) {
    if (tier === 1) {
        return "[Tier 1 · Best]";
    }
    if (tier === 2) {
        return "[Tier 2 · Good]";
    }
    return "[Tier 3 · Fallback]";
}

function tierTone(tier) {
    if (tier === 1) {
        return "success";
    }
    if (tier === 2) {
        return "accent";
    }
    return undefined;
}

module.exports = plugin.defineWindow((ctx) => {
    const Contracts = ctx.GetService("Contracts");
    const Composer = ctx.GetService("Composer");
    const Toast = ctx.GetService("Toast");
    const System = ctx.GetService("System");

    const options = ctx.options || {};
    const key = typeof options.key === "string" && options.key.trim() ? options.key.trim() : "alt+h";

    const windowId = System.RandomId();
    const ear = Contracts.Use("huginn-voice");
    const changed = ctx.CreateSignal();

    let phrases = new Map();
    let finals = [];
    let mine = false;
    let lastSeq = 0;
    let initializedSeq = false;

    function currentApi() {
        return ear.Get();
    }

    function currentState() {
        const api = currentApi();
        return api && api.state ? api.state : null;
    }

    function syncFromContract() {
        const api = currentApi();
        if (!api) {
            return;
        }
        const list = Array.isArray(api.events) ? api.events : [];
        if (!initializedSeq) {
            initializedSeq = true;
            if (list.length > 0) {
                lastSeq = list[list.length - 1].seq || 0;
            }
            return;
        }

        for (let i = 0; i < list.length; i++) {
            const ev = list[i];
            if (!ev || typeof ev.seq !== "number" || ev.seq <= lastSeq) {
                continue;
            }
            lastSeq = ev.seq;
            if (ev.owner !== windowId) {
                continue;
            }
            if (ev.type === "phrase" && ev.text) {
                phrases.set(ev.id, ev.text);
                if (Composer.Active()) {
                    const cur = Composer.Text() || "";
                    const joined = joinText(cur, ev.text);
                    Composer.InsertText(joined.slice(cur.length));
                }
            } else if (ev.type === "final" && ev.text) {
                const ids = Array.isArray(ev.ids) ? ev.ids : [];
                const parts = [];
                for (let j = 0; j < ids.length; j++) {
                    const p = phrases.get(ids[j]);
                    if (p) {
                        parts.push(p);
                    }
                }
                const old = parts.join(" ");
                if (old !== ev.text) {
                    finals.push({ old, text: ev.text });
                }
            } else if (ev.type === "done") {
                if (Composer.Active() && finals.length > 0) {
                    const orig = Composer.Text() || "";
                    let text = orig;
                    for (let j = 0; j < finals.length; j++) {
                        const replaced = applyFinal(text, finals[j].old, finals[j].text);
                        if (replaced !== undefined) {
                            text = replaced;
                        }
                    }
                    if (text !== orig) {
                        Composer.SetText(text);
                    }
                }
                if (ev.failure) {
                    Toast.Error("Huginn", ev.failure);
                }
                phrases = new Map();
                finals = [];
                mine = false;
            }
        }

        if (api.state && api.state.state === "off" && mine) {
            mine = false;
        }
    }

    ear.Changed.Connect(() => {
        syncFromContract();
        changed.Fire();
    });
    syncFromContract();

    function start() {
        if (!Composer.Active()) {
            Toast.Info("Huginn", "Open a session first");
            return;
        }
        const api = currentApi();
        if (!api) {
            Toast.Error("Huginn", "Huginn service is starting, try again in a second");
            return;
        }

        // A "/huginn" typed to start is a command, not text to keep.
        const currentText = Composer.Text() || "";
        if (/^\s*\/huginn\s*$/.test(currentText)) {
            Composer.SetText("");
        }

        phrases = new Map();
        finals = [];
        mine = true;
        changed.Fire();

        const res = api.start(windowId);
        if (res && res.ok === false) {
            mine = false;
            changed.Fire();
            Toast.Error("Huginn", res.error || "Could not start dictation");
        }
    }

    function stop() {
        const api = currentApi();
        if (api) {
            api.stop(windowId);
        }
    }

    function toggle() {
        const s = currentState();
        const status = s ? s.state : "off";
        if (status === "off") {
            start();
            return;
        }
        if (mine && (status === "listening" || status === "connecting")) {
            stop();
        }
    }

    ctx.AddCommand({
        id: "dictate",
        title: "Huginn: dictate / stop",
        description:
            "Dictate into the prompt (Huginn, your GPU). Again to stop. Nothing is sent: you send the prompt yourself.",
        group: "Huginn",
        section: "prompt",
        keywords: "voice dictation speech microphone",
        bind: key,
        editable: true,
        slash: { name: "huginn" },
        run: () => toggle(),
    });

    ctx.AddCommand({
        id: "refresh-mic",
        title: "Huginn: refresh microphone",
        description:
            "Re-scan Windows recording devices and pick the highest-priority microphone (DJI -> Sonos Ace -> Laptop).",
        group: "Huginn",
        section: "prompt",
        keywords: "microphone dji sonos audio refresh",
        run: () => {
            const api = currentApi();
            if (api) {
                api.refreshMic();
            }
        },
    });

    ctx.AddComposerPill({
        id: "dictate",
        show: () => {
            changed.Version();
            ear.Generation();
            const s = currentState();
            const status = s ? s.state : "off";
            const partial = s && s.partial ? s.partial : "";
            const micLabel = s && s.micLabel ? s.micLabel : "Laptop";
            const micName = s && s.micName ? s.micName : micLabel;
            const micTier = s && s.micTier ? s.micTier : 3;
            const tag = tierTag(micTier);

            if (status === "off") {
                return {
                    label: `Huginn · ${micLabel}`,
                    icon: "mic",
                    tone: tierTone(micTier),
                    title: `Huginn · ${micName} ${tag} — ${key}`,
                };
            }
            if (!mine) {
                return {
                    label: "Huginn: busy in another window",
                    icon: "mic",
                    tone: "warning",
                };
            }
            if (status === "connecting") {
                return {
                    label: `Huginn · ${micLabel}: connecting…`,
                    icon: "wave",
                    tone: "warning",
                    title: `Connecting ${micName} ${tag}`,
                };
            }
            if (status === "stopping") {
                return {
                    label: `Huginn · ${micLabel}: finishing…`,
                    icon: "wave",
                    tone: "warning",
                };
            }

            return {
                label: partial
                    ? `● ${micLabel} · ${partial.length > 42 ? "…" + partial.slice(-42) : partial}`
                    : `● ${micLabel} · listening`,
                icon: "wave",
                tone: tierTone(micTier),
                title: `Listening on ${micName} ${tag} — ${key} or click stops`,
            };
        },
        run: () => toggle(),
    });

    ctx.Disposing.Connect(() => {
        if (mine) {
            const api = currentApi();
            if (api) {
                api.stop(windowId);
            }
        }
    });
});
