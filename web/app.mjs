// SPDX-License-Identifier: MIT

import {
    AccessTraceMask,
    Status,
    JR800_LOGICAL_ROM_BYTES,
    Jr800KeyboardKey,
    Jr800LcdDotState,
    MAX_JR8ROM_BYTES,
    MAX_LINKED_BINARY_BYTES,
} from "./wasm-machine.mjs";
import {
    Jr800VisibleLcdIndicators,
    lcdIndicatorView,
} from "./lcd-indicator-view.mjs";
import {
    Jr800LcdAppearanceDefaults,
    Jr800LcdPanelRenderer,
    lcdPalette,
    lcdPanelImage,
    normalizeLcdAppearance,
} from "./lcd-panel-view.mjs";
import {requestedProgram, fetchCatalogProgram} from "./program-launch.mjs";
import {machineCodeRom, machineCodeProgramEnded} from "./machine-code-rom.mjs";
import {jr800KeyForHostCode} from "./keyboard-input.mjs";
import {savedProgramFilename} from "./program-save-view.mjs";
import {readSavedRom, writeSavedRom, deleteSavedRom} from "./rom-storage.mjs";
import {readMachineState, writeMachineState} from "./machine-state-storage.mjs";
import {
    Jr800VirtualKeyboardState,
    Jr800TypingRollover,
    isJr800VirtualLatchKey,
} from "./virtual-keyboard-input.mjs";
import {
    Jr800VirtualLegendKeys,
    virtualKeyboardLegend,
    virtualKeyboardModes,
} from "./virtual-keyboard-legends.mjs";
import {
    Jr800BasicRunSlice,
    browserCalendarDateTime,
    basicRunCanContinue,
    jr800BasicBootExperimentConfiguration,
} from "./basic-boot-profile.mjs";
import {
    WebUiLanguage,
    createWebUiLocalizer,
    languageToggleLabel,
    loadJapaneseMessages,
    preferredWebUiLanguage,
} from "./i18n.mjs";
import {Jr800AudioOutput} from "./audio-output.mjs";

const WEB_KEY_MINIMUM_HOLD_CYCLES = 49_152;

let japaneseMessages = {};
try {
    japaneseMessages = await loadJapaneseMessages(
        new URL("./locale-ja.json", import.meta.url),
    );
} catch (error) {
    console.error(error);
}
const localizer = createWebUiLocalizer(
    japaneseMessages,
    preferredWebUiLanguage(navigator.languages ?? navigator.language),
);
localizer.bindDocument(document);
const translate = (source, values = {}) => localizer.text(source, values);
const audioOutput = new Jr800AudioOutput();

const worker = new Worker(new URL("./jr800-worker.mjs", import.meta.url), {type: "module"});

class WorkerClient {
    constructor(target) {
        this.target = target;
        this.nextId = 1;
        this.pending = new Map();
        this.listeners = new Map();
        target.addEventListener("message", (event) => this.#receive(event.data));
        target.addEventListener("error", (event) => this.#emit("error", event.error ?? event.message));
    }

    #receive(message) {
        if (message?.type === "response") {
            const pending = this.pending.get(message.id);
            if (!pending) {
                return;
            }
            this.pending.delete(message.id);
            clearTimeout(pending.timeout);
            if (message.ok) {
                pending.resolve(message.result);
            } else {
                const error = new Error(message.error);
                error.status = message.status;
                if (message.errorCode !== undefined) {
                    error.code = message.errorCode;
                    error.issue = message.issue;
                    error.burstIndex = message.burstIndex;
                }
                pending.reject(error);
            }
            return;
        }
        if (message?.type === "event") {
            this.#emit(message.event, message);
        }
    }

    #emit(name, value) {
        for (const listener of this.listeners.get(name) ?? []) {
            listener(value);
        }
    }

    on(name, listener) {
        const listeners = this.listeners.get(name) ?? [];
        listeners.push(listener);
        this.listeners.set(name, listeners);
        return () => this.listeners.set(name, (this.listeners.get(name) ?? []).filter(value => value !== listener));
    }

    request(command, fields = {}, transfer = []) {
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            // ROM text LOAD grows with line count. The core bounds it by instructions;
            // a wall-clock timeout could report failure before a successful commit.
            const importing = command === "load-program" || command === "load-native-program-wav";
            const timeout = importing ? undefined : setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`Worker command timed out: ${command}`));
            }, 20_000);
            this.pending.set(id, {resolve, reject, timeout});
            try {
                this.target.postMessage({id, command, ...fields}, transfer);
            } catch (error) {
                clearTimeout(timeout);
                this.pending.delete(id);
                reject(error);
            }
        });
    }
}

const client = new WorkerClient(worker);
const elements = Object.fromEntries(
    [
        "status", "language-toggle", "sound-toggle", "application-file", "debug-file",
        "stack-pointer", "load",
        "jr8rom-file", "raw-rom-warning", "boot-basic", "load-rom", "load-builtin",
        "program-ended", "restart-program",
        "saved-rom-status", "forget-rom", "program-launch-status", "program-launch-source",
        "ignore-unsupported-io", "ignored-io-access-count", "browser-calendar-startup",
        "resume-machine", "pause-basic", "power-on", "power-off",
        "hardware-program-file", "load-program", "load-program-only", "program-info",
        "machine-state-save", "machine-state-restore", "machine-state-status",
        "program-saves-status", "program-saves-list", "clear-program-saves",
        "reset-sp-enabled", "reset-sp-value",
        "reset-x-enabled", "reset-x-value",
        "reset-a-enabled", "reset-a-value",
        "reset-b-enabled", "reset-b-value",
        "reset-cc-enabled", "reset-cc-value", "reset-cc-known-mask",
        "internal-ram-enabled", "internal-ram-value",
        "standard-ram-enabled", "standard-ram-value",
        "expansion-ram-enabled", "expansion-ram-value",
        "lcd-enabled", "lcd-value", "calendar-enabled",
        "calendar-address-source", "calendar-upper-read",
        "calendar-cpu-cycle-ratio-enabled",
        "port1-enabled", "port1-value", "port1-known-mask",
        "port2-enabled", "port2-value", "port2-known-mask", "ram-standby",
        "keyboard-window-enabled", "keyboard-window-value",
        "reset", "run", "run-to", "run-to-address", "run-to-source",
        "run-to-source-location", "run-to-symbol", "run-to-symbol-name",
        "pause", "step",
        "step-over", "step-out", "instruction-limit", "profile",
        "suspended-cycle-limit", "calendar-oscillator-ticks",
        "advance-calendar", "adjust-calendar-seconds",
        "register-pc", "register-sp", "register-x", "register-a", "register-b",
        "register-cc", "execution-state", "calendar-alarm-terminal",
        "port2-timer-output", "lcd-substituted-read-count",
        "cycles", "current-address",
        "disassembly", "source",
        "breakpoint-address", "breakpoint-condition",
        "enable-breakpoint", "disable-breakpoint",
        "watchpoint-address", "watchpoint-mode", "enable-watchpoint",
        "disable-watchpoint",
        "watch-expression", "add-expression-watch",
        "expression-watch-body",
        "watch-symbol", "add-symbol-watch", "symbol-watch-body",
        "memory-address", "memory-length", "refresh-memory", "memory",
        "clear-history", "history", "trace", "access-count",
        "trace-first-address", "trace-last-address", "trace-kind",
        "apply-trace-filter",
        "machine-console", "layout-workbench", "layout-device",
        "lcd-panel-card", "lcd-panel", "screen-activation-hint", "lcd-summary", "lcd-indicator-summary",
        "lcd-appearance-reset", "lcd-appearance-note",
        "virtual-keyboard-card", "virtual-keyboard-summary", "force-power-off",
        "keyboard-address", "keyboard-value", "keyboard-known",
        "set-keyboard-response", "keyboard-summary",
    ].map((id) => [id, document.getElementById(id)]),
);
const lcdIndicatorElements = new Map(
    [...document.querySelectorAll("[data-lcd-indicator]")]
        .map((element) => [element.dataset.lcdIndicator, element]),
);
for (const {name} of Jr800VisibleLcdIndicators) {
    if (!lcdIndicatorElements.has(name)) {
        throw new Error("LCD indicator presentation is incomplete");
    }
}
const virtualKeyboardButtonElements = [
    ...document.querySelectorAll("button[data-jr800-key]"),
];
const modeledKeyboardKeys = Object.keys(Jr800KeyboardKey);
const virtualKeyboardButtons = new Map(
    virtualKeyboardButtonElements
        .map((button) => [button.dataset.jr800Key, button]),
);
if (virtualKeyboardButtonElements.length !== modeledKeyboardKeys.length
    || virtualKeyboardButtons.size !== modeledKeyboardKeys.length
    || modeledKeyboardKeys.some((key) => !virtualKeyboardButtons.has(key))) {
    throw new Error("Virtual keyboard must expose all modeled key positions");
}
const virtualLegendButtons = new Map(
    [...document.querySelectorAll("button[data-legend-key]")]
        .map((button) => [button.dataset.legendKey, button]),
);
if (virtualLegendButtons.size !== Jr800VirtualLegendKeys.length
    || Jr800VirtualLegendKeys.some((key) => !virtualLegendButtons.has(key))) {
    throw new Error("Virtual keyboard legend positions are incomplete");
}

let initialized = false;
let catalogProgram = null;
let usingBuiltinRom = false;
let loaded = false;
let running = false;
let machineKind = "synthetic";
let calendarAttached = false;
let restartWithBrowserCalendar = false;
let savedRom = null;
let rememberedRomSelection = null;
let romStorageMessage = "No ROM remembered in this browser.";
let romOperationPending = false;
let basicRunContinuous = false;
let nextExpressionWatchId = 1;
let nextSymbolWatchId = 1;
let lastSnapshot = null;
let keyboardGlyphs = null;
let statusMessage = {
    source: "Initializing worker",
    values: {},
    tone: "idle",
};
const virtualKeyboardState = new Jr800VirtualKeyboardState();
const typingRollover = new Jr800TypingRollover();
let keyboardTransitionTail = Promise.resolve();
const LCD_APPEARANCE_STORAGE_KEY = "jr800.lcd-appearance";
let lcdAppearanceStorageAvailable = true;
let lcdAppearance = loadLcdAppearance();
const lcdRenderer = new Jr800LcdPanelRenderer(elements["lcd-panel"]);
const lcdAppearanceInputs = [...document.querySelectorAll("[data-lcd-setting]")];

