// Prompt box text arithmetic shared by the GUI window half and tests.

function replaceLast(hay, old, text) {
    const at = hay.lastIndexOf(old);
    return at < 0 ? undefined : hay.slice(0, at) + text + hay.slice(at + old.length);
}

function joinText(a, b) {
    if (!b) {
        return a;
    }
    return a && !/\s$/.test(a) ? `${a} ${b}` : a + b;
}

// A final with no phrases to replace (stop before the first pause) carries words never shown: append.
function applyFinal(hay, old, text) {
    return old ? replaceLast(hay, old, text) : joinText(hay, text);
}

// Quotes a value for a POSIX shell.
function shellQuote(value) {
    return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

module.exports = {
    applyFinal,
    replaceLast,
    joinText,
    shellQuote,
};
