// Pure microphone priority classification shared by the GUI app half and tests.

const DEFAULT_MIC_PRIORITY = "DJI,Sonos Ace";

const BUILTIN_HINTS = [
    "realtek",
    "intel",
    "amd",
    "array",
    "internal",
    "built-in",
    "laptop",
    "rdpsource",
    "default",
];

function parsePriority(raw) {
    const text = raw === undefined || raw === null ? DEFAULT_MIC_PRIORITY : String(raw);
    return text
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
}

function shortMicLabel(name, matchedToken) {
    const token = matchedToken ? String(matchedToken).trim() : "";
    if (token) {
        const first = token.split(/\s+/)[0];
        return first.length > 12 ? first.slice(0, 12) : first;
    }
    const low = String(name || "").toLowerCase();
    for (let i = 0; i < BUILTIN_HINTS.length; i++) {
        if (low.indexOf(BUILTIN_HINTS[i]) !== -1) {
            return "Laptop";
        }
    }
    const clean = String(name || "")
        .replace(/\s+/g, " ")
        .trim();
    if (!clean) {
        return "Mic";
    }
    return clean.length > 12 ? clean.slice(0, 11).replace(/\s+$/, "") + "…" : clean;
}

function classifyMicName(name, priorityCsv) {
    const tokens = parsePriority(priorityCsv === undefined ? DEFAULT_MIC_PRIORITY : priorityCsv);
    const low = String(name || "").toLowerCase();
    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (low.indexOf(tok.toLowerCase()) !== -1) {
            return {
                name: name || tok,
                label: shortMicLabel(name, tok),
                tier: i === 0 ? 1 : 2,
            };
        }
    }
    return {
        name: name || "default",
        label: shortMicLabel(name),
        tier: 3,
    };
}

function selectMic(devices, priorityCsv) {
    if (!Array.isArray(devices) || devices.length === 0) {
        return undefined;
    }
    const tokens = parsePriority(priorityCsv === undefined ? DEFAULT_MIC_PRIORITY : priorityCsv);
    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        const needle = tok.toLowerCase();
        for (let j = 0; j < devices.length; j++) {
            const dev = devices[j];
            if (dev && typeof dev.name === "string" && dev.name.toLowerCase().indexOf(needle) !== -1) {
                return {
                    id: dev.id,
                    name: dev.name,
                    label: shortMicLabel(dev.name, tok),
                    tier: i === 0 ? 1 : 2,
                };
            }
        }
    }
    const fallback = devices[0];
    return {
        id: fallback.id,
        name: fallback.name,
        label: shortMicLabel(fallback.name),
        tier: 3,
    };
}

module.exports = {
    DEFAULT_MIC_PRIORITY,
    parsePriority,
    shortMicLabel,
    classifyMicName,
    selectMic,
};