function loadLcdAppearance() {
    try {
        return normalizeLcdAppearance(JSON.parse(localStorage.getItem(LCD_APPEARANCE_STORAGE_KEY)));
    } catch {
        lcdAppearanceStorageAvailable = false;
        return {...Jr800LcdAppearanceDefaults};
    }
}

function saveLcdAppearance() {
    try {
        localStorage.setItem(LCD_APPEARANCE_STORAGE_KEY, JSON.stringify(lcdAppearance));
        lcdAppearanceStorageAvailable = true;
    } catch {
        lcdAppearanceStorageAvailable = false;
    }
}

function applyLcdAppearance() {
    const palette = lcdPalette(lcdAppearance);
    elements["lcd-panel-card"].style.setProperty("--lcd-surface", `rgb(${palette.surface.join(",")})`);
    elements["lcd-panel-card"].style.setProperty("--lcd-ink", `rgb(${palette[Jr800LcdDotState.on].slice(0, 3).join(",")})`);
    elements["lcd-panel-card"].style.setProperty("--lcd-off-ink", `rgb(${palette[Jr800LcdDotState.off].slice(0, 3).join(",")})`);
    for (const input of lcdAppearanceInputs) {
        input.value = lcdAppearance[input.dataset.lcdSetting];
        document.getElementById(`${input.id}-value`).textContent = `${input.value}%`;
    }
    elements["lcd-appearance-note"].textContent = translate(lcdAppearanceStorageAvailable
        ? "Appearance settings are remembered in this browser."
        : "Appearance settings apply only to this visit.");
    renderLcdPanel(lastSnapshot?.lcdPanel ?? null);
}

function setMachineLayout(layout) {
    if (layout !== "workbench" && layout !== "device") {
        throw new TypeError(`Unsupported machine layout: ${layout}`);
    }
    elements["machine-console"].dataset.layout = layout;
    elements["layout-workbench"].setAttribute(
        "aria-pressed",
        layout === "workbench" ? "true" : "false",
    );
    elements["layout-device"].setAttribute(
        "aria-pressed",
        layout === "device" ? "true" : "false",
    );
}

function setStatus(source, tone = "idle", values = {}) {
    statusMessage = {source, values, tone};
    elements.status.textContent = translate(source, values);
    elements.status.dataset.tone = tone;
}

function updateLanguageToggle() {
    const label = languageToggleLabel(localizer.language);
    elements["language-toggle"].textContent = label;
    elements["language-toggle"].setAttribute(
        "aria-label",
        translate("Switch interface language to {language}", {language: label}),
    );
}

function updateSoundToggle() {
    const state = translate(audioOutput.enabled ? "on" : "off");
    elements["sound-toggle"].textContent = translate(
        "Sound: {state}",
        {state},
    );
    elements["sound-toggle"].setAttribute(
        "aria-pressed",
        audioOutput.enabled ? "true" : "false",
    );
}

function updateScreenActivationHint() {
    const audioNeedsActivation = audioOutput.enabled
        && audioOutput.context?.state !== "running";
    const ended = usingBuiltinRom && machineCodeProgramEnded(lastSnapshot?.state);
    elements["program-ended"].hidden = !ended;
    elements["restart-program"].hidden = !catalogProgram;
    elements["screen-activation-hint"].hidden = ended || !loaded || machineKind !== "jr800"
        || (!audioNeedsActivation && !hostKeyboardTargetIsInteractive(document.activeElement));
}

async function activateAudio() {
    try {
        if (!audioOutput.enabled || !await audioOutput.activate()) {
            return;
        }
        if (initialized) {
            await client.request("set-audio-enabled", {enabled: true});
        }
    } finally {
        updateScreenActivationHint();
    }
}

function switchLanguage() {
    localizer.setLanguage(
        localizer.language === WebUiLanguage.japanese
            ? WebUiLanguage.english
            : WebUiLanguage.japanese,
    );
    updateLanguageToggle();
    updateSoundToggle();
    renderSavedRom();
    renderCatalogProgram();
    applyLcdAppearance();
    if (lastSnapshot !== null) {
        render(lastSnapshot);
    } else if (!loaded) {
        renderPoweredOff();
    }
    setStatus(statusMessage.source, statusMessage.tone, statusMessage.values);
}

function virtualKeyboardAvailable() {
    return loaded && machineKind === "jr800";
}

function hostKeyboardTargetIsInteractive(target) {
    return target instanceof Element
        && target.closest(
            "input, textarea, select, button, a, summary, [contenteditable]",
        ) !== null;
}

function virtualKeyLabel(button) {
    return button.getAttribute("aria-label")
        ?? button.querySelector("span")?.textContent?.trim()
        ?? button.dataset.jr800Key;
}

function renderVirtualKeyboardLegends() {
    const modifiers = {
        shift: virtualKeyboardState.isPressed("shift"),
        control: virtualKeyboardState.isPressed("control"),
        // A standalone program has no BASIC character mode or ROM key faces.
        ...virtualKeyboardModes(usingBuiltinRom ? null : lastSnapshot?.lcdIndicators ?? null),
    };
    for (const [key, button] of virtualLegendButtons) {
        const {label, characterCode, blank} = virtualKeyboardLegend(key, modifiers);
        const target = button.querySelector("[data-key-legend]");
        if (target === null) {
            throw new Error("Virtual keyboard legend target is missing");
        }
        const path = characterCode === null ? undefined : keyboardGlyphs?.[characterCode];
        const signature = JSON.stringify([label, blank, path]);
        if (target.dataset.face === signature) {
            continue;
        }
        target.dataset.face = signature;
        button.setAttribute("aria-label", label);
        button.title = label;
        if (path !== undefined) {
            const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
            svg.setAttribute("viewBox", "0 0 6 8");
            svg.setAttribute("class", "virtual-key-glyph");
            svg.setAttribute("aria-hidden", "true");
            const pixels = document.createElementNS("http://www.w3.org/2000/svg", "path");
            pixels.setAttribute("d", path);
            svg.append(pixels);
            target.replaceChildren(svg);
        } else {
            target.textContent = blank ? "" : label;
        }
        button.dataset.legendSize = path === undefined && label.length > 5
            ? "compact" : "normal";
    }
}

function renderVirtualKeyboardState() {
    renderVirtualKeyboardLegends();
    const held = [];
    for (const [key, button] of virtualKeyboardButtons) {
        const pressed = virtualKeyboardState.isPressed(key);
        button.dataset.pressed = pressed ? "true" : "false";
        if (isJr800VirtualLatchKey(key)) {
            button.setAttribute(
                "aria-pressed",
                virtualKeyboardState.isLatched(key) ? "true" : "false",
            );
        }
        if (pressed) {
            held.push(virtualKeyLabel(button));
        }
    }

    if (!virtualKeyboardAvailable()) {
        elements["virtual-keyboard-summary"].textContent =
            translate("Keyboard unavailable");
    } else if (held.length === 0) {
        elements["virtual-keyboard-summary"].textContent =
            translate("Keyboard ready");
    } else {
        elements["virtual-keyboard-summary"].textContent =
            translate("Held: {keys}", {keys: held.join(" + ")});
    }
}

function sendVirtualKeyboardTransition(transition) {
    if (transition === null) {
        return;
    }
    renderVirtualKeyboardState();
    if (!virtualKeyboardAvailable()) {
        return;
    }
    for (const next of typingRollover.transition(transition)) {
        const fields = next.pressed && running
            ? {...next, minimumHoldCycles: WEB_KEY_MINIMUM_HOLD_CYCLES}
            : next;
        keyboardTransitionTail = keyboardTransitionTail
            .catch(() => {})
            .then(() => client.request("set-keyboard-key-state", fields));
    }
    void keyboardTransitionTail.catch((error) => {
        virtualKeyboardState.releaseAll();
        typingRollover.reset();
        renderVirtualKeyboardState();
        setStatus(
            "Error: {message}",
            "error",
            {message: error instanceof Error ? error.message : String(error)},
        );
    });
}

function releaseAllVirtualKeys(sendToMachine = true) {
    typingRollover.reset();
    const releases = virtualKeyboardState.releaseAll();
    renderVirtualKeyboardState();
    if (!sendToMachine || !virtualKeyboardAvailable()) {
        return;
    }
    for (const release of releases) {
        keyboardTransitionTail = keyboardTransitionTail
            .catch(() => {})
            .then(() => client.request("set-keyboard-key-state", release));
        void keyboardTransitionTail.catch((error) => {
            setStatus("Error: {message}", "error", {
                message: error instanceof Error ? error.message : String(error),
            });
        });
    }
}

function setControls() {
    updateScreenActivationHint();
    elements["machine-state-save"].disabled = !loaded || machineKind !== "jr800";
    elements["machine-state-restore"].disabled = !loaded || machineKind !== "jr800";
    elements.load.disabled = !initialized || running || romOperationPending;
    elements["load-rom"].disabled = !initialized || running || romOperationPending;
    elements["boot-basic"].disabled = elements["load-rom"].disabled;
    elements["load-builtin"].disabled = elements["load-rom"].disabled;
    elements["restart-program"].disabled = elements["load-rom"].disabled;
    elements["forget-rom"].disabled = !initialized || romOperationPending;
    elements["load-program"].disabled = !loaded || running
        || machineKind !== "jr800";
    elements["load-program-only"].disabled = elements["load-program"].disabled;
    for (const id of [
        "application-file", "debug-file", "stack-pointer", "jr8rom-file",
        "ignore-unsupported-io", "browser-calendar-startup",
    ]) {
        elements[id].disabled = !initialized || running;
    }
    for (const id of ["jr8rom-file", "ignore-unsupported-io", "browser-calendar-startup"]) {
        elements[id].disabled ||= romOperationPending;
    }
    elements["hardware-program-file"].disabled = !loaded || running
        || machineKind !== "jr800";
    for (const id of [
        "reset", "run", "run-to", "run-to-source", "run-to-symbol",
        "step", "step-over", "step-out",
        "enable-breakpoint",
        "disable-breakpoint", "enable-watchpoint", "disable-watchpoint",
        "add-expression-watch", "add-symbol-watch",
        "refresh-memory", "clear-history", "apply-trace-filter",
    ]) {
        elements[id].disabled = !loaded || running;
    }
    for (const id of [
        "trace-first-address", "trace-last-address", "trace-kind",
        "watch-expression", "watch-symbol",
    ]) {
        elements[id].disabled = !loaded || running;
    }
    for (const button of elements["expression-watch-body"].querySelectorAll(
        "button[data-watch-id]",
    )) {
        button.disabled = !loaded || running;
    }
    for (const button of elements["symbol-watch-body"].querySelectorAll(
        "button[data-watch-id]",
    )) {
        button.disabled = !loaded || running;
    }
    elements["set-keyboard-response"].disabled = !loaded
        || machineKind !== "jr800";
    const keyboardDisabled = !virtualKeyboardAvailable();
    for (const button of virtualKeyboardButtons.values()) {
        button.disabled = keyboardDisabled;
    }
    elements["force-power-off"].disabled = keyboardDisabled;
    elements["virtual-keyboard-card"].dataset.available = keyboardDisabled
        ? "false"
        : "true";
    renderVirtualKeyboardState();
    const calendarOperationDisabled = !loaded || running
        || machineKind !== "jr800" || !calendarAttached;
    elements["calendar-oscillator-ticks"].disabled = calendarOperationDisabled;
    elements["advance-calendar"].disabled = calendarOperationDisabled;
    elements["adjust-calendar-seconds"].disabled = calendarOperationDisabled;
    elements["run-to-source"].disabled = !loaded || running
        || machineKind !== "synthetic";
    elements["run-to-symbol"].disabled = !loaded || running
        || machineKind !== "synthetic";
    elements["add-symbol-watch"].disabled = !loaded || running
        || machineKind !== "synthetic";
    elements["watch-symbol"].disabled = !loaded || running
        || machineKind !== "synthetic";
    elements.pause.disabled = !running;
    elements["resume-machine"].disabled = !loaded || running
        || (usingBuiltinRom && machineCodeProgramEnded(lastSnapshot?.state))
        || machineKind !== "jr800";
    elements["pause-basic"].disabled = !running
        || machineKind !== "jr800";
    elements["power-on"].disabled = elements["resume-machine"].disabled;
    elements["power-off"].disabled = elements["pause-basic"].disabled;

    const editable = initialized && !running;
    const standardRamEnabled = elements["standard-ram-enabled"].checked;
    if (!standardRamEnabled) {
        elements["expansion-ram-enabled"].checked = false;
    }
    const calendarEnabled = elements["calendar-enabled"].checked;
    if (!calendarEnabled) {
        elements["calendar-cpu-cycle-ratio-enabled"].checked = false;
    }
    const dependentControls = [
        ["reset-sp-enabled", true],
        ["reset-sp-value", elements["reset-sp-enabled"].checked],
        ["reset-x-enabled", true],
        ["reset-x-value", elements["reset-x-enabled"].checked],
        ["reset-a-enabled", true],
        ["reset-a-value", elements["reset-a-enabled"].checked],
        ["reset-b-enabled", true],
        ["reset-b-value", elements["reset-b-enabled"].checked],
        ["reset-cc-enabled", true],
        ["reset-cc-value", elements["reset-cc-enabled"].checked],
        ["reset-cc-known-mask", elements["reset-cc-enabled"].checked],
        ["internal-ram-enabled", true],
        ["internal-ram-value", elements["internal-ram-enabled"].checked],
        ["standard-ram-enabled", true],
        ["standard-ram-value", standardRamEnabled],
        ["expansion-ram-enabled", standardRamEnabled],
        [
            "expansion-ram-value",
            standardRamEnabled && elements["expansion-ram-enabled"].checked,
        ],
        ["lcd-enabled", true],
        ["lcd-value", elements["lcd-enabled"].checked],
        ["calendar-enabled", true],
        ["calendar-address-source", calendarEnabled],
        ["calendar-upper-read", calendarEnabled],
        ["calendar-cpu-cycle-ratio-enabled", calendarEnabled],
        ["port1-enabled", true],
        ["port1-value", elements["port1-enabled"].checked],
        ["port1-known-mask", elements["port1-enabled"].checked],
        ["port2-enabled", true],
        ["port2-value", elements["port2-enabled"].checked],
        ["port2-known-mask", elements["port2-enabled"].checked],
        ["ram-standby", true],
        ["keyboard-window-enabled", true],
        [
            "keyboard-window-value",
            elements["keyboard-window-enabled"].checked,
        ],
    ];
    for (const [id, dependencyMet] of dependentControls) {
        elements[id].disabled = !editable || !dependencyMet;
    }
}

function parseNumber(text, maximum, label) {
    const source = text.trim();
    let value;
    if (/^\$[0-9a-f]+$/i.test(source)) {
        value = Number.parseInt(source.slice(1), 16);
    } else if (/^0x[0-9a-f]+$/i.test(source)) {
        value = Number.parseInt(source.slice(2), 16);
    } else if (/^[0-9]+$/.test(source)) {
        value = Number.parseInt(source, 10);
    } else {
        value = Number.NaN;
    }
    if (!Number.isInteger(value) || value < 0 || value > maximum) {
        throw new RangeError(`${label} is out of range`);
    }
    return value;
}

function address(text) {
    return parseNumber(text, 0xffff, "Address");
}

function sourceLocation(value) {
    const text = value;
    const separator = text.lastIndexOf(":");
    if (separator <= 0 || separator + 1 >= text.length) {
        throw new TypeError("Source location must use path:line");
    }
    const sourcePath = text.slice(0, separator);
    const line = parseNumber(
        text.slice(separator + 1),
        0xffff_ffff,
        "Source line",
    );
    if (line < 1) {
        throw new RangeError("Source line must be positive");
    }
    return {sourcePath, line};
}

function viewOptions() {
    const memoryAddress = address(elements["memory-address"].value);
    const memoryLength = parseNumber(elements["memory-length"].value, 256, "Memory length");
    if (memoryLength < 1 || memoryAddress + memoryLength > 0x1_0000) {
        throw new RangeError("Memory range is out of bounds");
    }
    const firstAddress = address(elements["trace-first-address"].value);
    const lastAddress = address(elements["trace-last-address"].value);
    if (firstAddress > lastAddress) {
        throw new RangeError("Trace address range is reversed");
    }
    const kind = elements["trace-kind"].value;
    if (!Object.hasOwn(AccessTraceMask, kind)) {
        throw new TypeError("Trace kind is invalid");
    }
    return {
        memoryAddress,
        memoryLength,
        traceFilter: {
            firstAddress,
            lastAddress,
            kindMask: AccessTraceMask[kind],
        },
    };
}

function byteValue(id, label) {
    return parseNumber(elements[id].value, 0xff, label);
}

function wordValue(id, label) {
    return parseNumber(elements[id].value, 0xffff, label);
}

function knownBitsConfiguration(prefix, maximum, label) {
    if (!elements[`${prefix}-enabled`].checked) {
        return undefined;
    }
    const value = byteValue(`${prefix}-value`, `${label} value`);
    const knownMask = byteValue(
        `${prefix}-known-mask`,
        `${label} known mask`,
    );
    if (value > maximum || knownMask > maximum) {
        throw new RangeError(`${label} exceeds its allowed mask`);
    }
    if ((value & ~knownMask) !== 0) {
        throw new RangeError(`${label} value contains unknown pin bits`);
    }
    return {value, knownMask};
}

function hardwareConfiguration() {
    const configuration = {
        ignoreUnsupportedIo: elements["ignore-unsupported-io"].checked,
    };
    if (elements["reset-sp-enabled"].checked) {
        configuration.resetStackPointer = wordValue(
            "reset-sp-value",
            "Reset stack pointer",
        );
    }
    if (elements["reset-x-enabled"].checked) {
        configuration.resetIndexRegister = wordValue(
            "reset-x-value",
            "Reset index register",
        );
    }
    if (elements["reset-a-enabled"].checked) {
        configuration.resetAccumulatorA = byteValue(
            "reset-a-value",
            "Reset accumulator A",
        );
    }
    if (elements["reset-b-enabled"].checked) {
        configuration.resetAccumulatorB = byteValue(
            "reset-b-value",
            "Reset accumulator B",
        );
    }
    const resetConditionCode = knownBitsConfiguration(
        "reset-cc",
        0x2f,
        "Reset condition code",
    );
    if (resetConditionCode !== undefined) {
        configuration.resetConditionCode = resetConditionCode;
    }
    if (elements["internal-ram-enabled"].checked) {
        configuration.internalRamInitialValue = byteValue(
            "internal-ram-value",
            "Internal RAM initial value",
        );
    }
    if (elements["standard-ram-enabled"].checked) {
        configuration.standardRamInitialValue = byteValue(
            "standard-ram-value",
            "Standard RAM initial value",
        );
    }
    if (elements["expansion-ram-enabled"].checked) {
        configuration.expansionRamInitialValue = byteValue(
            "expansion-ram-value",
            "Expansion RAM initial value",
        );
    }
    if (elements["lcd-enabled"].checked) {
        configuration.lcdUnknownDataReadValue = byteValue(
            "lcd-value",
            "LCD unknown-data read value",
        );
    }
    if (elements["calendar-enabled"].checked) {
        configuration.calendarAddressSource =
            elements["calendar-address-source"].value;
        configuration.calendarUpperRead =
            elements["calendar-upper-read"].value;
        if (elements["calendar-cpu-cycle-ratio-enabled"].checked) {
            configuration.calendarCpuCycleRatio =
                "e030-nominal-1.2288mhz";
        }
    }
    const port1Pins = knownBitsConfiguration("port1", 0xff, "Port 1");
    const port2Pins = knownBitsConfiguration("port2", 0x1f, "Port 2");
    if (port1Pins !== undefined) {
        configuration.port1Pins = port1Pins;
    }
    if (port2Pins !== undefined) {
        configuration.port2Pins = port2Pins;
    }
    const ramStandby = elements["ram-standby"].value;
    if (ramStandby === "valid") {
        configuration.ramStandbyPowerValid = true;
    } else if (ramStandby === "invalid") {
        configuration.ramStandbyPowerValid = false;
    } else if (ramStandby !== "") {
        throw new RangeError("Unknown RAM standby selection");
    }
    if (elements["keyboard-window-enabled"].checked) {
        configuration.keyboardWindowValue = byteValue(
            "keyboard-window-value",
            "Keyboard window value",
        );
    }
    return configuration;
}

function applyBasicBootExperimentControls() {
    const configuration = jr800BasicBootExperimentConfiguration();
    for (const id of [
        "reset-sp-enabled",
        "reset-x-enabled",
        "reset-a-enabled",
        "reset-b-enabled",
        "reset-cc-enabled",
    ]) {
        elements[id].checked = false;
    }

    for (const [enabledId, valueId, value] of [
        ["internal-ram-enabled", "internal-ram-value", configuration.internalRamInitialValue],
        ["standard-ram-enabled", "standard-ram-value", configuration.standardRamInitialValue],
        ["lcd-enabled", "lcd-value", configuration.lcdUnknownDataReadValue],
        ["keyboard-window-enabled", "keyboard-window-value", configuration.keyboardWindowValue],
    ]) {
        elements[enabledId].checked = true;
        elements[valueId].value = hex(value, 2);
    }

    elements["calendar-enabled"].checked = true;
    elements["calendar-address-source"].value =
        configuration.calendarAddressSource;
    elements["calendar-upper-read"].value = configuration.calendarUpperRead;
    elements["calendar-cpu-cycle-ratio-enabled"].checked = true;

    for (const [prefix, pins] of [
        ["port1", configuration.port1Pins],
        ["port2", configuration.port2Pins],
    ]) {
        elements[`${prefix}-enabled`].checked = true;
        elements[`${prefix}-value`].value = hex(pins.value, 2);
        elements[`${prefix}-known-mask`].value = hex(pins.knownMask, 2);
    }
    elements["ram-standby"].value = configuration.ramStandbyPowerValid
        ? "valid"
        : "invalid";
    setControls();
    return hardwareConfiguration();
}

function hex(value, width) {
    return `$${Number(value).toString(16).toUpperCase().padStart(width, "0")}`;
}

function registerText(state, field, width, mask) {
    return (state.registerKnownMask & mask) !== 0
        ? hex(state[field], width)
        : "?".repeat(width);
}

function conditionCodeText(state) {
    if (state.conditionCodeKnownMask === 0xff) {
        return hex(state.conditionCode, 2);
    }
    let bits = "";
    for (let mask = 0x80; mask !== 0; mask >>= 1) {
        bits += (state.conditionCodeKnownMask & mask) === 0
            ? "?"
            : (state.conditionCode & mask) === 0 ? "0" : "1";
    }
    return bits;
}

function renderLcdPanel(panel) {
    const canvas = elements["lcd-panel"];
    const view = lcdPanelImage(panel, translate, lcdAppearance);
    if (!lcdRenderer.draw(view, lcdAppearance)) {
        elements["lcd-summary"].textContent = translate("Canvas rendering is unavailable");
        return;
    }
    elements["lcd-summary"].textContent = view.summary;
    canvas.setAttribute("aria-label", view.ariaLabel);
}

function renderLcdIndicators(indicators) {
    const view = lcdIndicatorView(indicators, translate);
    for (const entry of view.entries) {
        const element = lcdIndicatorElements.get(entry.name);
        const value = element.querySelector("[data-lcd-indicator-value]");
        element.dataset.state = entry.state;
        element.dataset.request = entry.request === null
            ? "unknown" : entry.request ? "set" : "clear";
        element.setAttribute("aria-label", translate(
            "{label} indicator: {description}; {detail}",
            {
                label: entry.label,
                description: entry.description,
                detail: `${entry.requestDetail}; ${entry.detail}`,
            },
        ));
        element.title = `${entry.description}; ${entry.requestDetail}; ${entry.detail}`;
        value.textContent = entry.valueText;
    }
    elements["lcd-indicator-summary"].textContent = view.summary;
}

function renderKeyboardActivity(activity) {
    elements["keyboard-summary"].textContent = activity === null
        ? translate("Keyboard activity unavailable")
        : translate(
            "{reads} read attempts; {addresses} distinct addresses",
            {
                reads: activity.readAttempts,
                addresses: activity.distinctAddresses,
            },
        );
}

function byteList(bytes, length = bytes.length) {
    return bytes.slice(0, length).map((value) => hex(value, 2).slice(1)).join(" ");
}

function cell(text) {
    const td = document.createElement("td");
    td.textContent = text;
    return td;
}

function emptyRow(columnCount, text) {
    const row = document.createElement("tr");
    const value = cell(text);
    value.colSpan = columnCount;
    value.className = "empty";
    row.append(value);
    return row;
}

function renderMemory(memory) {
    const lines = [];
    for (let offset = 0; offset < memory.bytes.length; offset += 16) {
        const bytes = memory.bytes.slice(offset, offset + 16);
        const addressText = hex(memory.address + offset, 4);
        const hexText = byteList(bytes).padEnd(47, " ");
        const ascii = bytes.map((value) => value >= 0x20 && value <= 0x7e
            ? String.fromCharCode(value)
            : ".").join("");
        lines.push(`${addressText}  ${hexText}  ${ascii}`);
    }
    elements.memory.textContent = lines.join("\n")
        || translate("No memory loaded");
}

function renderHistory(history) {
    const rows = history.slice().reverse().map((entry) => {
        const row = document.createElement("tr");
        row.append(
            cell(String(entry.sequence)),
            cell(hex(entry.pcBefore, 4)),
            cell(byteList(entry.bytes, entry.bytesFetched)),
            cell(registerText(entry.stateAfter, "a", 2, 0x08)),
            cell(`${entry.cycleBegin} + ${entry.cycles}`),
            cell(entry.fault),
        );
        return row;
    });
    elements.history.replaceChildren(...(
        rows.length ? rows : [emptyRow(6, translate("No history"))]
    ));
}

function renderTrace(accesses) {
    const rows = accesses.slice(-256).reverse().map((entry) => {
        const row = document.createElement("tr");
        row.append(
            cell(String(entry.sequence)),
            cell(hex(entry.instructionPc, 4)),
            cell(entry.kind),
            cell(hex(entry.address, 4)),
            cell(entry.valueKnown ? hex(entry.value, 2) : "??"),
            cell(
                entry.previousValueKnown ? hex(entry.previousValue, 2) : "??",
            ),
        );
        return row;
    });
    elements.trace.replaceChildren(...(
        rows.length ? rows : [emptyRow(6, translate("No accesses"))]
    ));
    elements["access-count"].textContent = accesses.length > 256
        ? translate(
            "{count} matching; latest 256 shown",
            {count: accesses.length},
        )
        : translate("{count} matching records", {count: accesses.length});
}

function expressionValueText(value) {
    const numeric = BigInt(value);
    let width = 16;
    if (numeric <= 0xffn) {
        width = 2;
    } else if (numeric <= 0xffffn) {
        width = 4;
    } else if (numeric <= 0xffff_ffffn) {
        width = 8;
    }
    return `$${numeric.toString(16).toUpperCase().padStart(width, "0")}`;
}

function expressionWatchResultText(watch) {
    if (watch.error === "none") {
        return expressionValueText(watch.value);
    }
    if (watch.error === "unknown-state") {
        return `${watch.error}: ${watch.stateFault}`;
    }
    if (watch.error === "memory-access") {
        return `${watch.error}: ${watch.busFault} at ${hex(watch.faultAddress, 4)}`;
    }
    return watch.error;
}

function renderExpressionWatches(watches) {
    const rows = watches.map((watch) => {
        const row = document.createElement("tr");
        const expression = cell(watch.expression);
        expression.className = "watch-label-cell";
        const removeCell = cell("");
        const remove = document.createElement("button");
        remove.type = "button";
        remove.dataset.watchId = String(watch.id);
        remove.className = "watch-remove";
        remove.textContent = translate("Remove");
        remove.disabled = running;
        removeCell.append(remove);
        row.append(
            expression,
            cell(expressionWatchResultText(watch)),
            removeCell,
        );
        return row;
    });
    elements["expression-watch-body"].replaceChildren(
        ...(rows.length
            ? rows
            : [emptyRow(3, translate("No expression watches"))]),
    );
}

function symbolWatchResultText(watch) {
    const metadata = [watch.kind, watch.binding, `size ${watch.size}`];
    if (watch.sourceFileIndex !== null) {
        metadata.push(`source #${watch.sourceFileIndex}`);
    }
    return `${hex(watch.value, 4)} · ${metadata.join(" · ")}`;
}

function renderSymbolWatches(watches) {
    const rows = watches.map((watch) => {
        const row = document.createElement("tr");
        const name = cell(watch.name);
        name.className = "watch-label-cell";
        const removeCell = cell("");
        const remove = document.createElement("button");
        remove.type = "button";
        remove.dataset.watchId = String(watch.id);
        remove.className = "watch-remove";
        remove.textContent = translate("Remove");
        remove.disabled = running;
        removeCell.append(remove);
        row.append(name, cell(symbolWatchResultText(watch)), removeCell);
        return row;
    });
    elements["symbol-watch-body"].replaceChildren(
        ...(rows.length
            ? rows
            : [emptyRow(3, translate("No symbol watches"))]),
    );
}

let savedProgramsSignature = "";
let preparingSavedFiles = 0;
function renderProgramSaves(saves = {state: "unavailable", files: []}) {
    const messages = {
        unavailable: "Start a supported BASIC ROM to capture saves.",
        idle: saves.files.length ? "{count} saved programs are available to download." : "No saved data yet. Run SAVE or MSAVE in BASIC.",
        recording: "Recording SAVE / MSAVE output. Wait for saving to finish.",
        failed: "The save was interrupted or could not be captured. Previous saves have been kept. Run SAVE or MSAVE again.",
        full: "The saved data list is full. Download and clear the list before saving again.",
    };
    elements["program-saves-status"].textContent = translate(messages[saves.state], {count: saves.files.length});
    elements["clear-program-saves"].disabled = !saves.files.length || saves.state === "recording" || preparingSavedFiles > 0;
    const signature = JSON.stringify([saves.files, translate("Download .J8A")]);
    if (signature === savedProgramsSignature) return;
    savedProgramsSignature = signature;
    elements["program-saves-list"].replaceChildren(...saves.files.map((file) => {
        const row = document.createElement("li");
        const label = document.createElement("span");
        label.textContent = translate("{name} · {kind} · {size} bytes", {
            name: savedProgramFilename(file.nameBytes, "j8a").slice(0, -4),
            kind: translate({"machine-code": "Machine code", "basic-text": "BASIC text", "basic-binary": "BASIC binary"}[file.kind]),
            size: file.byteLength,
        });
        row.append(label);
        for (const format of ["j8a", "wav"]) {
            const button = document.createElement("button");
            button.type = "button";
            button.dataset.savedIndex = String(file.index);
            button.dataset.saveFormat = format;
            button.textContent = translate(format === "j8a" ? "Download .J8A" : "Download .WAV");
            button.addEventListener("click", () => {
                void perform(async () => {
                    ++preparingSavedFiles;
                    button.disabled = true;
                    elements["clear-program-saves"].disabled = true;
                    try {
                        const {data} = await client.request("export-saved-program", {index: file.index, format});
                        const url = URL.createObjectURL(new Blob([data], {type: format === "wav" ? "audio/wav" : "application/octet-stream"}));
                        const link = document.createElement("a");
                        link.href = url;
                        link.download = savedProgramFilename(file.nameBytes, format);
                        document.body.append(link);
                        link.click(); link.remove();
                        setTimeout(() => URL.revokeObjectURL(url), 1000);
                    } finally {
                        --preparingSavedFiles;
                        button.disabled = false;
                        renderProgramSaves(lastSnapshot?.programSaves);
                    }
                }).catch(() => {});
            });
            row.append(button);
        }
        return row;
    }));
}

elements["clear-program-saves"].addEventListener("click", () => {
    void perform(async () => {
        const saves = await client.request("clear-program-saves");
        if (lastSnapshot) lastSnapshot.programSaves = saves;
        renderProgramSaves(saves);
    }).catch(() => {});
});

function render(snapshot) {
    lastSnapshot = snapshot;
    const {state} = snapshot;
    elements.profile.textContent = state.profile;
    elements["register-pc"].textContent = registerText(state, "pc", 4, 0x01);
    elements["register-sp"].textContent = registerText(state, "sp", 4, 0x02);
    elements["register-x"].textContent = registerText(state, "x", 4, 0x04);
    elements["register-a"].textContent = registerText(state, "a", 2, 0x08);
    elements["register-b"].textContent = registerText(state, "b", 2, 0x10);
    elements["register-cc"].textContent = conditionCodeText(state);
    elements["execution-state"].textContent = translate(state.executionState);
    elements["calendar-alarm-terminal"].textContent =
        translate(state.calendarAlarmTerminal);
    elements["port2-timer-output"].textContent = translate(
        state.port2TimerOutput,
    );
    elements["lcd-substituted-read-count"].textContent =
        state.lcdSubstitutedDataReadCount === null
            ? translate("unavailable")
            : String(state.lcdSubstitutedDataReadCount);
    elements["ignored-io-access-count"].textContent =
        state.ignoredIoAccessCount === null
            ? translate("unavailable")
            : String(state.ignoredIoAccessCount);
    elements.cycles.textContent = String(state.cycleCount);
    elements["current-address"].textContent = hex(snapshot.disassembly.address, 4);
    elements.disassembly.textContent = snapshot.disassembly.text;
    elements.source.textContent = snapshot.source
        ? `${snapshot.source.path}:${snapshot.source.line}:${snapshot.source.column}`
        : machineKind === "jr800"
            ? translate("Source mapping is unavailable for a logical ROM")
            : translate("No source mapping");
    renderMemory(snapshot.memory);
    renderLcdPanel(snapshot.lcdPanel);
    renderLcdIndicators(snapshot.lcdIndicators);
    renderVirtualKeyboardState();
    renderKeyboardActivity(snapshot.keyboardActivity);
    renderHistory(snapshot.history);
    renderTrace(snapshot.accesses);
    renderExpressionWatches(snapshot.expressionWatches ?? []);
    renderSymbolWatches(snapshot.symbolWatches ?? []);
    renderProgramSaves(snapshot.programSaves);
}

function renderPoweredOff() {
    lastSnapshot = null;
    keyboardGlyphs = null;
    elements.profile.textContent = translate("Power off");
    elements["register-pc"].textContent = "----";
    elements["register-sp"].textContent = "----";
    elements["register-x"].textContent = "----";
    elements["register-a"].textContent = "--";
    elements["register-b"].textContent = "--";
    elements["register-cc"].textContent = "--";
    elements["execution-state"].textContent = translate("off");
    elements["calendar-alarm-terminal"].textContent = translate("unavailable");
    elements["port2-timer-output"].textContent = translate("unavailable");
    elements["lcd-substituted-read-count"].textContent = translate("unavailable");
    elements["ignored-io-access-count"].textContent = translate("unavailable");
    elements.cycles.textContent = "0";
    elements["current-address"].textContent = "$----";
    elements.disassembly.textContent = translate("Power off");
    elements.source.textContent = translate("No source mapping");
    renderMemory({address: 0, bytes: []});
    renderLcdPanel(null);
    renderLcdIndicators(null);
    renderVirtualKeyboardState();
    renderKeyboardActivity(null);
    renderHistory([]);
    renderTrace([]);
    renderExpressionWatches([]);
    renderSymbolWatches([]);
    renderProgramSaves();
    elements["program-info"].textContent = "";
}

function stopText(stop) {
    const count = stop.totalInstructionsExecuted ?? stop.instructionsExecuted;
    const trigger = stop.reason === "memory-watchpoint"
        || stop.reason === "execution-breakpoint"
        || stop.reason === "breakpoint-condition-error"
        || stop.reason === "address-reached"
        || stop.reason === "step-out-complete"
        ? ` at ${hex(stop.triggerAddress, 4)}`
        : "";
    const access = stop.reason === "memory-watchpoint" && stop.triggerAccess
        ? ` (${stop.triggerAccess})`
        : "";
    const suspended = stop.totalSuspendedCyclesElapsed
        ? `; ${stop.totalSuspendedCyclesElapsed} suspended cycles`
        : "";
    const fault = stop.fault && stop.fault !== "none"
        ? `; fault ${stop.fault}`
        : "";
    const bus = stop.reason === "cpu-fault" && stop.busFault
        && stop.busFault !== "none"
        ? `; bus ${stop.busFault}`
            + (stop.fault === "bus-access"
                ? ` (${stop.faultAccess} at ${hex(stop.triggerAddress, 4)})`
                : "")
        : "";
    const condition = stop.reason === "breakpoint-condition-error"
        ? `; condition ${stop.conditionError}`
            + (stop.stateFault !== "none" ? ` (${stop.stateFault})` : "")
            + (stop.busFault !== "none" ? ` (${stop.busFault})` : "")
            + (stop.conditionError === "memory-access"
                ? ` at ${hex(stop.conditionFaultAddress, 4)}`
                : "")
        : "";
    return translate(
        "Stopped: {reason}; {count} instructions{details}",
        {
            reason: `${stop.reason}${trigger}${access}`,
            count,
            details: `${suspended}${fault}${bus}${condition}`,
        },
    );
}

async function perform(operation, pendingText) {
    try {
        if (pendingText) {
            setStatus(pendingText, "running");
        }
        return await operation();
    } catch (error) {
        setStatus("Error: {message}", "error", {
            message: localizedErrorMessage(error),
        });
        throw error;
    }
}

const nativeProgramWavIssueMessages = Object.freeze({
    "invalid-basic-program": "The BASIC program data is invalid or incomplete.",
    "unexpected-trailing-blocks": "The recording contains unexpected blocks after the program.",
    "invalid-wav": "The file is not a valid WAV file.",
    "unsupported-wav": "The WAV encoding is not supported.",
    "no-signal": "No JR-800 cassette signal was detected.",
    "unexpected-burst-count":
        "The recording has an unexpected number of signal blocks ({count}).",
    "synchronization-failed":
        "A cassette signal block could not be synchronized (block {block}).",
    "truncated-block": "A cassette signal block is truncated (block {block}).",
    "framing-error": "A cassette signal block has a framing error (block {block}).",
    "checksum-mismatch":
        "A cassette signal block has a checksum mismatch (block {block}).",
    "unsupported-header": "The cassette header is not supported.",
    "invalid-length": "The cassette header contains an invalid data length.",
    "invalid-program-range":
        "The recorded program does not fit in the supported JR-800 RAM range.",
    "ambiguous-header-byte-order":
        "The cassette header has more than one possible interpretation.",
});

function localizedErrorMessage(error) {
    const programErrors = {
        [Status.invalidApplication]: "The J8A file is invalid or uses an unsupported format. Recreate it from the original WAV with the latest tools.",
        [Status.unsupportedBasicRom]: "BASIC loading requires a supported JR-HuBASIC 1.0 or 2.0 ROM.",
        [Status.basicNotReady]: "Return to the BASIC command prompt before loading a program.",
        [Status.invalidBasicProgram]: "The BASIC program data is invalid or incomplete.",
        [Status.entryPointNotLoaded]: "The execution address is outside the saved data. Use Load program to restore data without running it.",
        [Status.basicLoadFailed]: "BASIC could not load the program. Check its format and available memory. The previous session has been kept.",
    };
    if (programErrors[error?.status]) return translate(programErrors[error.status]);
    if (error?.code !== "native-program-wav") {
        return translate(error instanceof Error ? error.message : String(error));
    }
    const source = nativeProgramWavIssueMessages[error.issue]
        ?? "The WAV file could not be converted.";
    const reason = translate(source, {
        block: Number(error.burstIndex ?? 0) + 1,
        count: Number(error.burstIndex ?? 0),
    });
    return translate("WAV conversion failed: {reason}", {reason});
}

async function readLinkedBinary(file, label) {
    if (file.size === 0) {
        throw new TypeError(`${label} must not be empty`);
    }
    if (file.size > MAX_LINKED_BINARY_BYTES) {
        throw new RangeError(
            `${label} exceeds ${MAX_LINKED_BINARY_BYTES} bytes`,
        );
    }
    return file.arrayBuffer();
}

async function readJr8rom(file) {
    if (file.size === 0) {
        throw new TypeError("JR8ROM file must not be empty");
    }
    if (file.size > MAX_JR8ROM_BYTES) {
        throw new RangeError(
            `JR8ROM file exceeds ${MAX_JR8ROM_BYTES} bytes`,
        );
    }
    return file.arrayBuffer();
}

async function readRawRom(file) {
    if (file.size !== JR800_LOGICAL_ROM_BYTES) {
        throw new RangeError(
            `Raw ROM file must be exactly ${JR800_LOGICAL_ROM_BYTES} bytes`,
        );
    }
    return file.arrayBuffer();
}

function romFileFormat(file) {
    const name = file.name.toLowerCase();
    if (name.endsWith(".j8r")) {
        return "jr8rom";
    }
    if (name.endsWith(".rom")) {
        return "raw";
    }
    throw new TypeError("ROM file must use the .j8r or .rom extension");
}

function ramProgramFileFormat(file) {
    const name = file.name.toLowerCase();
    if (name.endsWith(".j8a")) {
        return "jr8app";
    }
    if (name.endsWith(".wav")) {
        return "wav";
    }
    throw new TypeError("RAM program must be a .wav or .j8a file");
}

function selectedRomFile() {
    const file = elements["jr8rom-file"].files?.[0];
    if (!file) {
        throw new Error("Select a .j8r or .rom file");
    }
    return file;
}

function rawRomLoadApproved() {
    const pendingFile = elements["jr8rom-file"].files?.[0];
    return pendingFile === rememberedRomSelection
        || !pendingFile?.name.toLowerCase().endsWith(".rom")
        || window.confirm(translate(
            "Follow the documentation to convert the WAV file recorded from the physical machine to .j8r. Continue?",
        ));
}

async function loadJr800Machine(romFile, configuration, calendarDateTime) {
    romOperationPending = true;
    setControls();
    try {
        const builtin = romFile === null;
        const format = builtin ? "builtin" : romFileFormat(romFile);
        const romData = builtin ? machineCodeRom().buffer : format === "jr8rom"
            ? await readJr8rom(romFile)
            : await readRawRom(romFile);
        const initialView = {memoryAddress: 0x8000, memoryLength: 32};
        const command = format === "jr8rom" ? "load-jr800" : "load-jr800-raw";
        const romField = format === "jr8rom"
            ? {romContainer: romData}
            : {logicalRom: romData};
        const result = await client.request(command, {
            ...romField,
            configuration,
            calendarDateTime,
            view: initialView,
        }, [romData]);
        machineKind = "jr800";
        usingBuiltinRom = builtin;
        catalogProgram = null;
        renderCatalogProgram();
        elements["program-info"].textContent = "";
        keyboardGlyphs = builtin ? null : await client.request("keyboard-glyphs");
        calendarAttached = configuration.calendarAddressSource !== undefined;
        restartWithBrowserCalendar = calendarDateTime !== undefined;
        loaded = true;
        releaseAllVirtualKeys(false);
        nextExpressionWatchId = 1;
        nextSymbolWatchId = 1;
        elements["memory-address"].value = "$8000";
        elements["breakpoint-address"].value = "$8000";
        elements["run-to-address"].value = "$8000";
        render(result);
        if (!builtin) await rememberRom(romFile);
    } finally {
        romOperationPending = false;
        setControls();
    }
}

function renderSavedRom() {
    elements["saved-rom-status"].textContent = translate(romStorageMessage, {
        name: savedRom?.file.name ?? "",
    });
}

async function rememberRom(file) {
    const record = {
        file,
        ignoreUnsupportedIo: elements["ignore-unsupported-io"].checked,
        browserCalendarStartup: elements["browser-calendar-startup"].checked,
    };
    try {
        await writeSavedRom(location.pathname, record);
        savedRom = record;
        rememberedRomSelection = file;
        romStorageMessage = "Remembered ROM: {name}. Press Start BASIC to load it.";
    } catch {
        romStorageMessage = "The ROM is loaded, but could not be remembered. Select it again on your next visit.";
    }
    renderSavedRom();
}

async function restoreSavedRom() {
    try {
        savedRom = await readSavedRom(location.pathname);
        if (savedRom) {
            const selection = new DataTransfer();
            selection.items.add(savedRom.file);
            elements["jr8rom-file"].files = selection.files;
            rememberedRomSelection = elements["jr8rom-file"].files[0];
            elements["ignore-unsupported-io"].checked = savedRom.ignoreUnsupportedIo;
            elements["browser-calendar-startup"].checked = savedRom.browserCalendarStartup;
            romStorageMessage = "Remembered ROM: {name}. Press Start BASIC to load it.";
        }
    } catch {
        romStorageMessage = "Remembered ROM is unavailable. Select a local ROM to continue.";
    }
    renderSavedRom();
}

elements["forget-rom"].addEventListener("click", () => {
    void perform(async () => {
        romOperationPending = true;
        setControls();
        try {
            await deleteSavedRom(location.pathname);
            if (elements["jr8rom-file"].files?.[0] === rememberedRomSelection) {
                elements["jr8rom-file"].value = "";
            }
            rememberedRomSelection = null;
            savedRom = null;
            romStorageMessage = "No ROM remembered in this browser.";
            renderSavedRom();
            setStatus("Remembered ROM removed. The running session is unchanged.", "ready");
        } finally {
            romOperationPending = false;
            setControls();
        }
    }).catch(() => {});
});

elements.load.addEventListener("click", () => {
    void perform(async () => {
        const applicationFile = elements["application-file"].files?.[0];
        if (!applicationFile) {
            throw new Error("Select a JR8APP file");
        }
        const debugFile = elements["debug-file"].files?.[0];
        const application = await readLinkedBinary(applicationFile, "JR8APP file");
        const debugInfo = debugFile
            ? await readLinkedBinary(debugFile, "JR8DBG file")
            : undefined;
        const transfer = debugInfo ? [application, debugInfo] : [application];
        const result = await client.request("load", {
            application,
            debugInfo,
            stackPointer: address(elements["stack-pointer"].value),
            view: viewOptions(),
        }, transfer);
        basicRunContinuous = false;
        machineKind = "synthetic";
        usingBuiltinRom = false;
        catalogProgram = null;
        renderCatalogProgram();
        keyboardGlyphs = null;
        calendarAttached = false;
        loaded = true;
        releaseAllVirtualKeys(false);
        nextExpressionWatchId = 1;
        nextSymbolWatchId = 1;
        render(result);
        setStatus("Loaded {name}", "ready", {name: applicationFile.name});
        setControls();
    }, "Loading application").catch(() => {});
});

elements["load-rom"].addEventListener("click", () => {
    if (!rawRomLoadApproved()) {
        return;
    }
    void perform(async () => {
        const romFile = selectedRomFile();
        const configuration = hardwareConfiguration();
        basicRunContinuous = false;
        await loadJr800Machine(romFile, configuration);
        setStatus(
            "Loaded local ROM {name}",
            "ready",
            {name: romFile.name},
        );
    }, "Loading local ROM").catch(() => {});
});

elements["load-builtin"].addEventListener("click", () => {
    void perform(async () => {
        basicRunContinuous = false;
        await loadJr800Machine(null, applyBasicBootExperimentControls());
        setStatus("Built-in ROM ready. Load a machine-code program.", "ready");
    }, "Loading built-in ROM").catch(() => {});
});

elements["boot-basic"].addEventListener("click", () => {
    if (!rawRomLoadApproved()) {
        return;
    }
    void perform(async () => {
        const romFile = selectedRomFile();
        const configuration = applyBasicBootExperimentControls();
        const calendarDateTime = elements["browser-calendar-startup"].checked
            ? browserCalendarDateTime() : undefined;
        basicRunContinuous = false;
        await loadJr800Machine(romFile, configuration, calendarDateTime);
        await startBasicRun();
    }, "Starting BASIC experiment").catch(() => {
        basicRunContinuous = false;
        running = false;
        setControls();
    });
});

function renderCatalogProgram() {
    elements["program-launch-status"].hidden = !catalogProgram;
    elements["program-launch-source"].hidden = !catalogProgram;
    if (!catalogProgram) return;
    const {title, id} = catalogProgram.entry;
    elements["program-launch-status"].textContent = translate(
        usingBuiltinRom ? "{title} · Built-in ROM (machine code only)" : "{title} · Local ROM",
        {title},
    );
    const source = elements["program-launch-source"].querySelector("a");
    source.href = `https://github.com/zabaglione/jr800-web-emulator/tree/main/games/${id}`;
}

async function startCatalogProgram(program, romFile) {
    const configuration = applyBasicBootExperimentControls();
    const calendarDateTime = romFile && elements["browser-calendar-startup"].checked
        ? browserCalendarDateTime() : undefined;
    await loadJr800Machine(romFile, configuration, calendarDateTime);
    const application = program.data.slice(0);
    const result = await client.request("load-program", {
        application, runAfterLoad: true, view: viewOptions(),
    }, [application]);
    releaseAllVirtualKeys(false);
    render(result);
    catalogProgram = program;
    renderCatalogProgram();
    await startBasicRun("Program running");
}

elements["restart-program"].addEventListener("click", () => {
    if (!catalogProgram || !usingBuiltinRom) return;
    void perform(() => startCatalogProgram(catalogProgram, null), "Loading program")
        .then(() => elements["lcd-panel"].focus({preventScroll: true}))
        .catch(() => {});
});

async function prepareCatalogLaunch() {
    try {
        const id = requestedProgram(location.search);
        if (id === null) return;
        const program = await fetchCatalogProgram(id);
        // Never replace a session the user started while the download was pending.
        if (loaded || romOperationPending) return;
        const builtin = new URLSearchParams(location.search).get("rom") === "builtin";
        await startCatalogProgram(program, builtin ? null : rememberedRomSelection);
    } catch (error) {
        elements["program-launch-status"].hidden = false;
        elements["program-launch-status"].textContent = translate(error.message);
        setStatus(error.message, "error");
    }
}

function loadHardwareProgram(runAfterLoad) {
    void perform(async () => {
        const programFile = elements["hardware-program-file"].files?.[0];
        if (!programFile) {
            throw new Error("Select a WAV or JR8APP RAM program file");
        }
        const format = ramProgramFileFormat(programFile);
        const program = await readLinkedBinary(
            programFile,
            format === "wav" ? "WAV RAM program file" : "JR8APP RAM program file",
        );
        const command = format === "wav"
            ? "load-native-program-wav"
            : "load-program";
        const field = format === "wav" ? {wav: program} : {application: program};
        const result = await client.request(command, {
            ...field,
            runAfterLoad,
            view: viewOptions(),
        }, [program]);
        basicRunContinuous = false;
        catalogProgram = null;
        renderCatalogProgram();
        releaseAllVirtualKeys(false);
        render(result);
        setControls();
        const info = result.program;
        const name = info.nameBytes.map((value) => value >= 32 && value < 127
            ? String.fromCharCode(value) : `\\x${value.toString(16).padStart(2, "0")}`).join("");
        elements["program-info"].textContent = translate("Loaded {kind}: {name} ({size} bytes)", {
            kind: translate({"machine-code": "Machine code", "basic-text": "BASIC text", "basic-binary": "BASIC binary"}[info.kind]),
            name: name || translate("Unnamed program"), size: info.byteLength,
        });
        if (runAfterLoad) await startBasicRun("Program running");
        else setStatus("Program loaded", "ready");
    }, "Loading program").catch(() => {});
}
elements["load-program"].addEventListener("click", () => loadHardwareProgram(true));
elements["load-program-only"].addEventListener("click", () => loadHardwareProgram(false));

elements.reset.addEventListener("click", () => {
    if (machineKind === "jr800" && !window.confirm(translate(
        "Restart and clear working RAM? Download any unsaved programs first. Completed saves remain available.",
    ))) return;
    void perform(async () => {
        basicRunContinuous = false;
        const calendarDateTime = machineKind === "jr800" && restartWithBrowserCalendar
            ? browserCalendarDateTime() : undefined;
        const snapshot = await client.request("reset", {view: viewOptions(), calendarDateTime});
        catalogProgram = null;
        renderCatalogProgram();
        elements["program-info"].textContent = "";
        render(snapshot);
        setControls();
        setStatus("Machine restarted", "ready");
    }, "Resetting machine").catch(() => {});
});

elements.step.addEventListener("click", () => {
    void perform(async () => {
        const result = await client.request("step", {view: viewOptions()});
        render(result.snapshot);
        setStatus(stopText(result.stop), result.stop.reason === "cpu-fault" ? "error" : "ready");
    }, "Stepping").catch(() => {});
});

function executionLimits() {
    const instructionLimit = parseNumber(
        elements["instruction-limit"].value,
        Number.MAX_SAFE_INTEGER,
        "Instruction limit",
    );
    if (instructionLimit < 1) {
        throw new RangeError("Instruction limit must be positive");
    }
    const suspendedCycleLimit = parseNumber(
        elements["suspended-cycle-limit"].value,
        0xffff_ffff,
        "Suspended cycle limit",
    );
    if (suspendedCycleLimit < 1) {
        throw new RangeError("Suspended cycle limit must be positive");
    }
    return {instructionLimit, suspendedCycleLimit};
}

async function startRun(
    command,
    fields,
    status,
    limits = executionLimits(),
    statusValues = {},
) {
    const result = await client.request(command, {
        realtime: command === "run" && machineKind === "jr800",
        ...limits,
        ...fields,
        view: viewOptions(),
    });
    running = result.running;
    setStatus(status, "running", statusValues);
    setControls();
}

async function startBasicRun(status = usingBuiltinRom || catalogProgram ? "Program running" : "BASIC running") {
    basicRunContinuous = true;
    try {
        await startRun(
            "run",
            {},
            status,
            // Check for a firmware exit promptly even when no IRQ is pending.
            usingBuiltinRom ? {...Jr800BasicRunSlice, suspendedCycleLimit: 65_536} : Jr800BasicRunSlice,
        );
    } catch (error) {
        basicRunContinuous = false;
        throw error;
    }
}

async function pauseForMachineState() {
    basicRunContinuous = false;
    if (running) {
        const stopped = new Promise((resolve, reject) => {
            const off = client.on("stopped", message => { clearTimeout(timer); off(); resolve(message); });
            const timer = setTimeout(() => { off(); reject(new Error("Machine did not pause")); }, 20000);
        });
        await client.request("pause");
        await stopped;
    }
    releaseAllVirtualKeys(false);
    await client.request("release-keyboard");
    await keyboardTransitionTail.catch(() => {});
    await client.request("release-keyboard");
}

elements["machine-state-save"].addEventListener("click", () => {
    void perform(async () => {
        await pauseForMachineState();
        const {data} = await client.request("export-state");
        await writeMachineState(location.pathname, data);
        elements["machine-state-status"].textContent = "Machine state saved in this browser. The machine is paused.";
    }, "Saving machine state").catch(error => {
        elements["machine-state-status"].textContent = `${error.message}. Any previous saved state is unchanged.`;
    });
});
elements["machine-state-restore"].addEventListener("click", () => {
    void perform(async () => {
        const data = await readMachineState(location.pathname);
        if (data === null) throw new Error("No machine state is saved here");
        await pauseForMachineState();
        const calendarDateTime = elements["browser-calendar-startup"].checked ? browserCalendarDateTime() : undefined;
        const result = await client.request("import-state", {data, view: viewOptions(), calendarDateTime});
        render(result);
        elements["machine-state-status"].textContent = "Machine state restored. RTC was not rolled back. Press Resume to continue.";
        setControls();
    }, "Restoring machine state").catch(error => {
        elements["machine-state-status"].textContent = error.message;
    });
});

for (const id of ["resume-machine", "power-on"]) {
    elements[id].addEventListener("click", () => {
        void perform(() => startBasicRun()).catch(() => {
            basicRunContinuous = false;
            running = false;
            setControls();
        });
    });
}

for (const id of ["pause-basic", "power-off"]) {
    elements[id].addEventListener("click", () => {
        basicRunContinuous = false;
        releaseAllVirtualKeys();
        void perform(async () => {
            await client.request("pause");
            setStatus("Pause requested", "running");
        }).catch(() => {});
    });
}

elements.run.addEventListener("click", () => {
    basicRunContinuous = false;
    void perform(() => startRun("run", {}, "Running in worker"))
        .catch(() => {});
});

elements["step-over"].addEventListener("click", () => {
    basicRunContinuous = false;
    void perform(() => startRun(
        "step-over",
        {},
        "Stepping over current instruction",
    )).catch(() => {});
});

elements["step-out"].addEventListener("click", () => {
    basicRunContinuous = false;
    void perform(() => startRun(
        "step-out",
        {},
        "Stepping out of current routine",
    )).catch(() => {});
});

elements["run-to"].addEventListener("click", () => {
    basicRunContinuous = false;
    void perform(() => {
        const target = address(elements["run-to-address"].value);
        return startRun(
            "run-to",
            {address: target},
            "Running to {target}",
            executionLimits(),
            {target: hex(target, 4)},
        );
    }).catch(() => {});
});

elements["run-to-source"].addEventListener("click", () => {
    basicRunContinuous = false;
    void perform(() => {
        const target = sourceLocation(
            elements["run-to-source-location"].value,
        );
        return startRun(
            "run-to-source",
            target,
            "Running to {target}",
            executionLimits(),
            {target: `${target.sourcePath}:${target.line}`},
        );
    }).catch(() => {});
});

elements["run-to-symbol"].addEventListener("click", () => {
    basicRunContinuous = false;
    void perform(() => {
        const symbolName = elements["run-to-symbol-name"].value;
        if (symbolName.length === 0) {
            throw new TypeError("Symbol name must be nonempty");
        }
        return startRun(
            "run-to-symbol",
            {symbolName},
            "Running to symbol {name}",
            executionLimits(),
            {name: symbolName},
        );
    }).catch(() => {});
});

elements.pause.addEventListener("click", () => {
    basicRunContinuous = false;
    void perform(async () => {
        await client.request("pause");
        setStatus("Pause requested", "running");
    }).catch(() => {});
});

async function setPoint(command, input, enabled, label, condition = "") {
    const value = address(input.value);
    await client.request(command, {address: value, enabled, condition});
    const conditionText = enabled && condition.length !== 0
        ? translate(" when {condition}", {condition})
        : "";
    setStatus(
        "{label} {state} at {address}{condition}",
        "ready",
        {
            label: translate(label),
            state: translate(enabled ? "enabled" : "disabled"),
            address: hex(value, 4),
            condition: conditionText,
        },
    );
}

elements["enable-breakpoint"].addEventListener("click", () => {
    void perform(() => setPoint(
        "set-execution-breakpoint",
        elements["breakpoint-address"],
        true,
        "Execution breakpoint",
        elements["breakpoint-condition"].value.trim(),
    )).catch(() => {});
});
elements["disable-breakpoint"].addEventListener("click", () => {
    void perform(() => setPoint(
        "set-execution-breakpoint",
        elements["breakpoint-address"],
        false,
        "Execution breakpoint",
    )).catch(() => {});
});
elements["enable-watchpoint"].addEventListener("click", () => {
    void perform(async () => {
        const value = address(elements["watchpoint-address"].value);
        const mode = elements["watchpoint-mode"].value;
        await client.request("set-memory-watchpoint", {
            address: value,
            mode,
            enabled: true,
        });
        setStatus(
            "Memory watchpoint ({mode}) {state} at {address}",
            "ready",
            {
                mode,
                state: translate("enabled"),
                address: hex(value, 4),
            },
        );
    }).catch(() => {});
});
elements["disable-watchpoint"].addEventListener("click", () => {
    void perform(async () => {
        const value = address(elements["watchpoint-address"].value);
        const mode = elements["watchpoint-mode"].value;
        await client.request("set-memory-watchpoint", {
            address: value,
            mode,
            enabled: false,
        });
        setStatus(
            "Memory watchpoint ({mode}) {state} at {address}",
            "ready",
            {
                mode,
                state: translate("disabled"),
                address: hex(value, 4),
            },
        );
    }).catch(() => {});
});

elements["add-expression-watch"].addEventListener("click", () => {
    void perform(async () => {
        const expression = elements["watch-expression"].value;
        if (nextExpressionWatchId > 0xffff_ffff) {
            throw new RangeError("Expression watch ID space is exhausted");
        }
        const snapshot = await client.request("set-expression-watch", {
            watchId: nextExpressionWatchId,
            expression,
            view: viewOptions(),
        });
        ++nextExpressionWatchId;
        elements["watch-expression"].value = "";
        render(snapshot);
        setStatus(
            "Expression watch added: {expression}",
            "ready",
            {expression},
        );
    }, "Adding expression watch").catch(() => {});
});

elements["expression-watch-body"].addEventListener("click", (event) => {
    const button = event.target instanceof Element
        ? event.target.closest("button[data-watch-id]")
        : null;
    if (button === null
        || !elements["expression-watch-body"].contains(button)) {
        return;
    }
    void perform(async () => {
        const watchId = Number(button.dataset.watchId);
        const snapshot = await client.request("clear-expression-watch", {
            watchId,
            view: viewOptions(),
        });
        render(snapshot);
        setStatus("Expression watch removed", "ready");
    }, "Removing expression watch").catch(() => {});
});

elements["add-symbol-watch"].addEventListener("click", () => {
    void perform(async () => {
        const name = elements["watch-symbol"].value;
        if (nextSymbolWatchId > 0xffff_ffff) {
            throw new RangeError("Symbol watch ID space is exhausted");
        }
        const snapshot = await client.request("set-symbol-watch", {
            watchId: nextSymbolWatchId,
            name,
            view: viewOptions(),
        });
        ++nextSymbolWatchId;
        elements["watch-symbol"].value = "";
        render(snapshot);
        setStatus("Symbol watch added: {name}", "ready", {name});
    }, "Adding symbol watch").catch(() => {});
});

elements["symbol-watch-body"].addEventListener("click", (event) => {
    const button = event.target instanceof Element
        ? event.target.closest("button[data-watch-id]")
        : null;
    if (button === null || !elements["symbol-watch-body"].contains(button)) {
        return;
    }
    void perform(async () => {
        const watchId = Number(button.dataset.watchId);
        const snapshot = await client.request("clear-symbol-watch", {
            watchId,
            view: viewOptions(),
        });
        render(snapshot);
        setStatus("Symbol watch removed", "ready");
    }, "Removing symbol watch").catch(() => {});
});

elements["set-keyboard-response"].addEventListener("click", () => {
    void perform(async () => {
        const keyboardAddress = address(elements["keyboard-address"].value);
        if (keyboardAddress < 0x0c00 || keyboardAddress > 0x0fff) {
            throw new RangeError("Keyboard address must be within $0C00-$0FFF");
        }
        const known = elements["keyboard-known"].checked;
        const value = known
            ? byteValue("keyboard-value", "Keyboard response")
            : 0;
        const update = await client.request("set-keyboard-response", {
            address: keyboardAddress,
            value,
            known,
        });
        if (!update.appliedDuringRun) {
            const snapshot = await client.request("snapshot", {
                view: viewOptions(),
            });
            render(snapshot);
        }
        const timing = update.appliedDuringRun
            ? translate(
                " at a run boundary after {count} instructions",
                {count: update.totalInstructionsExecuted},
            )
            : "";
        setStatus(
            known
                ? "Raw keyboard response set at {address}{timing}"
                : "Raw keyboard response cleared at {address}{timing}",
            update.appliedDuringRun ? "running" : "ready",
            {address: hex(keyboardAddress, 4), timing},
        );
    }, "Updating raw keyboard response").catch(() => {});
});

elements["advance-calendar"].addEventListener("click", () => {
    void perform(async () => {
        const ticks = parseNumber(
            elements["calendar-oscillator-ticks"].value,
            0xffff_ffff,
            "Calendar oscillator ticks",
        );
        const result = await client.request("advance-calendar-oscillator", {
            ticks,
            view: viewOptions(),
        });
        render(result.snapshot);
        setStatus(
            "Advanced calendar by {ticks} oscillator ticks",
            "ready",
            {ticks},
        );
    }, "Advancing calendar oscillator").catch(() => {});
});

elements["adjust-calendar-seconds"].addEventListener("click", () => {
    void perform(async () => {
        const snapshot = await client.request("adjust-calendar-seconds", {
            view: viewOptions(),
        });
        render(snapshot);
        setStatus("Adjusted calendar seconds once", "ready");
    }, "Adjusting calendar seconds").catch(() => {});
});

elements["refresh-memory"].addEventListener("click", () => {
    void perform(async () => {
        const snapshot = await client.request("snapshot", {view: viewOptions()});
        render(snapshot);
        setStatus("Snapshot refreshed", "ready");
    }, "Refreshing snapshot").catch(() => {});
});

elements["apply-trace-filter"].addEventListener("click", () => {
    void perform(async () => {
        const snapshot = await client.request("snapshot", {view: viewOptions()});
        render(snapshot);
        setStatus("Trace filter applied", "ready");
    }, "Applying trace filter").catch(() => {});
});

elements["clear-history"].addEventListener("click", () => {
    void perform(async () => {
        await client.request("clear-history");
        const snapshot = await client.request("snapshot", {view: viewOptions()});
        render(snapshot);
        setStatus("History and trace cleared", "ready");
    }).catch(() => {});
});

for (const input of lcdAppearanceInputs) {
    input.addEventListener("input", () => {
        lcdAppearance = normalizeLcdAppearance({
            ...lcdAppearance, [input.dataset.lcdSetting]: Number(input.value),
        });
        saveLcdAppearance();
        applyLcdAppearance();
    });
}
elements["lcd-appearance-reset"].addEventListener("click", () => {
    lcdAppearance = {...Jr800LcdAppearanceDefaults};
    saveLcdAppearance();
    applyLcdAppearance();
});

elements["layout-workbench"].addEventListener("click", () => {
    setMachineLayout("workbench");
});
elements["layout-device"].addEventListener("click", () => {
    setMachineLayout("device");
});
elements["language-toggle"].addEventListener("click", switchLanguage);
elements["sound-toggle"].addEventListener("click", () => {
    const enabled = !audioOutput.enabled;
    audioOutput.setEnabled(enabled);
    updateSoundToggle();
    if (enabled) {
        void activateAudio().catch((error) => {
            setStatus("Error: {message}", "error", {
                message: error instanceof Error ? error.message : String(error),
            });
        });
    } else if (initialized) {
        void client.request("set-audio-enabled", {enabled: false});
    }
});
elements["force-power-off"].addEventListener("click", () => {
    if (!virtualKeyboardAvailable() || !window.confirm(
        translate(
            "Force power off the emulator? The loaded session will be discarded.",
        ),
    )) {
        return;
    }
    basicRunContinuous = false;
    void perform(async () => {
        const result = await client.request("power-off");
        if (result.poweredOff !== true) {
            throw new Error("Worker did not confirm power off");
        }
        running = false;
        loaded = false;
        machineKind = "synthetic";
        usingBuiltinRom = false;
        catalogProgram = null;
        renderCatalogProgram();
        calendarAttached = false;
        releaseAllVirtualKeys(false);
        renderPoweredOff();
        setControls();
        setStatus("Power off", "idle");
    }, "Powering off").catch(() => {});
});

elements["virtual-keyboard-card"].addEventListener("pointerdown", (event) => {
    const button = event.target instanceof Element
        ? event.target.closest("button[data-jr800-key]")
        : null;
    if (button === null || button.disabled
        || button.dataset.latching === "true") {
        return;
    }
    event.preventDefault();
    button.setPointerCapture(event.pointerId);
    sendVirtualKeyboardTransition(virtualKeyboardState.press(
        `pointer:${event.pointerId}`,
        button.dataset.jr800Key,
    ));
});

function releaseVirtualPointer(event) {
    sendVirtualKeyboardTransition(
        virtualKeyboardState.release(`pointer:${event.pointerId}`),
    );
}

elements["virtual-keyboard-card"].addEventListener(
    "pointerup",
    releaseVirtualPointer,
);
elements["virtual-keyboard-card"].addEventListener(
    "pointercancel",
    releaseVirtualPointer,
);
elements["virtual-keyboard-card"].addEventListener(
    "lostpointercapture",
    releaseVirtualPointer,
);

elements["virtual-keyboard-card"].addEventListener("click", (event) => {
    const button = event.target instanceof Element
        ? event.target.closest("button[data-jr800-key]")
        : null;
    if (button === null || button.disabled) {
        return;
    }
    const key = button.dataset.jr800Key;
    if (button.dataset.latching === "true") {
        sendVirtualKeyboardTransition(virtualKeyboardState.toggleLatch(key));
        event.preventDefault();
    }
});

elements["virtual-keyboard-card"].addEventListener("keydown", (event) => {
    const button = event.target instanceof Element
        ? event.target.closest("button[data-jr800-key]")
        : null;
    if (button === null || button.disabled
        || button.dataset.latching === "true"
        || !["Enter", "NumpadEnter", "Space"].includes(event.code)) {
        return;
    }
    event.preventDefault();
    sendVirtualKeyboardTransition(virtualKeyboardState.press(
        `button:${event.code}`,
        button.dataset.jr800Key,
    ));
});

document.addEventListener("keyup", (event) => {
    if (!["Enter", "NumpadEnter", "Space"].includes(event.code)) {
        return;
    }
    sendVirtualKeyboardTransition(
        virtualKeyboardState.release(`button:${event.code}`),
    );
});

document.addEventListener("keydown", (event) => {
    if (event.defaultPrevented || !virtualKeyboardAvailable()
        || hostKeyboardTargetIsInteractive(event.target)) {
        return;
    }
    const key = jr800KeyForHostCode(event.code);
    if (key === null) {
        return;
    }
    event.preventDefault();
    sendVirtualKeyboardTransition(virtualKeyboardState.press(
        `host:${event.code}`,
        key,
    ));
});

document.addEventListener("keyup", (event) => {
    const key = jr800KeyForHostCode(event.code);
    if (key === null) {
        return;
    }
    const transition = virtualKeyboardState.release(`host:${event.code}`);
    if (transition !== null) {
        event.preventDefault();
    }
    sendVirtualKeyboardTransition(transition);
});

elements["lcd-panel"].addEventListener("pointerdown", () => {
    elements["lcd-panel"].focus({preventScroll: true});
});
document.addEventListener("focusin", updateScreenActivationHint);
window.addEventListener("blur", () => releaseAllVirtualKeys());
document.addEventListener("pointerdown", () => {
    void activateAudio();
}, {capture: true});
document.addEventListener("keydown", () => {
    void activateAudio();
}, {capture: true});
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
        releaseAllVirtualKeys();
    }
});

client.on("progress", (message) => render(message.snapshot));
client.on("stopped", (message) => {
    running = false;
    render(message.snapshot);
    if (usingBuiltinRom && machineCodeProgramEnded(message.snapshot.state)) {
        basicRunContinuous = false;
        audioOutput.reset();
        setStatus("Program ended", "ready");
        setControls();
        return;
    }
    if (basicRunContinuous && basicRunCanContinue(message.stop)
        && loaded && machineKind === "jr800") {
        void perform(() => startBasicRun()).catch(() => {
            basicRunContinuous = false;
            running = false;
            setControls();
        });
        return;
    }
    audioOutput.reset();
    basicRunContinuous = false;
    setStatus(stopText(message.stop), message.stop.reason === "cpu-fault" ? "error" : "ready");
    setControls();
});
client.on("audio-transitions", (message) => audioOutput.append(message));
client.on("audio-reset", () => audioOutput.reset());
client.on("error", (message) => {
    audioOutput.reset();
    basicRunContinuous = false;
    running = false;
    const detail = message?.error ?? message;
    setStatus("Error: {message}", "error", {
        message: detail instanceof Error ? detail.message : String(detail),
    });
    setControls();
});

for (const id of [
    "reset-sp-enabled", "reset-x-enabled", "reset-a-enabled",
    "reset-b-enabled", "reset-cc-enabled", "internal-ram-enabled",
    "standard-ram-enabled",
    "expansion-ram-enabled", "lcd-enabled",
    "calendar-enabled", "calendar-cpu-cycle-ratio-enabled",
    "port1-enabled", "port2-enabled",
    "keyboard-window-enabled",
]) {
    elements[id].addEventListener("change", setControls);
}

updateLanguageToggle();
updateSoundToggle();
applyLcdAppearance();
setControls();
void perform(async () => {
    const moduleUrl = new URL("./jr800_wasm.mjs", import.meta.url).href;
    const result = await client.request("initialize", {moduleUrl});
    await restoreSavedRom();
    initialized = true;
    if (audioOutput.context?.state === "running") {
        await client.request("set-audio-enabled", {enabled: true});
    }
    setStatus(
        "Worker ready; ABI {version}",
        "ready",
        {version: result.abiVersion},
    );
    setControls();
}, "Initializing worker").then(prepareCatalogLaunch).catch(() => {});
